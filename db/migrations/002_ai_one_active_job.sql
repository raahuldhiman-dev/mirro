-- At most one queued/running AI job per board. Enforced by the database so two concurrent
-- requests cannot both pass an application-level check.
CREATE UNIQUE INDEX ai_jobs_one_active_per_board ON ai_jobs (board_id)
  WHERE status IN ('queued', 'running');
