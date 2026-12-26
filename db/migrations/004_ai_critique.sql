-- The design critique is a fourth kind of AI job.
ALTER TABLE ai_jobs DROP CONSTRAINT ai_jobs_kind_check;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_kind_check
  CHECK (kind IN ('cluster','diagram','summary','critique'));
