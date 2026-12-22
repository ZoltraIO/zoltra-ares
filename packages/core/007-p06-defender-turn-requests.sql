CREATE TABLE p06_defender_turn_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  turn_id text NOT NULL,
  request jsonb NOT NULL,
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, turn_id) REFERENCES p06_defender_turns(lab_id, turn_id)
);

CREATE OR REPLACE FUNCTION p06_defender_turn_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 defender turn request is immutable';
END;
$$;

CREATE TRIGGER p06_defender_turn_requests_immutable_row
BEFORE UPDATE OR DELETE ON p06_defender_turn_requests
FOR EACH ROW EXECUTE FUNCTION p06_defender_turn_requests_immutable();
