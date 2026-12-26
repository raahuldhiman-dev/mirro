-- Share links: whoever has the link gets its role, until the owner revokes it.
-- Only the SHA-256 of the token is stored, so a database leak does not hand out working links.
CREATE TABLE share_links (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id   uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('editor','commenter','viewer')),
  token_hash text NOT NULL UNIQUE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX share_links_board_idx ON share_links (board_id);
