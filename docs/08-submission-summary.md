# Submission summary (3 lines, <= 600 characters)

Mirro is a realtime collaborative whiteboard: infinite canvas, six object types, four roles, offline-merge editing, comments, cursors, undo, and an AI facilitator that clusters stickies, turns text into diagrams and summarises the board.
Built as a TypeScript monorepo: Yjs sync server as single writer per board, Fastify API (JWT, REST-to-CRDT eval hooks), Postgres job queue and an async AI worker whose provider chain always falls back to deterministic engines.
Next: Redis pub/sub to scale sync, an offline app shell, one-click undo for AI edits, invites for people without an account.
