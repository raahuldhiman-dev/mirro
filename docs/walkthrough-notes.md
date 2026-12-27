# Walkthrough notes (20 minutes)

The walkthrough is an AI-led conversation about my own code. These notes are my map: where each decision lives and what I would say if asked "why".

## 1. Order of the tour (suggested)

1. **Big picture (2 min):** `ARCHITECTURE.md` §1. Four services; the CRDT is the source of truth; REST is a thin client of sync.
2. **CRDT and sync (4 min):** `apps/sync/src/docs.ts`, `server.ts`, `objects.ts`. Per-board in-memory doc, role check on each frame, persistence log + snapshot.
3. **Auth (3 min):** `packages/shared/src/jwt.ts`, `apps/api/src/app.ts` (`boardRole`, refresh rotation, ws-ticket), `apps/sync/src/auth.ts`.
4. **Offline and the client (3 min):** `apps/web/src/provider.ts`, `model.ts`, `board.ts`.
5. **AI (5 min):** `apps/worker/src/runner.ts`, `providers.ts`, `fallback.ts`, `plan.ts`; `apps/sync/src/objects.ts#applyBatch`; `packages/shared/src/jobs.ts`.
6. **Testing and security (3 min):** `apps/api/src/app.test.ts`, `apps/sync/src/server.test.ts`, `docs/05-security.md`, `scripts/live-smoke.mjs`.

## 2. Questions I should be able to answer

| Question                                               | Answer in one breath                                                                                                                                                                                       | Where                                                       |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Why Yjs and not OT / last-write-wins documents?        | Offline merge is a hard requirement; Yjs merges field edits and text and converges without a central ordering.                                                                                             | `docs.ts`                                                   |
| Why two docs per board?                                | Per-doc permissions: commenters write comments but never content.                                                                                                                                          | `roles.ts` `canWriteDoc`                                    |
| How do REST writes and WebSocket clients not conflict? | REST goes through the same in-memory doc in sync, so there is one writer; Yjs merges the rest.                                                                                                             | `objects.ts`, `server.ts` internal routes                   |
| What happens if two clients move the same sticky?      | Field-level last writer wins; different fields both survive.                                                                                                                                               | `model.ts`                                                  |
| Why a ticket for WebSockets?                           | Browsers cannot set headers on a WebSocket; a 60 s single-use ticket with the role baked in avoids cookies and CSWSH.                                                                                      | `auth.ts`, `app.ts`                                         |
| How can a viewer not write?                            | The sync server drops content frames from viewer/commenter regardless of what the client does; the UI also disables tools.                                                                                 | `server.ts`, test "viewer and commenter writes are dropped" |
| What does refresh-token reuse detection do?            | A rotated token being replayed means theft: the whole family is revoked.                                                                                                                                   | `repo.ts`, test "refresh"                                   |
| How is an AI job made safe to retry?                   | The batch is applied in one Yjs transaction and the job id is stored in the doc, so a replay is a no-op.                                                                                                   | `applyBatch`, `runner.test.ts`                              |
| What if the LLM is down or hostile?                    | Chain moves on after 429/invalid JSON; the deterministic fallback is always last; ids are intersected with real ids.                                                                                       | `providers.ts`, `plan.ts`                                   |
| Why Postgres as queue?                                 | `SKIP LOCKED` is enough for this load; one fewer service to run.                                                                                                                                           | `jobs.ts`                                                   |
| How does an AI edit stay undoable for everyone?        | It is one Yjs transaction tagged by a job id in `aijobs`; every editor's UndoManager records that live update as one step.                                                                                 | `model.ts`, `provider.ts`, `applyBatch`                     |
| Why does a Worker sit in front of the api?             | One origin: the refresh cookie is first-party (works in private windows) and `/api/eval/*` answers on the app's own link.                                                                                  | `apps/web/worker.js`, `wrangler.jsonc`                      |
| What would you do with another week?                   | Run two sync instances live, server-checked comment writes, email invitations, a service-worker shell.                                                                                                     | `ARCHITECTURE.md` §8                                        |
| Who creates a notification?                            | The sync service, when a connected person adds a comment; the sender comes from the verified ticket, and only people with board access can receive one.                                                    | `notify.ts`                                                 |
| How does a share link stop working when revoked?       | The guest token carries the link id, checked on every request, and the board's sockets are closed so everyone is re-authorised.                                                                            | `app.ts` links routes                                       |
| What makes 2,000 objects fast?                         | Compressed first sync, only on-screen objects drawn, cached sort order and word wrap, no text or shadows when zoomed far out.                                                                              | `server.ts`, `render.ts`                                    |
| Can the AI critique change my board?                   | No. It only writes to the comments document.                                                                                                                                                               | `applyAiComments`, `runner.ts`                              |
| How does restore work without breaking the CRDT?       | `apps/sync/src/versions.ts`: the live doc is edited to match the saved state (delete extras, patch the rest, keep ids). It is a normal update, so peers and offline replicas converge, and it is undoable. |

## 3. Honest weak spots (say them before being asked)

- Single sync instance. Fine for the brief, not for scale.
- `/internal/*` is on the public sync host, protected only by a secret.
- scrypt instead of the planned argon2id; vanilla TS instead of React.
- No pinch-zoom, no offline reload (no service worker). No email invitations (share links instead). Redis support is built but live runs one instance.
- The AI fallback engine is simple on purpose (keyword clustering); quality depends on the notes having shared words.
- I used an AI coding assistant heavily; the README log lists what it did and the bugs the tests caught (PATCH defaults, presence clock, etc.).

## 4. Demo script (live link)

1. `POST /api/eval/session`, open owner and viewer in two browsers: edit in one, see the other; viewer tools disabled.
2. "Work offline" in one, edit both sides, reconnect: both edits survive.
3. Add 6 stickies, AI > Cluster: frames appear on both screens.
4. AI > Text to diagram: `(Start) -> Plan -> Build -> (Ship)`.
5. AI > Summarise.
6. AI > Review design on the diagram: comments appear on the weak spots.
7. Comment with an @mention; the other user's bell lights up; reply and resolve.
8. History > Save version, change things, Restore: both screens go back.
9. Share > Create link, open it in a private window, then revoke it.
10. `npm run smoke -- <api> <sync>`: 18 checks.
