CREATE TABLE p06_defender_turns (
  lab_id text NOT NULL REFERENCES labs(id),
  turn_id text NOT NULL,
  packet jsonb NOT NULL,
  document jsonb,
  result jsonb,
  connection text NOT NULL DEFAULT 'unknown'
    CHECK (connection IN ('connected', 'disconnected', 'unknown')),
  checked_at timestamptz,
  PRIMARY KEY (lab_id, turn_id)
);

CREATE OR REPLACE FUNCTION p06_defender_turns_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'p06 defender turn identity and packet are immutable';
  END IF;
  IF NEW.lab_id IS DISTINCT FROM OLD.lab_id
     OR NEW.turn_id IS DISTINCT FROM OLD.turn_id
     OR NEW.packet IS DISTINCT FROM OLD.packet THEN
    RAISE EXCEPTION 'p06 defender turn identity and packet are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER p06_defender_turns_immutable_row
BEFORE UPDATE OR DELETE ON p06_defender_turns
FOR EACH ROW EXECUTE FUNCTION p06_defender_turns_immutable();
