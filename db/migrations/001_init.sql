-- Mirro initial schema. Applied once, in order, by scripts/migrate.mjs.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  owner_id   uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE boards (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title        text NOT NULL,
  is_eval      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX boards_eval_created_idx ON boards (is_eval, created_at);

-- Board-level role (eval users, shares). Overrides workspace membership when present.
CREATE TABLE board_members (
  board_id uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role     text NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  PRIMARY KEY (board_id, user_id)
);

-- Incremental Yjs updates (append-only) and periodic snapshots (compaction).
CREATE TABLE doc_updates (
  id         bigserial PRIMARY KEY,
  board_id   uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  doc        text NOT NULL CHECK (doc IN ('content','comments')),
  update     bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX doc_updates_board_doc_id_idx ON doc_updates (board_id, doc, id);

CREATE TABLE doc_snapshots (
  board_id         uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  doc              text NOT NULL CHECK (doc IN ('content','comments')),
  snapshot         bytea NOT NULL,
  up_to_update_id  bigint NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (board_id, doc)
);

CREATE TABLE ai_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id        uuid NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('cluster','diagram','summary')),
  params          jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  attempts        int  NOT NULL DEFAULT 0,
  result          jsonb,
  error           text,
  idempotency_key text NOT NULL,
  requested_by    uuid REFERENCES users(id),
  run_after       timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (board_id, idempotency_key)
);
CREATE INDEX ai_jobs_claim_idx ON ai_jobs (status, run_after);

CREATE TABLE refresh_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE audit_log (
  id       bigserial PRIMARY KEY,
  actor    text NOT NULL,
  action   text NOT NULL,
  board_id uuid,
  detail   jsonb,
  at       timestamptz NOT NULL DEFAULT now()
);
