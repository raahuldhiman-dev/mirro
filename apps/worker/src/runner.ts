import {
  MAX_AI_STICKIES,
  diagramParams,
  type AiJob,
  type AiJobStore,
  type BatchBody,
  type BatchOp,
  type ClusterOutput,
  type DiagramOutput,
  type SummaryOutput,
} from '@mirro/shared';
import { NonRetryableError } from './fallback.js';
import {
  planCluster,
  planDiagram,
  planSummary,
  sanitizeClusters,
  sanitizeDiagram,
} from './plan.js';
import { runChain, type AiInput, type Provider } from './providers.js';

export interface BoardObject {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
  text: string;
  /** Set on objects the AI created (cluster frames, summary sticky). */
  ai?: string;
}

/** The worker never touches the Yjs doc directly: it reads and writes through the sync service. */
export interface SyncClient {
  getObjects(boardId: string): Promise<BoardObject[]>;
  apply(
    boardId: string,
    body: BatchBody,
  ): Promise<{ applied: boolean; ids: Record<string, string> }>;
}

export interface RunnerDeps {
  store: AiJobStore;
  sync: SyncClient;
  chain: Provider[];
  log?: (msg: string, extra?: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

const clip = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);
const backoff = (attempts: number) => 2000 * 3 ** Math.max(0, attempts - 1);

/** Runs one claimed job end to end and records the outcome. Never throws. */
/** Delete ops for what an earlier run of the same AI action left behind. */
const removeAi = (objs: BoardObject[], kind: 'cluster' | 'summary'): BatchOp[] =>
  objs.filter((o) => o.ai === kind).map((o) => ({ op: 'delete' as const, id: o.id }));

export async function processJob(job: AiJob, d: RunnerDeps): Promise<void> {
  const log = d.log ?? (() => undefined);
  try {
    const objs = await d.sync.getObjects(job.boardId);
    let input: AiInput;
    let accept: (parsed: unknown) => void = () => undefined;
    let toOps: (output: unknown) => { ops: BatchOp[]; info: Record<string, unknown> };

    if (job.kind === 'cluster') {
      const stickies = objs
        .filter((o) => o.type === 'sticky' && !o.ai && o.text.trim())
        .sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
        .slice(0, MAX_AI_STICKIES);
      if (stickies.length < 2)
        throw new NonRetryableError('Need at least 2 sticky notes with text');
      input = { stickies: stickies.map((s) => ({ id: s.id, text: clip(s.text, 300) })) };
      toOps = (out) => {
        const clean = sanitizeClusters(out as ClusterOutput, new Set(stickies.map((s) => s.id)));
        return {
          // a re-run replaces the previous AI frames instead of stacking new ones on top
          ops: [...removeAi(objs, 'cluster'), ...planCluster(stickies, clean)],
          info: {
            clusters: clean.clusters.map((c) => ({ label: c.label, count: c.stickyIds.length })),
          },
        };
      };
    } else if (job.kind === 'diagram') {
      const p = diagramParams.safeParse(job.params);
      if (!p.success) throw new NonRetryableError('Describe the diagram as text');
      input = { text: p.data.text };
      accept = (out) => {
        if (!sanitizeDiagram(out as DiagramOutput).nodes.length) throw new Error('empty diagram');
      };
      toOps = (out) => {
        const clean = sanitizeDiagram(out as DiagramOutput);
        return {
          ops: planDiagram(clean, objs),
          info: { nodes: clean.nodes.length, edges: clean.edges.length },
        };
      };
    } else {
      const items = objs
        .filter((o) => o.type !== 'connector' && !o.ai && o.text.trim())
        .sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
        .slice(0, MAX_AI_STICKIES);
      if (!items.length) throw new NonRetryableError('The board has no text to summarise');
      input = { items: items.map((o) => ({ id: o.id, type: o.type, text: clip(o.text, 300) })) };
      toOps = (out) => ({
        ops: [
          ...removeAi(objs, 'summary'),
          ...planSummary(
            out as SummaryOutput,
            objs.filter((o) => o.ai !== 'summary'),
          ),
        ],
        info: { summary: out },
      });
    }

    const r = await runChain(d.chain, job.kind, input, accept, d.sleep);
    const { ops, info } = toOps(r.output);
    // One transaction in the sync service; job.id makes a retry after a crash a no-op.
    const applied = await d.sync.apply(job.boardId, { jobId: job.id, ops });
    await d.store.complete(job.id, {
      engine: r.engine,
      skipped: r.skipped,
      kind: job.kind,
      applied: applied.applied,
      created: ops.filter((o) => o.op === 'create').length,
      ...info,
    });
    log(
      `job ${job.id} ${job.kind} done via ${r.engine}${r.skipped.length ? ` (skipped: ${r.skipped.join('; ')})` : ''}`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'unknown error';
    const final = e instanceof NonRetryableError;
    log(`job ${job.id} failed${final ? ' (final)' : ''}: ${msg}`);
    await d.store.fail(job.id, msg, backoff(job.attempts), final);
  }
}

/** Claims and processes at most one job. Returns false when the queue was empty. */
export async function runOnce(d: RunnerDeps): Promise<boolean> {
  const job = await d.store.claim();
  if (!job) return false;
  await processJob(job, d);
  return true;
}

export class Worker {
  private stopped = false;
  private loop: Promise<void> | null = null;
  constructor(
    private d: RunnerDeps,
    private pollMs = 1000,
  ) {}

  start() {
    this.loop = (async () => {
      while (!this.stopped) {
        let worked = false;
        try {
          worked = await runOnce(this.d);
        } catch (e) {
          this.d.log?.('claim failed', e); // DB hiccup: keep the loop alive
        }
        if (!worked) await new Promise((r) => setTimeout(r, this.pollMs));
      }
    })();
  }

  /** Finishes the job in flight, then stops. */
  async stop() {
    this.stopped = true;
    await this.loop;
  }
}

export function httpSyncClient(
  baseUrl: string,
  secret: string,
  f: typeof fetch = fetch,
): SyncClient {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await f(baseUrl + path, {
      method,
      headers: { 'x-internal-secret': secret, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`sync ${method} ${path} -> ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  return {
    async getObjects(boardId) {
      const j = await call('GET', `/internal/boards/${boardId}/objects`);
      return (j.objects ?? []) as BoardObject[];
    },
    async apply(boardId, body) {
      return (await call('POST', `/internal/boards/${boardId}/apply`, body)) as {
        applied: boolean;
        ids: Record<string, string>;
      };
    },
  };
}
