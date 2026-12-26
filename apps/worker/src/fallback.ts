import type { ClusterOutput, DiagramOutput, SummaryOutput } from '@mirro/shared';
import { MAX_DIAGRAM_NODES } from '@mirro/shared';

/** A job that can never succeed however often it is retried (bad input, empty board...). */
export class NonRetryableError extends Error {}

/**
 * Deterministic, offline engines. They are the last link of the provider chain, so every AI
 * feature still works with no API key, during a provider outage, or when the free tier is
 * exhausted. Same input -> same output (no randomness), which also makes them testable.
 */

const STOP = new Set(
  `the and for are but not you all can had her was one our out has have this that with from they will
   what when your said each which their there about would these other into than then them some could
   make like just over also been more very should need want use using used get got its how why who
   where does did done doing any may might must shall let per via etc`.split(/\s+/),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9\u00c0-\u024f]+/g) ?? [])
    .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

type Vec = Map<string, number>;
const norm = (v: Vec) => {
  let s = 0;
  for (const x of v.values()) s += x * x;
  const n = Math.sqrt(s) || 1;
  for (const [k, x] of v) v.set(k, x / n);
  return v;
};
const dot = (a: Vec, b: Vec) => {
  let s = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const [k, x] of small) s += x * (big.get(k) ?? 0);
  return s;
};

/** TF-IDF + a small deterministic k-means on cosine similarity. */
export function clusterStickies(items: { id: string; text: string }[]): ClusterOutput {
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (sorted.length === 0) throw new NonRetryableError('No sticky notes to cluster');
  if (sorted.length === 1)
    return { clusters: [{ label: shortLabel(sorted[0]!.text), stickyIds: [sorted[0]!.id] }] };

  const docs = sorted.map((s) => tokenize(s.text));
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = sorted.length;
  const vecs = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    const v: Vec = new Map();
    for (const [t, c] of tf) v.set(t, c * (Math.log((n + 1) / ((df.get(t) ?? 0) + 1)) + 1));
    return norm(v);
  });

  const withTerms = vecs.map((v, i) => (v.size ? i : -1)).filter((i) => i >= 0);
  const empty = vecs.map((v, i) => (v.size ? -1 : i)).filter((i) => i >= 0);
  const k = Math.min(Math.max(2, Math.round(Math.sqrt(withTerms.length))), 8, withTerms.length);

  const groups: number[][] = [];
  const labels: string[] = [];
  if (withTerms.length) {
    // farthest-first initialisation: deterministic and spreads the seeds out
    const seeds = [withTerms[0]!];
    while (seeds.length < k) {
      let best = -1;
      let bestD = -1;
      for (const i of withTerms) {
        if (seeds.includes(i)) continue;
        const d = 1 - Math.max(...seeds.map((s) => dot(vecs[i]!, vecs[s]!)));
        if (d > bestD + 1e-12) {
          bestD = d;
          best = i;
        }
      }
      if (best < 0) break;
      seeds.push(best);
    }
    let centroids = seeds.map((s) => new Map(vecs[s]!));
    let assign = new Array<number>(vecs.length).fill(-1);
    for (let iter = 0; iter < 15; iter++) {
      const next = vecs.map((v) => {
        if (!v.size) return -1;
        let best = 0;
        let bestS = -1;
        centroids.forEach((c, ci) => {
          const s = dot(v, c);
          if (s > bestS + 1e-12) {
            bestS = s;
            best = ci;
          }
        });
        return best;
      });
      const changed = next.some((a, i) => a !== assign[i]);
      assign = next;
      if (!changed) break;
      centroids = centroids.map((_, ci) => {
        const sum: Vec = new Map();
        vecs.forEach((v, i) => {
          if (assign[i] !== ci) return;
          for (const [t, x] of v) sum.set(t, (sum.get(t) ?? 0) + x);
        });
        return norm(sum);
      });
    }
    centroids.forEach((c, ci) => {
      const members = assign.map((a, i) => (a === ci ? i : -1)).filter((i) => i >= 0);
      if (!members.length) return;
      const top = [...c.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 2)
        .map(([t]) => cap(t));
      groups.push(members);
      labels.push(top.join(' · ') || `Group ${groups.length}`);
    });
  }
  const out = groups.map((g, gi) => ({
    label: labels[gi]!,
    stickyIds: g.map((i) => sorted[i]!.id),
  }));
  if (empty.length) out.push({ label: 'Other', stickyIds: empty.map((i) => sorted[i]!.id) });
  out.sort((a, b) => b.stickyIds.length - a.stickyIds.length || (a.label < b.label ? -1 : 1));
  return { clusters: out };
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const shortLabel = (t: string) =>
  cap(tokenize(t).slice(0, 2).join(' ') || t.trim().slice(0, 30) || 'Notes');

