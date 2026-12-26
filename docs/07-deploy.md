# 07 – Deploy runbook (Neon + Railway)

Goal for today: `api`, `sync`, `worker` live with `/healthz`, eval hooks working against the public URL.
`web` (Cloudflare Pages) comes after the canvas exists. Do the steps in order; each ends with a check.

## 0. Generate secrets locally (never commit, never paste into chat)

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # run twice
```

First value = `JWT_SECRET`, second = `INTERNAL_SECRET`. Keep them in a password manager. They go only into Railway variables.

## 1. Neon (Postgres)

1. neon.com → sign up → create project `mirro`, region closest to the Railway region you pick (e.g. both in EU or both in US east).
2. Copy the **pooled-or-direct connection string** (`postgresql://…?sslmode=require`).
3. Apply the schema from your machine (the URL stays in your shell only):

   ```bash
   DATABASE_URL='postgresql://…?sslmode=require' npm run migrate
   ```

   Expect: `applied 001_init.sql` (or "migrations up to date").

4. Check free-tier limits (storage, compute hours, auto-suspend) before relying on it until 31 Jan. Scale-to-zero only adds a short first-query delay; it does not lose data.

## 2. Railway (three always-on services from this repo)

Railway needs a paid plan to avoid sleeping/trial expiry: check the current plan and credit limits and confirm they cover running until 31 Jan.

1. railway.com → New Project → Deploy from GitHub repo → `mirro`.
2. Create **three services** from the same repo. For each, Settings → check the root `railway.json` is picked up (Dockerfile build, health check `/healthz`).
3. Variables (set per service; `SERVICE` selects which app the shared Dockerfile runs):

| Variable          | sync                    | api                                              | worker                |
| ----------------- | ----------------------- | ------------------------------------------------ | --------------------- |
| `SERVICE`         | `sync`                  | `api`                                            | `worker`              |
| `NODE_ENV`        | `production`            | `production`                                     | `production`          |
| `PORT`            | `4001`                  | `4000`                                           | `4002`                |
| `DATABASE_URL`    | Neon URL                | Neon URL                                         | Neon URL              |
| `JWT_SECRET`      | same value as api       | secret #1                                        | –                     |
| `INTERNAL_SECRET` | secret #2               | same as sync                                     | same as sync          |
| `ALLOWED_ORIGINS` | web origin (see step 4) | web origin                                       | –                     |
| `SYNC_URL`        | –                       | `http://sync.railway.internal:4001` (see note 1) | same                  |
| `EVAL_ENABLED`    | –                       | `true`                                           | –                     |
| `AI_PROVIDER`     | –                       | –                                                | optional (see note 2) |

Note 2: with no AI variables the worker uses the built-in deterministic engines, so the AI features work with zero keys and zero cost. To use an LLM, set `AI_PROVIDER=groq,anthropic,fallback` and `GROQ_API_KEY` and/or `ANTHROPIC_API_KEY` on the **worker only**. A failing or rate-limited provider falls through to the next one and finally to the built-in engine.

Note 1: Railway private networking uses `<service-name>.railway.internal`; use the exact service name you gave the sync service.

4. Networking: generate a **public domain** for `api` and `sync`. Not for `worker`.
   - `ALLOWED_ORIGINS` needs the web origin, which does not exist yet. Until the web app is deployed set it to `https://placeholder.invalid`; update it when Cloudflare Pages gives you a URL. (Hooks and tests do not need it: it only affects browsers.)
5. Deploy all three. Wait for green health checks.

## 3. Verify (from any machine, ideally a phone on mobile data = "incognito, no help")

```bash
API=https://<api-domain>   SYNC=https://<sync-domain>
curl -s $API/healthz            # {"ok":true,"service":"api"}
curl -s $SYNC/healthz           # {"ok":true,"service":"sync","docs":0}
curl -s -o /dev/null -w "%{http_code}\n" $SYNC/internal/boards/x/objects   # must be 401 (secret required)
curl -s -X POST $API/api/eval/session | head -c 150                          # board_id + tokens
node scripts/load-hooks.mjs $API 50 5                                       # OK … all present, viewer blocked
```

Then restart the `sync` service in Railway and re-run only the GET from the load script's board (or re-run the script: it creates a fresh board) to confirm the doc survives a restart (D4).

## 3b. Web app (Cloudflare Workers static assets)

`apps/web/worker.js` forwards `/api/*` and `/healthz` to the api (`API_ORIGIN` in `wrangler.jsonc`), and production builds always call their own origin (`apps/web/src/api.ts`). `VITE_SYNC_URL` is baked in at build time from `apps/web/.env.production` (committed, no secrets). If a Railway domain changes, edit those two files. `ALLOWED_ORIGINS` on api and sync must be the web origin.

```bash
npm run build:web && npx wrangler deploy
```

Cloudflare Workers Builds also builds and deploys on every push to `main`, reading the same file.

## 4. Known deployment risks

- `/internal/*` on the sync service is publicly reachable (Railway has no path-blocking proxy). It is protected only by `INTERNAL_SECRET` (constant-time compare, ≥16 chars). Use a long random secret. Fix later by putting a thin proxy in front, or moving internal calls to a separate private-only port.
- A rotated `JWT_SECRET` invalidates all tokens including eval tokens already handed out.
- After any secret that touched a terminal or chat: rotate before submitting.
- Cookie: production sets `SameSite=None; Secure`, so the api must be served over HTTPS (Railway does this).

## 5. After deploy

- Update README "Deployment" row and the plan's Day 2 line with the real status.
- Put the public api URL and the date in a calendar reminder for the 31 Jan expiry check.
