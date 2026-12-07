const express = require('express');
const axios = require('axios');
const multer = require('multer');
const { getSupabaseAdmin } = require('../lib/clients');
const { encryptToken, decryptToken } = require('../social_connections');
const router = express.Router();

const GRAPH_API = 'https://graph.facebook.com/v21.0';
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// 1. START CONNECTION: Redirects user to Facebook Login popup/screen
// Forces Page selector via auth_type=rerequest and override_default_response_type
router.get('/meta/connect', (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.status(400).send('Missing userId');

  const configId = process.env.META_POST_CONFIG_ID;
  const scope = 'pages_show_list,pages_read_engagement,pages_manage_posts,business_management,instagram_basic,instagram_content_publish';

  const oauthUrl =
    `https://www.facebook.com/v21.0/dialog/oauth` +
    `?client_id=${process.env.META_APP_ID}` +
    `&redirect_uri=${encodeURIComponent(process.env.META_REDIRECT_URI)}` +
    `&state=${encodeURIComponent(userId)}` +
    `&response_type=code` +
    `&auth_type=rerequest` +
    `&override_default_response_type=true` +
    `&scope=${encodeURIComponent(scope)}` +
    (configId ? `&config_id=${encodeURIComponent(configId)}` : '');

  res.redirect(oauthUrl);
});

