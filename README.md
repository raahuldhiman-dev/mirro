# Mirro

Realtime collaborative whiteboard with an AI facilitator. Infinite canvas, conflict-free multi-user editing (Yjs CRDT), offline merge, role-based access, and an async AI worker (cluster stickies, text → diagram, summarise).

> Status: **feature complete and live at <https://mirro.rd-labs.workers.dev>.** Sync, persistence, API, eval test hooks, the web canvas (pan/zoom, six object types, connectors, frames, comments, cursors, undo, offline merge, board rename/delete, Share dialog) and the AI facilitator (cluster, text to diagram, summarise; per flow or on a selection) work. Deployment steps: `docs/07-deploy.md`. Design: [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Try it

Open <https://mirro.rd-labs.workers.dev>.

### AI usage log

| Date   | Tool        | Used for                                                                                                                         | What I checked / changed                                                                                                                                                                                                      |
| ------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 21 Dec | Claude Code | Requirements breakdown, plan, scaffold, sync server + tests                                                                      | Reviewing each module as written; docs in `docs/`                                                                                                                                                                             |
| 22 Dec | Claude Code | API service, JWT helper, REST→CRDT object endpoints, contract tests, Dockerfile                                                  | Its tests caught a real bug (PATCH reset w/h/text through zod defaults), fixed in `packages/shared/src/objects.ts`                                                                                                            |
| 23 Dec | Claude Code | Web canvas, own Yjs provider, offline, comments, cursors, undo; headless-browser QA scripts                                      | Browser tests found a presence bug after reconnect (awareness clock) and a use-before-define risk; fixed. A test hook (`window.__mirro`) exists in dev builds only                                                            |
| 24 Dec | Claude Code | AI worker (queue, provider chain, fallback engines, atomic apply), AI panel, security pass, e2e + smoke scripts, ARCHITECTURE.md | Tests caught: cluster count too low for 9 notes (fixed the heuristic); stale jobs in a shared DB made a test flaky (test now drains until its own job completes). Reviewed the prompt-injection and idempotency paths by hand |
| 26 Dec | Claude Code | Deployment check over the Railway MCP, API proxy Worker, redeploys, live smoke/load/browser checks, demo accounts, docs          | Live checks caught: "Create board" failing before workspaces had loaded; eval hooks not answering on the web link; `npm run migrate` not reading `.env`. All fixed                                                            |

## Docs

Planning and design are in [`docs/`](docs/): requirements, plan v1, gap analysis, plan v2, security, SDLC/testing, deploy runbook.
[`ARCHITECTURE.md`](ARCHITECTURE.md) is the design overview; `docs/walkthrough-notes.md` and `docs/08-submission-summary.md` are for the review.
