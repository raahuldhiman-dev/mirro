import { describe, it, expect } from 'vitest';
import { clusterOutput, diagramOutput, summaryOutput } from '@mirro/shared';
import {
  NonRetryableError,
  clusterStickies,
  parseDiagram,
  summarize,
  tokenize,
} from './fallback.js';

const note = (id: string, text: string) => ({ id, text });
const AUTH = [
  note('a1', 'Login page needs password reset flow'),
  note('a2', 'Add two factor authentication to login'),
  note('a3', 'Password rules too weak, tighten password policy'),
];
const OPS = [
  note('b1', 'Deploy the server to Railway'),
  note('b2', 'Server deploy pipeline is slow'),
  note('b3', 'Monitor server uptime after deploy'),
];
const UI = [
  note('c1', 'Colour palette feels dull, refresh the colour scheme'),
  note('c2', 'Font sizes inconsistent across the colour themes'),
  note('c3', 'Button colour contrast fails accessibility'),
];

describe('tokenize', () => {
  it('drops stop words and short tokens, folds simple plurals', () => {
    expect(tokenize('The servers and the AI are up!')).toEqual(['server']);
  });
});

describe('fallback clustering', () => {
  it('keeps related notes together and is valid output', () => {
    const out = clusterStickies([...AUTH, ...OPS, ...UI]);
    expect(clusterOutput.safeParse(out).success).toBe(true);
    const groupOf = (id: string) => out.clusters.findIndex((c) => c.stickyIds.includes(id));
    for (const set of [AUTH, OPS, UI]) {
      expect(new Set(set.map((s) => groupOf(s.id))).size).toBe(1);
    }
    expect(new Set([groupOf('a1'), groupOf('b1'), groupOf('c1')]).size).toBe(3);
    const all = out.clusters.flatMap((c) => c.stickyIds).sort();
    expect(all).toEqual([...AUTH, ...OPS, ...UI].map((s) => s.id).sort()); // nothing lost or duplicated
  });

  it('is deterministic, regardless of input order', () => {
    const items = [...AUTH, ...OPS, ...UI];
    expect(clusterStickies(items)).toEqual(clusterStickies([...items].reverse()));
  });

  it('handles empty-text and single notes, rejects none', () => {
    expect(clusterStickies([note('x', 'Single')]).clusters).toHaveLength(1);
    const out = clusterStickies([
      note('1', 'hello world planning'),
      note('2', '!!!'),
      note('3', 'hello planning'),
    ]);
    expect(out.clusters.some((c) => c.label === 'Other' && c.stickyIds.includes('2'))).toBe(true);
    expect(() => clusterStickies([])).toThrow(NonRetryableError);
  });
});

describe('fallback diagram parser', () => {
  it('parses arrow chains, labels and terminators', () => {
    const d = parseDiagram('(Start) -> Login -[ok]-> Dashboard -> End\nLogin -[fail]-> Error');
    expect(diagramOutput.safeParse(d).success).toBe(true);
    expect(d.nodes.map((n) => n.label)).toEqual(['Start', 'Login', 'Dashboard', 'End', 'Error']);
    expect(d.nodes.find((n) => n.label === 'Start')!.kind).toBe('ellipse');
    expect(d.nodes.find((n) => n.label === 'End')!.kind).toBe('ellipse');
    expect(d.edges).toContainEqual({ from: 'login', to: 'dashboard', label: 'ok' });
    expect(d.edges).toHaveLength(4);
  });

  it('chains a plain list of steps and merges repeated names', () => {
    const d = parseDiagram('1. Write code\n2. Review\n3. Ship\n4. Review');
    expect(d.nodes).toHaveLength(3);
    expect(d.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      'write code>review',
      'review>ship',
      'ship>review',
    ]);
  });

  it('rejects empty and oversized input', () => {
    expect(() => parseDiagram('  \n ')).toThrow(NonRetryableError);
    expect(() => parseDiagram(Array.from({ length: 41 }, (_, i) => `n${i}`).join(' -> '))).toThrow(
      /Too many/,
    );
  });
});

describe('fallback summary', () => {
  it('buckets decisions, actions and questions', () => {
    const s = summarize([
      { id: '1', type: 'sticky', text: 'We decided to use Postgres.' },
      { id: '2', type: 'sticky', text: 'TODO: write the migration script' },
      { id: '3', type: 'sticky', text: 'Who owns the on-call rota?' },
      { id: '4', type: 'text', text: 'Random thought about lunch' },
    ]);
    expect(summaryOutput.safeParse(s).success).toBe(true);
    expect(s.decisions[0]).toMatch(/Postgres/);
    expect(s.actions[0]).toMatch(/migration/);
    expect(s.open_questions[0]).toMatch(/on-call/);
    expect(() => summarize([])).toThrow(NonRetryableError);
  });
});

describe('fallback diagram parser: natural language', () => {
  it('understands "A, then B, then C"', () => {
    const d = parseDiagram('Sign up, then verify email, then log in');
    expect(d.nodes.map((n) => n.label)).toEqual(['Sign up', 'verify email', 'log in']);
    expect(d.edges).toHaveLength(2);
  });
  it('tells the user what to do instead of drawing one useless box', () => {
    expect(() => parseDiagram('Create a flow of URL shortner')).toThrow(/Sign up -> Verify email/);
  });
});
