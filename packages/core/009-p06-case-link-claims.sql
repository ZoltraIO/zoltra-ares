CREATE TABLE p06_case_link_claims (
  lab_id text NOT NULL REFERENCES labs(id),
  link_id text NOT NULL,
  request_id text NOT NULL,
  from_case_id uuid NOT NULL,
  candidate_case_id uuid,
  recorded_by text NOT NULL,
  claim jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, link_id),
  UNIQUE (lab_id, recorded_by, request_id),
  FOREIGN KEY (lab_id, from_case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, candidate_case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p06_case_link_claims_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 case link claim is immutable';
END;
$$;

CREATE TRIGGER p06_case_link_claims_immutable_row
BEFORE UPDATE OR DELETE ON p06_case_link_claims
FOR EACH ROW EXECUTE FUNCTION p06_case_link_claims_immutable();
