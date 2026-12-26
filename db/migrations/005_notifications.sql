-- Mentions and replies. Written by the sync service when a new comment reaches it.
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  board_id   uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('mention','reply')),
  from_name  text NOT NULL,
  snippet    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz,
  -- a client resending its comments can never notify twice
  UNIQUE (user_id, comment_id)
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
