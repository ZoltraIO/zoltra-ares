-- P10: intervene and hand off. Takeover, immutable grant revision history,
-- precedents, analyst findings, private shared chat, drafts, shift handoffs.
-- Nothing here grants new authority to an autonomous actor.

ALTER TABLE cases ADD COLUMN IF NOT EXISTS opened_at timestamptz NOT NULL DEFAULT clock_timestamp();

-- ---------- Live takeover ----------
CREATE TABLE p10_takeovers (
  lab_id text NOT NULL REFERENCES labs(id),
  takeover_id text NOT NULL,
  case_id uuid NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, takeover_id),
  UNIQUE (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_takeovers_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 takeover record is immutable';
END;
$$;

CREATE TRIGGER p10_takeovers_immutable_row
BEFORE UPDATE OR DELETE ON p10_takeovers
FOR EACH ROW EXECUTE FUNCTION p10_takeovers_immutable();

-- ---------- Immutable grant revision history ----------
CREATE TABLE p10_grant_revisions (
  lab_id text NOT NULL REFERENCES labs(id),
  grant_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  grant_body jsonb NOT NULL,
  change_kind text NOT NULL CHECK (change_kind IN ('created', 'revised', 'revoked', 'restored')),
  author text NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, grant_id, revision)
);

CREATE OR REPLACE FUNCTION p10_grant_revisions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 grant revision is immutable';
END;
$$;

CREATE TRIGGER p10_grant_revisions_immutable_row
BEFORE UPDATE OR DELETE ON p10_grant_revisions
FOR EACH ROW EXECUTE FUNCTION p10_grant_revisions_immutable();

CREATE OR REPLACE FUNCTION p10_capture_grant_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  kind text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    kind := 'created';
  ELSIF NEW.status = 'revoked' AND OLD.status <> 'revoked' THEN
    kind := 'revoked';
  ELSIF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
    kind := 'restored';
  ELSE
    kind := 'revised';
  END IF;
  INSERT INTO p10_grant_revisions(lab_id, grant_id, revision, grant_body, change_kind, author, recorded_at)
  VALUES (NEW.lab_id, NEW.grant_id, NEW.revision, NEW.grant_body, kind,
    COALESCE(NULLIF(current_setting('app.actor', true), ''), 'system'), NEW.updated_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER p10_capture_grant_revision_row
AFTER INSERT OR UPDATE ON p08_authority_grants
FOR EACH ROW EXECUTE FUNCTION p10_capture_grant_revision();

-- ---------- Precedents ("save context") ----------
CREATE TABLE p10_precedents (
  lab_id text NOT NULL REFERENCES labs(id),
  precedent_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, precedent_id)
);

CREATE TABLE p10_precedent_revisions (
  lab_id text NOT NULL,
  precedent_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  body jsonb NOT NULL,
  change_kind text NOT NULL CHECK (change_kind IN ('created', 'edited', 'revoked')),
  author text NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, precedent_id, revision),
  FOREIGN KEY (lab_id, precedent_id) REFERENCES p10_precedents(lab_id, precedent_id)
);

CREATE OR REPLACE FUNCTION p10_precedent_revisions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 precedent revision is immutable';
END;
$$;

CREATE TRIGGER p10_precedent_revisions_immutable_row
BEFORE UPDATE OR DELETE ON p10_precedent_revisions
FOR EACH ROW EXECUTE FUNCTION p10_precedent_revisions_immutable();

CREATE TABLE p10_precedent_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  precedent_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_precedent_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 precedent request receipt is immutable';
END;
$$;

CREATE TRIGGER p10_precedent_requests_immutable_row
BEFORE UPDATE OR DELETE ON p10_precedent_requests
FOR EACH ROW EXECUTE FUNCTION p10_precedent_requests_immutable();

-- ---------- Analyst findings (immutable; corrections are linked records) ----------
CREATE TABLE p10_findings (
  lab_id text NOT NULL REFERENCES labs(id),
  finding_id text NOT NULL,
  case_id uuid NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  corrects_finding_id text,
  request jsonb NOT NULL,
  body jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, finding_id),
  UNIQUE (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_findings_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 finding is immutable; record a linked correction instead';
END;
$$;

CREATE TRIGGER p10_findings_immutable_row
BEFORE UPDATE OR DELETE ON p10_findings
FOR EACH ROW EXECUTE FUNCTION p10_findings_immutable();

CREATE INDEX p10_findings_case_idx ON p10_findings (lab_id, case_id, recorded_at, finding_id);

-- ---------- Shared chat: one private thread per analyst per case ----------
CREATE TABLE p10_chat_messages (
  lab_id text NOT NULL REFERENCES labs(id),
  message_id text NOT NULL,
  case_id uuid NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  request jsonb NOT NULL,
  body jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, message_id),
  UNIQUE (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_chat_messages_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 chat message is immutable';
END;
$$;

CREATE TRIGGER p10_chat_messages_immutable_row
BEFORE UPDATE OR DELETE ON p10_chat_messages
FOR EACH ROW EXECUTE FUNCTION p10_chat_messages_immutable();

CREATE INDEX p10_chat_thread_idx ON p10_chat_messages (lab_id, principal_id, case_id, recorded_at, message_id);

-- ---------- Drafts per analyst and per object, with revision guard ----------
CREATE TABLE p10_drafts (
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  case_id uuid NOT NULL,
  object_kind text NOT NULL CHECK (object_kind IN ('action_decision', 'finding', 'chat')),
  object_ref text NOT NULL CHECK (length(object_ref) > 0 AND length(object_ref) <= 80),
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  body jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, principal_id, case_id, object_kind, object_ref),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE TABLE p10_draft_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_draft_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 draft request receipt is immutable';
END;
$$;

CREATE TRIGGER p10_draft_requests_immutable_row
BEFORE UPDATE OR DELETE ON p10_draft_requests
FOR EACH ROW EXECUTE FUNCTION p10_draft_requests_immutable();

-- ---------- Shift handoff (immutable snapshot; receiver acknowledgement separate) ----------
CREATE TABLE p10_handoffs (
  lab_id text NOT NULL REFERENCES labs(id),
  handoff_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  receiver_principal_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, handoff_id),
  UNIQUE (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, receiver_principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_handoffs_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 handoff record is immutable';
END;
$$;

CREATE TRIGGER p10_handoffs_immutable_row
BEFORE UPDATE OR DELETE ON p10_handoffs
FOR EACH ROW EXECUTE FUNCTION p10_handoffs_immutable();

CREATE TABLE p10_handoff_acks (
  lab_id text NOT NULL,
  handoff_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  request jsonb NOT NULL,
  acknowledged_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, handoff_id),
  UNIQUE (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, handoff_id) REFERENCES p10_handoffs(lab_id, handoff_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p10_handoff_acks_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p10 handoff acknowledgement is immutable';
END;
$$;

CREATE TRIGGER p10_handoff_acks_immutable_row
BEFORE UPDATE OR DELETE ON p10_handoff_acks
FOR EACH ROW EXECUTE FUNCTION p10_handoff_acks_immutable();
