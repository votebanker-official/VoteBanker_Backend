create table if not exists public.voter_support_bookings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  user_name text not null,
  service_name text not null default 'Voter Support Assistant',
  service_price_inr integer not null default 15000,
  booking_status text not null default 'pending_review',
  idempotency_key uuid not null,
  created_at timestamptz not null default now(),
  constraint voter_support_bookings_name_len
    check (char_length(btrim(user_name)) between 1 and 160),
  constraint voter_support_bookings_service
    check (service_name = 'Voter Support Assistant'),
  constraint voter_support_bookings_price
    check (service_price_inr = 15000),
  constraint voter_support_bookings_status
    check (booking_status in ('pending_review')),
  constraint voter_support_bookings_idempotency
    unique (user_id, idempotency_key)
);

create index if not exists voter_support_bookings_user_created_idx
  on public.voter_support_bookings (user_id, created_at desc);

alter table public.voter_support_bookings enable row level security;
revoke all on public.voter_support_bookings from anon, authenticated;
grant all on public.voter_support_bookings to service_role;

notify pgrst, 'reload schema';
