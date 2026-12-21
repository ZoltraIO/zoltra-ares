CREATE TABLE labs (id text PRIMARY KEY);
CREATE TABLE memberships (
  lab_id text NOT NULL REFERENCES labs(id),
  principal_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'operator', 'owner')),
  PRIMARY KEY (lab_id, principal_id)
);
CREATE TABLE connector_scopes (
  lab_id text NOT NULL REFERENCES labs(id),
  connector_id text NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  PRIMARY KEY (lab_id, connector_id, org_id, source)
);
CREATE TABLE observations (
  lab_id text NOT NULL REFERENCES labs(id),
  ref uuid NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  native_id text NOT NULL,
  native_invoice_id text NOT NULL,
  record jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, ref),
  UNIQUE (lab_id, org_id, source, native_id),
  UNIQUE (lab_id, org_id, source, native_invoice_id, ref)
);
CREATE TABLE cases (
  lab_id text NOT NULL,
  case_id uuid NOT NULL,
  org_id text NOT NULL,
  source text NOT NULL,
  native_invoice_id text NOT NULL,
  evidence_ref uuid NOT NULL,
  owner text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  PRIMARY KEY (lab_id, case_id),
  FOREIGN KEY (lab_id, owner) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, org_id, source, native_invoice_id, evidence_ref)
    REFERENCES observations(lab_id, org_id, source, native_invoice_id, ref)
);
CREATE TABLE case_changes (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  case_id uuid NOT NULL,
  revision integer NOT NULL,
  change jsonb NOT NULL,
  snapshot jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  UNIQUE (lab_id, case_id, revision),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
);
