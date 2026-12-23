-- P08 closing slice: bounded single-run recheck receipts and fixture-only owner notifications.
-- A worker recheck has no member principal, so its immutable receipt lives here instead of in
-- the member-scoped p08_action_rechecks table. Owner notifications record a protection lapse as
-- an immutable row; no email or hosted service is contacted.
CREATE TABLE p08_owner_notifications (
  lab_id text NOT NULL REFERENCES labs(id),
  notification_id uuid NOT NULL,
  case_id uuid NOT NULL,
  action_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('protection_lapsed')),
  recipient_role text NOT NULL DEFAULT 'owner' CHECK (recipient_role = 'owner'),
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, notification_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id)
);

CREATE OR REPLACE FUNCTION p08_owner_notifications_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 owner notification is immutable';
END;
$$;

CREATE TRIGGER p08_owner_notifications_immutable_row
BEFORE UPDATE OR DELETE ON p08_owner_notifications
FOR EACH ROW EXECUTE FUNCTION p08_owner_notifications_immutable();

CREATE TABLE p08_recheck_runs (
  lab_id text NOT NULL REFERENCES labs(id),
  run_id text NOT NULL,
  action_id text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('due', 'grant_expired', 'due_and_grant_expired')),
  result jsonb NOT NULL,
  notification_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, run_id),
  FOREIGN KEY (lab_id, action_id) REFERENCES p08_actions(lab_id, action_id),
  FOREIGN KEY (lab_id, notification_id) REFERENCES p08_owner_notifications(lab_id, notification_id)
);

CREATE OR REPLACE FUNCTION p08_recheck_runs_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 recheck worker receipt is immutable';
END;
$$;

CREATE TRIGGER p08_recheck_runs_immutable_row
BEFORE UPDATE OR DELETE ON p08_recheck_runs
FOR EACH ROW EXECUTE FUNCTION p08_recheck_runs_immutable();
