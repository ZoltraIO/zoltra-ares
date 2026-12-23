CREATE TABLE p08_authority_grants (
  lab_id text NOT NULL REFERENCES labs(id),
  grant_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  grant_body jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, grant_id)
);

CREATE TABLE p08_authority_changes (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  grant_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p08_authority_changes_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 authority change receipt is immutable';
END;
$$;

CREATE TRIGGER p08_authority_changes_immutable_row
BEFORE UPDATE OR DELETE ON p08_authority_changes
FOR EACH ROW EXECUTE FUNCTION p08_authority_changes_immutable();

CREATE TABLE p08_actions (
  lab_id text NOT NULL REFERENCES labs(id),
  action_id text NOT NULL,
  case_id uuid NOT NULL,
  request_id text NOT NULL,
  capability text NOT NULL,
  target_ref text NOT NULL,
  expected_target_revision text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'requested', 'awaiting_decision', 'dispatching', 'executed',
    'refused', 'declined', 'partial', 'needs_investigation'
  )),
  revision integer NOT NULL CHECK (revision > 0),
  view jsonb NOT NULL,
  write_intent jsonb,
  candidate_grant_id text,
  candidate_grant_revision integer,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, action_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE TABLE p08_action_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  action_id text NOT NULL,
  case_id uuid NOT NULL,
  request jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  UNIQUE (lab_id, action_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p08_action_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 action request receipt is immutable';
END;
$$;

CREATE TRIGGER p08_action_requests_immutable_row
BEFORE UPDATE OR DELETE ON p08_action_requests
FOR EACH ROW EXECUTE FUNCTION p08_action_requests_immutable();

CREATE TABLE p08_action_decisions (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  action_id text NOT NULL,
  request jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id)
);

CREATE OR REPLACE FUNCTION p08_action_decisions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 action decision receipt is immutable';
END;
$$;

CREATE TRIGGER p08_action_decisions_immutable_row
BEFORE UPDATE OR DELETE ON p08_action_decisions
FOR EACH ROW EXECUTE FUNCTION p08_action_decisions_immutable();
