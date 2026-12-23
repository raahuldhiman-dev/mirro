# Mirro

Realtime collaborative whiteboard with an AI facilitator. Infinite canvas, conflict-free multi-user editing (Yjs CRDT), offline merge, role-based access, and an async AI worker (cluster stickies, text → diagram, summarise).

> Status: **Day 4 of build.** Sync, persistence, API, eval test hooks and the web canvas (pan/zoom, six object types, connectors, frames, comments, cursors, undo, offline merge) work and are tested locally. **Not deployed yet. The AI worker is not built.** See the feature table.

## Services

| Service | Path              | Role                                                                                    |
| ------- | ----------------- | --------------------------------------------------------------------------------------- |
| web     | `apps/web`        | Vanilla TypeScript + Canvas 2D client (Vite), own Yjs provider, IndexedDB replica       |
| api     | `apps/api`        | Fastify: auth, workspaces, boards, members, ws-tickets, object REST + eval test hooks   |
| sync    | `apps/sync`       | Yjs WebSocket server, one live doc per board, snapshot + incremental-update persistence |
| worker  | `apps/worker`     | Async AI jobs (stub: `/healthz`)                                                        |
| shared  | `packages/shared` | Roles/permissions, zod schemas and the JWT helper used by every service                 |

## Setup

```bash
cp .env.example .env          # fill in values; never commit .env
docker compose up -d          # local Postgres
npm install
npm run migrate               # apply db/migrations
npm run dev:sync              # sync server on :4001
npm run dev -w @mirro/api     # api on :4000 (needs sync running)
npm run dev -w @mirro/web     # web on :5173
npm test                      # unit + contract + websocket tests
npm run lint && npm run typecheck
node scripts/load-hooks.mjs http://localhost:4000 50 5   # concurrency check of the eval hooks; also run it against the live URL
```

With `DATABASE_URL` set, `npm test` runs the API contract suite against real Postgres; without it, against in-memory stores.

WebSockets authenticate with a 60 s single-use ticket from `POST /api/boards/:id/ws-ticket`.

## Opening a board

- Sign in at `/`, create a board, open it.
- Or open a board directly with a board-scoped token (this is how the eval users get in):
  `http://localhost:5173/board/<board_id>?token=<owner|editor|commenter|viewer token>`
  The token is remembered for the tab and removed from the address bar.

Keyboard: `V` select, `N` sticky, `R` rectangle, `E` ellipse, `T` text, `C` connector, `F` frame, `Delete` remove, `Ctrl+Z` / `Ctrl+Shift+Z` undo/redo, `Ctrl+wheel` zoom, wheel pans, `0` fit, double-click edits text or creates a sticky. The "Work offline" button disconnects on purpose so the merge on reconnect can be seen.

## Feature status

| Feature                                                                                             | Status                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Yjs sync server, per-board docs, read-only enforcement for viewer/commenter                         | done, tested                                                                                                           |
| Persistence: append updates + snapshot compaction + restart recovery                                | done, tested on memory and Postgres stores                                                                             |
| DB schema + migrations                                                                              | done, applied and exercised against Postgres 16                                                                        |
| API: register/login, workspaces, boards, board members, ws-ticket                                   | done, tested (15 min access JWT + rotating httpOnly refresh cookie with reuse detection, logout)                       |
| Test hooks `/api/eval/session`, `/api/boards/{id}/objects` (GET/POST/PATCH/DELETE)                  | done, contract-tested (roles, BOLA, forged/expired tokens, 60 concurrent writers)                                      |
| Canvas: infinite pan/zoom, sticky/rect/ellipse/text/connector/frame, move, resize, inline text edit | done, browser-tested with 3 concurrent browsers                                                                        |
| Roles in the UI (viewer read-only, commenter comments only, editor/owner edit)                      | done, browser-tested                                                                                                   |
| Offline merge (IndexedDB replica + state-vector sync on reconnect)                                  | done, browser-tested incl. a real server outage. Reloading the page while offline is NOT supported (no service worker) |
| Remote cursors, presence, undo/redo (own edits only), comments panel                                | done, browser-tested                                                                                                   |
| Sharing UI (invite by email)                                                                        | API exists (`/api/boards/:id/members`), no UI                                                                          |
| AI worker (cluster, diagram, summary)                                                               | not started                                                                                                            |
| Deployment                                                                                          | Dockerfile smoke-tested, runbook in `docs/07-deploy.md`; hosting accounts not created yet                              |

## Test logins

There are no fixed passwords. Use the eval hook: `POST /api/eval/session` returns a board and four tokens (owner, editor, commenter, viewer), enabled only when `EVAL_ENABLED=true`. Or register any account at `/` (password of 10+ characters).

## AI usage log

| Date   | Tool        | Used for                                                                                    | What I checked / changed                                                                                                                                           |
| ------ | ----------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 21 Dec | Claude Code | Requirements breakdown, plan, scaffold, sync server + tests                                 | Reviewing each module as written; docs in `docs/`                                                                                                                  |
| 22 Dec | Claude Code | API service, JWT helper, REST→CRDT object endpoints, contract tests, Dockerfile             | Its tests caught a real bug (PATCH reset w/h/text through zod defaults), fixed in `packages/shared/src/objects.ts`                                                 |
| 23 Dec | Claude Code | Web canvas, own Yjs provider, offline, comments, cursors, undo; headless-browser QA scripts | Browser tests found a presence bug after reconnect (awareness clock) and a use-before-define risk; fixed. A test hook (`window.__mirro`) exists in dev builds only |

## Docs

Planning and design are in [`docs/`](docs/): requirements, plan v1, gap analysis, plan v2, security, SDLC/testing, deploy runbook.
`ARCHITECTURE.md` is written once the services are deployed.
