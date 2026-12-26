-- Additive provenance for accepted inquiry answers. Existing rows stay NULL
-- (unknown) with no backfill; only a completed result may name a producer.
ALTER TABLE p06_inquiry_question_results
  ADD COLUMN answer_source text;

ALTER TABLE p06_inquiry_question_results
  ADD CONSTRAINT p06_inquiry_question_results_answer_source_check
  CHECK (
    answer_source IS NULL OR
    (status = 'completed' AND answer_source IN ('zoltra', 'ares'))
  );
