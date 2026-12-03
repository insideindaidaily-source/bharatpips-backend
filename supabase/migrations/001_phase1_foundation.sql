create extension if not exists pgcrypto;

create table profiles (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique not null,
  display_name text not null,
  email text unique not null,
  whatsapp_number text,
  role text not null default 'user' check (role in ('user','admin','super_admin')),
  kyc_status text not null default 'none' check (kyc_status in ('none','pending','verified','rejected')),
  language text not null default 'en' check (language in ('en','hi')),
  risk_disclosure_accepted_at timestamptz,
  is_banned boolean not null default false,
  created_at timestamptz not null default now()
);

create table otp_codes (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  code_hash text not null,
  purpose text not null default 'login' check (purpose in ('login','admin_login')),
  attempts int not null default 0,
  max_attempts int not null default 5,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index on otp_codes (email, created_at desc);

create table admin_2fa (
  profile_id uuid primary key references profiles(id) on delete cascade,
  totp_secret_encrypted text not null,
  enrolled_at timestamptz,
  created_at timestamptz not null default now()
);

create table device_fingerprints (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id) on delete cascade,
  fingerprint_hash text not null,
  ip inet,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index on device_fingerprints (fingerprint_hash);
create index on device_fingerprints (profile_id);

create table wallets (
  profile_id uuid primary key references profiles(id) on delete cascade,
  currency text not null default 'BPC',
  cached_balance bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table ledger_entries (
  id uuid primary key default gen_random_uuid(),
  wallet_profile_id uuid not null references wallets(profile_id),
  type text not null check (type in (
    'topup_credit','purchase_debit','refund_credit','prize_credit',
    'admin_cash_in','admin_cash_out','admin_adjustment','reversal'
  )),
  amount bigint not null check (amount > 0),
  direction text not null check (direction in ('credit','debit')),
  ref_type text,
  ref_id uuid,
  idempotency_key text not null unique,
  balance_after bigint not null,
  created_by uuid references profiles(id),
  note text,
  created_at timestamptz not null default now()
);
create index on ledger_entries (wallet_profile_id, created_at desc);

create or replace function block_ledger_mutation() returns trigger as $$
begin
  raise exception 'ledger_entries is append-only; use a reversal entry instead';
end;
$$ language plpgsql;

create trigger ledger_no_update before update on ledger_entries
  for each row execute function block_ledger_mutation();
create trigger ledger_no_delete before delete on ledger_entries
  for each row execute function block_ledger_mutation();

create table coupons (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  type text not null check (type in ('percent','flat')),
  value bigint not null check (value > 0),
  expires_at timestamptz,
  usage_limit int,
  per_user_limit int,
  used_count int not null default 0,
  active boolean not null default true,
  applies_to_competition_ids uuid[] default '{}',
  created_at timestamptz not null default now()
);

create table topup_requests (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id),
  claimed_amount bigint not null check (claimed_amount > 0),
  approved_amount bigint,
  utr text not null,
  screenshot_path text,
  coupon_id uuid references coupons(id),
  status text not null default 'pending' check (status in ('pending','approved','rejected','expired')),
  reject_reason text,
  duplicate_flag boolean not null default false,
  reviewed_by uuid references profiles(id),
  reviewed_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on topup_requests (status, created_at desc);
create index on topup_requests (utr);

create table utr_registry (
  utr text primary key,
  first_request_id uuid not null references topup_requests(id)
);

create table coupon_redemptions (
  id uuid primary key default gen_random_uuid(),
  coupon_id uuid not null references coupons(id),
  profile_id uuid not null references profiles(id),
  competition_id uuid,
  topup_request_id uuid references topup_requests(id),
  created_at timestamptz not null default now(),
  unique (coupon_id, profile_id, competition_id)
);

create table competition_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  config jsonb not null,
  created_at timestamptz not null default now()
);

create table competitions (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  banner_url text,
  entry_type text not null check (entry_type in ('free','paid')),
  entry_price bigint not null default 0,
  status text not null default 'draft' check (status in (
    'draft','upcoming','live','ended','results_declared','cancelled'
  )),
  start_at timestamptz not null,
  end_at timestamptz not null,
  registration_deadline timestamptz not null,
  max_participants int,
  waitlist_enabled boolean not null default false,
  min_participants int not null default 0,
  max_entries_per_user int not null default 1,
  freeze_minutes int not null default 0,
  prize_mode text not null check (prize_mode in ('fixed','pool_percent')),
  is_published boolean not null default false,
  template_id uuid references competition_templates(id),
  created_at timestamptz not null default now()
);
create index on competitions (status, is_published);

create table competition_rules (
  competition_id uuid primary key references competitions(id) on delete cascade,
  daily_dd_pct numeric(5,2) not null,
  max_dd_pct numeric(5,2) not null,
  profit_target_pct numeric(5,2) not null,
  duration_days int not null,
  allowed_symbols text[] not null,
  allowed_leverages int[] not null default '{1}',
  min_trading_days int not null default 0,
  starting_balance bigint not null
);

create table competition_prizes (
  id uuid primary key default gen_random_uuid(),
  competition_id uuid not null references competitions(id) on delete cascade,
  rank_from int not null,
  rank_to int not null,
  fixed_amount bigint,
  pool_percent numeric(5,2),
  prize_description text
);
create index on competition_prizes (competition_id);

create table competition_entries (
  id uuid primary key default gen_random_uuid(),
  competition_id uuid not null references competitions(id),
  profile_id uuid not null references profiles(id),
  account_id uuid,
  purchase_ledger_id uuid references ledger_entries(id),
  status text not null default 'active' check (status in (
    'waitlisted','active','passed','breached','funded','disqualified'
  )),
  joined_at timestamptz not null default now()
);
create index on competition_entries (competition_id, status);
create index on competition_entries (profile_id);

create table trading_accounts (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references competition_entries(id),
  profile_id uuid not null references profiles(id),
  competition_id uuid not null references competitions(id),
  balance bigint not null,
  equity bigint not null,
  high_water_mark bigint not null,
  daily_start_equity bigint not null,
  state text not null default 'active' check (state in ('active','passed','breached','funded')),
  breached_at timestamptz,
  breach_reason text,
  created_at timestamptz not null default now()
);
create index on trading_accounts (competition_id);
create index on trading_accounts (profile_id);

create table trades (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references trading_accounts(id),
  symbol text not null,
  side text not null check (side in ('buy','sell')),
  qty numeric not null check (qty > 0),
  leverage int not null default 1,
  entry_price numeric not null,
  sl numeric,
  tp numeric,
  open_at timestamptz not null default now(),
  close_at timestamptz,
  close_price numeric,
  pnl bigint,
  status text not null default 'open' check (status in ('open','closed'))
);
create index on trades (account_id, status);

create table candles (
  symbol text not null,
  timeframe text not null,
  ts timestamptz not null,
  o numeric not null, h numeric not null, l numeric not null, c numeric not null, v numeric not null default 0,
  primary key (symbol, timeframe, ts)
);

create table leaderboard_snapshots (
  id uuid primary key default gen_random_uuid(),
  competition_id uuid not null references competitions(id),
  account_id uuid not null references trading_accounts(id),
  rank int not null,
  pnl_pct numeric not null,
  metric text not null default 'pnl_pct',
  snapshot_at timestamptz not null default now()
);
create index on leaderboard_snapshots (competition_id, rank);

create table prize_fulfillments (
  id uuid primary key default gen_random_uuid(),
  competition_id uuid not null references competitions(id),
  entry_id uuid not null references competition_entries(id),
  winner_profile_id uuid not null references profiles(id),
  whatsapp_number text not null,
  prize_detail text not null,
  status text not null default 'pending' check (status in ('pending','sent')),
  sent_at timestamptz,
  notes text,
  proof_note text,
  updated_by uuid references profiles(id),
  created_at timestamptz not null default now()
);

create table tickets (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id),
  entry_id uuid references competition_entries(id),
  competition_id uuid references competitions(id),
  type text not null check (type in ('breach_dispute','rank_dispute','topup','other')),
  status text not null default 'open' check (status in ('open','in_progress','resolved','closed')),
  created_at timestamptz not null default now()
);

