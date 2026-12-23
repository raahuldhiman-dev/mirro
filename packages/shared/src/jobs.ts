import { randomUUID } from 'node:crypto';
import type { AiKind } from './ai.js';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface AiJob {
  id: string;
  boardId: string;
  kind: AiKind;
  params: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  result: Record<string, unknown> | null;
  error: string | null;
  idempotencyKey: string;
  createdAt: Date;
}

export interface EnqueueInput {
  boardId: string;
  kind: AiKind;
  params: Record<string, unknown>;
  idempotencyKey: string;
  /** users.id (uuid) when a real user asked; null for board-token (eval) callers */
  requestedBy: string | null;
}

export type EnqueueResult =
  { ok: true; job: AiJob; created: boolean } | { ok: false; reason: 'busy' };

export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 90_000;

/** Queue + status storage used by the api (enqueue/read) and the worker (claim/complete/fail). */
export interface AiJobStore {
  /** Same (board, idempotencyKey) returns the existing job instead of creating another. */
  enqueue(i: EnqueueInput): Promise<EnqueueResult>;
  get(id: string): Promise<AiJob | null>;
  countForBoardSince(boardId: string, since: Date): Promise<number>;
  /** Atomically takes the next due job (queued, or running with an expired lease). */
  claim(now?: Date): Promise<AiJob | null>;
  complete(id: string, result: Record<string, unknown>): Promise<void>;
  /** Re-queues with backoff until MAX_ATTEMPTS, then marks failed. `final` skips the retries. */
  fail(id: string, error: string, backoffMs: number, final?: boolean): Promise<void>;
}

