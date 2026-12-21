-- AI Quality Gate Managed Pro ($10/month + opt-in PAYG) D1 schema.
-- Privacy invariant: NEVER store source code or review findings in any table.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  stripe_customer_id TEXT UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  editor_scheme TEXT NOT NULL,
  client_state TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  token_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_subscription_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'inactive', -- inactive | active | past_due | canceled
  period_start TEXT,
  period_end TEXT,
  included_grant_micros INTEGER NOT NULL DEFAULT 10000000,
  included_used_micros INTEGER NOT NULL DEFAULT 0,
  payg_enabled INTEGER NOT NULL DEFAULT 0, -- 0 = safe $10 cap, 1 = opt-in PAYG
  payg_cap_micros INTEGER NOT NULL DEFAULT 25000000,
  payg_used_micros INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  model TEXT NOT NULL,
  thinking_level TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  upstream_cost_micros INTEGER NOT NULL DEFAULT 0,
  retail_cost_micros INTEGER NOT NULL DEFAULT 0,
  charged_included_micros INTEGER NOT NULL DEFAULT 0,
  charged_payg_micros INTEGER NOT NULL DEFAULT 0,
  stripe_meter_identifier TEXT
);

CREATE INDEX IF NOT EXISTS idx_usage_events_user_created ON usage_events(user_id, created_at);
