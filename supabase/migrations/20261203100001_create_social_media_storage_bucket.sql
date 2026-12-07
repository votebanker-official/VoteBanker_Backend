-- Public storage bucket for social media image uploads
-- Images must be publicly accessible for Meta Graph API to download them

insert into storage.buckets (id, name, public)
values ('social-media', 'social-media', true)
on conflict (id) do nothing;

-- Allow authenticated users to upload to their own folder
create policy "Users upload own social media images"
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'social-media'
  and name LIKE 'social/' || auth.uid()::text || '/%'
);

-- Allow public read access to all social media images
create policy "Public read social media images"
on storage.objects for select
to anon, authenticated
using (bucket_id = 'social-media');

-- Allow users to update their own images
create policy "Users update own social media images"
on storage.objects for update
to authenticated
using (
  bucket_id = 'social-media'
  and name LIKE 'social/' || auth.uid()::text || '/%'
);

-- Allow users to delete their own images
create policy "Users delete own social media images"
on storage.objects for delete
to authenticated
using (
  bucket_id = 'social-media'
  and name LIKE 'social/' || auth.uid()::text || '/%'
);
