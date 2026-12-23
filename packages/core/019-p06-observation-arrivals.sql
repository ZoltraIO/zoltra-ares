CREATE TABLE p06_observation_arrivals (
  lab_id text NOT NULL REFERENCES labs(id),
  arrival_seq bigint NOT NULL CHECK (arrival_seq >= 1),
  ref uuid NOT NULL,
  source text NOT NULL,
  PRIMARY KEY (lab_id, arrival_seq),
  UNIQUE (lab_id, ref),
  FOREIGN KEY (lab_id, ref) REFERENCES observations(lab_id, ref)
);

CREATE TABLE p06_lab_arrival_counters (
  lab_id text PRIMARY KEY REFERENCES labs(id),
  last_seq bigint NOT NULL CHECK (last_seq >= 0)
);

CREATE OR REPLACE FUNCTION p06_observation_arrivals_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 observation arrival position is immutable';
END;
$$;

CREATE TRIGGER p06_observation_arrivals_immutable_row
BEFORE UPDATE OR DELETE ON p06_observation_arrivals
FOR EACH ROW EXECUTE FUNCTION p06_observation_arrivals_immutable();

CREATE OR REPLACE FUNCTION p06_assign_observation_arrival() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE next_seq bigint;
BEGIN
  INSERT INTO p06_lab_arrival_counters(lab_id, last_seq)
  VALUES (NEW.lab_id, 1)
  ON CONFLICT (lab_id) DO UPDATE SET last_seq = p06_lab_arrival_counters.last_seq + 1
  RETURNING last_seq INTO next_seq;
  INSERT INTO p06_observation_arrivals(lab_id, arrival_seq, ref, source)
  VALUES (NEW.lab_id, next_seq, NEW.ref, NEW.source);
  RETURN NEW;
END;
$$;

-- Deterministic backfill for observations committed before this migration existed.
INSERT INTO p06_lab_arrival_counters(lab_id, last_seq)
SELECT lab_id, count(*)::bigint FROM observations GROUP BY lab_id;

INSERT INTO p06_observation_arrivals(lab_id, arrival_seq, ref, source)
SELECT lab_id, row_number() OVER (PARTITION BY lab_id ORDER BY received_at, ref), ref, source
FROM observations;

CREATE TRIGGER p06_observation_arrival_position
AFTER INSERT ON observations
FOR EACH ROW EXECUTE FUNCTION p06_assign_observation_arrival();

CREATE TABLE p06_batches (
  lab_id text NOT NULL REFERENCES labs(id),
  batch_id text NOT NULL,
  source text NOT NULL,
  context_id text NOT NULL,
  through_seq bigint NOT NULL CHECK (through_seq >= 1),
  parts integer NOT NULL CHECK (parts >= 1),
  cursor_before bigint NOT NULL CHECK (cursor_before >= 0),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, batch_id)
);

CREATE TABLE p06_batch_parts (
  lab_id text NOT NULL,
  turn_id text NOT NULL,
  batch_id text NOT NULL,
  part integer NOT NULL CHECK (part >= 1),
  parts integer NOT NULL CHECK (parts >= 1),
  source text NOT NULL,
  first_seq bigint NOT NULL CHECK (first_seq >= 1),
  last_seq bigint NOT NULL CHECK (last_seq >= first_seq),
  through_seq bigint NOT NULL CHECK (through_seq >= last_seq),
  observation_refs jsonb NOT NULL,
  PRIMARY KEY (lab_id, turn_id),
  UNIQUE (lab_id, batch_id, part),
  FOREIGN KEY (lab_id, turn_id) REFERENCES p06_defender_turns(lab_id, turn_id),
  FOREIGN KEY (lab_id, batch_id) REFERENCES p06_batches(lab_id, batch_id),
  CHECK (part <= parts)
);

CREATE TABLE p06_batch_part_observations (
  lab_id text NOT NULL,
  ref uuid NOT NULL,
  turn_id text NOT NULL,
  arrival_seq bigint NOT NULL CHECK (arrival_seq >= 1),
  PRIMARY KEY (lab_id, ref),
  FOREIGN KEY (lab_id, ref) REFERENCES observations(lab_id, ref),
  FOREIGN KEY (lab_id, turn_id) REFERENCES p06_batch_parts(lab_id, turn_id)
);

CREATE TABLE p06_source_cursors (
  lab_id text NOT NULL REFERENCES labs(id),
  source text NOT NULL,
  cursor_seq bigint NOT NULL DEFAULT 0 CHECK (cursor_seq >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (lab_id, source)
);

CREATE OR REPLACE FUNCTION p06_batches_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 batch record is immutable';
END;
$$;

CREATE TRIGGER p06_batches_immutable_row
BEFORE UPDATE OR DELETE ON p06_batches
FOR EACH ROW EXECUTE FUNCTION p06_batches_immutable();

CREATE OR REPLACE FUNCTION p06_batch_parts_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 batch part is immutable';
END;
$$;

CREATE TRIGGER p06_batch_parts_immutable_row
BEFORE UPDATE OR DELETE ON p06_batch_parts
FOR EACH ROW EXECUTE FUNCTION p06_batch_parts_immutable();

CREATE OR REPLACE FUNCTION p06_batch_part_observations_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p06 batch part observation is immutable';
END;
$$;

CREATE TRIGGER p06_batch_part_observations_immutable_row
BEFORE UPDATE OR DELETE ON p06_batch_part_observations
FOR EACH ROW EXECUTE FUNCTION p06_batch_part_observations_immutable();

CREATE OR REPLACE FUNCTION p06_source_cursors_monotonic() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'p06 source cursor cannot be deleted';
  END IF;
  IF NEW.lab_id IS DISTINCT FROM OLD.lab_id OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.cursor_seq < OLD.cursor_seq THEN
    RAISE EXCEPTION 'p06 source cursor only advances';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER p06_source_cursors_monotonic_row
BEFORE UPDATE OR DELETE ON p06_source_cursors
FOR EACH ROW EXECUTE FUNCTION p06_source_cursors_monotonic();
