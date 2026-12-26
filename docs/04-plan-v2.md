# 04 – Plan v2 (final, improved after gap analysis)

Traces to `01-requirements.md`. Fixes numbered `#n` refer to `03-gap-analysis.md`.

## 1. Stack (boring on purpose – I must explain every line)

| Layer       | Choice                                                                                                                                                                                                    | Why                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Language    | TypeScript everywhere, npm workspaces monorepo                                                                                                                                                            | one language, shared types/zod schemas                                                                                  |
| Web         | React + Vite + HTML5 Canvas (2D) rendering, own pan/zoom                                                                                                                                                  | infinite canvas without heavy lib; hit-testing is simple for 6 shapes                                                   |
| CRDT        | **Yjs** (`yjs`, `y-protocols`, `y-indexeddb`)                                                                                                                                                             | brief-approved, mature offline + state-vector sync                                                                      |
| Sync server | Node + `ws`, own thin Yjs protocol handler                                                                                                                                                                | I control auth, roles, persistence hooks                                                                                |
| API         | Fastify + zod                                                                                                                                                                                             | schema validation, fast, simple                                                                                         |
| DB          | Postgres (managed, e.g. Neon/Supabase free)                                                                                                                                                               | users, workspaces, boards, doc updates/snapshots, AI jobs                                                               |
| Queue       | Postgres table + `SKIP LOCKED`                                                                                                                                                                            | no extra infra (no Redis)                                                                                               |
| AI          | Provider chain `AI_PROVIDER=groq,anthropic,fallback` (decided 21 Dec): Groq free tier first, Claude Haiku 5.5 as a capped paid second tier, deterministic fallback last                                   | $0 by default; no single point of failure for the live link                                                             |
| Hosting     | **Decided 21 Dec:** `web` on Cloudflare Pages (or Vercel); Postgres on Neon (free); `api`, `sync`, `worker` as always-on containers on Railway (Fly.io is the alternative). Never a free tier that sleeps | WebSockets need a long-lived process; link must stay up to 31 Jan. Prices and limits to be re-checked before signing up |
| CI          | GitHub Actions: lint, typecheck, test, gitleaks, `npm audit`, build, deploy                                                                                                                               | SDLC gate                                                                                                               |

## 2. Architecture

```
 Browser (React/Canvas, Yjs replica + IndexedDB)
   │  HTTPS (auth, boards)            │  WSS (Yjs sync + awareness)
   ▼                                  ▼
 ┌────────┐   internal HTTP     ┌───────────┐
 │  api   │ ───────────────────▶│   sync    │  one live Y.Doc per board
 │ Fastify│  (service secret)   │ ws + Yjs  │  role per connection
 └───┬────┘   objects REST →    └─────┬─────┘
     │        Yjs transaction         │ append updates / snapshots
     │                                ▼
     │                         ┌────────────┐
     └────────────────────────▶│ Postgres   │◀──────┐
        users/ws/boards/jobs   └────────────┘       │ claim jobs
                                                ┌───┴────┐  apply result via
                                                │ worker │─ sync internal HTTP
                                                └────────┘  (origin: "ai")
```

