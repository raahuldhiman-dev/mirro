# Mirro architecture

Mirro is a realtime collaborative whiteboard with an AI facilitator. This document explains how it is built, why, and where it is deliberately limited.

## 1. System overview

```
                       Browser (vanilla TS + Canvas 2D)
                       Yjs docs: content + comments, IndexedDB replica
                         |  HTTPS (REST, JWT)        |  WSS (Yjs sync + awareness)
                         v                           v
                  +-------------+   internal HTTP  +-------------+
                  |    api      | ---------------> |    sync     |<-- single writer per board,
                  |  Fastify    |  x-internal-     |  ws + Yjs   |    in-memory Y.Doc
                  | auth, roles |  secret          +------+------+
                  +------+------+                         ^   |
                         | enqueue / read status          |   | append updates + snapshots
                         v                                |   v
                  +------+---------------------------+    |  +-----------+
                  |         Postgres (Neon)          |<---+--|           |
                  | users, boards, members, ai_jobs, |       +-----------+
                  | doc_updates, doc_snapshots, audit|
                  +------+---------------------------+
                         ^ claim (FOR UPDATE SKIP LOCKED)
                  +------+------+     internal HTTP: read objects, POST /apply
                  |   worker    | ------------------------------------------> sync
                  | AI providers|---> Groq / Claude (optional) ... deterministic fallback
                  +-------------+
```

| Service  | Responsibility                                                                                         | State                 |
| -------- | ------------------------------------------------------------------------------------------------------ | --------------------- |
| `web`    | Canvas renderer, interaction, own Yjs provider, offline replica, AI panel                              | IndexedDB (per board) |
| `api`    | Auth, workspaces, boards, members, ws tickets, object REST (the eval hooks), AI job enqueue and status | Postgres              |
| `sync`   | One live `Y.Doc` per (board, doc), role enforcement on every frame, persistence, internal write API    | memory + Postgres     |
| `worker` | Claims AI jobs, calls a provider chain, turns the answer into one atomic batch, applies it via sync    | none (Postgres queue) |
| `shared` | Zod schemas, roles/permissions, JWT, job store used by several services                                | none                  |

In production the browser talks to one origin for HTTP: a small Cloudflare Worker (`apps/web/worker.js`) serves the static app and forwards `/api/*` and `/healthz` to `api`. This keeps the refresh cookie first-party (it works in private windows) and puts the eval hooks on the same link as the app. The WebSocket goes straight to `sync`.

## 2. The CRDT is the source of truth

All board content lives in Yjs documents. Two docs per board:

- `content`: `objects` is a `Y.Map<id, Y.Map>`; each object's fields are separate keys, so two people changing different fields of the same object both win. `text` is a `Y.Text`, so concurrent typing merges. `aijobs` is a small marker map (see §6).
- `comments`: a `Y.Array`.

Why two docs? Permissions are enforced per document by the sync server: a commenter may write `comments` but never `content`, and there is no way to express "only this part of one doc" with a single doc.

REST and the CRDT are one system, not two. `POST/PATCH/GET /api/boards/:id/objects` do not touch SQL. The api calls the sync service's internal endpoints, which mutate the same in-memory `Y.Doc` that WebSocket clients are connected to. That gives exactly one writer per board, which linearises concurrent REST writes (see `scripts/load-hooks.mjs`: 50 writers, 500 operations, nothing lost) and means a REST write appears on every open canvas immediately.

Persistence is an append-only `doc_updates` log with periodic snapshots (`doc_snapshots`): load = latest snapshot plus later updates; compaction runs after enough updates and on shutdown.

### Concurrency semantics

| Case                                         | Result                                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Two users edit different fields of an object | both changes kept                                                                                                 |
| Two users move the same object               | last writer wins (field-level LWW). Acceptable for a whiteboard                                                   |
| Concurrent typing in one sticky              | merged by `Y.Text`                                                                                                |
| Delete vs. edit                              | delete wins; the edit is dropped                                                                                  |
| Connector whose endpoint was deleted         | stays, drawn dangling (never crashes, never cascades)                                                             |
| Frame membership                             | geometric (contained = child), not structural: no cycles, cheap merges                                            |
| Offline edits                                | kept in the local Yjs doc + IndexedDB; on reconnect the state-vector exchange sends only the difference both ways |

## 3. Identity and authorisation

Roles: `owner`, `editor`, `commenter`, `viewer` (`packages/shared/src/roles.ts`: `canWriteDoc`, `canRunAi`, `canManageMembers`).

| Token   | Lifetime | Purpose                                                                                             |
| ------- | -------- | --------------------------------------------------------------------------------------------------- |
| access  | 15 min   | API calls for signed-in users. Held in memory only.                                                 |
| refresh | 30 days  | httpOnly cookie, stored hashed, rotated every use, **reuse of an old one revokes the whole family** |
| board   | 24 h     | Eval hook users. Scoped to one board and one role; useless on any other board.                      |
| ws      | 60 s     | WebSocket ticket, single use (its `jti` is burned on first use), role fixed at issue time           |

