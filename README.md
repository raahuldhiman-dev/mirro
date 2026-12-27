# Mirro

Realtime collaborative whiteboard with an AI facilitator. Infinite canvas, conflict-free multi-user editing (Yjs CRDT), offline merge, role-based access, and an async AI worker (cluster stickies, text → diagram, summarise).

> Status: **feature complete and live at <https://mirro.rd-labs.workers.dev>.** Sync, persistence, API, eval test hooks, the web canvas (pan/zoom, six object types, connectors, frames, comments, cursors, undo, offline merge, board rename/delete, Share dialog) and the AI facilitator (cluster, text to diagram, summarise; per flow or on a selection) work. Deployment steps: `docs/07-deploy.md`. Design: [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Try it

Open <https://mirro.rd-labs.workers.dev>.

### Demo accounts

Password for all four: `mirro-demo-2026`. Each sees the same "Demo board" with that role.

| Email                        | Role      |
| ---------------------------- | --------- |
| `demo-owner@example.com`     | owner     |
| `demo-editor@example.com`    | editor    |
| `demo-commenter@example.com` | commenter |
| `demo-viewer@example.com`    | viewer    |

These are public accounts, so the board may have been edited by others.

### Test hooks

```bash
BASE=https://mirro.rd-labs.workers.dev
curl -X POST $BASE/api/eval/session   # board_id + owner/editor/commenter/viewer tokens (24 h)
curl $BASE/api/boards/<board_id>/objects -H "Authorization: Bearer <token>"
curl -X POST $BASE/api/boards/<board_id>/objects -H "Authorization: Bearer <editor_token>" \
  -H "content-type: application/json" -d '{"type":"sticky","x":10,"y":20,"w":160,"h":120,"text":"hello"}'
```

## Live deployment

| Part                                                        | Where                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------- |
| Web app + `/api/*` proxy (Cloudflare)                       | <https://mirro.rd-labs.workers.dev>                            |
| API (Railway)                                               | <https://api-production-0040340f.up.railway.app> (`/healthz`)  |
| Sync, WebSocket (Railway)                                   | <https://sync-production-694ab36a.up.railway.app> (`/healthz`) |
| Worker (Railway), Postgres (external, Neon per the runbook) | not for public use                                             |

Verified on 26 Dec:

- `npm run smoke` against the web link: all 18 checks passed, including WebSocket convergence and an AI job.
- `load-hooks.mjs` against the web link (50 writers, 250 creates + 250 patches): nothing lost. Earlier runs direct to the API passed 4 of 7 times; the other 3 stopped on a TCP connect timeout from the test machine.
- Headless browser: register, create a board, reload and stay signed in, and a sticky added in the UI read back through the API.
- A board object survived a restart of the sync service.

## Services

| Service | Path              | Role                                                                                    |
| ------- | ----------------- | --------------------------------------------------------------------------------------- |
| web     | `apps/web`        | Vanilla TypeScript + Canvas 2D client (Vite), own Yjs provider, IndexedDB replica       |
| api     | `apps/api`        | Fastify: auth, workspaces, boards, members, ws-tickets, object REST + eval test hooks   |
| sync    | `apps/sync`       | Yjs WebSocket server, one live doc per board, snapshot + incremental-update persistence |
| worker  | `apps/worker`     | Async AI jobs: Postgres queue, provider chain (Groq, Claude, built-in fallback)         |
| shared  | `packages/shared` | Roles/permissions, zod schemas and the JWT helper used by every service                 |

## Setup

```bash
cp .env.example .env          # fill in values; never commit .env
docker compose up -d          # local Postgres
npm install
npm run migrate               # apply db/migrations
npm run dev:sync              # sync server on :4001
npm run dev -w @mirro/api     # api on :4000 (needs sync running)
npm run dev -w @mirro/worker  # AI worker (works with no API key: built-in engines)
npm run dev -w @mirro/web     # web on :5173
npm test                      # unit + contract + websocket tests
npm run lint && npm run typecheck
node scripts/load-hooks.mjs http://localhost:4000 50 5   # concurrency check of the eval hooks; also run it against the live URL
npm run smoke -- http://localhost:4000 http://localhost:4001   # 18 end-to-end checks incl. WebSocket and an AI job; run against the live URLs too
```

