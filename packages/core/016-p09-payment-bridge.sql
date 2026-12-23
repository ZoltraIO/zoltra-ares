-- P09 slice 1: payment-path bridge correlation store.
-- This records mappings, native IDs and durable step receipts only. It is not a ledger,
-- balance store, payment processor or second financial product.
--
-- Pinned external stack (see docs/local-p09.md):
--   Kill Bill 0.24.22 + Payment Test plugin 8.0.1
--   Formance Stack v3.2.11 / Ledger v2.4.12 (Ledger v2 API only)
--   operator ERPNext v16.64.0 on Frappe v16.66.0
CREATE TABLE p09_payments (
  lab_id text NOT NULL REFERENCES labs(id),
  business_payment_ref text NOT NULL,
  org_id text NOT NULL,
  kill_bill_invoice_id text NOT NULL,
  case_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9007199254740991),
  currency text NOT NULL CHECK (currency = 'USD'),
  kill_bill_payment_status text NOT NULL DEFAULT 'NOT_STARTED' CHECK (kill_bill_payment_status IN (
    'NOT_STARTED', 'PENDING', 'SUCCESS', 'PAYMENT_FAILURE', 'PLUGIN_FAILURE', 'UNKNOWN'
  )),
  formance_settlement_status text NOT NULL DEFAULT 'NONE' CHECK (formance_settlement_status IN (
    'NONE', 'PENDING_SETTLEMENT', 'SETTLED', 'NEEDS_RECONCILIATION'
  )),
  erpnext_mirror_status text NOT NULL DEFAULT 'NOT_MIRRORED' CHECK (erpnext_mirror_status IN (
    'NOT_MIRRORED', 'OPEN', 'RECONCILED', 'NEEDS_RECONCILIATION'
  )),
  workflow_status text NOT NULL DEFAULT 'created' CHECK (workflow_status IN (
    'created', 'pending', 'succeeded', 'failed', 'unresolved', 'settled', 'needs_reconciliation'
  )),
  needs_reconciliation boolean NOT NULL DEFAULT false,
  reconciliation_reason text,
  settle_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, business_payment_ref),
  UNIQUE (lab_id, kill_bill_invoice_id),
  FOREIGN KEY (lab_id, case_id) REFERENCES cases(lab_id, case_id)
);

CREATE OR REPLACE FUNCTION p09_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'p09 payment correlation cannot be deleted';
  END IF;
  IF NEW.lab_id <> OLD.lab_id OR NEW.business_payment_ref <> OLD.business_payment_ref
    OR NEW.org_id <> OLD.org_id OR NEW.kill_bill_invoice_id <> OLD.kill_bill_invoice_id
    OR NEW.amount_minor <> OLD.amount_minor OR NEW.currency <> OLD.currency
    OR NEW.settle_at <> OLD.settle_at OR NEW.created_at <> OLD.created_at
    OR NEW.case_id IS DISTINCT FROM OLD.case_id THEN
    RAISE EXCEPTION 'p09 payment correlation identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER p09_payments_guard_row
BEFORE UPDATE OR DELETE ON p09_payments
FOR EACH ROW EXECUTE FUNCTION p09_payments_guard();

CREATE TABLE p09_charge_requests (
  lab_id text NOT NULL,
  principal_id text NOT NULL,
  request_id text NOT NULL,
  business_payment_ref text NOT NULL,
  request jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, principal_id, request_id),
  FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id),
  FOREIGN KEY (lab_id, business_payment_ref) REFERENCES p09_payments(lab_id, business_payment_ref)
);

CREATE OR REPLACE FUNCTION p09_charge_requests_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p09 charge request receipt is immutable';
END;
$$;

CREATE TRIGGER p09_charge_requests_immutable_row
BEFORE UPDATE OR DELETE ON p09_charge_requests
FOR EACH ROW EXECUTE FUNCTION p09_charge_requests_immutable();