const ARROW = /\s*(?:-\[([^\]]+)\]->|-{1,2}>|={1,2}>|→|⇒)\s*/;

function cleanNode(raw: string): { label: string; kind: 'rect' | 'ellipse' } | null {
  let t = raw.replace(/^[\s\-*•\d.)]+/, '').trim();
  if (!t) return null;
  let kind: 'rect' | 'ellipse' = 'rect';
  const paren = /^\((.*)\)$/.exec(t);
  if (paren) {
    t = paren[1]!.trim();
    kind = 'ellipse';
  }
  if (!t) return null;
  if (/^(start|begin|end|finish|stop)$/i.test(t)) kind = 'ellipse';
  return { label: t.slice(0, 80), kind };
}

/** "A -> B -> C", "A -[yes]-> B", one step per line, "(Start)" for terminators. */
export function parseDiagram(text: string): DiagramOutput {
  const raw = text
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter(Boolean);
  // "Sign up, then verify email, then log in" works as a chain when there are no arrows at all
  const lines = raw.some((l) => ARROW.test(l))
    ? raw
    : raw.flatMap((l) => l.split(/,?\s*\b(?:and\s+)?then\b\s*/i).filter((x) => x.trim()));
  const nodes = new Map<string, { key: string; label: string; kind: 'rect' | 'ellipse' }>();
  const edges: { from: string; to: string; label?: string }[] = [];
  const add = (raw: string) => {
    const c = cleanNode(raw);
    if (!c) return null;
    const key = c.label.toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
    if (!nodes.has(key)) {
      if (nodes.size >= MAX_DIAGRAM_NODES)
        throw new NonRetryableError(`Too many boxes (max ${MAX_DIAGRAM_NODES})`);
      nodes.set(key, { key, label: c.label, kind: c.kind });
    }
    return key;
  };
  const anyArrow = lines.some((l) => ARROW.test(l));
  let prevPlain: string | null = null;
  for (const line of lines) {
    if (ARROW.test(line)) {
      const parts = line.split(ARROW); // [node, label|undefined, node, label|undefined, node...]
      let prev: string | null = null;
      for (let i = 0; i < parts.length; i += 2) {
        const key = add(parts[i] ?? '');
        if (key && prev)
          edges.push({ from: prev, to: key, label: parts[i - 1]?.trim() || undefined });
        if (key) prev = key;
      }
    } else {
      const key = add(line);
      // no arrows anywhere: a list of steps becomes a chain
      if (key && !anyArrow && prevPlain) edges.push({ from: prevPlain, to: key });
      if (key) prevPlain = key;
    }
  }
  if (!nodes.size) throw new NonRetryableError('Could not find any boxes in that text');
  if (nodes.size === 1 && !edges.length) {
    throw new NonRetryableError(
      'The built-in engine needs steps written like "Sign up -> Verify email -> (Done)", one per line, or "A, then B, then C". Free-form sentences need an LLM key (GROQ_API_KEY) on the worker.',
    );
  }
  const seen = new Set<string>();
  const uniq = edges.filter((e) => {
    const id = `${e.from}>${e.to}`;
    if (e.from === e.to || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { nodes: [...nodes.values()], edges: uniq };
}

/** Extractive summary: rule-based buckets plus the fallback clustering for themes. */
function summarizeProcess(
  items: { type: string; text: string }[],
  links: { from: string; to: string; label?: string }[],
): SummaryOutput | null {
  const steps = [...new Set(items.filter((i) => i.type !== 'frame').map((i) => i.text.trim()))];
  const frame = items.find((i) => i.type === 'frame')?.text.trim();
  const out = new Map<string, { to: string; label?: string }[]>();
  const hasIn = new Set<string>();
  for (const l of links) {
    out.set(l.from, [...(out.get(l.from) ?? []), { to: l.to, label: l.label }]);
    hasIn.add(l.to);
  }
  if (steps.length < 2) return null;
  // walk from the start(s) in reading order; a step already seen (a loop) is not visited twice
  const order: string[] = [];
  const seen = new Set<string>();
  const walk = (k: string) => {
    if (seen.has(k)) return;
    seen.add(k);
    order.push(k);
    for (const e of out.get(k) ?? []) walk(e.to);
  };
  for (const k of [...steps.filter((x) => !hasIn.has(x)), ...steps]) walk(k);
  const shown = order.slice(0, 8).join(' → ') + (order.length > 8 ? ' → …' : '');
  const decisions = steps
    .filter((q) => q.endsWith('?') && (out.get(q)?.length ?? 0) > 0)
    .map(
      (q) =>
        `${q} ${out
          .get(q)!
          .map((e) => (e.label ? `${e.label}: ${e.to}` : e.to))
          .join('; ')}`,
    );
  return {
    title: frame || `Process: ${order[0]} to ${order[order.length - 1]}`,
    themes: [
      `Flow: ${shown}`,
      `${steps.length} steps, ${decisions.length} decision point${decisions.length === 1 ? '' : 's'}`,
    ],
    decisions: decisions.slice(0, 8),
    actions: [],
    open_questions: [],
  };
}

export function summarize(
  items: { id: string; type: string; text: string }[],
  links: { from: string; to: string; label?: string }[] = [],
): SummaryOutput {
  if (links.length) {
    const p = summarizeProcess(items, links);
    if (p) return p;
  }
  const texts = items.map((i) => ({ ...i, text: i.text.trim() })).filter((i) => i.text);
  if (!texts.length) throw new NonRetryableError('The board has no text to summarise');
  const sentences = texts
    .flatMap((t) => t.text.split(/(?<=[.!?])\s+|\n+/))
    .map((s) => s.trim())
    .filter(Boolean);
  const pick = (re: RegExp) =>
    [...new Set(sentences.filter((s) => re.test(s)))].slice(0, 8).map((s) => s.slice(0, 200));
  const stickies = texts.filter((t) => t.type === 'sticky');
  let themes: string[] = [];
  if (stickies.length >= 2) {
    themes = clusterStickies(stickies)
      .clusters.filter((c) => c.label !== 'Other')
      .slice(0, 6)
      .map((c) => `${c.label} (${c.stickyIds.length} notes)`);
  }
  if (!themes.length) {
    // diagrams and shape-only boards: no stickies to cluster, so list the main labels
    themes = [...new Set(texts.map((t) => t.text.split(/\n/)[0]!.slice(0, 60)))].slice(0, 6);
  }
  return {
    title: `Board summary: ${texts.length} text item${texts.length === 1 ? '' : 's'}`,
    themes,
    decisions: pick(/\b(decid|agreed|chose|approved|will go with|settled|decision)/i),
    actions: pick(
      /\b(todo|to-do|action|should|must|need to|needs to|follow up|assign|will\b|@\w+)/i,
    ),
    open_questions: pick(/\?/),
  };
}

/** Rule-of-thumb design review, used when no model is available. */
export function critique(
  items: { id: string; type: string; text: string }[],
  links: { from: string; to: string; label?: string }[] = [],
) {
  const parts = items.filter((i) => i.type !== 'frame' && i.text.trim());
  if (!parts.length) throw new NonRetryableError('The board has no design to review');
  const find = (re: RegExp) => parts.find((p) => re.test(p.text));
  const findings: { targetId?: string; severity: 'high' | 'medium' | 'low'; text: string }[] = [];
  const add = (severity: 'high' | 'medium' | 'low', text: string, targetId?: string) =>
    findings.push({ severity, text, ...(targetId ? { targetId } : {}) });
  const db = find(/\b(db|database|postgres|mysql|mongo|dynamo|storage)\b/i);
  const client = find(/\b(client|user|browser|mobile)\b/i);
  if (db && !find(/replica|standby|failover|backup/i))
    add(
      'high',
      'Single database: if it fails, everything stops. Add a replica with failover and backups.',
      db.id,
    );
  if (db && client && links.some((l) => l.from === client.text && l.to === db.text))
    add(
      'high',
      'The client talks to the database directly. Put a service that enforces permissions in between.',
      client.id,
    );
  if (db && !find(/cache|redis|memcache|cdn/i))
    add('medium', 'No cache: every read reaches the database. Cache the hot reads.', db.id);
  const service = find(/\b(api|service|server|backend|app)\b/i);
  if (service && !find(/load ?balancer|gateway|ingress/i))
    add(
      'medium',
      'Nothing spreads traffic over several instances. Add a load balancer and run at least two.',
      service.id,
    );
  const slow = find(/email|notification|analytics|report|export|transcod/i);
  if (slow && !find(/queue|kafka|sqs|pubsub|rabbit/i))
    add(
      'medium',
      'Slow side work should not block requests. Hand it to a queue and a worker.',
      slow.id,
    );
  if (links.length) {
    const linked = new Set(links.flatMap((l) => [l.from, l.to]));
    for (const p of parts.filter((p) => !linked.has(p.text)).slice(0, 3))
      add('low', 'This is not connected to anything. Show what calls it, or remove it.', p.id);
    const bare = links.filter((l) => !l.label).length;
    if (bare) add('low', `${bare} arrow(s) have no label, so the data flow is unclear.`);
  }
  if (!find(/auth|login|identity|token/i))
    add(
      'medium',
      'Authentication and rate limiting are not shown. Say where requests are checked.',
      service?.id,
    );
  if (!find(/monitor|logging|metrics|alert|observab/i))
    add('low', 'No monitoring or alerting is shown, so failures would be found by users.');
  return {
    overview: `Rule-based review of ${parts.length} components: ${findings.length} point(s) to look at.`,
    findings: findings.slice(0, 8),
  };
}
