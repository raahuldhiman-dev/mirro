# 06 – SDLC, testing & traceability

## SDLC mapping (compressed to 7 days, solo)

| Phase          | What we do                                                                                                   | Artefact             |
| -------------- | ------------------------------------------------------------------------------------------------------------ | -------------------- |
| Requirements   | Extract, classify explicit/derived/assumed                                                                   | `01-requirements.md` |
| Design         | Plan v1 → adversarial review → Plan v2; threat model                                                         | `02`–`05`            |
| Implementation | Trunk-based, small commits, conventional messages (`feat:`, `fix:`, `test:`, `docs:`), feature flags via env | git history          |
| Verification   | Test pyramid below, run in CI                                                                                | CI logs              |
| Deployment     | CI/CD to staging=prod (single env), health checks, rollback = redeploy previous image                        | workflows            |
| Maintenance    | Live until 31 Jan: uptime ping, log review, free-tier limits calendar                                        | README ops section   |
| Traceability   | Every requirement ID → test or manual check (matrix below)                                                   | this file            |

Definition of Done per feature: code + tests + works on the **live URL** + README status updated + AI usage logged.

## Test strategy

| Level            | Tooling                                      | Must cover                                                                                                 |
| ---------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unit             | vitest                                       | zod schemas, permission fn, fractional index, AI response validation, fallback engines                     |
| Contract         | vitest + supertest/fetch vs running stack    | T1–T5 exact shapes, status codes, role matrix, other-board access                                          |
| CRDT convergence | vitest, N in-memory Yjs clients + real WS    | concurrent edits, offline merge, REST+WS interleaving, restart recovery                                    |
| Load             | k6 or node script                            | 50–100 concurrent users doing POST/PATCH on one board, then GET count == expected, WS clients all converge |
| E2E              | Playwright (3 browser contexts)              | create on A appears on B/C; offline toggle; viewer cannot edit; AI cluster visible                         |
| Security         | scripted                                     | SEC3, 4, 5, 9, 10, 14 cases from `05-security.md`                                                          |
| Live smoke       | Playwright against production URL, incognito | run before submit and after every deploy                                                                   |

## Traceability matrix

| Req        | Verified by                                                   |
| ---------- | ------------------------------------------------------------- |
| F1         | E2E pan/zoom beyond viewport                                  |
| F2, T6, T7 | convergence + load tests; E2E multi-browser                   |
| F3         | offline convergence test + E2E toggle offline                 |
| F4–F6      | worker integration test (LLM mocked + fallback) + E2E on live |
| F7         | contract test creates each of 6 types, renders in E2E         |
| F8, D1     | role matrix contract test + WS frame test                     |
| F9         | auth/workspace/board API tests                                |
| A1–A6      | deployed 4 services; ARCHITECTURE diagram; health checks      |
| A3, D4     | restart test: kill sync, reload board, state identical        |
| T1–T5, D7  | contract tests, flag-off 404 test                             |
| S3–S4      | git log by day; gitleaks full-history                         |
| S5–S6      | live smoke in incognito                                       |
| S7–S9      | pre-submit checklist                                          |

## Pre-submit checklist (Sat 26 / Sun 27)

- [ ] Re-read brief on the portal; diff against `01-requirements.md`
- [ ] Contract tests pass against **production URL** with `EVAL_ENABLED=true`
- [ ] 3 incognito browsers: live collaboration, offline merge, AI features all work
- [ ] gitleaks clean on full history; all keys rotated if ever exposed
- [ ] README (setup, `.env.example`, test logins, feature status, AI usage log) and ARCHITECTURE complete
- [ ] Repo public; commits on each of the days
- [ ] Hosting plan verified through 31 Jan (no trial expiries, DB size limits)
- [ ] Walkthrough rehearsal: explain sync flow, persistence/compaction, permission enforcement, AI worker, each trade-off, from memory
- [ ] 3-line summary ≤ 600 chars ready

## AI usage log (maintain from Day 1)

Format in README: date · tool · what for · what I changed/understood. Keep honest; it feeds the walkthrough.
