-- Soft membership revocation: rows stay for ownership, foreign keys and audit
-- attribution. Migration 001 stays unchanged so databases that already recorded
-- version 1 upgrade in place through the normal migrate loop.
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
