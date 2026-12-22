ALTER TABLE p06_defender_turns
  ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;
