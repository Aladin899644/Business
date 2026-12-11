PRAGMA foreign_keys = ON;

-- Prices are intentionally disabled until the owner sets the real subscription prices.
CREATE TABLE IF NOT EXISTS subscription_plans (
  id TEXT PRIMARY KEY,
  title_bn TEXT NOT NULL,
  title_en TEXT NOT NULL,
  duration_days INTEGER NOT NULL CHECK(duration_days > 0),
  price_paisa INTEGER NOT NULL DEFAULT 0 CHECK(price_paisa >= 0),
  currency TEXT NOT NULL DEFAULT 'BDT',
  active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO subscription_plans
(id,title_bn,title_en,duration_days,price_paisa,currency,active,updated_at)
VALUES
('monthly','মাসিক Premium','Monthly Premium',30,0,'BDT',0,unixepoch()*1000),
('half_year','৬ মাস Premium','6 Months Premium',180,0,'BDT',0,unixepoch()*1000),
('yearly','বার্ষিক Premium','Yearly Premium',365,0,'BDT',0,unixepoch()*1000);

CREATE TABLE IF NOT EXISTS subscription_payment_orders (
  id TEXT PRIMARY KEY,
  user_uid TEXT NOT NULL,
  user_email TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  amount_paisa INTEGER NOT NULL CHECK(amount_paisa > 0),
  currency TEXT NOT NULL DEFAULT 'BDT',
  method TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('manual','automatic')),
  status TEXT NOT NULL CHECK(status IN ('pending_manual','gateway_pending','paid','rejected','failed','cancelled')),
  payer_account TEXT,
  customer_trx_id TEXT,
  provider_tran_id TEXT,
  provider_val_id TEXT,
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER,
  FOREIGN KEY(plan_id) REFERENCES subscription_plans(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_payment_manual_trx
ON subscription_payment_orders(method,customer_trx_id)
WHERE customer_trx_id IS NOT NULL AND customer_trx_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_payment_provider_tran
ON subscription_payment_orders(provider_tran_id)
WHERE provider_tran_id IS NOT NULL AND provider_tran_id <> '';
CREATE INDEX IF NOT EXISTS idx_sub_payment_user
ON subscription_payment_orders(user_uid,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sub_payment_status
ON subscription_payment_orders(status,created_at DESC);

CREATE TABLE IF NOT EXISTS user_subscriptions (
  user_uid TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','expired','cancelled')),
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(plan_id) REFERENCES subscription_plans(id),
  FOREIGN KEY(order_id) REFERENCES subscription_payment_orders(id)
);
CREATE INDEX IF NOT EXISTS idx_user_subscriptions_end
ON user_subscriptions(status,end_at);
