-- Server-side hosted sessions. A signed browser cookie carries a random
-- session key plus lab, principal and expiry; the ARES Postgres authority
-- decides whether that specific session is still live. Sign-out revokes only
-- that session row, so a copied pre-logout cookie stops working while another
-- login of the same member stays usable. Membership revocation stamps every
-- session row for that member as well as the membership and identity binding.
CREATE TABLE IF NOT EXISTS hosted_sessions (
  session_key text PRIMARY KEY,
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  provider_session_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE INDEX IF NOT EXISTS hosted_sessions_lab_principal
  ON hosted_sessions(lab_id, principal_id);
