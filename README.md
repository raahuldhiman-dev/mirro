# Mirro

Realtime collaborative whiteboard with an AI facilitator. Infinite canvas, conflict-free multi-user editing (Yjs CRDT), offline merge, role-based access, and an async AI worker (cluster stickies, text → diagram, summarise).

> Status: **Day 1 of build.** Sync server and persistence work and are tested; API, canvas, AI worker are not built yet. See the feature table.

## Services

| Service | Path              | Role                                                                                    |
| ------- | ----------------- | --------------------------------------------------------------------------------------- |
| web     | `apps/web`        | Canvas client (not started)                                                             |
| api     | `apps/api`        | Auth, workspaces, permissions, test hooks (stub: `/healthz`)                            |
| sync    | `apps/sync`       | Yjs WebSocket server, one live doc per board, snapshot + incremental-update persistence |
| worker  | `apps/worker`     | Async AI jobs (stub: `/healthz`)                                                        |
| shared  | `packages/shared` | Roles/permissions and zod schemas used by every service                                 |

## Setup

```bash
cp .env.example .env          # fill in values; never commit .env
docker compose up -d          # local Postgres
npm install
npm run migrate               # apply db/migrations
npm run dev:sync              # sync server on :4001
npm test                      # unit + websocket tests
npm run lint && npm run typecheck
```

Use `DEV_AUTH=true` locally only; it is a Day-1 stand-in that lets a WebSocket pick its role with `?dev_role=` and is removed once API-issued tickets exist.

## Feature status

| Feature                                                                     | Status                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Yjs sync server, per-board docs, read-only enforcement for viewer/commenter | done, tested                                                                         |
| Persistence: append updates + snapshot compaction + restart recovery        | done, tested (memory store); Postgres store written, to be verified against Postgres |
| DB schema + migrations                                                      | written                                                                              |
| API: auth, workspaces, permissions                                          | not started                                                                          |
| Test hooks `/api/eval/session`, `/api/boards/{id}/objects`                  | not started                                                                          |
| Canvas client                                                               | not started                                                                          |
| Offline merge in client                                                     | not started                                                                          |
| AI worker (cluster, diagram, summary)                                       | not started                                                                          |
| Deployment                                                                  | not started                                                                          |

## Test logins

To be added when auth exists.

## AI usage log

| Date   | Tool        | Used for                                                    | What I checked / changed                          |
| ------ | ----------- | ----------------------------------------------------------- | ------------------------------------------------- |
| 21 Dec | Claude Code | Requirements breakdown, plan, scaffold, sync server + tests | Reviewing each module as written; docs in `docs/` |

## Docs

Planning and design are in [`docs/`](docs/): requirements, plan v1, gap analysis, plan v2, security, SDLC/testing.
`ARCHITECTURE.md` is written once the services exist.