With `DATABASE_URL` set, `npm test` runs the API contract suite against real Postgres; without it, against in-memory stores.

WebSockets authenticate with a 60 s single-use ticket from `POST /api/boards/:id/ws-ticket`.

## Opening a board

- Sign in at `/`, create a board, open it.
- Or open a board directly with a board-scoped token (this is how the eval users get in):
  `https://mirro.rd-labs.workers.dev/board/<board_id>?token=<owner|editor|commenter|viewer token>`
  The token is remembered for the tab and removed from the address bar.

Keyboard: `V` select, `N` sticky, `R` rectangle, `E` ellipse, `T` text, `C` connector, `F` frame, `Delete` remove, `Ctrl+Z` / `Ctrl+Shift+Z` undo/redo, `Ctrl+wheel` zoom, wheel pans, `0` fit, double-click edits text or creates a sticky. The "Work offline" button disconnects on purpose so the merge on reconnect can be seen.

## Feature status

| Feature                                                                                                                                                                                  | Status                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Yjs sync server, per-board docs, read-only enforcement for viewer/commenter                                                                                                              | done, tested                                                                                                                                                                                     |
| Persistence: append updates + snapshot compaction + restart recovery                                                                                                                     | done, tested on memory and Postgres stores                                                                                                                                                       |
| DB schema + migrations                                                                                                                                                                   | done, applied and exercised against Postgres 16                                                                                                                                                  |
| API: register/login, workspaces, boards, board members, ws-ticket                                                                                                                        | done, tested (15 min access JWT + rotating httpOnly refresh cookie with reuse detection, logout)                                                                                                 |
| Test hooks `/api/eval/session`, `/api/boards/{id}/objects` (GET/POST/PATCH/DELETE)                                                                                                       | done, contract-tested (roles, BOLA, forged/expired tokens, 60 concurrent writers)                                                                                                                |
| Canvas: infinite pan/zoom, sticky/rect/ellipse/text/connector/frame, move, resize, inline text edit                                                                                      | done, browser-tested with 3 concurrent browsers                                                                                                                                                  |
| Roles in the UI (viewer read-only, commenter comments only, editor/owner edit)                                                                                                           | done, browser-tested                                                                                                                                                                             |
| Offline merge (IndexedDB replica + state-vector sync on reconnect)                                                                                                                       | done, browser-tested incl. a real server outage. Reloading the page while offline is NOT supported (no service worker)                                                                           |
| Remote cursors, presence, undo/redo (own edits only), comments panel                                                                                                                     | done, browser-tested                                                                                                                                                                             |
| Sharing: Share dialog (owner invites a registered user by email, changes role, removes) and a "Shared with you" list                                                                     | done, tested (API contract + two-account browser test)                                                                                                                                           |
| Boards: create, list, rename (inline), delete (owner only; disconnects live editors, removes all data)                                                                                   | done, tested (API permissions, sync drop, browser)                                                                                                                                               |
| AI facilitator: cluster stickies, text to diagram, summarise (async worker, queue, retries); runs per separate flow or on your selection                                                 | done, tested (unit, integration api+sync+worker, browser). Works with no key; Groq (two models) / Claude optional via `AI_PROVIDER`; falls back to built-in engines when a model is rate-limited |
| Undo AI changes: any editor online when the result arrives can undo it (↶ / Ctrl+Z) for everyone                                                                                         | done, checked live 27 Dec                                                                                                                                                                        |
| Version history with restore: automatic and named versions; a restore is a normal CRDT edit, synced to everyone and undoable                                                             | done, checked live 27 Dec                                                                                                                                                                        |
| "Critique my system design": the AI reviews the diagram and leaves comments pinned to the weak spots (bonus)                                                                             | done, checked live 27 Dec                                                                                                                                                                        |
| Comments on objects: threads, replies, resolve, @mentions, and a notification bell for mentions and replies (M5)                                                                         | done, checked live 27 Dec                                                                                                                                                                        |
| Share links (viewer, commenter or editor), usable with or without an account, revocable by the owner (M1)                                                                                | done, checked live 27 Dec                                                                                                                                                                        |
| Export the board to PNG, SVG and PDF (G1)                                                                                                                                                | done, checked live 27 Dec                                                                                                                                                                        |
| Templates: retrospective and user journey, inserted as one undo step (G1)                                                                                                                | done, checked live 27 Dec                                                                                                                                                                        |
| Panning with 2,000 objects (G2): median frame 16.7 ms, 95th percentile about 22 ms (local production build, headless Chromium, one PC)                                                   | measured 27 Dec                                                                                                                                                                                  |
| Voice to sticky notes with the browser's speech recognition (bonus). Chrome, Edge, Safari; Chrome sends audio to its speech service                                                      | built, unit tested with a simulated recogniser                                                                                                                                                   |
| Several sync instances through Redis pub/sub (bonus), on when `REDIS_URL` is set                                                                                                         | built; tested locally with two processes, real Redis and Postgres. The live app runs one instance                                                                                                |
| 2,000-object board load (target under 2 s), from India to the Singapore servers. After 10 min idle: 1.98, 1.35, 1.53, 1.75, 1.67 s. Right after a deploy: 20.1, 3.16, 1.44, 1.61, 2.05 s | under 2 s once settled; not right after a deploy                                                                                                                                                 |
| Security headers, CSP for the web app, fuzz test for the sync server                                                                                                                     | done, tested                                                                                                                                                                                     |
| Deployment                                                                                                                                                                               | live: <https://mirro.rd-labs.workers.dev>; runbook in `docs/07-deploy.md`                                                                                                                        |

