-- Legacy nullable provenance column for static simulation replay records from
-- the removed episode seam. Normal lab ingress leaves this NULL; qualifying
-- coverage excludes replay and fixture source records from its counts.
ALTER TABLE observations ADD COLUMN IF NOT EXISTS provenance jsonb;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'observations_provenance_episode_only'
  ) THEN
    ALTER TABLE observations ADD CONSTRAINT observations_provenance_episode_only
      CHECK (provenance IS NULL OR record->>'record_kind' = 'simulated_episode_source');
  END IF;
END $$;
