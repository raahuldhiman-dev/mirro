# 02 – Plan v1 (first draft, deliberately naive)

Kept for the record; it is critiqued in `03-gap-analysis.md` and superseded by `04-plan-v2.md`.

## Stack

TypeScript monorepo. React + a canvas lib for the client. Node `ws` server running Yjs. Express API with SQLite. OpenAI-style call for AI inside the API. Deploy everything to one Vercel project.

## Services

1. `web` – React canvas.
2. `server` – Express: auth, boards, objects REST, and WebSocket Yjs sync in the same process.
3. AI – a function in the same process that calls the LLM when the user clicks "AI".

## Flow

- Objects stored in a Y.Array of plain JSON objects.
- REST object endpoints write to the DB table, then broadcast.
- Save the whole Y.Doc to the DB every N seconds.
- Roles checked in the REST layer.
- JWT in localStorage.

## Schedule

Day 1 canvas · Day 2 sync · Day 3 auth · Day 4 AI · Day 5 deploy and docs.

## Test plan

Click around manually.
