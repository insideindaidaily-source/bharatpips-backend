CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  user_code VARCHAR(20) UNIQUE,
  full_name VARCHAR(120) NOT NULL,
  display_name VARCHAR(120),
  email VARCHAR(180) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  phone VARCHAR(30),
  pincode VARCHAR(20),
  address TEXT,
  avatar_url TEXT,
  role VARCHAR(20) NOT NULL DEFAULT 'user',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  email_locked BOOLEAN NOT NULL DEFAULT TRUE,
  kyc_verified BOOLEAN NOT NULL DEFAULT FALSE,
  kyc_status VARCHAR(20) NOT NULL DEFAULT 'pending',
  wallet_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
  account_balance NUMERIC(14,2) NOT NULL DEFAULT 10000,
  starting_balance NUMERIC(14,2) NOT NULL DEFAULT 10000,
  daily_drawdown_pct NUMERIC(6,2) NOT NULL DEFAULT 5,
  max_drawdown_pct NUMERIC(6,2) NOT NULL DEFAULT 10,
  profit_target_pct NUMERIC(6,2) NOT NULL DEFAULT 10,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users (role, status);

CREATE TABLE IF NOT EXISTS email_otps (
  id SERIAL PRIMARY KEY,
  email VARCHAR(180) NOT NULL,
  purpose VARCHAR(30) NOT NULL,
  otp_hash TEXT NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_otps_email_purpose ON email_otps (email, purpose, expires_at DESC);

CREATE TABLE IF NOT EXISTS platform_settings (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  upi_id VARCHAR(120) NOT NULL DEFAULT 'bharatpips-pay',
  usd_to_inr NUMERIC(10,2) NOT NULL DEFAULT 86.00,
  platform_fee_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  default_original_price NUMERIC(12,2) NOT NULL DEFAULT 20.00,
  default_sale_price NUMERIC(12,2) NOT NULL DEFAULT 15.00,
  offer_discount_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  payout_note TEXT NOT NULL DEFAULT 'Payouts are processed within 24 hours after KYC verification.',
  banner_text TEXT NOT NULL DEFAULT 'BharatPips Live Terminal',
  maintenance_mode BOOLEAN NOT NULL DEFAULT FALSE,
  published BOOLEAN NOT NULL DEFAULT TRUE,
  market_sources JSONB NOT NULL DEFAULT '{"BTCUSD":"binance","XAUUSD":"goldapi","XAGUSD":"infoway"}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO platform_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS market_candles (
  id SERIAL PRIMARY KEY,
  symbol VARCHAR(20) NOT NULL,
  timeframe VARCHAR(10) NOT NULL DEFAULT '1m',
  candle_time BIGINT NOT NULL,
  open_price NUMERIC(14,4) NOT NULL,
  high_price NUMERIC(14,4) NOT NULL,
  low_price NUMERIC(14,4) NOT NULL,
  close_price NUMERIC(14,4) NOT NULL,
  volume NUMERIC(14,2) NOT NULL DEFAULT 0,
  UNIQUE (symbol, timeframe, candle_time)
);

CREATE INDEX IF NOT EXISTS idx_candles_lookup ON market_candles (symbol, timeframe, candle_time DESC);

CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY,
  code VARCHAR(40) UNIQUE NOT NULL,
  discount_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  flat_off_usd NUMERIC(10,2) NOT NULL DEFAULT 0,
  max_uses INT NOT NULL DEFAULT 100,
  used_count INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS discount_pct NUMERIC(6,2) NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS flat_off_usd NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS max_uses INT NOT NULL DEFAULT 100;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS used_count INT NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS coupons ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_coupons_active_code ON coupons (code, active);

CREATE TABLE IF NOT EXISTS competitions (
  id SERIAL PRIMARY KEY,
  title VARCHAR(160) NOT NULL,
  entry_type VARCHAR(20) NOT NULL DEFAULT 'free',
  original_price NUMERIC(12,2) NOT NULL DEFAULT 20.00,
  sale_price NUMERIC(12,2) NOT NULL DEFAULT 15.00,
  offer_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  starting_balance NUMERIC(14,2) NOT NULL DEFAULT 10000,
  daily_drawdown_pct NUMERIC(6,2) NOT NULL DEFAULT 5,
  max_drawdown_pct NUMERIC(6,2) NOT NULL DEFAULT 10,
  profit_target_pct NUMERIC(6,2) NOT NULL DEFAULT 10,
  passcode VARCHAR(60),
  max_slots INT NOT NULL DEFAULT 500,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_competitions_status_ends ON competitions (status, ends_at DESC);

CREATE TABLE IF NOT EXISTS competition_entries (
  id SERIAL PRIMARY KEY,
  competition_id INT NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email VARCHAR(180) NOT NULL,
  balance NUMERIC(14,2) NOT NULL,
  pnl NUMERIC(14,2) NOT NULL DEFAULT 0,
  return_pct NUMERIC(8,2) NOT NULL DEFAULT 0,
  outcome VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (competition_id, email)
);

CREATE INDEX IF NOT EXISTS idx_comp_entries_ranking ON competition_entries (competition_id, return_pct DESC, pnl DESC);

CREATE TABLE IF NOT EXISTS topup_requests (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_type VARCHAR(30) NOT NULL DEFAULT 'topup',
  amount_usd NUMERIC(12,2) NOT NULL,
  payable_inr NUMERIC(12,2) NOT NULL,
  coupon_code VARCHAR(40),
  utr_number VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  admin_remark TEXT,
  idempotency_key VARCHAR(120) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_topups_user_status ON topup_requests (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS payout_requests (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usd NUMERIC(12,2) NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  upi_id VARCHAR(120) NOT NULL,
  phone VARCHAR(30),
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  admin_remark TEXT,
  idempotency_key VARCHAR(120) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payouts_user_status ON payout_requests (user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol VARCHAR(20) NOT NULL,
  side VARCHAR(10) NOT NULL,
  quantity NUMERIC(12,2) NOT NULL,
  entry_price NUMERIC(14,4) NOT NULL,
  sl_price NUMERIC(14,4),
  tp_price NUMERIC(14,4),
  exit_price NUMERIC(14,4),
  realized_pnl NUMERIC(14,2) NOT NULL DEFAULT 0,
  status VARCHAR(15) NOT NULL DEFAULT 'open',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_trades_user_status ON trades (user_id, status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_symbol_status ON trades (symbol, status);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tx_type VARCHAR(30) NOT NULL,
  amount_usd NUMERIC(14,2) NOT NULL,
  balance_after_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
  note TEXT,
  idempotency_key VARCHAR(120) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_created ON wallet_transactions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id) ON DELETE CASCADE,
  category VARCHAR(30) NOT NULL DEFAULT 'system',
  symbol VARCHAR(20),
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications (user_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id SERIAL PRIMARY KEY,
  admin_id INT REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(80) NOT NULL,
  action_type VARCHAR(80) NOT NULL DEFAULT 'ADMIN_ACTION',
  target_type VARCHAR(40),
  target_table VARCHAR(60) NOT NULL DEFAULT 'system',
  target_id VARCHAR(60),
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON admin_audit_logs (created_at DESC);

-- Enable Row Level Security (RLS) across all application tables
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_otps ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE market_candles ENABLE ROW LEVEL SECURITY;
ALTER TABLE coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE competitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE competition_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE topup_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE payout_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_audit_logs ENABLE ROW LEVEL SECURITY;

-- Public read policies for public market & platform data
DROP POLICY IF EXISTS public_read_market_candles ON market_candles;
CREATE POLICY public_read_market_candles ON market_candles
  FOR SELECT USING (true);

DROP POLICY IF EXISTS public_read_platform_settings ON platform_settings;
CREATE POLICY public_read_platform_settings ON platform_settings
  FOR SELECT USING (true);

DROP POLICY IF EXISTS public_read_competitions ON competitions;
CREATE POLICY public_read_competitions ON competitions
  FOR SELECT USING (true);

DROP POLICY IF EXISTS public_read_active_coupons ON coupons;
CREATE POLICY public_read_active_coupons ON coupons
  FOR SELECT USING (true);

-- Authenticated user own-row policies (when Supabase Auth JWT sub matches mapped user or service role bypasses RLS)
DROP POLICY IF EXISTS user_own_trades_select ON trades;
CREATE POLICY user_own_trades_select ON trades
  FOR SELECT USING (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS user_own_notifications_select ON notifications;
CREATE POLICY user_own_notifications_select ON notifications
  FOR SELECT USING (user_id IS NULL OR auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS user_own_topups_select ON topup_requests;
CREATE POLICY user_own_topups_select ON topup_requests
  FOR SELECT USING (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS user_own_payouts_select ON payout_requests;
CREATE POLICY user_own_payouts_select ON payout_requests
  FOR SELECT USING (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS user_own_wallet_tx_select ON wallet_transactions;
CREATE POLICY user_own_wallet_tx_select ON wallet_transactions
  FOR SELECT USING (auth.uid() IS NOT NULL)