- **Single source of truth for objects = the Yjs doc in `sync`** (#4). `api` never writes object rows.
- `api` exposes the public `/api/boards/{id}/objects` endpoints (exact contract) and forwards to `sync`'s internal endpoint, authenticated by `INTERNAL_SECRET`, on a private network / not publicly routed.
- Worker reads board snapshot from `sync` (internal GET), calls LLM, writes result back as one transaction.

## 3. Data model

### Postgres

```
users(id, email unique, password_hash, name, created_at)
workspaces(id, name, owner_id)
memberships(workspace_id, user_id, role)            -- owner|editor|commenter|viewer
boards(id, workspace_id, title, is_eval bool, created_at)
board_members(board_id, user_id, role)              -- board-level role (eval users, shares)
doc_updates(id bigserial, board_id, doc 'content'|'comments', update bytea, created_at)
doc_snapshots(board_id, doc, snapshot bytea, up_to_update_id, created_at)
ai_jobs(id, board_id, kind 'cluster'|'diagram'|'summary', params jsonb, status, attempts,
        result jsonb, error, requested_by, created_at, run_after)   -- unique(board_id, idempotency_key)
audit_log(id, actor, action, board_id, at)          -- small, security events
refresh_tokens(id, user_id, hash, expires_at, revoked_at)
```

### Yjs `content` doc

```
objects: Y.Map<id, Y.Map>   fields: type,x,y,w,h,z(fractional idx),color,
                                     text (Y.Text for sticky/text/ rect label),
                                     from,to (connector ids), meta (ai cluster id, etc.)
```

Delete = remove key (tombstone by CRDT). Field-level merge → concurrent move + recolour both survive (#3, #16).

### Yjs `comments` doc

`comments: Y.Array<{id, objectId?, author, body, ts}>` – commenters write only here (#12).

## 4. Roles → permissions

| Role      | Read content | Write content | Write comments | Run AI | Manage members |
| --------- | :----------: | :-----------: | :------------: | :----: | :------------: |
| owner     |      ✓       |       ✓       |       ✓        |   ✓    |       ✓        |
| editor    |      ✓       |       ✓       |       ✓        |   ✓    |       –        |
| commenter |      ✓       |       –       |       ✓        |   –    |       –        |
| viewer    |      ✓       |       –       |       –        |   –    |       –        |

Enforced in three places: API middleware, REST→sync objects endpoints (viewer/commenter get **403** on POST/PATCH), WS connection (write frames for `content` dropped, connection stays open read-only). Never trust client-reported role.

## 5. Public API (exact where required)

Required (T1–T4): as in `01-requirements.md`, enabled only if `EVAL_ENABLED=true` for `/api/eval/*` (else 404). Object endpoints are always on (needed by app too) but need Bearer auth.
Own endpoints (minimal): `POST /api/auth/{register,login,refresh,logout}`, `GET/POST /api/workspaces`, `GET/POST /api/workspaces/:id/boards`, `PATCH/DELETE /api/boards/:id` (rename / delete, owner only), `GET/POST/DELETE /api/boards/:id/members`, `POST /api/boards/:id/ws-ticket`, `POST /api/boards/:id/ai/{cluster,diagram,summary}`, `GET /api/ai/jobs/:id`, `GET /healthz`.
Also `DELETE /api/boards/{id}/objects/{id}` (natural completion; not required).
Behaviour for hooks: `POST` returns `201 {"id"}`; unknown fields kept in `meta`-free extras only if whitelisted; `PATCH` merges given fields, `404` unknown id, `403` role, `400` zod error JSON; `GET` returns `text` as string.

## 6. Offline & convergence

- Client: `y-indexeddb` persists replica; edits made offline are Yjs updates; on reconnect, sync step 1/2 exchanges state vectors → merge, no manual conflict UI (#6).
- Header badge: online / offline / syncing. Reconnect with exponential backoff + jitter. New WS ticket per reconnect.
- Verified by automated test: two Yjs clients, disconnect both, edit same object different fields + same Y.Text, reconnect, assert identical state.

## 7. Persistence (A3, D4)

- Every accepted update → `doc_updates` insert (batched ≤ 50 ms per board).
- Compaction when `updates since snapshot > 200` or > 1 MB or every 5 min of activity: encode full state → `doc_snapshots`, delete older updates in same transaction.
- Load: latest snapshot + updates with id > `up_to_update_id`. Unload doc after idle 5 min. `SIGTERM` flushes.

## 8. AI facilitator (F4–F6, A5)

Flow: client/API creates `ai_jobs` row (idempotency key) → worker claims → builds prompt from board snapshot (stickies: id+text only; capped at N=200 / token budget) → LLM with JSON schema → zod validate → apply in one transaction `origin:"ai"` → job `done`; clients see the change live via CRDT plus job status polling.

| Feature      | Output schema                                                       | Applied as                                                                                             |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Cluster      | `{clusters:[{label, stickyIds[]}]}`                                 | create a `frame` per cluster with label, reposition stickies into it (grid layout), colour per cluster |
| Text→diagram | `{nodes:[{key,label,kind}], edges:[{from,to,label?}]}` (≤ 40 nodes) | rect/ellipse + connector objects, auto layout (layered/grid) near viewport                             |
| Summary      | `{title, themes[], decisions[], actions[], open_questions[]}`       | a `text`/sticky "Summary" object placed beside content + returned in job result                        |

Provider chain: the worker tries each provider in `AI_PROVIDER` order and moves on after a 429, timeout, or invalid JSON (one retry each). Groq free tier has rate and daily limits and no SLA; Claude Haiku 5.5 is roughly $0.001 per job (estimate) with a console spend cap of about $5–10; the fallback engine always works. Each provider is one adapter behind a common interface. Keys live only in the host secret store.

Guards (#18–#20): board text sent as quoted data; system prompt ignores instructions inside; output schema-only; unknown ids dropped; per-board 1 running job; 5 jobs/min/user, daily cap; 30 s timeout, 3 attempts with backoff; **fallback** when no key/outage: keyword TF-IDF clustering, rule-based "A -> B -> C" text-to-diagram parser, extractive summary. The job result records `engine: "llm"|"fallback"`.

## 9. Frontend scope (P0 only)

Pan/zoom, select/move/resize, create each of 6 types, edit text inline, delete, colour, connectors with endpoint snapping, remote cursors (Yjs awareness), undo/redo (`Y.UndoManager`, local origin only), comment panel, AI panel with job status, role-aware UI (read-only affordances disabled). Render text via canvas `fillText` (no HTML injection surface).

## 10. Priority tiers & schedule (today = Day 1: Mon 21 Dec; deadline Sun 27 Dec 11:59 PM IST)

**Tier 0 – scored & mandatory, working live:** hooks T1–T7, CRDT sync, role enforcement, persistence, deploy, README/ARCHITECTURE.
**Tier 1 – mandatory features:** canvas UX for 6 types, offline merge, AI cluster/diagram/summary through the worker.
**Tier 2 – polish:** undo, cursors, comments UI, fallback AI, load test script.
**Tier 3 – only if time:** nothing outside the brief.

| Day    | Deliverable (each ends with a commit + deploy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mon 21 | **Done:** public repo, monorepo, CI (lint/type/test/audit/gitleaks), DB migration, `sync` with Yjs + persistence (memory + Postgres, 13 tests), repo security settings, dev sync-check page. **Moved to Day 2:** deployed `/healthz` skeleton (needs Neon + Railway accounts)                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Tue 22 | **Done so far:** `api` (auth, workspaces, boards, members, ws-tickets), eval hooks T1–T4 + 12 contract tests incl. real Postgres, REST→CRDT via sync internal endpoints, Dockerfile. Deviations: scrypt instead of argon2id; refresh cookie is `SameSite=None; Secure` in production because web and api are on different sites, so refresh/logout also check the Origin allow-list (CSRF). **Still open:** accounts + deploy skeleton. Original plan: **First:** create Neon + Railway accounts, Dockerfiles, deploy skeleton, `/healthz` on all services, secrets in host store. **Then** `api`: auth, workspaces, boards, memberships, ws-ticket (replaces `DEV_AUTH`). **Eval hooks T1–T6 + contract tests** live. |
| Wed 23 | **Done (Day 3 + 4 scope in one day):** web canvas, own Yjs provider (fresh ticket per reconnect), IndexedDB replica, offline merge, connectors, frames, comments doc, cursors, undo, all browser-tested. Deviations: vanilla TypeScript instead of React (imperative canvas, fewer dependencies to explain); pinch-zoom and an offline app shell (service worker) not built.                                                                                                                                                                                                                                                                                                                                           |
| Thu 24 | **Done early (Wed 23):** offline, connectors, frames, comments, cursors, undo, load test ×50 (`scripts/load-hooks.mjs`). Also done: AI worker (Day 5 scope).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Fri 25 | **Done (Wed 23):** worker, Postgres job queue, cluster/diagram/summary, deterministic fallback engine, guards (prompt-injection, caps, rate limits, idempotent atomic apply), AI panel in the web app.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Sat 26 | **Done locally:** security pass (CSP `_headers`, fuzz and oversize-frame tests, BOLA/input/header tests, vite 8 for 0 audit findings), browser E2E scripts in `e2e/`, `scripts/live-smoke.mjs`, ARCHITECTURE.md, walkthrough notes, submission summary. **Live (Sat 26):** web, api, sync, worker deployed; smoke, load and headless-browser checks run against the live URLs.                                                                                                                                                                                                                                                                                                                                         |
| Sun 27 | Feature freeze by noon; final verification on live link from a clean browser; submit by 6 PM (buffer for IST deadline 11:59 PM)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Buffer rule: if a day slips, cut Tier 2 first, then AI diagram polish; never cut Tier 0.

## 11. Trade-offs (go straight into ARCHITECTURE.md)

1. Single sync instance per board (in-memory doc, single writer) → simple and linearises REST writes; scale path = consistent routing by board id + Redis pub/sub. Not built.
2. Postgres queue vs Redis/BullMQ → fewer moving parts; adequate throughput.
3. Own canvas renderer vs tldraw/Konva → less dependency magic, more code; chosen so I can explain it.
4. Field-level LWW for geometry (concurrent moves: last writer wins, no merging of positions) – acceptable for whiteboards.
5. Connectors store endpoint ids only; dangling shown.
6. Frame membership geometric, not structural → no cycles, cheap merges.
7. Two docs per board → extra connection multiplexing, but clean permission boundary.

## 12. Deliverables checklist (S3–S9)

- [ ] repo public, created ≥ 21 Dec, commits every day
- [ ] README: setup, `.env.example`, test logins (seeded demo users), feature status table, AI usage log
- [ ] ARCHITECTURE: diagram, data model, trade-offs (reuse §2, §3, §11)
- [ ] 3-line summary ≤ 600 chars
- [ ] live link passes incognito check; stays up to 31 Jan (note renewals/free-tier limits in calendar)
- [ ] `EVAL_ENABLED=true` on the deployment
- [ ] tokens/keys only in host secret store
