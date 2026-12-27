/** Top-bar buttons for templates, voice notes and export, with their small drop-down menus. */
import type { CanvasController } from './canvas.js';
import { el } from './dom.js';
import { bounds, exportBoard, type Format } from './export.js';
import { DEFAULTS, type BoardModel } from './model.js';
import { TEMPLATES } from './templates.js';
import { createDictation, speechRecognition } from './voice.js';

export function createToolButtons(
  model: BoardModel,
  ctl: () => CanvasController,
  canEdit: boolean,
) {
  const layer = el('div', {});
  const note = el('div', { class: 'toast hidden', role: 'status' });
  layer.append(note);
  let noteTimer = 0;
  const say = (text: string, keep = false) => {
    clearTimeout(noteTimer);
    note.textContent = text;
    note.classList.remove('hidden');
    if (!keep) noteTimer = window.setTimeout(() => note.classList.add('hidden'), 4000);
  };

  const menus: HTMLElement[] = [];
  const closeMenus = () => menus.forEach((m) => m.classList.add('hidden'));
  function menu(label: string, items: [string, () => void][]) {
    const list = el('div', { class: 'menu hidden', role: 'menu' });
    for (const [text, run] of items)
      list.append(
        el(
          'button',
          {
            class: 'btn',
            role: 'menuitem',
            onclick: () => {
              closeMenus();
              run();
            },
          },
          text,
        ),
      );
    menus.push(list);
    layer.append(list);
    return el(
      'button',
      {
        class: 'btn',
        'aria-haspopup': 'menu',
        onclick: (e) => {
          const open = list.classList.contains('hidden');
          closeMenus();
          if (!open) return;
          list.classList.remove('hidden');
          // the bar scrolls sideways, so the menu lives outside it and is placed under its button
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          list.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - list.offsetWidth - 8))}px`;
          list.style.top = `${r.bottom + 6}px`;
        },
      },
      label,
    );
  }
  const outside = (e: Event) => {
    const t = e.target as HTMLElement;
    if (!t.closest('.menu, [aria-haspopup="menu"]')) closeMenus();
  };
  window.addEventListener('pointerdown', outside);

  const buttons: HTMLButtonElement[] = [];

  if (canEdit) {
    buttons.push(
      menu(
        'Templates',
        TEMPLATES.map((t): [string, () => void] => [
          t.label,
          () => {
            // beside the existing content, so a template never lands on top of someone's work
            const objs = model.objects();
            const b = objs.length ? bounds(objs) : null;
            const c = ctl().viewCentre();
            const at = b ? { x: Math.round(b.x + b.w + 60), y: Math.round(b.y + 40) } : c;
            model.insert(t.specs, { x: Math.round(at.x), y: Math.round(at.y) });
            ctl().fit();
          },
        ]),
      ),
    );
  }

  const Speech = speechRecognition();
  let dictation: ReturnType<typeof createDictation> | null = null;
  if (canEdit && Speech) {
    let spoken = 0;
    const mic = el(
      'button',
      {
        class: 'btn',
        'aria-pressed': 'false',
        title: 'Dictate sticky notes. Say "next note" to split.',
        onclick: () => dictation!.toggle(),
      },
      'Voice',
    );
    dictation = createDictation(
      Speech,
      (text) => {
        const c = ctl().viewCentre();
        const d = DEFAULTS.sticky;
        const i = spoken++ % 12;
        model.create({
          type: 'sticky',
          x: Math.round(c.x - 2 * (d.w + 16) + (i % 4) * (d.w + 16)),
          y: Math.round(c.y - (d.h + 16) + Math.floor(i / 4) * (d.h + 16)),
          text,
        });
      },
      (listening, error) => {
        mic.setAttribute('aria-pressed', String(listening));
        mic.textContent = listening ? 'Stop voice' : 'Voice';
        if (error) say(error);
        else if (listening) say('Listening: each sentence becomes a sticky note.', true);
        else note.classList.add('hidden');
      },
    );
    buttons.push(mic);
  }

  const download = (format: Format) => () => {
    const objs = model.objects();
    if (!objs.length) return say('There is nothing to export yet.');
    exportBoard(objs, format).catch((e: Error) => say(`Export failed: ${e.message}`));
  };
  buttons.push(
    menu('Export', [
      ['PNG image', download('png')],
      ['SVG vector', download('svg')],
      ['PDF document', download('pdf')],
    ]),
  );

  return {
    buttons,
    layer,
    dispose() {
      dictation?.stop();
      clearTimeout(noteTimer);
      window.removeEventListener('pointerdown', outside);
    },
  };
}
