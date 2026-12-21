# 03 – Counter-review of Plan v1 (gaps, risks, fixes)

Each finding is traced to a requirement ID from `01-requirements.md`. "Fix" is adopted in Plan v2.

## Brief violations (must fix)

| #   | Gap in v1                               | Violates                                           | Fix in v2                                                                                                                                                            |
| --- | --------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Sync + API + AI in one process          | A2, A4, A5, A6 ("multiple services", async worker) | Four deployables: `web`, `api`, `sync`, `worker`                                                                                                                     |
| 2   | AI runs inline on click                 | A5, D5                                             | Job table + worker polling with `FOR UPDATE SKIP LOCKED`; client gets status via CRDT/SSE                                                                            |
| 3   | Objects as Y.Array of JSON              | F2, T7                                             | Y.Map of id → Y.Map of fields. Array-of-JSON replaces whole elements → concurrent edits to different fields of one object lose data; PATCH becomes read-modify-write |
| 4   | REST writes to DB table, then broadcast | **T6**                                             | REST is a thin client of the sync server: applies a Yjs transaction to the live doc; the CRDT is the only source of truth for objects                                |
| 5   | "Save whole doc every N seconds"        | A3, D4                                             | Append every Yjs update to `doc_updates`; compact into `doc_snapshots` by size/count threshold; load = snapshot + tail; flush on shutdown                            |
| 6   | No offline design                       | F3, D3                                             | `y-indexeddb` local replica, reconnect handshake with state-vector sync, offline banner, test with network throttling                                                |
| 7   | Roles only on REST                      | F8, D1                                             | Server authenticates WS at upgrade, per-connection role; viewer/commenter write frames dropped                                                                       |
| 8   | No eval hooks                           | T1–T7                                              | Dedicated task, env-flag gated, Day-1 priority, contract tests                                                                                                       |
| 9   | SQLite + Vercel                         | S5, A3                                             | Vercel can't hold WebSockets or long-lived processes. Use Postgres (managed) + container host for `sync`/`worker`; Vercel/static only for `web`                      |
| 10  | Deploy on Day 5                         | S6, D6                                             | Deploy skeleton Day 1–2; CI deploys on every merge to main                                                                                                           |
| 11  | Manual-only testing                     | S2, quality                                        | Unit + contract + multi-client convergence + Playwright smoke in CI                                                                                                  |

## Missing parts

| #   | Missing                         | Why it matters                                                      | Fix                                                                                                                                                                                                |
| --- | ------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12  | Commenter model                 | F8: commenter ≠ viewer. A single doc cannot enforce "only comments" | Two Y.Docs per board: `content` (objects) and `comments`. Commenter may write only `comments` doc                                                                                                  |
| 13  | Concurrent REST writes          | T7                                                                  | Sync server is the single writer per board (one in-memory Y.Doc per board). Node is single-threaded → transactions serialise naturally. No distributed locking at this scale; documented trade-off |
| 14  | Connector integrity             | F7                                                                  | Connector stores `from`/`to` object ids; deleted endpoints render as dangling, not crash. Moving a shape reroutes at render time, not stored                                                       |
| 15  | Z-order / frames                | F7                                                                  | Fractional-index string `z` per object; frame membership computed geometrically at render (no stored parent → no cycles/conflicts)                                                                 |
| 16  | Text editing under concurrency  | F2                                                                  | Sticky/text `text` field is a `Y.Text`, but REST `text` accepts/returns plain string (set = replace in transaction)                                                                                |
| 17  | Eval load shape                 | T7                                                                  | Rate limits must exempt/raise for eval tokens; Postgres pool sizing; update batching on persistence; WS broadcast fan-out test with ≥50 clients                                                    |
| 18  | AI output safety                | F4–F6                                                               | Force JSON schema output, validate with zod, cap node count, apply as one CRDT transaction tagged `origin: ai`, so it's one undo step and clearly attributed                                       |
| 19  | AI robustness / cost            | S5 (must stay up to 31 Jan)                                         | Per-board and per-user rate limit, daily budget, timeout, retry/backoff, **deterministic non-LLM fallback** for clustering (TF-IDF + k-means-ish) so feature works with no key / on outage         |
| 20  | Prompt injection via board text | Security                                                            | Board text passed as delimited data, system prompt says never follow it; output is schema-validated so injected text can't call tools or change roles                                              |
| 21  | Workspaces                      | F9                                                                  | `workspaces`, `memberships(role)`, `boards.workspace_id`; board-level role overrides for eval users                                                                                                |
| 22  | Token handling                  | Security                                                            | Short-lived access JWT + httpOnly refresh cookie for humans; WS auth by ticket (short-lived, single-use) not by long-lived token in URL                                                            |
| 23  | Deliverables                    | S7–S9                                                               | README, ARCHITECTURE, AI usage log maintained from Day 1, not reconstructed on Day 7                                                                                                               |
| 24  | Walkthrough readiness           | S2 (50% of score)                                                   | Keep the codebase small and conventional; each module has a header comment on why; maintain `docs/walkthrough-notes.md`; no code I can't explain                                                   |
| 25  | Secrets in history              | S4                                                                  | gitleaks pre-commit + CI; `.env.example` only; first commit made clean                                                                                                                             |
| 26  | Repo date rule                  | S3                                                                  | Create repo today (21 Dec, after 12 AM – OK), commit daily with meaningful messages; no history rewriting that collapses days                                                                      |

## Risks (ranked)

1. **Eval-hook contract mismatch** (unknown exact validation/error codes/field names) → mitigate: accept both `text` and absent fields, return 4xx with JSON errors, lenient on extra fields, PATCH merges partials; re-read full brief.
2. **WS hosting** free-tier sleeping → live link "must work without you": use a host without cold-sleep (or a keep-alive ping + health check); decide Day 1.
3. **Scope** (4 services + AI + offline in 5 days) → strict priority tiers in v2; cut AI-diagram polish before cutting any mandatory item.
4. **Walkthrough**: AI-generated code I can't explain → review each module on the day it's written.
5. **Single sync instance** = SPOF/scale ceiling → acknowledged trade-off; sticky routing by board id documented as the scale path.

## Things deliberately NOT added (grounding check)

OAuth/SSO, email verification flows, billing, board export, history UI, mobile. None are in the brief.
