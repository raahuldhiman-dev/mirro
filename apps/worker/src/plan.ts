import type {
  BatchOp,
  ClusterOutput,
  CritiqueOutput,
  DiagramOutput,
  SummaryOutput,
} from '@mirro/shared';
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

const NODE_W = 200;
const NODE_H = 76;
const ROW_GAP = 64;
const SNAKE_AFTER = 6;
const PER_BAND = 4;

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
  return { title: out.title ? clip(out.title, 80) : undefined, nodes: [...nodes.values()], edges };
}

/** Layered left-to-right layout. Cycles are tolerated (levels stop growing after n passes). */
export function planDiagram(out: DiagramOutput, existing: Box[], fallbackTitle = ''): BatchOp[] {
  const d = sanitizeDiagram(out);
  const keys = d.nodes.map((n) => n.key);
  // Loops ("iterate", "retry") point back to an earlier step. They must not stretch the layout,
  // so find them with a depth-first walk and ignore them when assigning levels.
  const next = new Map(keys.map((k) => [k, [] as string[]]));
  for (const e of d.edges) next.get(e.from)!.push(e.to);
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const visit = (k: string) => {
    state.set(k, 1);
    for (const t of next.get(k)!) {
      if (state.get(t) === 1) back.add(`${k}>${t}`);
      else if (!state.has(t)) visit(t);
    }
    state.set(k, 2);
  };
  const targets = new Set(d.edges.map((e) => e.to));
  for (const k of [...keys.filter((k) => !targets.has(k)), ...keys]) if (!state.has(k)) visit(k);
  const level = new Map(keys.map((k) => [k, 0]));
  for (let pass = 0; pass < keys.length; pass++) {
    let changed = false;
    for (const e of d.edges) {
      if (back.has(`${e.from}>${e.to}`)) continue;
      const want = level.get(e.from)! + 1;
      if (want > level.get(e.to)!) {
        level.set(e.to, want);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const levels = Math.max(...level.values()) + 1;
  const rows: string[][] = Array.from({ length: levels }, () => []);
  for (const k of keys) rows[level.get(k)!]!.push(k);

  const b = bounds(existing);
  const x0 = b ? b.maxX + 160 : 0;
  const y0 = b ? b.minY : 0;
  const pos = new Map<string, { x: number; y: number }>();
  const GAP_X = 60;
  if (levels <= SNAKE_AFTER) {
    // short flow: top to bottom, each step is a row, branches sit side by side and are centred
    const widest = Math.max(...rows.map((r) => r.length));
    const fullW = widest * NODE_W + (widest - 1) * GAP_X;
    rows.forEach((r, l) => {
      const w = r.length * NODE_W + (r.length - 1) * GAP_X;
      r.forEach((k, i) =>
        pos.set(k, {
          x: x0 + (fullW - w) / 2 + i * (NODE_W + GAP_X),
          y: y0 + l * (NODE_H + ROW_GAP),
        }),
      );
    });
  } else {
    // long flow: wrap into bands of PER_BAND steps, reading left to right, then right to left (a
    // snake), so the line from one band to the next stays short instead of running off the page
    const bandCount = Math.ceil(levels / PER_BAND);
    let yBand = y0;
    for (let band = 0; band < bandCount; band++) {
      const inBand = rows.slice(band * PER_BAND, (band + 1) * PER_BAND);
      const tallest = Math.max(...inBand.map((r) => r.length));
      const bandH = tallest * NODE_H + (tallest - 1) * 40;
      inBand.forEach((r, c) => {
        const col = band % 2 ? PER_BAND - 1 - c : c;
        const h = r.length * NODE_H + (r.length - 1) * 40;
        r.forEach((k, i) =>
          pos.set(k, {
            x: x0 + col * (NODE_W + 90),
            y: yBand + (bandH - h) / 2 + i * (NODE_H + 40),
          }),
        );
      });
      yBand += bandH + ROW_GAP;
    }
  }
  const forward = d.edges.filter((e) => !back.has(`${e.from}>${e.to}`));
  const hasIn = new Set(forward.map((e) => e.to));
  const hasOut = new Set(d.edges.map((e) => e.from)); // a loop back still means "not an end"
  // meaning-based colour: start green, end rose, decisions amber, steps blue
  const colorOf = (n: (typeof d.nodes)[number]) =>
    n.label.trim().endsWith('?')
      ? '#fde68a'
      : !hasIn.has(n.key)
        ? '#a7f3d0'
        : !hasOut.has(n.key)
          ? '#fecdd3'
          : '#dbeafe';
  // the whole diagram sits in a titled frame: drag the frame and every step moves with it
  const all = [...pos.values()];
  const fx = Math.min(...all.map((q) => q.x)) - 40;
  const fy = Math.min(...all.map((q) => q.y)) - 64;
  const title = clip(out.title?.trim() || fallbackTitle || 'Diagram', 60);
  const ops: BatchOp[] = [
    {
      op: 'create',
      key: 'frame',
      type: 'frame',
      x: fx,
      y: fy,
      w: Math.max(...all.map((q) => q.x)) + NODE_W + 40 - fx,
      h: Math.max(...all.map((q) => q.y)) + NODE_H + 40 - fy,
      text: title,
      color: '#eef2ff',
    },
  ];
  ops.push(
    ...d.nodes.map((n) => ({
      op: 'create' as const,
      key: `n_${n.key}`,
      type: n.kind,
      x: pos.get(n.key)!.x,
      y: pos.get(n.key)!.y,
      w: NODE_W,
      h: NODE_H,
      text: n.label,
      color: colorOf(n),
    })),
  );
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

/** Findings -> comments. A target the model invented is dropped, the finding is kept. */
export function planCritique(out: CritiqueOutput, validIds: Set<string>) {
  const tag = { high: '🔴 High', medium: '🟠 Medium', low: '🟡 Low' };
  return [
    { body: `Design review: ${clip(out.overview, 600)}` },
    ...out.findings.map((f) => ({
      body: `${tag[f.severity]}: ${clip(f.text, 500)}`,
      ...(f.targetId && validIds.has(f.targetId) ? { objectId: f.targetId } : {}),
    })),
  ];
}
