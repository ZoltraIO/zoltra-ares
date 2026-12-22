CREATE TABLE p06_staff_questions (
  lab_id text NOT NULL REFERENCES labs(id),
  question_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  seat text NOT NULL,
  question text NOT NULL,
  business_refs jsonb NOT NULL,
  request jsonb NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, question_id),
  UNIQUE (lab_id, recorded_by, request_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p06_staff_questions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 staff question is immutable';
END;
$$;

CREATE TRIGGER p06_staff_questions_immutable_row
BEFORE UPDATE OR DELETE ON p06_staff_questions
FOR EACH ROW EXECUTE FUNCTION p06_staff_questions_immutable();

CREATE TABLE p06_staff_question_deliveries (
  lab_id text NOT NULL,
  question_id text NOT NULL,
  destination text NOT NULL,
  sender text NOT NULL,
  status text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, question_id),
  FOREIGN KEY (lab_id, question_id) REFERENCES p06_staff_questions(lab_id, question_id)
);

CREATE OR REPLACE FUNCTION p06_staff_question_deliveries_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 staff question delivery receipt is immutable';
END;
$$;

CREATE TRIGGER p06_staff_question_deliveries_immutable_row
BEFORE UPDATE OR DELETE ON p06_staff_question_deliveries
FOR EACH ROW EXECUTE FUNCTION p06_staff_question_deliveries_immutable();

CREATE TABLE p06_staff_question_answers (
  lab_id text NOT NULL,
  question_id text NOT NULL,
  request_id text NOT NULL,
  seat text NOT NULL,
  body text NOT NULL,
  input jsonb NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, question_id),
  UNIQUE (lab_id, recorded_by, request_id),
  FOREIGN KEY (lab_id, question_id) REFERENCES p06_staff_questions(lab_id, question_id)
);

CREATE OR REPLACE FUNCTION p06_staff_question_answers_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 staff question answer is immutable';
END;
$$;

CREATE TRIGGER p06_staff_question_answers_immutable_row
BEFORE UPDATE OR DELETE ON p06_staff_question_answers
FOR EACH ROW EXECUTE FUNCTION p06_staff_question_answers_immutable();
