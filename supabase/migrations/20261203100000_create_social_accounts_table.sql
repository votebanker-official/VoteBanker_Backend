-- Social accounts for Facebook Pages and Instagram Business publishing
-- Tokens are stored encrypted by the backend. Service role bypasses RLS.

create table if not exists public.social_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  platform text not null check (platform in ('facebook', 'instagram')),
  account_id text not null,
  account_name text not null default '',
  account_username text not null default '',
  access_token_enc text not null default '',
  updated_at timestamptz not null default now(),
  unique (user_id, platform)
);

alter table public.social_accounts enable row level security;

create policy "social_accounts_select_own"
  on public.social_accounts
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "social_accounts_upsert_own"
  on public.social_accounts
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "social_accounts_update_own"
  on public.social_accounts
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "social_accounts_delete_own"
  on public.social_accounts
  for delete to authenticated
  using ((select auth.uid()) = user_id);
