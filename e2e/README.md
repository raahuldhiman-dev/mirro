# Browser end-to-end checks

These scripts drive real headless Chromium against a running stack (api :4000, sync :4001, worker, web :5173).
They create their own eval boards, so they are safe to re-run. They were written for the
`browser-automation` runner (`--script` takes a default-exported `async (page) => result`), but any
Playwright-compatible harness that calls `run(page)` works.

| Script                          | What it proves                                                                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `01-realtime-offline-merge.mjs` | REST-seeded object visible, live UI edits reach peers, viewer cannot write, offline edits merge on reconnect                                                                        |
| `02-roles-and-reconnect.mjs`    | Roles, cursors and presence, comments, undo, reconnect after a real server outage                                                                                                   |
| `03-canvas-interactions.mjs`    | Drag, resize, connectors, frame drag moves children, concurrent typing in one sticky                                                                                                |
| `04-signup-flow.mjs`            | Human flow: register, create board, add sticky, reload, sign out, sign in                                                                                                           |
| `05-ai-facilitator.mjs`         | Cluster, text-to-diagram and summarise through the UI; viewer has no AI button                                                                                                      |
| `07-every-button.mjs`           | Clicks every board button (7 tools, colours, Delete, undo/redo, zoom, Fit, offline, comments, 3 AI actions) and checks the effect                                                   |
| `06-production-build-csp.mjs`   | The built app works under the strict production CSP (serve `apps/web/dist` with the `_headers` CSP; build with `VITE_SYNC_URL=ws://localhost:4001`, `vite preview` forwards `/api`) |

Scripts 01-05 use the dev-only `window.__mirro` hook (stripped from production builds), so run them against `vite`.
Run: `node <browser-automation>/browser.mjs http://localhost:5173/ --script e2e/05-ai-facilitator.mjs`

For a node-only check of a deployed URL (no browser needed): `npm run smoke -- <api-url> <sync-url>`.

`08-share.mjs`: two real accounts. The owner invites the guest from the Share dialog; the guest sees the board under "Shared with you" with only their role; promotion and removal take effect.

`10-board-crud.mjs`: create two boards with the same name, rename inline, delete with two clicks, and check both survive a reload.

`09-ai-selection.mjs`: select some notes, and Group notes / Write summary use only those; the AI panel says whether it is using the selection or the whole board.
