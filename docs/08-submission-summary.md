# Submission summary (3 lines, <= 600 characters)

Mirro is a realtime collaborative whiteboard: infinite canvas, six object types, four roles, offline-merge editing, cursors, undo, version history, share links, threaded comments, and an AI that clusters, diagrams, summarises and critiques designs.
Built as a TypeScript monorepo: Yjs sync server as single writer per board, Fastify API (JWT, REST-to-CRDT eval hooks), Postgres job queue and an async AI worker whose provider chain always falls back to deterministic engines.
Next: run the Redis-backed sync on two instances live, an offline app shell, server-checked comment writes.
