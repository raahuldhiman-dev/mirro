import type { BatchOp, ClusterOutput, DiagramOutput, SummaryOutput } from '@mirro/shared';
import { MAX_DIAGRAM_NODES } from '@mirro/shared';

/**
 * Turns validated AI output into concrete board changes. Everything here is deterministic
 * layout maths; the model never chooses coordinates, object types or ids it was not given.
 */
export interface Box {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export function bounds(items: Box[]) {
  if (!items.length) return null;
  return {
    minX: Math.min(...items.map((i) => i.x)),
    minY: Math.min(...items.map((i) => i.y)),
    maxX: Math.max(...items.map((i) => i.x + i.w)),
    maxY: Math.max(...items.map((i) => i.y + i.h)),
  };
}

const PALETTE = ['#fde68a', '#a7f3d0', '#bfdbfe', '#fbcfe8', '#ddd6fe', '#fca5a5', '#e5e7eb'];
const clip = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);

/** Keep only ids that exist on the board, each at most once; leftovers go to "Unsorted". */
export function sanitizeClusters(out: ClusterOutput, validIds: Set<string>): ClusterOutput {
  const seen = new Set<string>();
  const clusters = out.clusters
    .map((c) => ({
      label: clip(c.label, 60),
      stickyIds: c.stickyIds.filter((id) => validIds.has(id) && !seen.has(id) && !!seen.add(id)),
    }))
    .filter((c) => c.stickyIds.length > 0);
  const rest = [...validIds].filter((id) => !seen.has(id));
  if (rest.length) clusters.push({ label: 'Unsorted', stickyIds: rest });
  return { clusters };
}

export function planCluster(
  stickies: (Box & { id: string })[],
  out: ClusterOutput,
  keyPrefix = 'f',
): BatchOp[] {
  const byId = new Map(stickies.map((s) => [s.id, s]));
  const clean = sanitizeClusters(out, new Set(byId.keys()));
  const b = bounds(stickies)!;
  const cellW = Math.max(...stickies.map((s) => s.w)) + 16;
  const cellH = Math.max(...stickies.map((s) => s.h)) + 16;
  const ops: BatchOp[] = [];
  let cx = b.minX;
  let cy = b.minY;
  let rowH = 0;
  clean.clusters.forEach((c, i) => {
    const cols = Math.ceil(Math.sqrt(c.stickyIds.length));
    const rows = Math.ceil(c.stickyIds.length / cols);
    const fw = cols * cellW + 32;
    const fh = 30 + rows * cellH + 24;
    if (cx > b.minX && cx - b.minX + fw > 2400) {
      cx = b.minX;
      cy += rowH + 60;
      rowH = 0;
    }
    const color = PALETTE[i % PALETTE.length]!;
    ops.push({
      op: 'create',
      key: `${keyPrefix}${i}`,
      type: 'frame',
      x: cx,
      y: cy,
      w: fw,
      h: fh,
      text: c.label,
      color,
      ai: 'cluster',
    });
    c.stickyIds.forEach((id, j) => {
      ops.push({
        op: 'patch',
        id,
        x: cx + 16 + (j % cols) * cellW,
        y: cy + 30 + 8 + Math.floor(j / cols) * cellH,
        color,
      });
    });
    cx += fw + 60;
    rowH = Math.max(rowH, fh);
  });
  return ops;
}

const NODE_W = 160;
const NODE_H = 70;

