-- Phones signed in by scanning a pairing QR from the inbox.
-- A row with revoked_at set can no longer use its token.
-- Pairing codes are stored as a hash and deleted when claimed.

CREATE TABLE IF NOT EXISTS mobile_devices (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  platform     TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_mobile_devices_user ON mobile_devices (user_id, revoked_at);

CREATE TABLE IF NOT EXISTS mobile_pairings (
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mobile_pairings_user ON mobile_pairings (user_id);
