package database

const schemaSQLite = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  onboarding_path TEXT,
  onboarding_step TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  session_hash TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_account ON email_tokens(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_tokens_one_purpose ON email_tokens(account_id, purpose);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  -- device_token_hash is the SHA-256 lookup value. device_token_sealed is the full token,
  -- encrypted with the at-rest key, so staff can show it again after a
  -- password step-up. device_token_hint is a short non-secret suffix for support.
  device_token_hash TEXT NOT NULL UNIQUE,
  device_token_sealed TEXT,
  device_token_hint TEXT,
  state TEXT NOT NULL DEFAULT 'unbound',
  auth_token_hash TEXT,
  auth_token_sealed TEXT,
  previous_auth_token_hash TEXT,
  previous_auth_token_valid_until INTEGER,
  last_public_ip TEXT,
  last_public_ip_at INTEGER,
  kind TEXT NOT NULL DEFAULT 'official',
  account_id TEXT,
  name TEXT,
  subdomain TEXT UNIQUE,
  tunnel_id TEXT,
  tunnel_token TEXT,
  local_port INTEGER NOT NULL DEFAULT 8090,
  last_seen_at INTEGER,
  order_ref TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(account_id) REFERENCES accounts(id)
);
CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);
CREATE INDEX IF NOT EXISTS idx_devices_auth_token ON devices(auth_token_hash);
-- lunas is the account-owned entry for one Luna, distinct from its device token
-- row and from each cloud identity. device_id points at the device currently (or
-- most recently) linked to the entry. The entry survives unlinking, so past Lunas
-- keep their setup progress and their identities stay grouped under it.
CREATE TABLE IF NOT EXISTS lunas (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  subdomain TEXT UNIQUE,
  onboarding_path TEXT NOT NULL DEFAULT '',
  onboarding_step TEXT NOT NULL DEFAULT '',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  has_card INTEGER NOT NULL DEFAULT 0,
  billing_status TEXT NOT NULL DEFAULT 'none',
  backup_quota_bytes INTEGER,
  backup_purge_after INTEGER,
  purge_mail_day INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lunas_account ON lunas(account_id);
CREATE TABLE IF NOT EXISTS device_pairings (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  -- reopen marks a window opened for a Luna that is still on the account. It
  -- keeps the link, name, address, tunnel, and port when the window closes.
  reopen INTEGER NOT NULL DEFAULT 0,
  entry_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_pairings_account ON device_pairings(account_id);
CREATE TABLE IF NOT EXISTS domain_reservations (
  hostname TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  stepped_up_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS register_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  start INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS guess_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  start INTEGER NOT NULL,
  last INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oss_payments (
  account_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  checkout_session_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, entry_id)
);
CREATE TABLE IF NOT EXISTS admin_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY(admin_id) REFERENCES admin_accounts(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS service_providers (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  name TEXT NOT NULL,
  credentials_json TEXT NOT NULL DEFAULT '{}',
  settings_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(service, name)
);
CREATE TABLE IF NOT EXISTS device_backup_buckets (
  -- No FK to devices: the row must survive device purge so retained
  -- Stored packs and records stay reachable in the same B2 bucket (deleting it
  -- would orphan the paid bucket and let EnsureDeviceBucket provision a new one).
  device_id TEXT PRIMARY KEY,
  bucket_name TEXT NOT NULL UNIQUE,
  bucket_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  key_id TEXT NOT NULL,
  application_key_sealed TEXT NOT NULL,
  provisioned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_storage_samples (
  entry_id TEXT NOT NULL,
  period_ym TEXT NOT NULL,
  sampled_at INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  PRIMARY KEY (entry_id, sampled_at)
);
CREATE INDEX IF NOT EXISTS idx_billing_storage_period ON billing_storage_samples (entry_id, period_ym);
CREATE TABLE IF NOT EXISTS billing_period_egress (
  entry_id TEXT NOT NULL,
  period_ym TEXT NOT NULL,
  egress_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, period_ym)
);
CREATE TABLE IF NOT EXISTS storage_packs (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT 'local',
  PRIMARY KEY(account_id, luna_id, id)
);
CREATE TABLE IF NOT EXISTS storage_pending_deletes (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  path TEXT NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  delete_after INTEGER NOT NULL,
  PRIMARY KEY(account_id, luna_id, path)
);
CREATE TABLE IF NOT EXISTS storage_records (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT 'local',
  PRIMARY KEY(account_id, luna_id, kind, name)
);
CREATE TABLE IF NOT EXISTS storage_record_versions (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id, luna_id)
);
-- purge_after: unix time when this Luna's storage is due to be purged; no code sets a date here (unlinking keeps backups, and the entry's own backup_purge_after governs deletion), 0 = never.
CREATE TABLE IF NOT EXISTS luna_ids (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entry_id TEXT,
  signing_public TEXT NOT NULL DEFAULT '',
  -- name: the Luna's display name, kept after its device is unlinked.
  name TEXT NOT NULL DEFAULT '',
  purge_after INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  unlinked_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id, luna_id)
);
-- Share backup links: one live link per Luna. The token is never stored, only its SHA-256 (hex).
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER NOT NULL DEFAULT 0,
  last_opened_at INTEGER NOT NULL DEFAULT 0,
  egress_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_share_links_account ON share_links (account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_links_one_live ON share_links (account_id, luna_id) WHERE revoked_at = 0;
CREATE TABLE IF NOT EXISTS private_challenges (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  link_id TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS private_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  link_id TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL
);
`

const schemaPostgres = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  onboarding_path TEXT,
  onboarding_step TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  session_hash TEXT NOT NULL DEFAULT '',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_account ON email_tokens(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_tokens_one_purpose ON email_tokens(account_id, purpose);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  -- device_token_hash is the SHA-256 lookup value. device_token_sealed is the full token,
  -- encrypted with the at-rest key, so staff can show it again after a
  -- password step-up. device_token_hint is a short non-secret suffix for support.
  device_token_hash TEXT NOT NULL UNIQUE,
  device_token_sealed TEXT,
  device_token_hint TEXT,
  state TEXT NOT NULL DEFAULT 'unbound',
  auth_token_hash TEXT,
  auth_token_sealed TEXT,
  previous_auth_token_hash TEXT,
  previous_auth_token_valid_until BIGINT,
  last_public_ip TEXT,
  last_public_ip_at BIGINT,
  kind TEXT NOT NULL DEFAULT 'official',
  account_id TEXT REFERENCES accounts(id),
  name TEXT,
  subdomain TEXT UNIQUE,
  tunnel_id TEXT,
  tunnel_token TEXT,
  local_port INTEGER NOT NULL DEFAULT 8090,
  last_seen_at BIGINT,
  order_ref TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);
CREATE INDEX IF NOT EXISTS idx_devices_auth_token ON devices(auth_token_hash);
-- lunas is the account-owned entry for one Luna, distinct from its device token
-- row and from each cloud identity. device_id points at the device currently (or
-- most recently) linked to the entry. The entry survives unlinking, so past Lunas
-- keep their setup progress and their identities stay grouped under it.
CREATE TABLE IF NOT EXISTS lunas (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id TEXT UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  subdomain TEXT UNIQUE,
  onboarding_path TEXT NOT NULL DEFAULT '',
  onboarding_step TEXT NOT NULL DEFAULT '',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  has_card INTEGER NOT NULL DEFAULT 0,
  billing_status TEXT NOT NULL DEFAULT 'none',
  backup_quota_bytes BIGINT,
  backup_purge_after BIGINT,
  purge_mail_day INTEGER,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lunas_account ON lunas(account_id);
CREATE TABLE IF NOT EXISTS device_pairings (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  -- reopen marks a window opened for a Luna that is still on the account. It
  -- keeps the link, name, address, tunnel, and port when the window closes.
  reopen INTEGER NOT NULL DEFAULT 0,
  entry_id TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_pairings_account ON device_pairings(account_id);
CREATE TABLE IF NOT EXISTS domain_reservations (
  hostname TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  stepped_up_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS register_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  start BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS guess_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  start BIGINT NOT NULL,
  last BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS oss_payments (
  account_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  checkout_session_id TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, entry_id)
);
CREATE TABLE IF NOT EXISTS admin_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS service_providers (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  name TEXT NOT NULL,
  credentials_json TEXT NOT NULL DEFAULT '{}',
  settings_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE(service, name)
);
CREATE TABLE IF NOT EXISTS device_backup_buckets (
  -- No FK to devices: the row must survive device purge so retained
  -- Stored packs and records stay reachable in the same B2 bucket (deleting it
  -- would orphan the paid bucket and let EnsureDeviceBucket provision a new one).
  device_id TEXT PRIMARY KEY,
  bucket_name TEXT NOT NULL UNIQUE,
  bucket_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  key_id TEXT NOT NULL,
  application_key_sealed TEXT NOT NULL,
  provisioned_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS billing_storage_samples (
  entry_id TEXT NOT NULL,
  period_ym TEXT NOT NULL,
  sampled_at BIGINT NOT NULL,
  stored_bytes BIGINT NOT NULL,
  PRIMARY KEY (entry_id, sampled_at)
);
CREATE INDEX IF NOT EXISTS idx_billing_storage_period ON billing_storage_samples (entry_id, period_ym);
CREATE TABLE IF NOT EXISTS billing_period_egress (
  entry_id TEXT NOT NULL,
  period_ym TEXT NOT NULL,
  egress_bytes BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, period_ym)
);
CREATE TABLE IF NOT EXISTS storage_packs (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  size BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT 'local',
  PRIMARY KEY(account_id, luna_id, id)
);
CREATE TABLE IF NOT EXISTS storage_pending_deletes (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  path TEXT NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT '',
  size BIGINT NOT NULL DEFAULT 0,
  delete_after BIGINT NOT NULL,
  PRIMARY KEY(account_id, luna_id, path)
);
CREATE TABLE IF NOT EXISTS storage_records (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT 'local',
  PRIMARY KEY(account_id, luna_id, kind, name)
);
CREATE TABLE IF NOT EXISTS storage_record_versions (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  version BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id, luna_id)
);
-- purge_after: unix time when this Luna's storage is due to be purged; no code sets a date here (unlinking keeps backups, and the entry's own backup_purge_after governs deletion), 0 = never.
CREATE TABLE IF NOT EXISTS luna_ids (
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entry_id TEXT,
  signing_public TEXT NOT NULL DEFAULT '',
  -- name: the Luna's display name, kept after its device is unlinked.
  name TEXT NOT NULL DEFAULT '',
  purge_after BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  unlinked_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id, luna_id)
);
-- Share backup links: one live link per Luna. The token is never stored, only its SHA-256 (hex).
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT NOT NULL DEFAULT 0,
  last_opened_at BIGINT NOT NULL DEFAULT 0,
  egress_bytes BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_share_links_account ON share_links (account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_links_one_live ON share_links (account_id, luna_id) WHERE revoked_at = 0;
CREATE TABLE IF NOT EXISTS private_challenges (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  link_id TEXT NOT NULL DEFAULT '',
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS private_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  luna_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  link_id TEXT NOT NULL DEFAULT '',
  expires_at BIGINT NOT NULL
);
`
