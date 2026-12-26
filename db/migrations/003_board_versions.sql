-- Version history. Compaction deletes old updates, so restorable points are stored separately:
-- each row is the full Yjs state of a board's content document at one moment.
CREATE TABLE board_versions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id   uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('auto','manual')),
  label      text NOT NULL,
  objects    int  NOT NULL,
  state      bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX board_versions_board_idx ON board_versions (board_id, created_at DESC);