CREATE TABLE p09_payment_links (
  lab_id text NOT NULL,
  business_payment_ref text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL CHECK (kind IN (
    'kill_bill_account', 'kill_bill_account_external_key', 'kill_bill_invoice',
    'kill_bill_payment', 'kill_bill_transaction',
    'kill_bill_transaction_external_key', 'kill_bill_created_by',
    'erp_sales_invoice', 'erp_payment_entry', 'erp_journal_entry',
    'formance_ledger', 'formance_charge_txid', 'formance_charge_request',
    'formance_settlement_txid', 'formance_settlement_request'
  )),
  value text NOT NULL CHECK (length(value) > 0 AND length(value) <= 300),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, business_payment_ref, seq),
  UNIQUE (lab_id, business_payment_ref, kind, value),
  FOREIGN KEY (lab_id, business_payment_ref) REFERENCES p09_payments(lab_id, business_payment_ref)
);

CREATE OR REPLACE FUNCTION p09_payment_links_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p09 payment link is immutable';
END;
$$;

CREATE TRIGGER p09_payment_links_immutable_row
BEFORE UPDATE OR DELETE ON p09_payment_links
FOR EACH ROW EXECUTE FUNCTION p09_payment_links_immutable();

CREATE TABLE p09_payment_steps (
  lab_id text NOT NULL,
  business_payment_ref text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  step text NOT NULL CHECK (length(step) > 0 AND length(step) <= 80),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, business_payment_ref, seq),
  FOREIGN KEY (lab_id, business_payment_ref) REFERENCES p09_payments(lab_id, business_payment_ref)
);

CREATE OR REPLACE FUNCTION p09_payment_steps_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p09 payment step receipt is immutable';
END;
$$;

CREATE TRIGGER p09_payment_steps_immutable_row
BEFORE UPDATE OR DELETE ON p09_payment_steps
FOR EACH ROW EXECUTE FUNCTION p09_payment_steps_immutable();

CREATE TABLE p09_settlement_jobs (
  lab_id text NOT NULL,
  business_payment_ref text NOT NULL,
  settle_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'settling', 'paused', 'settled')),
  paused_reason text,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, business_payment_ref),
  FOREIGN KEY (lab_id, business_payment_ref) REFERENCES p09_payments(lab_id, business_payment_ref)
);

CREATE OR REPLACE FUNCTION p09_settlement_jobs_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'p09 settlement job cannot be deleted';
  END IF;
  IF OLD.status = 'settled' THEN
    RAISE EXCEPTION 'p09 settlement job is settled and immutable';
  END IF;
  IF NEW.lab_id <> OLD.lab_id OR NEW.business_payment_ref <> OLD.business_payment_ref
    OR NEW.settle_at <> OLD.settle_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'p09 settlement job identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER p09_settlement_jobs_guard_row
BEFORE UPDATE OR DELETE ON p09_settlement_jobs
FOR EACH ROW EXECUTE FUNCTION p09_settlement_jobs_guard();

CREATE TABLE p09_reconciliations (
  lab_id text NOT NULL,
  business_payment_ref text NOT NULL,
  reconciliation_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) > 0 AND length(reason) <= 120),
  detail jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (lab_id, reconciliation_id),
  FOREIGN KEY (lab_id, business_payment_ref) REFERENCES p09_payments(lab_id, business_payment_ref)
);

CREATE OR REPLACE FUNCTION p09_reconciliations_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'p09 reconciliation receipt is immutable';
END;
$$;

CREATE TRIGGER p09_reconciliations_immutable_row
BEFORE UPDATE OR DELETE ON p09_reconciliations
FOR EACH ROW EXECUTE FUNCTION p09_reconciliations_immutable();

CREATE INDEX p09_payments_case_idx ON p09_payments (lab_id, case_id) WHERE case_id IS NOT NULL;
CREATE INDEX p09_settlement_jobs_due_idx ON p09_settlement_jobs (lab_id, settle_at)
  WHERE status IN ('scheduled', 'settling');
CREATE INDEX p09_steps_ref_idx ON p09_payment_steps (lab_id, business_payment_ref, seq);