/** Just enough of pg.Pool for the store: lets shared stay free of a pg dependency. */
export interface Queryable {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

type Row = Record<string, unknown>;
const toJob = (r: Row): AiJob => ({
  id: r.id as string,
  boardId: r.board_id as string,
  kind: r.kind as AiKind,
  params: (r.params as Record<string, unknown>) ?? {},
  status: r.status as JobStatus,
  attempts: Number(r.attempts),
  result: (r.result as Record<string, unknown> | null) ?? null,
  error: (r.error as string | null) ?? null,
  idempotencyKey: r.idempotency_key as string,
  createdAt: new Date(r.created_at as string),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgJobStore implements AiJobStore {
  constructor(private db: Queryable) {}

  async enqueue(i: EnqueueInput): Promise<EnqueueResult> {
    const existing = await this.db.query(
      'SELECT * FROM ai_jobs WHERE board_id = $1 AND idempotency_key = $2',
      [i.boardId, i.idempotencyKey],
    );
    if (existing.rows[0]) return { ok: true, job: toJob(existing.rows[0]), created: false };
    try {
      const r = await this.db.query(
        `INSERT INTO ai_jobs (board_id, kind, params, idempotency_key, requested_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [
          i.boardId,
          i.kind,
          JSON.stringify(i.params),
          i.idempotencyKey,
          i.requestedBy && UUID.test(i.requestedBy) ? i.requestedBy : null,
        ],
      );
      return { ok: true, job: toJob(r.rows[0]!), created: true };
    } catch (e) {
      // 23505 = unique violation. Either the one-active-job-per-board index or a racing
      // duplicate idempotency key; tell them apart by looking the key up again.
      if ((e as { code?: string }).code === '23505') {
        const again = await this.db.query(
          'SELECT * FROM ai_jobs WHERE board_id = $1 AND idempotency_key = $2',
          [i.boardId, i.idempotencyKey],
        );
        if (again.rows[0]) return { ok: true, job: toJob(again.rows[0]), created: false };
        return { ok: false, reason: 'busy' };
      }
      throw e;
    }
  }

  async get(id: string) {
    if (!UUID.test(id)) return null;
    const r = await this.db.query('SELECT * FROM ai_jobs WHERE id = $1', [id]);
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async countForBoardSince(boardId: string, since: Date) {
    const r = await this.db.query(
      'SELECT count(*)::int AS n FROM ai_jobs WHERE board_id = $1 AND created_at >= $2',
      [boardId, since],
    );
    return Number(r.rows[0]?.n ?? 0);
  }

  async claim() {
    // Jobs whose lease expired after the last allowed attempt are dead: fail them.
    await this.db.query(
      `UPDATE ai_jobs SET status = 'failed', error = COALESCE(error, 'worker lost the job')
       WHERE status IN ('queued','running') AND run_after <= now() AND attempts >= $1`,
      [MAX_ATTEMPTS],
    );
    // SKIP LOCKED: several workers can poll at once without taking the same job.
    // run_after doubles as the lease: a crashed worker's job becomes claimable again.
    const r = await this.db.query(
      `UPDATE ai_jobs SET status = 'running', attempts = attempts + 1,
              run_after = now() + ($1 || ' milliseconds')::interval
       WHERE id = (
         SELECT id FROM ai_jobs
         WHERE status IN ('queued','running') AND run_after <= now() AND attempts < $2
         ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING *`,
      [String(LEASE_MS), MAX_ATTEMPTS],
    );
    return r.rows[0] ? toJob(r.rows[0]) : null;
  }

  async complete(id: string, result: Record<string, unknown>) {
    await this.db.query(
      `UPDATE ai_jobs SET status = 'done', result = $2, error = NULL WHERE id = $1`,
      [id, JSON.stringify(result)],
    );
  }

  async fail(id: string, error: string, backoffMs: number, final = false) {
    await this.db.query(
      `UPDATE ai_jobs
       SET status = CASE WHEN $5 OR attempts >= $4 THEN 'failed' ELSE 'queued' END,
           error = $2,
           run_after = now() + ($3 || ' milliseconds')::interval
       WHERE id = $1`,
      [id, error.slice(0, 500), String(backoffMs), MAX_ATTEMPTS, final],
    );
  }
}

/** In-memory twin of PgJobStore with the same rules, for tests without a database. */
export class MemoryJobStore implements AiJobStore {
  jobs = new Map<string, AiJob & { runAfter: number }>();

  async enqueue(i: EnqueueInput): Promise<EnqueueResult> {
    for (const j of this.jobs.values()) {
      if (j.boardId === i.boardId && j.idempotencyKey === i.idempotencyKey) {
        return { ok: true, job: { ...j }, created: false };
      }
    }
    for (const j of this.jobs.values()) {
      if (j.boardId === i.boardId && (j.status === 'queued' || j.status === 'running')) {
        return { ok: false, reason: 'busy' };
      }
    }
    const job = {
      id: randomUUID(),
      boardId: i.boardId,
      kind: i.kind,
      params: i.params,
      status: 'queued' as JobStatus,
      attempts: 0,
      result: null,
      error: null,
      idempotencyKey: i.idempotencyKey,
      createdAt: new Date(),
      runAfter: Date.now(),
    };
    this.jobs.set(job.id, job);
    return { ok: true, job: { ...job }, created: true };
  }
  async get(id: string) {
    const j = this.jobs.get(id);
    return j ? { ...j } : null;
  }
  async countForBoardSince(boardId: string, since: Date) {
    return [...this.jobs.values()].filter((j) => j.boardId === boardId && j.createdAt >= since)
      .length;
  }
  async claim(now = new Date()) {
    const due = [...this.jobs.values()]
      .filter(
        (j) => (j.status === 'queued' || j.status === 'running') && j.runAfter <= now.getTime(),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const j of due) {
      if (j.attempts >= MAX_ATTEMPTS) {
        j.status = 'failed';
        j.error ??= 'worker lost the job';
        continue;
      }
      j.status = 'running';
      j.attempts++;
      j.runAfter = now.getTime() + LEASE_MS;
      return { ...j };
    }
    return null;
  }
  async complete(id: string, result: Record<string, unknown>) {
    const j = this.jobs.get(id);
    if (j) Object.assign(j, { status: 'done', result, error: null });
  }
  async fail(id: string, error: string, backoffMs: number, final = false) {
    const j = this.jobs.get(id);
    if (!j) return;
    j.error = error.slice(0, 500);
    j.status = final || j.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
    j.runAfter = Date.now() + backoffMs;
  }
}
