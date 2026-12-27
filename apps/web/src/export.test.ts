import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { bounds, escapeXml, exportScale, toPdf, toSvg } from './export.js';
import { BoardModel } from './model.js';
import { TEMPLATES } from './templates.js';
import { createDictation, speechRecognition, toNotes, type Recognition } from './voice.js';
import type { Obj } from './geometry.js';

const obj = (p: Partial<Obj> & { id: string }): Obj => ({
  type: 'sticky',
  x: 0,
  y: 0,
  w: 100,
  h: 80,
  z: 1,
  text: '',
  ...p,
});

describe('export', () => {
  it('boxes everything, including a connector that joins two shapes', () => {
    const objs = [
      obj({ id: 'a' }),
      obj({ id: 'b', x: 500, y: 300 }),
      obj({ id: 'c', type: 'connector', from: 'a', to: 'b', w: 0, h: 0 }),
    ];
    expect(bounds(objs)).toEqual({ x: -40, y: -40, w: 680, h: 460 });
    expect(bounds([])).toEqual({ x: 0, y: 0, w: 80, h: 80 });
  });

  it('keeps a huge board inside the canvas limit', () => {
    const b = { x: 0, y: 0, w: 40_000, h: 20_000 };
    const k = exportScale(b);
    expect(b.w * k).toBeLessThanOrEqual(8000);
    expect(b.w * k * b.h * k).toBeLessThanOrEqual(16_000_001);
    expect(exportScale({ x: 0, y: 0, w: 500, h: 500 })).toBe(2);
  });

  it('escapes user text and refuses a colour that is not a colour', () => {
    expect(escapeXml('<a href="x">&\u0001')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;');
    const svg = toSvg(
      [obj({ id: 'a', text: '<script>1</script>', color: 'red"/><script>' })],
      (s) => s.length,
    );
    expect(svg).not.toContain('<script');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('fill="#fde68a"');
  });

  it('writes a PDF whose cross-reference offsets point at the objects', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const pdf = toPdf(jpeg, { w: 4, h: 2 }, { w: 300, h: 150 });
    const text = new TextDecoder('latin1').decode(pdf);
    const start = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(start, start + 4)).toBe('xref');
    const offsets = [...text.matchAll(/(\d{10}) 00000 n/g)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(5);
    offsets.forEach((o, i) => expect(text.slice(o, o + 7)).toBe(`${i + 1} 0 obj`));
  });
});

describe('templates', () => {
  it.each(TEMPLATES)('$label is inserted whole and undone in one step', (t) => {
    const model = new BoardModel(new Y.Doc());
    const ids = model.insert(t.specs, { x: 1000, y: 0 });
    const objs = model.objects();
    expect(objs).toHaveLength(t.specs.length);
    for (const c of objs.filter((o) => o.type === 'connector')) {
      expect(ids).toContain(c.from);
      expect(ids).toContain(c.to);
    }
    expect(Math.min(...objs.filter((o) => o.type !== 'connector').map((o) => o.x))).toBe(1000);
    model.undo.undo();
    expect(model.objects()).toHaveLength(0);
  });
});

describe('voice notes', () => {
  it('splits on "next note" and tidies each one', () => {
    expect(toNotes(' ship the fix next note, write docs new note ')).toEqual([
      'Ship the fix',
      'Write docs',
    ]);
    expect(toNotes('  ')).toEqual([]);
  });

  it('adds a note per final result and restarts after a silence until stopped', () => {
    const made: Recognition[] = [];
    class Fake {
      lang = '';
      continuous = false;
      interimResults = true;
      onresult: Recognition['onresult'] = null;
      onerror: Recognition['onerror'] = null;
      onend: Recognition['onend'] = null;
      start() {
        made.push(this);
      }
      stop() {
        this.onend?.();
      }
    }
    const notes: string[] = [];
    const states: boolean[] = [];
    const d = createDictation(
      Fake,
      (t) => notes.push(t),
      (on) => states.push(on),
    );
    d.toggle();
    made[0]!.onresult!({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: 'hello there' } },
        { isFinal: false, 0: { transcript: 'ignored' } },
      ],
    });
    made[0]!.onend!(); // silence
    expect(made).toHaveLength(2);
    d.toggle();
    expect(made).toHaveLength(2);
    expect(notes).toEqual(['Hello there']);
    expect(states.at(-1)).toBe(false);
    expect(speechRecognition({})).toBeNull();
    expect(speechRecognition({ webkitSpeechRecognition: Fake })).toBe(Fake);
  });
});
