-- P08 third slice: named defender tools on a local tool turn. The tool-turn row keeps
-- the same lifecycle shape as the P06 defender turn, while tool calls and their committed
-- outcomes live in immutable receipts so readback is composed from committed records.
CREATE TABLE p08_tool_turns (
  lab_id text NOT NULL REFERENCES labs(id),
  turn_id text NOT NULL,
  case_id uuid NOT NULL,
  agent_id text NOT NULL,
  packet jsonb NOT NULL,
  document jsonb,
  result jsonb,
  connection text NOT NULL DEFAULT 'unknown'
    CHECK (connection IN ('connected', 'disconnected', 'unknown')),
  checked_at timestamptz,
  PRIMARY KEY (lab_id, turn_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p08_tool_turns_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'p08 tool turn identity, case and packet are immutable';
  END IF;
  IF NEW.lab_id IS DISTINCT FROM OLD.lab_id
     OR NEW.turn_id IS DISTINCT FROM OLD.turn_id
     OR NEW.case_id IS DISTINCT FROM OLD.case_id
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id
     OR NEW.packet IS DISTINCT FROM OLD.packet THEN
    RAISE EXCEPTION 'p08 tool turn identity, case and packet are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER p08_tool_turns_immutable_row
BEFORE UPDATE OR DELETE ON p08_tool_turns
FOR EACH ROW EXECUTE FUNCTION p08_tool_turns_immutable();

CREATE TABLE p08_tool_turn_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  turn_id text NOT NULL,
  request jsonb NOT NULL,
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, turn_id) REFERENCES p08_tool_turns(lab_id, turn_id)
);

CREATE OR REPLACE FUNCTION p08_tool_turn_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 tool turn request is immutable';
END;
$$;

CREATE TRIGGER p08_tool_turn_requests_immutable_row
BEFORE UPDATE OR DELETE ON p08_tool_turn_requests
FOR EACH ROW EXECUTE FUNCTION p08_tool_turn_requests_immutable();

CREATE TABLE p08_tool_calls (
  lab_id text NOT NULL,
  turn_id text NOT NULL,
  call_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 0 AND position < 8),
  outcome jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, turn_id, call_id),
  UNIQUE (lab_id, turn_id, position),
  FOREIGN KEY (lab_id, turn_id) REFERENCES p08_tool_turns(lab_id, turn_id)
);

CREATE OR REPLACE FUNCTION p08_tool_calls_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p08 tool call outcome is immutable';
END;
$$;

CREATE TRIGGER p08_tool_calls_immutable_row
BEFORE UPDATE OR DELETE ON p08_tool_calls
FOR EACH ROW EXECUTE FUNCTION p08_tool_calls_immutable();