- JWT is hand-written HS256 in `packages/shared/src/jwt.ts`: the algorithm is pinned (no `alg: none`), `iss`/`aud`/`exp` are checked, the signature is compared in constant time. It is about 60 lines so it can be read in full.
- Every route resolves `(token, board id from the path) -> role`. A board token's `bid` must equal the path (no BOLA/IDOR).
- The role is decided when the ticket is issued and again in the sync server for every inbound frame. Clients never send their role.
- Browsers cannot set headers on a WebSocket, so a ticket in the query string is used instead of a cookie: that also removes cross-site WebSocket hijacking as a risk. The upgrade additionally checks `Origin`.
- Passwords: scrypt (Node built-in) with per-user salt; login runs a dummy hash for unknown emails so response time does not reveal which emails exist.

**Share links.** An owner can create a link that gives viewer, commenter or editor. The token is 24 random bytes, shown once and stored only as a hash. A signed-in visitor becomes a board member (a link never lowers an existing role). A visitor without an account gets a 24-hour board token tied to the link, and every request checks that the link is still active. Revoking a link, removing a member or changing a role closes the board's sockets, so each client is authorised again from scratch.

## 4. Web client

Vanilla TypeScript and Canvas 2D (no React, no canvas library). The scene is small and imperative, so a single canvas controller is easier to reason about than a component tree, and there is almost no framework behaviour to explain.

- `model.ts`: thin typed wrapper around the Yjs docs; `render.ts`/`geometry.ts` are pure, unit-tested.
- Text is drawn with `fillText`; DOM text goes through `textContent`; there is no `innerHTML` anywhere. CSP: `default-src 'self'`, no inline script, no inline style (`apps/web/public/_headers`).
- `provider.ts`: a small Yjs provider written for this app because `y-websocket` cannot fetch a fresh single-use ticket per reconnect. It reconnects with exponential backoff and jitter and sends sync step 1/2 plus awareness.
- Undo is a `Y.UndoManager` over your own edits and AI changes (§5), so it never reverts another person's work.
- While offline the peers and cursors are hidden and the status says so; editing continues locally.

**Large boards.** A browser downloads the board as one gzipped Yjs update over HTTP (`/api/boards/:id/state`) while its WebSocket is still connecting, so the socket only syncs the difference. Only objects on screen are drawn, sorted order and word wrapping are cached until the board changes, and when zoomed far out text and soft shadows are skipped. The sync server compresses WebSocket messages, which shrinks a large board's first sync several times over, the page preconnects to it, and built assets are cached permanently.

## 5. AI facilitator

```
web --POST /api/boards/:id/ai/{cluster|diagram|summary}--> api --INSERT ai_jobs--> Postgres
web <-- poll GET /api/ai/jobs/:id ----------------------- api                       |
                                                                  worker claims (SKIP LOCKED)
                                       sync <--- read objects ---- worker
                                       sync <--- POST /apply  ---- worker  (one Yjs transaction)
all clients see the new frames/shapes through the normal CRDT stream
```

- **Async by design.** The request returns `202` with a job id. The worker owns the slow, failure-prone part (LLM calls).
- **Queue.** A Postgres table; `claim` uses `FOR UPDATE SKIP LOCKED` and sets `run_after = now() + lease`, so a crashed worker's job becomes claimable again. Three attempts with exponential backoff; input errors (e.g. fewer than 2 stickies) fail immediately without retries. A unique partial index allows **one active job per board** (a second request gets `409`); the same `Idempotency-Key` returns the same job.
- **Provider chain** (`AI_PROVIDER=groq,anthropic,fallback`). Each provider gets one retry on 429/5xx/timeout; invalid or schema-violating output moves to the next provider. The deterministic fallback is always last, so the feature works with no key at all, and a provider outage degrades quality instead of availability. The job result says which `engine` produced it.
- **Fallback engines** (no model): TF-IDF vectors + deterministic k-means for clustering; a parser for `A -> B -[label]-> C` for text-to-diagram; an extractive summariser that buckets decisions / actions / questions.
- **Prompt-injection stance.** Board text is untrusted. It is passed as escaped JSON inside `<board_data>`, the system prompt says to treat it as data, the model has no tools, and its output must match a zod schema. Ids it returns are intersected with the ids that really exist, so a hijacked model can at worst mis-group notes; it cannot create arbitrary objects, change roles, or touch other boards.
- **Atomic and idempotent apply.** The worker turns the answer into a batch of `create`/`patch` operations. `POST /internal/boards/:id/apply` applies it in a single Yjs transaction (clients never see half a cluster) and records the job id in `aijobs`; a retry after a crash is a no-op. Object caps are enforced inside the transaction.
- **Limits.** 5 jobs/min per actor, 100/day per board, 200 stickies and 4000 characters of diagram text per job.
- **Undoable for everyone.** The batch writes its job id to `aijobs` in the same transaction. Each editor's `Y.UndoManager` records a live remote update that touches `aijobs` as its own undo step (`model.ts`), so ↶ reverts it and syncs the revert to all. Initial load and reconnect catch-up are never recorded, and nor are other people's edits.

