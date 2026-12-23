CREATE TABLE p06_inquiries (
  lab_id text NOT NULL REFERENCES labs(id),
  inquiry_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  case_refs jsonb NOT NULL,
  request jsonb NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, inquiry_id),
  UNIQUE (lab_id, recorded_by, request_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p06_inquiries_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 inquiry is immutable';
END;
$$;

CREATE TRIGGER p06_inquiries_immutable_row
BEFORE UPDATE OR DELETE ON p06_inquiries
FOR EACH ROW EXECUTE FUNCTION p06_inquiries_immutable();

CREATE TABLE p06_inquiry_questions (
  lab_id text NOT NULL,
  inquiry_id text NOT NULL,
  ordinal integer NOT NULL,
  question_id text NOT NULL,
  question text NOT NULL,
  task jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, inquiry_id, question_id),
  UNIQUE (lab_id, inquiry_id, ordinal),
  FOREIGN KEY (lab_id, inquiry_id) REFERENCES p06_inquiries(lab_id, inquiry_id)
);

CREATE OR REPLACE FUNCTION p06_inquiry_questions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 inquiry question is immutable';
END;
$$;

CREATE TRIGGER p06_inquiry_questions_immutable_row
BEFORE UPDATE OR DELETE ON p06_inquiry_questions
FOR EACH ROW EXECUTE FUNCTION p06_inquiry_questions_immutable();

CREATE TABLE p06_inquiry_question_results (
  lab_id text NOT NULL,
  inquiry_id text NOT NULL,
  question_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('completed', 'rejected')),
  result jsonb,
  rejection_reason text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, inquiry_id, question_id),
  CHECK (
    (status = 'completed' AND result IS NOT NULL AND rejection_reason IS NULL) OR
    (status = 'rejected' AND result IS NULL AND rejection_reason IS NOT NULL)
  ),
  FOREIGN KEY (lab_id, inquiry_id, question_id)
    REFERENCES p06_inquiry_questions(lab_id, inquiry_id, question_id)
);

CREATE OR REPLACE FUNCTION p06_inquiry_question_results_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 inquiry question result is immutable';
END;
$$;

CREATE TRIGGER p06_inquiry_question_results_immutable_row
BEFORE UPDATE OR DELETE ON p06_inquiry_question_results
FOR EACH ROW EXECUTE FUNCTION p06_inquiry_question_results_immutable();

CREATE TABLE p06_inquiry_syntheses (
  lab_id text NOT NULL,
  inquiry_id text NOT NULL,
  synthesis_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  case_refs jsonb NOT NULL,
  question_ids jsonb NOT NULL,
  synthesis text NOT NULL,
  input jsonb NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, inquiry_id),
  UNIQUE (lab_id, recorded_by, request_id),
  FOREIGN KEY (lab_id, inquiry_id) REFERENCES p06_inquiries(lab_id, inquiry_id)
);

CREATE OR REPLACE FUNCTION p06_inquiry_syntheses_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 inquiry synthesis is immutable';
END;
$$;

CREATE TRIGGER p06_inquiry_syntheses_immutable_row
BEFORE UPDATE OR DELETE ON p06_inquiry_syntheses
FOR EACH ROW EXECUTE FUNCTION p06_inquiry_syntheses_immutable();