// 2. CALLBACK: Meta sends user back here after they click "Continue"
router.get('/meta/callback', async (req, res) => {
  const { code, state: userId, error } = req.query;

  if (error || !code) {
    return res.redirect(`${process.env.FRONTEND_URL}/social-integration?status=cancelled`);
  }

  try {
    // Step A: Exchange code for short-lived token
    const shortRes = await axios.get(`${GRAPH_API}/oauth/access_token`, {
      params: {
        client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET,
        redirect_uri: process.env.META_REDIRECT_URI,
        code
      }
    });

    // Step B: Exchange for 60-day long-lived user token
    const longRes = await axios.get(`${GRAPH_API}/oauth/access_token`, {
      params: {
        grant_type: 'fb_exchange_token',
        client_id: process.env.META_APP_ID,
        client_secret: process.env.META_APP_SECRET,
        fb_exchange_token: shortRes.data.access_token
      }
    });

    const longLivedUserToken = longRes.data.access_token;

    // Step C: Get the user's Facebook Pages & linked Instagram Business Accounts
    // Primary: /me/accounts
    let pagesRes = await axios.get(`${GRAPH_API}/me/accounts`, {
      params: {
        fields: 'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}',
        access_token: longLivedUserToken
      }
    });

    let pages = pagesRes.data.data || [];

    // Fallback: If no pages found, check Business Portfolio owned pages
    if (pages.length === 0) {
      console.log('[Meta Callback] /me/accounts returned 0 pages, checking /me/businesses fallback...');
      try {
        const businessesRes = await axios.get(`${GRAPH_API}/me/businesses`, {
          params: {
            fields: 'id,name,owned_pages{id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}}',
            access_token: longLivedUserToken
          }
        });
        const businesses = businessesRes.data.data || [];
        for (const biz of businesses) {
          if (biz.owned_pages?.data?.length) {
            pages = pages.concat(biz.owned_pages.data);
          }
        }
      } catch (bizErr) {
        console.warn('[Meta Callback] /me/businesses fallback failed:', bizErr.response?.data?.error?.message || bizErr.message);
      }
    }

    // Log the raw page count for debugging
    console.log(`[Meta Callback] Found ${pages.length} Facebook Page(s) for user ${userId}`);
    if (pages.length > 0) {
      console.log('[Meta Callback] Pages:', pages.map(p => ({ id: p.id, name: p.name, hasIg: !!p.instagram_business_account })));
    }

    // If still no pages, redirect with error
    if (pages.length === 0) {
      return res.redirect(`${process.env.FRONTEND_URL}/social-integration?error=no_page_found`);
    }

    // Use the first page (or could be extended to let user select)
    const page = pages[0];
    const pageAccessToken = page.access_token;

    const supabase = getSupabaseAdmin();
    const pageAccessTokenEnc = encryptToken(pageAccessToken);

    console.log('[Meta Callback] Upserting for userId:', userId, 'page:', page.id, page.name);

    // Save Facebook Page
    const fbUpsert = await supabase
      .from('social_accounts')
      .upsert({
        user_id: userId,
        platform: 'facebook',
        account_id: page.id,
        account_name: page.name,
        account_username: null,
        access_token: pageAccessTokenEnc,
        is_active: true,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,platform' });

    if (fbUpsert.error) {
      console.error('[Meta Callback] DB UPSERT FAILED:', fbUpsert.error);
      return res.redirect(`${process.env.FRONTEND_URL}/social-integration?error=db_error&msg=${encodeURIComponent(fbUpsert.error.message)}`);
    }

    // Save Instagram Business Account (if linked to that Facebook Page)
    if (page.instagram_business_account) {
      const ig = page.instagram_business_account;
      const igUpsert = await supabase
        .from('social_accounts')
        .upsert({
          user_id: userId,
          platform: 'instagram',
          account_id: ig.id,
          account_name: ig.name || ig.username,
          account_username: ig.username,
          access_token: pageAccessTokenEnc, // Use Page Access Token for IG publishing
          is_active: true,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id,platform' });

      if (igUpsert.error) {
        console.error('[Meta Callback] DB UPSERT FAILED:', igUpsert.error);
        return res.redirect(`${process.env.FRONTEND_URL}/social-integration?error=db_error&msg=${encodeURIComponent(igUpsert.error.message)}`);
      }
    }

    console.log(`[Meta Callback] Saved account for userId=${userId}`);

    // Store the long-lived user token so /meta/pages can fetch all available Pages later
    const userTokenEnc = encryptToken(longLivedUserToken);
    const userTokenUpsert = await supabase
      .from('social_accounts')
      .upsert({
        user_id: userId,
        platform: 'meta_user',
        account_id: 'meta_user',
        account_name: 'Meta User',
        account_username: null,
        access_token: userTokenEnc,
        is_active: true,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,platform' });

    if (userTokenUpsert.error) {
      console.error('[Meta Callback] Failed to store meta_user token:', userTokenUpsert.error);
    }

    res.redirect(`${process.env.FRONTEND_URL}/social-integration?status=connected&social_status=connected`);
  } catch (err) {
    console.error('Meta Callback Error:', err.response?.data?.error?.message || err.message);
    res.redirect(`${process.env.FRONTEND_URL}/social-integration?error=oauth_failed`);
  }
});

// 3. LIST AVAILABLE PAGES: Fetches all Facebook Pages from Meta using stored user token
router.get('/meta/pages/:userId', async (req, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const { data: userRow, error: userErr } = await supabase
      .from('social_accounts')
      .select('access_token')
      .eq('user_id', req.params.userId)
      .eq('platform', 'meta_user')
      .single();

    if (userErr || !userRow?.access_token) {
      console.log('[Meta Pages] No meta_user token for userId:', req.params.userId);
      return res.json({ success: false, needsReconnect: true });
    }

    const userToken = decryptToken(userRow.access_token);
    if (!userToken) {
      return res.json({ success: false, needsReconnect: true });
    }

    // Fetch all available Pages from Meta
    const pagesRes = await axios.get(`${GRAPH_API}/me/accounts`, {
      params: {
        fields: 'id,name,access_token,instagram_business_account{id,username,name}',
        access_token: userToken
      }
    });

    const pages = (pagesRes.data.data || []).map(p => ({
      id: p.id,
      name: p.name,
      access_token: p.access_token,
      instagram_business_account: p.instagram_business_account
        ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username, name: p.instagram_business_account.name }
        : null
    }));

    console.log(`[Meta Pages] Found ${pages.length} available page(s) for userId=${req.params.userId}`);
    res.json({ success: true, pages });
  } catch (err) {
    console.error('[Meta Pages] Error:', err.response?.data?.error?.message || err.message);
    if (err.response?.status === 401 || err.response?.data?.error?.code === 190) {
      return res.json({ success: false, needsReconnect: true });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. CHECK CONNECTED ACCOUNTS: Returns saved facebook and instagram records
router.get('/accounts/:userId', async (req, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from('social_accounts')
      .select('platform, account_id, account_name, account_username, access_token, is_active, updated_at')
      .eq('user_id', req.params.userId);

    console.log('[Social Accounts] GET userId:', req.params.userId, 'rows:', data?.length ?? 0, 'error:', error?.message || 'none');

    if (error) throw error;

    const accounts = (data || []).map(acc => ({
      platform: acc.platform,
      account_id: acc.account_id,
      account_name: acc.account_name,
      account_username: acc.account_username ?? '',
      has_token: !!acc.access_token,
      connected: acc.is_active === true,
      updated_at: acc.updated_at
    }));

    res.json({ success: true, accounts, debugUserId: req.params.userId });
  } catch (err) {
    console.error('Accounts fetch error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3b. SELECT PAGE: Updates the active Facebook (and linked Instagram) account
router.post('/meta/select-page', async (req, res) => {
  try {
    const { userId, pageId } = req.body;
    if (!userId || !pageId) {
      return res.status(400).json({ success: false, error: 'Missing userId or pageId' });
    }

    const supabase = getSupabaseAdmin();

    // Get stored user token to fetch the selected page's details from Meta
    const { data: userRow, error: userErr } = await supabase
      .from('social_accounts')
      .select('access_token')
      .eq('user_id', userId)
      .eq('platform', 'meta_user')
      .single();

    if (userErr || !userRow?.access_token) {
      return res.status(401).json({ success: false, error: 'No stored Meta token. Please reconnect.', needsReconnect: true });
    }

    const userToken = decryptToken(userRow.access_token);
    const pagesRes = await axios.get(`${GRAPH_API}/me/accounts`, {
      params: {
        fields: 'id,name,access_token,instagram_business_account{id,username,name}',
        access_token: userToken
      }
    });

    const page = (pagesRes.data.data || []).find(p => p.id === pageId);
    if (!page) {
      return res.status(404).json({ success: false, error: 'Page not found in your Meta account' });
    }

    const pageTokenEnc = encryptToken(page.access_token);

    // Update the facebook row to the selected page
    const fbUpsert = await supabase
      .from('social_accounts')
      .upsert({
        user_id: userId,
        platform: 'facebook',
        account_id: page.id,
        account_name: page.name,
        account_username: null,
        access_token: pageTokenEnc,
        is_active: true,
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,platform' });

    if (fbUpsert.error) throw fbUpsert.error;

    // Upsert or deactivate instagram based on whether the page has a linked IG account
    if (page.instagram_business_account) {
      const ig = page.instagram_business_account;
      const igUpsert = await supabase
        .from('social_accounts')
        .upsert({
          user_id: userId,
          platform: 'instagram',
          account_id: ig.id,
          account_name: ig.name || ig.username,
          account_username: ig.username,
          access_token: pageTokenEnc,
          is_active: true,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id,platform' });
      if (igUpsert.error) throw igUpsert.error;
    } else {
      // Mark instagram inactive if the selected page has no linked IG account
      await supabase
        .from('social_accounts')
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('user_id', userId)
        .eq('platform', 'instagram');
    }

    console.log(`[Meta Select Page] Selected page ${page.id} (${page.name}) for userId=${userId}, IG: ${page.instagram_business_account ? page.instagram_business_account.username : 'none'}`);
    res.json({ success: true, selectedPage: { id: page.id, name: page.name, instagram: page.instagram_business_account || null } });
  } catch (err) {
    console.error('[Meta Select Page] Error:', err.response?.data?.error?.message || err.message);
    res.status(500).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

// 4c. DISCONNECT: Marks platform inactive (and clears dependent instagram when disconnecting facebook)
router.post('/disconnect', async (req, res) => {
  try {
    const { userId, platform } = req.body;
    if (!userId || !platform) {
      return res.status(400).json({ success: false, error: 'Missing userId or platform' });
    }
    if (!['facebook', 'instagram', 'meta_user'].includes(platform)) {
      return res.status(400).json({ success: false, error: 'Invalid platform' });
    }

    const supabase = getSupabaseAdmin();

    // If disconnecting facebook, also clear any dependent instagram row
    if (platform === 'facebook') {
      await supabase
        .from('social_accounts')
        .delete()
        .eq('user_id', userId)
        .eq('platform', 'instagram');
      // Also clear the meta_user token so next connect is fresh
      await supabase
        .from('social_accounts')
        .delete()
        .eq('user_id', userId)
        .eq('platform', 'meta_user');
    }

    const { error } = await supabase
      .from('social_accounts')
      .delete()
      .eq('user_id', userId)
      .eq('platform', platform);

    if (error) throw error;

    console.log(`[Social Disconnect] Deleted ${platform} for userId=${userId}`);
    res.json({ success: true, disconnected: true, platform });
  } catch (err) {
    console.error('[Social Disconnect] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. PUBLISH POST: Runs when user clicks "Post Now"
router.post('/publish', async (req, res) => {
  const { userId, platforms: platformsBody, platform: platformBody, caption, hashtags, imageUrl, mediaUrl, mediaType, whatsappRecipients } = req.body;
  const platforms = Array.isArray(platformsBody) && platformsBody.length > 0
    ? platformsBody
    : (platformBody ? [platformBody] : ['facebook']);
  const fullText = [caption, hashtags].filter(Boolean).join('\n\n');
  const results = {};

  try {
    const supabase = getSupabaseAdmin();
    const { data: accounts, error } = await supabase
      .from('social_accounts')
      .select('*')
      .eq('user_id', userId)
      .in('platform', platforms);

    if (error) throw error;

    if (!accounts || accounts.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No connected accounts found for selected platforms'
      });
    }

    for (const acc of accounts) {
      const pageAccessToken = decryptToken(acc.access_token);
      if (!pageAccessToken) {
        results[acc.platform] = {
          success: false,
          error: 'Failed to decrypt access token'
        };
        continue;
      }

      try {
        if (acc.platform === 'facebook') {
          const isVideo = mediaType === 'video' || /\.(mp4|mov|webm)($|\?)/i.test(mediaUrl || '');

          if (isVideo && mediaUrl) {
            const fbRes = await axios.post(`${GRAPH_API}/${acc.account_id}/videos`, {
              file_url: mediaUrl,
              description: fullText,
              access_token: pageAccessToken,
            });
            results.facebook = { success: true, id: fbRes.data.id };
          } else if (mediaUrl) {
            const fbRes = await axios.post(`${GRAPH_API}/${acc.account_id}/photos`, {
              url: mediaUrl,
              caption: fullText,
              access_token: pageAccessToken,
            });
            results.facebook = { success: true, id: fbRes.data.id };
          } else {
            const fbRes = await axios.post(`${GRAPH_API}/${acc.account_id}/feed`, {
              message: fullText,
              access_token: pageAccessToken,
            });
            results.facebook = { success: true, id: fbRes.data.id };
          }
        }

        if (acc.platform === 'instagram') {
          if (!mediaUrl) {
            results.instagram = {
              success: false,
              error: 'Instagram requires an image or video. Please attach media before posting to Instagram.'
            };
            continue;
          }

          const isVideo = mediaType === 'video' || /\.(mp4|mov|webm)($|\?)/i.test(mediaUrl || '');

          if (isVideo) {
            // Video/Reels flow
            const container = await axios.post(`${GRAPH_API}/${acc.account_id}/media`, {
              media_type: 'REELS',
              video_url: mediaUrl,
              caption: fullText,
              access_token: pageAccessToken
            });

            // Poll for container to finish processing
            const containerId = container.data.id;
            let statusCode = 'IN_PROGRESS';
            let attempts = 0;
            while (statusCode !== 'FINISHED' && attempts < 30) {
              await new Promise(resolve => setTimeout(resolve, 2000));
              const statusRes = await axios.get(`${GRAPH_API}/${containerId}`, {
                params: { fields: 'status_code', access_token: pageAccessToken }
              });
              statusCode = statusRes.data.status_code || 'FINISHED';
              attempts++;
            }

            if (statusCode !== 'FINISHED') {
              throw new Error('Instagram video processing timed out');
            }

            const published = await axios.post(`${GRAPH_API}/${acc.account_id}/media_publish`, {
              creation_id: containerId,
              access_token: pageAccessToken
            });
            results.instagram = { success: true, id: published.data.id };
          } else {
            // Image flow
            const container = await axios.post(`${GRAPH_API}/${acc.account_id}/media`, {
              image_url: mediaUrl,
              caption: fullText,
              access_token: pageAccessToken
            });

            const published = await axios.post(`${GRAPH_API}/${acc.account_id}/media_publish`, {
              creation_id: container.data.id,
              access_token: pageAccessToken
            });
            results.instagram = { success: true, id: published.data.id };
          }
        }

        if (acc.platform === 'whatsapp') {
          const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
          if (!phoneNumberId) {
            results.whatsapp = {
              success: false,
              error: 'WhatsApp Business API is not configured. Please set up WhatsApp Business API first.'
            };
            continue;
          }

          const recipients = (whatsappRecipients || '').split(',').map(r => r.trim()).filter(Boolean);
          if (recipients.length === 0) {
            results.whatsapp = {
              success: false,
              error: 'No WhatsApp recipients specified. Enter phone numbers in the recipients field.'
            };
            continue;
          }

          const waResults = [];
          for (const recipient of recipients) {
            try {
              const waRes = await axios.post(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
                messaging_product: 'whatsapp',
                to: recipient,
                type: 'text',
                text: { body: fullText }
              }, {
                headers: { Authorization: `Bearer ${pageAccessToken}` }
              });
              waResults.push({ recipient, success: true, id: waRes.data.messages?.[0]?.id });
            } catch (waErr) {
              waResults.push({ recipient, success: false, error: waErr.response?.data?.error?.message || waErr.message });
            }
          }

          const allWaSuccess = waResults.every(r => r.success);
          results.whatsapp = {
            success: allWaSuccess,
            id: waResults.filter(r => r.success).map(r => r.id).join(','),
            details: waResults,
            error: allWaSuccess ? undefined : waResults.filter(r => !r.success).map(r => r.error).join('; ')
          };
        }
      } catch (platformErr) {
        const metaError = platformErr.response?.data?.error?.message || platformErr.message;
        results[acc.platform] = {
          success: false,
          error: metaError
        };
        console.error(`${acc.platform} publish error:`, metaError);
      }
    }

    const allSuccess = Object.values(results).every(r => r.success);
    const anySuccess = Object.values(results).some(r => r.success);

    res.json({
      success: allSuccess,
      partial: !allSuccess && anySuccess,
      results
    });
  } catch (err) {
    console.error('Publish Error:', err.response?.data?.error?.message || err.message);
    res.status(500).json({
      success: false,
      error: err.response?.data?.error?.message || 'Failed to publish post'
    });
  }
});

// 6. UPLOAD: Media upload to Supabase Storage
router.post('/upload', upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'media', maxCount: 1 },
]), async (req, res) => {
  try {
    const { userId } = req.body;
    const file = req.files?.file?.[0] ?? req.files?.media?.[0];
    if (!file) return res.status(400).json({ success: false, error: 'No media provided' });
    if (!userId) return res.status(400).json({ success: false, error: 'Missing userId' });

    console.log(`[Social Upload] Received file: name=${file.originalname}, type=${file.mimetype}, size=${file.size}`);

    const supabase = getSupabaseAdmin();

    const { error: bucketError } = await supabase.storage.createBucket('social-media', { public: true });
    if (bucketError && !bucketError.message.includes('already exists')) {
      console.error('[Social Upload] Bucket creation error:', bucketError.message);
    }

    const fileName = `social/${userId}/${Date.now()}_${file.originalname}`;
    const isVideo = /\.(mp4|mov|webm)($|\?)/i.test(file.originalname) || (file.mimetype || '').startsWith('video/');

    const { error: uploadError } = await supabase.storage
      .from('social-media')
      .upload(fileName, file.buffer, {
        contentType: file.mimetype,
        upsert: true,
      });

    if (uploadError) {
      console.error('[Social Upload] Supabase storage error:', uploadError);
      return res.status(500).json({ success: false, error: uploadError.message });
    }

    const { data: urlData } = supabase.storage
      .from('social-media')
      .getPublicUrl(fileName);

    if (!urlData?.publicUrl) {
      throw new Error('Failed to generate public URL');
    }

    res.json({ success: true, url: urlData.publicUrl, mediaType: isVideo ? 'video' : 'image' });
  } catch (err) {
    console.error('[Social Upload] Error:', err.message);
    res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

module.exports = router;