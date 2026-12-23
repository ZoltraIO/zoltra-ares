ALTER TABLE p08_actions DROP CONSTRAINT IF EXISTS p08_actions_status_check;
ALTER TABLE p08_actions ADD CONSTRAINT p08_actions_status_check CHECK (status IN (
  'requested', 'awaiting_decision', 'dispatching', 'unknown', 'executed',
  'refused', 'declined', 'partial', 'needs_investigation'
));

-- An agent may make a request without being a lab member; member authority still comes from
-- memberships, and decisions keep their own membership foreign key below.
ALTER TABLE p08_action_requests DROP CONSTRAINT IF EXISTS p08_action_requests_lab_id_principal_id_fkey;
ALTER TABLE p08_action_requests ADD COLUMN requester_kind text NOT NULL DEFAULT 'member'
  CHECK (requester_kind IN ('member', 'agent'));

CREATE TABLE p08_pauses (
  lab_id text NOT NULL REFERENCES labs(id),
  scope_key text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('global', 'case')),
  case_id uuid,
  active boolean NOT NULL,
  state jsonb,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, scope_key),
  CHECK (
    (scope = 'global' AND case_id IS NULL) OR
    (scope = 'case' AND case_id IS NOT NULL)
  ),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE TABLE p08_pause_changes (
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  request_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);

CREATE OR REPLACE FUNCTION p08_pause_changes_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 pause change receipt is immutable';
END;
$$;

CREATE TRIGGER p08_pause_changes_immutable_row
BEFORE UPDATE OR DELETE ON p08_pause_changes
FOR EACH ROW EXECUTE FUNCTION p08_pause_changes_immutable();

CREATE TABLE p08_action_rechecks (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  action_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id)
);

CREATE OR REPLACE FUNCTION p08_action_rechecks_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 action recheck receipt is immutable';
END;
$$;

CREATE TRIGGER p08_action_rechecks_immutable_row
BEFORE UPDATE OR DELETE ON p08_action_rechecks
FOR EACH ROW EXECUTE FUNCTION p08_action_rechecks_immutable();

CREATE TABLE p08_action_recoveries (
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  request_id text NOT NULL,
  action_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id)
);

CREATE OR REPLACE FUNCTION p08_action_recoveries_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 action recovery receipt is immutable';
END;
$$;

CREATE TRIGGER p08_action_recoveries_immutable_row
BEFORE UPDATE OR DELETE ON p08_action_recoveries
FOR EACH ROW EXECUTE FUNCTION p08_action_recoveries_immutable();