create table ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references tickets(id) on delete cascade,
  sender_profile_id uuid not null references profiles(id),
  body text not null,
  created_at timestamptz not null default now()
);

create table notifications (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id),
  channel text not null check (channel in ('in_app','email','sms','push')),
  type text not null,
  payload jsonb not null default '{}',
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index on notifications (profile_id, read_at);

create table admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references profiles(id),
  action text not null,
  entity_type text not null,
  entity_id uuid,
  before_json jsonb,
  after_json jsonb,
  reason text,
  ip inet,
  created_at timestamptz not null default now()
);

create trigger audit_log_no_update before update on admin_audit_log
  for each row execute function block_ledger_mutation();
create trigger audit_log_no_delete before delete on admin_audit_log
  for each row execute function block_ledger_mutation();

create table fraud_flags (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id),
  type text not null check (type in ('multi_account','copy_trading','impossible_streak','other')),
  details jsonb not null default '{}',
  status text not null default 'open' check (status in ('open','reviewed','dismissed')),
  reviewed_by uuid references profiles(id),
  created_at timestamptz not null default now()
);

-- Enable RLS across tables
alter table profiles enable row level security;
alter table otp_codes enable row level security;
alter table admin_2fa enable row level security;
alter table device_fingerprints enable row level security;
alter table wallets enable row level security;
alter table ledger_entries enable row level security;
alter table topup_requests enable row level security;
alter table utr_registry enable row level security;
alter table coupons enable row level security;
alter table coupon_redemptions enable row level security;
alter table competition_templates enable row level security;
alter table competitions enable row level security;
alter table competition_rules enable row level security;
alter table competition_prizes enable row level security;
alter table competition_entries enable row level security;
alter table trading_accounts enable row level security;
alter table trades enable row level security;
alter table candles enable row level security;
alter table leaderboard_snapshots enable row level security;
alter table prize_fulfillments enable row level security;
alter table tickets enable row level security;
alter table ticket_messages enable row level security;
alter table notifications enable row level security;
alter table admin_audit_log enable row level security;
alter table fraud_flags enable row level security;

-- Owner-scoped policies for user tables (service_role bypasses RLS by default in Supabase)
create policy profiles_owner_select on profiles for select using (auth.uid() = auth_user_id);
create policy profiles_owner_update on profiles for update using (auth.uid() = auth_user_id);

create policy wallets_owner_select on wallets for select
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));

create policy ledger_owner_select on ledger_entries for select
  using (exists (select 1 from profiles p where p.id = wallet_profile_id and p.auth_user_id = auth.uid()));

create policy topups_owner_select on topup_requests for select
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));
create policy topups_owner_insert on topup_requests for insert
  with check (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));

create policy entries_owner_select on competition_entries for select
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));

create policy accounts_owner_select on trading_accounts for select
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));

create policy trades_owner_select on trades for select
  using (exists (select 1 from trading_accounts ta join profiles p on p.id = ta.profile_id where ta.id = account_id and p.auth_user_id = auth.uid()));

create policy tickets_owner_all on tickets for all
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()))
  with check (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));

create policy notifications_owner_select on notifications for select
  using (exists (select 1 from profiles p where p.id = profile_id and p.auth_user_id = auth.uid()));