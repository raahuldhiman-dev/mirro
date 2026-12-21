# 01 – Requirements (source of truth)

Source: Round 2 brief, "Mirro: a realtime collaborative whiteboard with an AI facilitator" (Full Stack Developer, Scale).
Anything not in the brief is labelled **ASSUMPTION** or **DERIVED** and must never displace an explicit item.

## A. Explicit functional requirements (from the brief)

| ID  | Requirement                                                                                         | Mandatory? |
| --- | --------------------------------------------------------------------------------------------------- | ---------- |
| F1  | Infinite canvas web client                                                                          | Yes        |
| F2  | Many people edit at once **without conflicts** (CRDT; Yjs or Automerge)                             | Yes        |
| F3  | **Offline edits merge cleanly** on reconnect                                                        | Yes        |
| F4  | AI facilitator: **cluster sticky notes**                                                            | Yes        |
| F5  | AI facilitator: **turn text into diagrams**                                                         | Yes        |
| F6  | AI facilitator: **summarise the board**                                                             | Yes        |
| F7  | Object types: `sticky, rect, ellipse, text, connector, frame`                                       | Yes        |
| F8  | Four roles per board: owner, editor, commenter, viewer (implied by the four tokens + "permissions") | Yes        |
| F9  | API: auth, workspaces, permissions                                                                  | Yes        |

## B. Explicit architecture requirements

| ID  | Requirement                                               |
| --- | --------------------------------------------------------- |
| A1  | Web client (canvas)                                       |
| A2  | Realtime sync server (CRDT)                               |
| A3  | Persistence: **snapshots + incremental updates**          |
| A4  | API service (auth, workspaces, permissions)               |
| A5  | **Async** AI worker (separate from request path)          |
| A6  | "Multiple services" – these are distinct deployable units |

## C. Test hooks (must match EXACTLY; enabled by an env flag on the deployment)

| ID  | Contract                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1  | `POST /api/eval/session` → creates a board with four users, returns `{"board_id","owner_token","editor_token","commenter_token","viewer_token"}` |
| T2  | `GET /api/boards/{board_id}/objects` → `{"objects":[{"id","type","x","y","w","h","text",...}]}`                                                  |
| T3  | `POST /api/boards/{board_id}/objects` body `{"type":"sticky\|rect\|ellipse\|text\|connector\|frame","x","y","w","h","text"}` → `{"id"}`          |
| T4  | `PATCH /api/boards/{board_id}/objects/{id}` updates fields                                                                                       |
| T5  | Auth header: `Authorization: Bearer <token>`                                                                                                     |
| T6  | T2–T4 go through **the same CRDT** as the canvas → open browsers see changes live                                                                |
| T7  | Tests call these **from many users at once**, then open the board in **several browsers** (→ concurrency, convergence, no lost writes)           |

## D. Submission / process requirements

| ID  | Requirement                                                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------- |
| S1  | Deadline **Sun 27 Dec 2026, 11:59 PM IST**. No late submissions. Links lock on submit.                          |
| S2  | Solo. Any stack / any AI tool, but author must **understand every line** (20-min AI walkthrough = 50% of score) |
| S3  | **Public** GitHub repo created **after 21 Dec 12 AM**, commits spread across the 5 days                         |
| S4  | No secrets in repo **or history**                                                                               |
| S5  | Live link works in incognito, with no help from me, **up until 31 Jan**                                         |
| S6  | Mandatory items count **only if they work on the live link**                                                    |
| S7  | README.md: setup, `.env.example`, test logins, feature status, AI usage log                                     |
| S8  | ARCHITECTURE.md: diagram, data model, trade-offs                                                                |
| S9  | 3-line summary ≤ 600 chars (what it does, how built, what next) – seeds the AI interview                        |
| S10 | Required endpoints and tool names kept exactly                                                                  |
| S11 | Scoring is step-wise: each requirement scores independently → partial credit matters                            |

## E. Derived requirements (needed to satisfy the above)

| ID  | Derived from | Requirement                                                                                              |
| --- | ------------ | -------------------------------------------------------------------------------------------------------- |
| D1  | F8, T5       | Role enforcement server-side on REST **and** WebSocket (viewer cannot write; commenter can only comment) |
| D2  | T7           | Concurrent REST writes to one board must not lose updates or corrupt the doc                             |
| D3  | F3           | Client keeps a local replica (IndexedDB) and syncs state-vector diff on reconnect                        |
| D4  | A3           | Doc survives sync-server restart (load = latest snapshot + updates after it)                             |
| D5  | A5           | AI jobs queued, retried, idempotent; results applied back through the CRDT                               |
| D6  | S5, S6       | Deploy a working skeleton on Day 1–2, not at the end                                                     |
| D7  | T1           | Eval flag OFF → `/api/eval/*` returns 404                                                                |

## F. Assumptions (flagged, revisit if the full brief says otherwise)

- AS1: Brief's "Read full brief" page was not provided; only the summary above is known. **Re-read it on the portal before building** and diff against this file.
- AS2: Human users sign in with email+password (the brief only says "auth").
- AS3: Eval tokens are opaque-to-the-tester bearer strings; format is ours.
- AS4: Commenter "comments" are a feature of ours (sticky-attached or free comments) – brief gives no UI spec.
- AS5: Fields beyond `id,type,x,y,w,h,text` (e.g. `color`, `from`, `to`, `z`) are ours.

## G. Explicit non-goals (stay grounded)

Video/voice, mobile apps, templates marketplace, billing, SSO/OAuth, export to PDF, version-history UI, presence beyond cursors. Do not build before every item in A–D works live.
