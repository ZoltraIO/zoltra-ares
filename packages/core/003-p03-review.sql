CREATE TABLE p03_reviews (
  lab_id text NOT NULL,
  review_id uuid NOT NULL,
  handoff_request_id text NOT NULL,
  handoff_fingerprint text NOT NULL,
  decision_fingerprint text,
  status text NOT NULL CHECK (status IN ('handed_off','hold_applied','released','no_action','replied','needs_investigation')),
  receipt jsonb NOT NULL,
  write_intent jsonb CHECK (write_intent IS NULL OR jsonb_typeof(write_intent) = 'object'),
  revision integer NOT NULL CHECK (revision > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, review_id),
  UNIQUE (lab_id, handoff_request_id)
);

CREATE TABLE p03_review_steps (
  lab_id text NOT NULL,
  review_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  operation text NOT NULL CHECK (operation IN ('handoff','review','reply','release')),
  actor_issuer text NOT NULL,
  actor_subject text NOT NULL,
  recorded_at timestamptz NOT NULL,
  receipt jsonb NOT NULL,
  PRIMARY KEY (lab_id, review_id, revision),
  FOREIGN KEY (lab_id, review_id) REFERENCES p03_reviews(lab_id, review_id)
);