## Test logins

Use the demo accounts under "Try it", or the eval hook: `POST /api/eval/session` returns a board and four tokens (owner, editor, commenter, viewer), enabled only when `EVAL_ENABLED=true`. You can also register any account at `/` (password of 10+ characters).

## AI usage log

| Date   | Tool        | Used for                                                                                                                              | What I checked / changed                                                                                                                                                                                                      |
| ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 21 Dec | Claude Code | Requirements breakdown, plan, scaffold, sync server + tests                                                                           | Reviewing each module as written; docs in `docs/`                                                                                                                                                                             |
| 22 Dec | Claude Code | API service, JWT helper, REST→CRDT object endpoints, contract tests, Dockerfile                                                       | Its tests caught a real bug (PATCH reset w/h/text through zod defaults), fixed in `packages/shared/src/objects.ts`                                                                                                            |
| 23 Dec | Claude Code | Web canvas, own Yjs provider, offline, comments, cursors, undo; headless-browser QA scripts                                           | Browser tests found a presence bug after reconnect (awareness clock) and a use-before-define risk; fixed. A test hook (`window.__mirro`) exists in dev builds only                                                            |
| 24 Dec | Claude Code | AI worker (queue, provider chain, fallback engines, atomic apply), AI panel, security pass, e2e + smoke scripts, ARCHITECTURE.md      | Tests caught: cluster count too low for 9 notes (fixed the heuristic); stale jobs in a shared DB made a test flaky (test now drains until its own job completes). Reviewed the prompt-injection and idempotency paths by hand |
| 26 Dec | Claude Code | Deployment check over the Railway MCP, API proxy Worker, redeploys, live smoke/load/browser checks, demo accounts, docs               | Live checks caught: "Create board" failing before workspaces had loaded; eval hooks not answering on the web link; `npm run migrate` not reading `.env`. All fixed                                                            |
| 27 Dec | Claude Code | Undoable AI edits, version history, design critique, comment threads and notifications, share links, large-board speedups, live tests | Live tests run after each push. A new API test first failed on the shared registration rate limit (test fixed). Requester undo after someone else's undo and redo does nothing: known limit of Yjs undo                       |
| 27 Dec | Claude Code | Export, templates, voice notes, Redis pub/sub for sync; restored the CSP headers                                                      | Found that an earlier performance commit had removed the CSP headers (restored). Two live replicas were not verified in time (test machine lost network), so live went back to one                                            |

## Docs

Planning and design are in [`docs/`](docs/): requirements, plan v1, gap analysis, plan v2, security, SDLC/testing, deploy runbook.
[`ARCHITECTURE.md`](ARCHITECTURE.md) is the design overview; `docs/walkthrough-notes.md` and `docs/08-submission-summary.md` are for the review.
