import { z } from 'zod';
import { OBJECT_TYPES } from './objects.js';

export const AI_KINDS = ['cluster', 'diagram', 'summary', 'critique'] as const;
export type AiKind = (typeof AI_KINDS)[number];
export const isAiKind = (v: unknown): v is AiKind =>
  typeof v === 'string' && (AI_KINDS as readonly string[]).includes(v);

export const MAX_AI_STICKIES = 200;
export const MAX_DIAGRAM_NODES = 40;
export const MAX_BATCH_OPS = 400;

const label = (n: number) => z.string().trim().min(1).max(n);

/** What an LLM (or the fallback engine) must return. Anything else is rejected. */
export const clusterOutput = z.object({
  clusters: z
    .array(
      z.object({ label: label(60), stickyIds: z.array(z.string().max(64)).max(MAX_AI_STICKIES) }),
    )
    .min(1)
    .max(20),
});
export type ClusterOutput = z.infer<typeof clusterOutput>;

export const diagramOutput = z.object({
  title: z.string().trim().max(80).optional(),
  nodes: z
    .array(
      z.object({
        key: label(40),
        label: label(80),
        kind: z.enum(['rect', 'ellipse']).default('rect'),
      }),
    )
    .min(1)
    .max(MAX_DIAGRAM_NODES),
  edges: z
    .array(
      z.object({ from: label(40), to: label(40), label: z.string().trim().max(60).optional() }),
    )
    .max(MAX_DIAGRAM_NODES * 2),
});
export type DiagramOutput = z.infer<typeof diagramOutput>;

const line = z.string().trim().min(1).max(200);
export const summaryOutput = z.object({
  title: label(80),
  themes: z.array(line).max(10),
  decisions: z.array(line).max(10),
  actions: z.array(line).max(10),
  open_questions: z.array(line).max(10),
});
export type SummaryOutput = z.infer<typeof summaryOutput>;

/** Request bodies for POST /api/boards/:id/ai/:kind */
export const diagramParams = z.object({ text: z.string().trim().min(1).max(4000) });
/** Cluster / summary: optionally limited to the objects the user had selected. */
export const selectionParams = z
  .object({ ids: z.array(z.string().min(1).max(64)).max(500).optional() })
  .strict();

/**
 * Batch of changes the worker asks the sync service to apply in ONE Yjs transaction.
 * `create.from/to` may be "$key" to point at another create in the same batch.
 */
const batchNum = z.number().finite().min(-1e7).max(1e7);
export const batchOp = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    key: z.string().min(1).max(64),
    type: z.enum(OBJECT_TYPES),
    x: batchNum,
    y: batchNum,
    w: batchNum.optional(),
    h: batchNum.optional(),
    text: z.string().max(10_000).optional(),
    color: z.string().max(32).optional(),
    from: z.string().max(80).optional(),
    to: z.string().max(80).optional(),
    /** Marks objects the AI made, so a re-run can replace them (and never touches user objects). */
    ai: z.enum(['cluster', 'summary']).optional(),
  }),
  z.object({
    op: z.literal('delete'),
    id: z.string().min(1).max(64),
  }),
  z.object({
    op: z.literal('patch'),
    id: z.string().min(1).max(64),
    x: batchNum.optional(),
    y: batchNum.optional(),
    w: batchNum.optional(),
    h: batchNum.optional(),
    color: z.string().max(32).optional(),
  }),
]);
export type BatchOp = z.infer<typeof batchOp>;
export const batchBody = z.object({
  jobId: z.string().min(1).max(64),
  ops: z.array(batchOp).max(MAX_BATCH_OPS),
});
export type BatchBody = z.infer<typeof batchBody>;

/** Design review: findings become comments, pinned to the object they are about. */
export const critiqueOutput = z.object({
  overview: label(600),
  findings: z
    .array(
      z.object({
        targetId: z.string().max(64).optional(),
        severity: z.enum(['high', 'medium', 'low']).catch('medium'),
        text: label(500),
      }),
    )
    .min(1)
    .max(20),
});
export type CritiqueOutput = z.infer<typeof critiqueOutput>;

/** What the worker asks the sync service to post into the board's comments doc. */
export const commentsBody = z.object({
  jobId: z.string().min(1).max(64),
  comments: z
    .array(
      z.object({
        objectId: z.string().min(1).max(64).optional(),
        body: z.string().min(1).max(2000),
      }),
    )
    .max(30),
});
export type CommentsBody = z.infer<typeof commentsBody>;