**Design critique.** A fourth job kind sends the labelled shapes and arrows to the model and gets findings back, each with a severity and the id of the shape it is about (ids it invents are dropped). The worker posts them into the comments document through the sync service, so the board itself is never changed. Running it again replaces the earlier review's comments, except ones people replied to. Without a model, a rule-based reviewer covers the common gaps.

**Comments and notifications.** Comments are a `Y.Array` in the comments document: a reply carries its thread's id, and resolved threads are a separate `Y.Map`, so nobody rewrites anyone else's comment. Notifications are not trusted to the browser: the sync service watches the comments document, and when a connected person adds a comment it records one for each person mentioned and for the author replied to, naming the sender from their verified ticket. Only people with access to the board can be notified, a resent comment cannot notify twice, and comments written offline notify when they sync. The web app polls for unread ones every 15 seconds.

**Export and templates.** Both run in the browser. PNG reuses the canvas renderer, SVG is written from the same objects and geometry, PDF wraps a JPEG of the canvas. A template is one Yjs transaction, so it syncs as one message and undoes in one step.

**Several sync instances (`REDIS_URL`).** Instances publish updates, cursors and access changes to one Redis channel. Only the instance that received an edit stores it. Every 30 s they exchange state vectors to recover lost messages. Compaction folds exactly the rows it deletes into the snapshot, under a Postgres advisory lock, so an update another instance has not seen cannot be lost.

## 6. Data model (Postgres)

`users`, `workspaces`, `memberships`, `boards` (`is_eval` flag), `board_members` (per-board role), `doc_updates`, `doc_snapshots`, `ai_jobs`, `refresh_tokens`, `audit_log`. Migrations are forward-only SQL files in `db/migrations`, applied by `scripts/migrate.mjs`. Board content is deliberately **not** relational: it is the Yjs binary in `doc_updates`/`doc_snapshots`.

Version history lives in `board_versions`. Compaction deletes old updates, so each version stores the full content state: one for the first change and then at most every 2 minutes while a board is edited, one when the last editor leaves, one before every AI change and every restore, and any that an editor names. The newest 50 automatic and 50 named versions are kept. A restore does not replace the document: the sync service edits the live objects until they match the version, in one transaction. So it merges with offline edits like any other change, and editors who are online can undo it. Comments are not versioned.

## 7. Security summary

Full threat model: `docs/05-security.md`. In short: strict CORS allow-list, CSP and security headers on api and web, rate limits on login/register/eval/AI, zod validation on every input, body limit 100 KB, WebSocket frame limit 1 MB, per-connection message rate limit, per-board object cap (5000), malformed Yjs frames drop only that peer (fuzz-tested), refresh-token reuse detection, audit log, no secrets in the repo (gitleaks in CI on full history).

## 8. Deliberate trade-offs and known limits

| Decision                                                       | Cost                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One live sync instance, in-memory doc, single writer per board | Simple and linearises REST writes. Redis pub/sub for several instances is built (`apps/sync/src/bus.ts`) and tested locally, but the live app runs one |
| Postgres as the job queue                                      | Fewer moving parts than Redis; fine at this volume                                                                                                     |
| Own canvas renderer and Yjs provider                           | More code than tldraw/y-websocket, but every line is explainable and the ticket flow needs it                                                          |
| scrypt instead of argon2id; vanilla TS instead of React        | Fewer native/runtime dependencies; both documented deviations from the first plan                                                                      |
| Field-level last-writer-wins for geometry                      | Concurrent moves of one object do not merge                                                                                                            |
| AI undo lives in each open tab                                 | Every editor online when the AI result lands can undo it; someone who joins or reloads afterwards cannot (version history restores it instead)         |
| `/internal/*` shares the public host of `sync`                 | Protected only by a 256-bit shared secret (401 otherwise); a private network or edge block would be better but the host cannot filter paths            |
| Eval endpoint is public by contract                            | Rate limited, `EVAL_ENABLED` flag (404 when off), eval boards isolated from real workspaces                                                            |
| Requests reach `api` through the Cloudflare proxy              | Its IP rate limits see the proxy, so web visitors can share one bucket (register 10/min, eval sessions 120/min)                                        |
| Not built                                                      | Pinch-zoom, offline app shell (reloading while offline), invitations to people without an account, email verification, MFA                             |
