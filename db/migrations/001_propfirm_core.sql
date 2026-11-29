-- 001_propfirm_core.sql
ALTER TABLE trading_accounts
  ALTER COLUMN account_type TYPE VARCHAR(120),
  ALTER COLUMN status TYPE VARCHAR(40);

ALTER TABLE trading_accounts
  ADD COLUMN IF NOT EXISTS profit_target_percent NUMERIC(8, 2) DEFAULT 9,
  ADD COLUMN IF NOT EXISTS daily_drawdown_percent NUMERIC(8, 2) DEFAULT 3,
  ADD COLUMN IF NOT EXISTS max_drawdown_percent NUMERIC(8, 2) DEFAULT 6,
  ADD COLUMN IF NOT EXISTS breach_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_trading_accounts_user_id ON trading_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_trading_accounts_status ON trading_accounts(status);

CREATE TABLE IF NOT EXISTS kyc_verifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE,
  full_name VARCHAR(160) NOT NULL,
  phone_enc TEXT NOT NULL,
  address_enc TEXT NOT NULL,
  instagram_enc TEXT NOT NULL,
  email VARCHAR(180) NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  email_locked BOOLEAN NOT NULL DEFAULT FALSE,
  review_status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  review_note TEXT,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS otp_codes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  email VARCHAR(180) NOT NULL,
  code_hash VARCHAR(255) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_configs (
  config_key VARCHAR(80) PRIMARY KEY,
  config_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS asset_maintenance (
  symbol VARCHAR(30) PRIMARY KEY,
  label VARCHAR(60) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  maintenance_note TEXT,
  updated_by INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO asset_maintenance (symbol, label, is_active) VALUES
  ('BTCUSD', 'BTC', TRUE),
  ('XAUUSD', 'Gold', FALSE),
  ('XAGUSD', 'Silver', FALSE)
ON CONFLICT (symbol) DO NOTHING;

CREATE TABLE IF NOT EXISTS competitions (
  id SERIAL PRIMARY KEY,
  slug VARCHAR(120) UNIQUE,
  title VARCHAR(180) NOT NULL,
  mode VARCHAR(30) NOT NULL DEFAULT 'free', -- free | competition
  access_type VARCHAR(30) NOT NULL DEFAULT 'open', -- open | password
  password_hash VARCHAR(255),
  starting_balance NUMERIC(14, 2) NOT NULL DEFAULT 10000,
  mrp NUMERIC(12, 2) NOT NULL DEFAULT 0,
  price NUMERIC(12, 2) NOT NULL DEFAULT 0,
  win_prize TEXT,
  max_participants INTEGER NOT NULL DEFAULT 0,
  joined_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL DEFAULT 'draft', -- draft | live | entries_closed | ended
  accepting_new BOOLEAN NOT NULL DEFAULT TRUE,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);