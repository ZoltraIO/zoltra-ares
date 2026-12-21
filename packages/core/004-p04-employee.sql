CREATE TABLE p04_participants (
  lab_id text NOT NULL,
  participant_id text NOT NULL,
  work_home_ref text NOT NULL,
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  registered_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, participant_id),
  UNIQUE (lab_id, work_home_ref)
);

CREATE TABLE p04_assignments (
  lab_id text NOT NULL,
  assignment_id uuid NOT NULL,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL,
  org_id text NOT NULL,
  owner_participant_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','accepted','done')),
  revision integer NOT NULL CHECK (revision > 0),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, assignment_id),
  UNIQUE (lab_id, request_id),
  FOREIGN KEY (lab_id, owner_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);

CREATE TABLE p04_messages (
  lab_id text NOT NULL,
  message_id uuid NOT NULL,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL,
  from_participant_id text NOT NULL,
  to_participant_id text NOT NULL,
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, message_id),
  UNIQUE (lab_id, request_id),
  FOREIGN KEY (lab_id, from_participant_id) REFERENCES p04_participants(lab_id, participant_id),
  FOREIGN KEY (lab_id, to_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);

CREATE TABLE p04_commitments (
  lab_id text NOT NULL,
  commitment_id uuid NOT NULL,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL,
  assignment_id uuid,
  org_id text NOT NULL,
  owner_participant_id text NOT NULL,
  promised_to_participant_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('open','overdue','blocked','fulfilled')),
  revision integer NOT NULL CHECK (revision > 0),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, commitment_id),
  UNIQUE (lab_id, request_id),
  FOREIGN KEY (lab_id, assignment_id) REFERENCES p04_assignments(lab_id, assignment_id),
  FOREIGN KEY (lab_id, owner_participant_id) REFERENCES p04_participants(lab_id, participant_id),
  FOREIGN KEY (lab_id, promised_to_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);

CREATE TABLE p04_work_steps (
  lab_id text NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('assignment','commitment')),
  subject_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  operation text NOT NULL CHECK (operation IN ('assign','accept','handoff','complete','commit','block','verify','overdue')),
  actor_participant_id text,
  request_id text,
  request_fingerprint text,
  recorded_at timestamptz NOT NULL,
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  PRIMARY KEY (lab_id, subject_kind, subject_id, revision),
  UNIQUE (lab_id, request_id),
  CHECK ((request_id IS NULL) = (request_fingerprint IS NULL)),
  FOREIGN KEY (lab_id, actor_participant_id) REFERENCES p04_participants(lab_id, participant_id)
);
