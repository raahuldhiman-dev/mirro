/** Starting layouts. Positions are relative to the template's top-left corner. */
import type { Obj } from './geometry.js';

export type Spec = Pick<Obj, 'type' | 'x' | 'y'> &
  Partial<Pick<Obj, 'w' | 'h' | 'text' | 'color'>> & {
    /** Connectors: indexes of the two specs they join. */
    join?: [number, number];
  };

export interface Template {
  id: string;
  label: string;
  specs: Spec[];
}

function retro(): Spec[] {
  const columns = [
    ['What went well', '#a7f3d0', 'Something we should keep doing'],
    ['What could be better', '#fca5a5', 'Something that slowed us down'],
    ['Action items', '#bfdbfe', 'Who does what, by when'],
  ] as const;
  return columns.flatMap(([title, color, note], i) => [
    { type: 'frame', x: i * 440, y: 0, w: 420, h: 520, text: title },
    { type: 'sticky', x: i * 440 + 30, y: 60, text: note, color },
  ]);
}

function journey(): Spec[] {
  const stages = ['Discover', 'Sign up', 'First use', 'Habit', 'Recommend'];
  const rows = ['Doing', 'Feeling', 'Pain points'];
  const specs: Spec[] = [
    { type: 'text', x: 0, y: 0, w: 320, h: 36, text: 'User journey: <persona>, <goal>' },
    ...stages.map((s, i): Spec => ({ type: 'rect', x: 150 + i * 220, y: 60, h: 60, text: s })),
  ];
  const first = 1; // index of the first stage box
  for (let i = 0; i < stages.length - 1; i++)
    specs.push({ type: 'connector', x: 0, y: 0, join: [first + i, first + i + 1] });
  rows.forEach((row, r) => {
    specs.push({ type: 'text', x: 0, y: 190 + r * 160, w: 130, h: 36, text: row });
    stages.forEach((_, i) =>
      specs.push({
        type: 'sticky',
        x: 150 + i * 220,
        y: 150 + r * 160,
        color: ['#fde68a', '#ddd6fe', '#fbcfe8'][r]!,
      }),
    );
  });
  return specs;
}

export const TEMPLATES: Template[] = [
  { id: 'retro', label: 'Retrospective', specs: retro() },
  { id: 'journey', label: 'User journey', specs: journey() },
];
