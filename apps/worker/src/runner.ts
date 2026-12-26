import {
  MAX_AI_STICKIES,
  diagramParams,
  type AiJob,
  type AiJobStore,
  type BatchBody,
  type BatchOp,
  type ClusterOutput,
  type CommentsBody,
  type CritiqueOutput,
  type DiagramOutput,
  type SummaryOutput,
} from '@mirro/shared';
import { NonRetryableError } from './fallback.js';
import {
  planCluster,
  planCritique,
  planDiagram,
  planSummary,
  bounds,
  sanitizeClusters,
  sanitizeDiagram,
  poolSmallFlows,
  splitFlows,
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
  /** Connector endpoints (object ids). */
  from?: string;
  to?: string;
}

/** The worker never touches the Yjs doc directly: it reads and writes through the sync service. */
export interface SyncClient {
  getObjects(boardId: string): Promise<BoardObject[]>;
  apply(
    boardId: string,
    body: BatchBody,
  ): Promise<{ applied: boolean; ids: Record<string, string> }>;
  comment(boardId: string, body: CommentsBody): Promise<{ applied: boolean }>;
}

export interface RunnerDeps {
  store: AiJobStore;
  sync: SyncClient;
  chain: Provider[];
  log?: (msg: string, extra?: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_FLOWS = 5;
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
    type Plan = {
      input: AiInput;
      accept?: (parsed: unknown) => void;
      toOps: (output: unknown) => { ops: BatchOp[]; info: Record<string, unknown> };
    };
    const plans: Plan[] = [];
    const byId = new Map(objs.map((o) => [o.id, o]));
    /** The arrows inside one flow, written as step text -> step text (with the arrow's label). */
    const linksOf = (flow: BoardObject[]) => {
      const ids = new Set(flow.map((o) => o.id));
      return objs
        .filter((c) => c.type === 'connector' && c.from && c.to && ids.has(c.from) && ids.has(c.to))
        .slice(0, 100)
        .map((c) => ({
          from: clip(byId.get(c.from!)!.text, 80),
          to: clip(byId.get(c.to!)!.text, 80),
          label: c.text.trim() ? clip(c.text, 40) : undefined,
        }));
    };
    // Cluster and summary run once per separate flow on the board (see splitFlows).
    const picked = Array.isArray((job.params as { ids?: unknown } | null)?.ids)
      ? new Set((job.params as { ids: string[] }).ids)
      : null;
    // a selection is one flow by the user's own choice; otherwise the board is split into flows
    const flows = picked?.size
      ? [objs.filter((o) => picked.has(o.id) && o.type !== 'connector' && !o.ai)]
      : splitFlows(objs)
          .map((f) => f.filter((o) => !o.ai))
          .filter((f) => f.length)
          .sort((x, y) => y.length - x.length)
          .slice(0, MAX_FLOWS);
    flows.sort((x, y) => Math.min(...x.map((o) => o.x)) - Math.min(...y.map((o) => o.x)));

    if (job.kind === 'critique') {
      await reviewDesign(job, d, objs, picked, linksOf);
      return;
    }

    if (job.kind === 'cluster') {
      const isNote = (o: BoardObject) => o.type === 'sticky' && !!o.text.trim();
      const perFlow = poolSmallFlows(flows, isNote, 2)
        .map((f) =>
          f
            .filter(isNote)
            .sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
            .slice(0, MAX_AI_STICKIES),
        )
        .filter((st) => st.length >= 2);
      if (!perFlow.length) throw new NonRetryableError('Need at least 2 sticky notes with text');
      perFlow.forEach((stickies, fi) =>
        plans.push({
          input: { stickies: stickies.map((s) => ({ id: s.id, text: clip(s.text, 300) })) },
          toOps: (out) => {
            const clean = sanitizeClusters(
              out as ClusterOutput,
              new Set(stickies.map((s) => s.id)),
            );
            return {
              ops: planCluster(stickies, clean, `f${fi}_`),
              info: {
                clusters: clean.clusters.map((c) => ({
                  label: c.label,
                  count: c.stickyIds.length,
                })),
              },
            };
          },
        }),
      );
    } else if (job.kind === 'diagram') {
      const p = diagramParams.safeParse(job.params);
      if (!p.success) throw new NonRetryableError('Describe the diagram as text');
      plans.push({
        input: { text: p.data.text },
        accept: (out) => {
          if (!sanitizeDiagram(out as DiagramOutput).nodes.length) throw new Error('empty diagram');
        },
        toOps: (out) => {
          const clean = sanitizeDiagram(out as DiagramOutput);
          return {
            ops: planDiagram(clean, objs, clip(p.data.text, 60)),
            info: { nodes: clean.nodes.length, edges: clean.edges.length },
          };
        },
      });
    } else {
      const hasText = (o: BoardObject) => !!o.text.trim();
      const perFlow = poolSmallFlows(flows, hasText, 3)
        .map((f) => ({
          all: f,
          items: f
            .filter((o) => o.text.trim())
            .sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
            .slice(0, MAX_AI_STICKIES),
        }))
        .filter((f) => f.items.length);
      if (!perFlow.length) throw new NonRetryableError('The board has no text to summarise');
      perFlow.forEach((f, fi) =>
        plans.push({
          input: {
            links: linksOf(f.all),
            items: f.items.map((o) => ({ id: o.id, type: o.type, text: clip(o.text, 300) })),
          },
          toOps: (out) => {
            const bb = bounds(f.all)!;
            return {
              // one flow: beside it (as before). several: under each flow, so notes never overlap the next one
              ops: planSummary(
                out as SummaryOutput,
                objs.filter((o) => o.ai !== 'summary'),
                `summary${fi}`,
                perFlow.length > 1 ? { x: bb.minX, y: bb.maxY + 60 } : undefined,
              ),
              info: { summary: out },
            };
          },
        }),
      );
    }

    const engines = new Set<string>();
    const skipped: string[] = [];
    const ops: BatchOp[] = [];
    const infos: Record<string, unknown>[] = [];
    // a re-run replaces the previous AI frames / summary stickies instead of stacking new ones
    // (on a selection, earlier AI output elsewhere on the board is left alone)
    if ((job.kind === 'cluster' || job.kind === 'summary') && !picked?.size)
      ops.push(...removeAi(objs, job.kind));
    for (const pl of plans) {
      const res = await runChain(d.chain, job.kind, pl.input, pl.accept, d.sleep);
      engines.add(res.engine);
      skipped.push(...res.skipped);
      const t = pl.toOps(res.output);
      ops.push(...t.ops);
      infos.push(t.info);
    }
    const r = { engine: [...engines].join('+'), skipped };
    // One transaction in the sync service; job.id makes a retry after a crash a no-op.
    const applied = await d.sync.apply(job.boardId, { jobId: job.id, ops });
    const info: Record<string, unknown> =
      infos.length === 1
        ? infos[0]!
        : job.kind === 'summary'
          ? { summary: infos[0]?.summary, summaries: infos.map((i) => i.summary) }
          : { clusters: infos.flatMap((i) => (i.clusters as unknown[]) ?? []) };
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

/** The review only adds comments: it never moves, edits or creates anything on the board. */
async function reviewDesign(
  job: AiJob,
  d: RunnerDeps,
  objs: BoardObject[],
  picked: Set<string> | null,
  linksOf: (flow: BoardObject[]) => { from: string; to: string; label?: string }[],
) {
  const scope = objs.filter(
    (o) => o.type !== 'connector' && !o.ai && (!picked?.size || picked.has(o.id)),
  );
  const items = scope.filter((o) => o.type !== 'frame' && o.text.trim()).slice(0, MAX_AI_STICKIES);
  if (!items.length) throw new NonRetryableError('The board has no design to review');
  const res = await runChain(
    d.chain,
    'critique',
    {
      links: linksOf(scope),
      items: items.map((o) => ({ id: o.id, type: o.type, text: clip(o.text, 300) })),
    },
    undefined,
    d.sleep,
  );
  const out = res.output as CritiqueOutput;
  const comments = planCritique(out, new Set(items.map((o) => o.id)));
  const applied = await d.sync.comment(job.boardId, { jobId: job.id, comments });
  await d.store.complete(job.id, {
    engine: res.engine,
    skipped: res.skipped,
    kind: job.kind,
    applied: applied.applied,
    overview: out.overview,
    comments: comments.length,
  });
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
    async comment(boardId, body) {
      return (await call('POST', `/internal/boards/${boardId}/comments`, body)) as {
        applied: boolean;
      };
    },
  };
}
