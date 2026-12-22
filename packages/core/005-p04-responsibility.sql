ALTER TABLE p04_work_steps
  DROP CONSTRAINT p04_work_steps_subject_kind_check,
  ADD CONSTRAINT p04_work_steps_subject_kind_check
    CHECK (subject_kind IN ('assignment','commitment','responsibility','obligation')),
  DROP CONSTRAINT p04_work_steps_operation_check,
  ADD CONSTRAINT p04_work_steps_operation_check
    CHECK (operation IN ('assign','accept','handoff','complete','commit','block','verify','overdue','schedule','wake','resolve'));

CREATE TABLE p04_responsibilities (
  lab_id text NOT NULL,
  responsibility_id uuid NOT NULL,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL,
  owner_participant_id text NOT NULL,
  org_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('invoice_cycle','native_schedule')),
  source_ref text NOT NULL,
  next_due_at timestamptz NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, responsibility_id),
  UNIQUE (lab_id, request_id),
  UNIQUE (lab_id, source_kind, source_ref),
  FOREIGN KEY (lab_id, owner_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);

CREATE TABLE p04_responsibility_obligations (
  lab_id text NOT NULL,
  obligation_id uuid NOT NULL,
  responsibility_id uuid NOT NULL,
  occurrence_due_at timestamptz NOT NULL,
  owner_participant_id text NOT NULL,
  org_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('outstanding','overdue','resolved')),
  queue_item_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, obligation_id),
  UNIQUE (lab_id, responsibility_id, occurrence_due_at),
  UNIQUE (lab_id, queue_item_id),
  FOREIGN KEY (lab_id, responsibility_id) REFERENCES p04_responsibilities(lab_id, responsibility_id),
  FOREIGN KEY (lab_id, owner_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);

CREATE UNIQUE INDEX p04_responsibility_obligations_one_open
  ON p04_responsibility_obligations (lab_id, responsibility_id)
  WHERE status IN ('outstanding','overdue');