export function sanitizeDiagram(out: DiagramOutput): DiagramOutput {
  const nodes = new Map<string, DiagramOutput['nodes'][number]>();
  for (const n of out.nodes.slice(0, MAX_DIAGRAM_NODES)) {
    if (!nodes.has(n.key)) nodes.set(n.key, { ...n, label: clip(n.label, 80) });
  }
  const seen = new Set<string>();
  const edges = out.edges.filter((e) => {
    const id = `${e.from}>${e.to}`;
    if (!nodes.has(e.from) || !nodes.has(e.to) || e.from === e.to || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { nodes: [...nodes.values()], edges };
}

/** Layered left-to-right layout. Cycles are tolerated (levels stop growing after n passes). */
export function planDiagram(out: DiagramOutput, existing: Box[]): BatchOp[] {
  const d = sanitizeDiagram(out);
  const level = new Map(d.nodes.map((n) => [n.key, 0]));
  for (let pass = 0; pass < d.nodes.length; pass++) {
    let changed = false;
    for (const e of d.edges) {
      const want = level.get(e.from)! + 1;
      if (want > level.get(e.to)! && want < d.nodes.length) {
        level.set(e.to, want);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const b = bounds(existing);
  const x0 = b ? b.maxX + 120 : 0;
  const y0 = b ? b.minY : 0;
  const perLevel = new Map<number, number>();
  for (const n of d.nodes)
    perLevel.set(level.get(n.key)!, (perLevel.get(level.get(n.key)!) ?? 0) + 1);
  const tallest = Math.max(...perLevel.values());
  const seenInLevel = new Map<number, number>();
  const pos = new Map<string, { x: number; y: number }>();
  for (const n of d.nodes) {
    const l = level.get(n.key)!;
    const idx = seenInLevel.get(l) ?? 0;
    seenInLevel.set(l, idx + 1);
    // each column is centred on the tallest one, so the flow reads as a balanced tree, not a staircase
    const offset = idx - (perLevel.get(l)! - 1) / 2 + (tallest - 1) / 2;
    pos.set(n.key, { x: x0 + l * (NODE_W + 90), y: y0 + offset * (NODE_H + 50) });
  }
  const hasIn = new Set(d.edges.map((e) => e.to));
  const hasOut = new Set(d.edges.map((e) => e.from));
  // meaning-based colour: start green, end rose, decisions amber, steps blue
  const colorOf = (n: (typeof d.nodes)[number]) =>
    n.label.trim().endsWith('?')
      ? '#fde68a'
      : !hasIn.has(n.key)
        ? '#a7f3d0'
        : !hasOut.has(n.key)
          ? '#fecdd3'
          : '#dbeafe';
  const ops: BatchOp[] = d.nodes.map((n) => ({
    op: 'create',
    key: `n_${n.key}`,
    type: n.kind,
    x: pos.get(n.key)!.x,
    y: pos.get(n.key)!.y,
    w: NODE_W,
    h: NODE_H,
    text: n.label,
    color: colorOf(n),
  }));
  for (const e of d.edges) {
    const a = pos.get(e.from)!;
    const c = pos.get(e.to)!;
    ops.push({
      op: 'create',
      key: `e_${e.from}>${e.to}`,
      type: 'connector',
      x: a.x + NODE_W / 2,
      y: a.y + NODE_H / 2,
      w: c.x - a.x,
      h: c.y - a.y,
      from: `$n_${e.from}`,
      to: `$n_${e.to}`,
      text: e.label ? clip(e.label, 60) : undefined,
    });
  }
  return ops;
}

export function summaryText(s: SummaryOutput): string {
  const sec = (name: string, items: string[]) =>
    items.length ? [`${name}:`, ...items.map((i) => `• ${clip(i, 200)}`), ''] : [];
  return [
    clip(s.title, 80),
    '',
    ...sec('Themes', s.themes),
    ...sec('Decisions', s.decisions),
    ...sec('Actions', s.actions),
    ...sec('Open questions', s.open_questions),
  ]
    .join('\n')
    .trim()
    .slice(0, 6000);
}

export function planSummary(
  s: SummaryOutput,
  existing: Box[],
  key = 'summary',
  at?: { x: number; y: number },
): BatchOp[] {
  const text = summaryText(s);
  const b = bounds(existing);
  const lines = text.split('\n').length;
  return [
    {
      op: 'create',
      key,
      type: 'sticky',
      x: at?.x ?? (b ? b.maxX + 120 : 0),
      y: at?.y ?? (b ? b.minY : 0),
      w: 380,
      h: Math.min(900, 60 + lines * 22),
      text,
      color: '#bfdbfe',
      ai: 'summary',
    },
  ];
}

/**
 * Splits a board into separate "flows": objects joined by a connector, or sitting close together
 * (gap < 80px), form one flow. Two diagrams or two piles of notes far apart come out as two flows.
 * Connectors themselves are not members; they only link the shapes they join.
 */
export function splitFlows<
  T extends Box & { id: string; type: string; from?: string; to?: string },
>(objs: T[]): T[][] {
  const nodes = objs.filter((o) => o.type !== 'connector');
  const parent = new Map(nodes.map((o) => [o.id, o.id]));
  const find = (a: string): string => {
    while (parent.get(a) !== a) {
      parent.set(a, parent.get(parent.get(a)!)!);
      a = parent.get(a)!;
    }
    return a;
  };
  const union = (a: string, b: string) => {
    if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b));
  };
  for (const c of objs) if (c.type === 'connector' && c.from && c.to) union(c.from, c.to);
  const GAP = 80;
  for (let i = 0; i < nodes.length; i++)
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      if (
        a.x < b.x + b.w + GAP &&
        b.x < a.x + a.w + GAP &&
        a.y < b.y + b.h + GAP &&
        b.y < a.y + a.h + GAP
      )
        union(a.id, b.id);
    }
  const groups = new Map<string, T[]>();
  for (const o of nodes) {
    const r = find(o.id);
    groups.set(r, [...(groups.get(r) ?? []), o]);
  }
  // left to right, so results read in board order
  return [...groups.values()].sort(
    (g1, g2) => Math.min(...g1.map((o) => o.x)) - Math.min(...g2.map((o) => o.x)),
  );
}

/**
 * Flows with fewer than `min` useful items (a lone note, a stray shape) are not worth a result of
 * their own: they are pooled into one shared group, so loosely scattered notes still behave as a
 * single board while real piles and diagrams get their own.
 */
export function poolSmallFlows<T>(flows: T[][], useful: (o: T) => boolean, min: number): T[][] {
  const big = flows.filter((f) => f.filter(useful).length >= min);
  const loose = flows.filter((f) => f.filter(useful).length < min).flat();
  return loose.some(useful) ? [...big, loose] : big;
}
