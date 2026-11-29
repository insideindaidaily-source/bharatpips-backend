CREATE TABLE IF NOT EXISTS payout_requests (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  account_id INTEGER,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'USD',
  payout_method VARCHAR(40) NOT NULL DEFAULT 'bank_transfer',
  payout_destination_enc TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'pending', -- pending | approved | rejected | paid
  admin_note TEXT,
  reviewed_by INTEGER,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payout_requests_user_id ON payout_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_payout_requests_status ON payout_requests(status);