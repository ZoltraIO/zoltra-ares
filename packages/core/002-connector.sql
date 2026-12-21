CREATE TABLE connector_cursors (
  lab_id text NOT NULL,
  connector_id text NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  cursor integer NOT NULL CHECK (cursor > 0),
  ref uuid NOT NULL,
  PRIMARY KEY (lab_id, connector_id, org_id, source),
  FOREIGN KEY (lab_id, ref) REFERENCES observations(lab_id, ref)
);
