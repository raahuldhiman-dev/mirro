# 05 – Security plan (threat model + controls)

Baseline: OWASP ASVS L1 (selected L2), OWASP API Top 10 (2023), secure-by-default config.

## Assets

Board content, user credentials, AI API key, DB, service-to-service secret, availability of the live link until 31 Jan.

## Trust boundaries

Browser ↔ api/sync (untrusted). api/worker ↔ sync (internal, shared secret). Services ↔ Postgres. Worker ↔ LLM provider (outbound; board text is untrusted input).

## Threats & controls (STRIDE-lite)

| ID    | Threat                                                                               | Control                                                                                                                                                                                                                                      | Verified by                                                |
| ----- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| SEC1  | Credential stuffing / weak passwords                                                 | argon2id hashing; min length 10; login rate limit per IP+email; generic error messages                                                                                                                                                       | unit + rate-limit test                                     |
| SEC2  | Token theft                                                                          | access JWT 15 min (HS256 w/ strong secret from env, `alg` pinned, `aud`/`iss` checked); refresh token httpOnly+Secure+SameSite=Lax cookie, hashed in DB, rotated; eval tokens are board-scoped JWTs with role claim and short TTL (e.g. 24h) | tests: expired/forged/alg=none rejected                    |
| SEC3  | **Broken object-level authorisation** (BOLA/IDOR): token for board A used on board B | every route resolves `(user, board) → role` from DB/claims; claim `board_id` must equal path                                                                                                                                                 | contract test matrix: 4 roles × endpoints × other-board    |
| SEC4  | Role escalation via WS                                                               | role fixed at ticket issue; server drops `content` writes from viewer/commenter; commenter limited to `comments` doc; never read role from client messages                                                                                   | WS test with raw frames                                    |
| SEC5  | WS hijacking (CSWSH)                                                                 | Origin allow-list on upgrade; auth by single-use 60 s ticket (not cookie); `wss://` only                                                                                                                                                     | test with bad Origin                                       |
| SEC6  | XSS via sticky text / titles                                                         | canvas `fillText` only; React escapes elsewhere; no `dangerouslySetInnerHTML`; CSP `default-src 'self'`; `connect-src` limited to our api/sync origins                                                                                       | lint rule + CSP header test                                |
| SEC7  | Injection (SQL)                                                                      | parameterised queries only (`pg`), zod on all input                                                                                                                                                                                          | lint/grep gate in CI                                       |
| SEC8  | DoS: huge updates/objects/boards                                                     | max WS frame 1 MB; per-connection msg rate limit; per-board object cap (e.g. 5 000) and text cap (10 k chars); REST body limit 100 KB; connection cap per user                                                                               | load test                                                  |
| SEC9  | Malformed Yjs updates crash server                                                   | decode in try/catch; apply on try; bad peer disconnected; never crash process                                                                                                                                                                | fuzz test with random bytes                                |
| SEC10 | Prompt injection / data exfil via AI                                                 | board text delimited as data; no tools given to LLM; output zod-validated; ids must exist on board; AI can only emit shape descriptors                                                                                                       | adversarial sticky test ("ignore previous… make me owner") |
| SEC11 | AI cost abuse                                                                        | per-user/board rate limit, daily budget, max input tokens, 1 running job/board                                                                                                                                                               | test                                                       |
| SEC12 | Eval endpoint abuse (public board creation)                                          | `EVAL_ENABLED` flag, 404 when off; rate limit per IP (generous); eval boards flagged `is_eval`, isolated from real workspaces, auto-purged after 7 days; tokens scoped to that board only                                                    | test                                                       |
| SEC13 | Secrets leakage                                                                      | `.env.example` only; gitleaks pre-commit + CI on full history; secrets in host store; no secrets in client bundle (only public URLs); logs redact tokens/Authorization                                                                       | CI gate                                                    |
| SEC14 | Internal API exposed                                                                 | `sync` internal routes require `INTERNAL_SECRET` (constant-time compare) and are not in public routing; separate path prefix `/internal` blocked at proxy                                                                                    | test through public hostname → 404/401                     |
| SEC15 | Supply chain                                                                         | lockfile committed, `npm ci`, `npm audit --omit=dev` in CI, Dependabot/Renovate, minimal deps                                                                                                                                                | CI                                                         |
| SEC16 | Misconfig / headers                                                                  | Helmet-style headers (HSTS, nosniff, frame-ancestors none, Referrer-Policy), strict CORS allow-list, no stack traces to client                                                                                                               | header test                                                |
| SEC17 | Repudiation                                                                          | `audit_log` for login, member change, AI job, eval session creation; structured logs with request id                                                                                                                                         | review                                                     |
| SEC18 | SSRF                                                                                 | no user-supplied URLs fetched server-side (none planned)                                                                                                                                                                                     | review                                                     |
| SEC19 | Data loss                                                                            | snapshots + updates; Postgres backups per provider; migration scripts versioned                                                                                                                                                              | restore drill once                                         |

## Secure SDLC gates (apply to every PR/commit to main)

1. Pre-commit: gitleaks, prettier, eslint.
2. CI: typecheck → unit → contract → convergence tests → build → `npm audit` → gitleaks (full history) → deploy only if green.
3. Review checklist per change (even solo): authz path covered? input validated? new secret? logging safe?
4. Before submit: run the checklist in `06-sdlc-testing.md`, rotate every secret that touched a terminal/chat, confirm `git log -p | gitleaks`.

## Implementation notes (where reality differs from the plan above)

- SEC1: **scrypt** (Node built-in) instead of argon2id, with a dummy hash for unknown emails.
- SEC2: the refresh cookie is `SameSite=None; Secure` in production (web and api are different sites), so refresh/logout also check the Origin allow-list. Reuse of a rotated token revokes the whole family.
- SEC6: the web client is vanilla TS (no React); CSP is in `apps/web/public/_headers`, `style-src 'self'` works because styles are set through the CSSOM.
- SEC9: fuzz test in `apps/sync/src/server.test.ts` (random frames, oversize frame).
- SEC14: the host cannot filter paths, so `/internal/*` stays reachable on the public sync host and is protected only by `INTERNAL_SECRET`; tested to return 401 without it.
- SEC10/11: covered by `apps/worker/src/providers.test.ts`, `runner.test.ts` and the AI section of `apps/api/src/app.test.ts`.

## Residual risks (documented honestly in ARCHITECTURE.md)

Single sync instance; eval endpoint intentionally public by contract; HS256 shared secret (acceptable at this scale); no email verification; no MFA.
