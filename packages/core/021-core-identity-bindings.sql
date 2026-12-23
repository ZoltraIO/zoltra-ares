-- Persistent hosted-identity bindings. A verified provider subject maps to one
-- local ARES principal and lab, and revocation stays recorded across restarts.
-- Local membership and role remain authoritative.
CREATE TABLE IF NOT EXISTS identity_bindings (
  subject text PRIMARY KEY,
  email text NOT NULL,
  principal_id text NOT NULL,
  lab_id text NOT NULL REFERENCES labs(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE (lab_id, principal_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);
