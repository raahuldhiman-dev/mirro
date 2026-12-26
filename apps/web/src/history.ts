import { ApiError, boardCall, type BoardAuth } from './api.js';
import { clear, el } from './dom.js';

interface Version {
  id: string;
  kind: 'auto' | 'manual';
  label: string;
  objects: number;
  created_at: string;
}

const when = (iso: string) =>
  new Date(iso).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/** Version history: everyone can see it; owners and editors can save and restore. */
export function createHistoryPanel(boardId: string, auth: BoardAuth, canEdit: boolean) {
  const msg = el('p', { class: 'ai-status', role: 'status', 'aria-live': 'polite' });
  msg.hidden = true;
  const say = (text: string, kind: 'ok' | 'err' | 'work' = 'ok') => {
    msg.textContent = text;
    msg.dataset.kind = kind;
    msg.hidden = !text;
  };
  const failed = (e: unknown) => say(e instanceof ApiError ? e.message : 'Network error', 'err');
  const list = el('ul', { class: 'member-list version-list' });
  const path = `/api/boards/${boardId}/versions`;
  const name = el('input', {
    type: 'text',
    maxlength: '80',
    placeholder: 'Name this version (optional)',
    'aria-label': 'Version name',
  });

  async function load() {
    try {
      const d = (await boardCall(auth, 'GET', path)) as unknown as { versions: Version[] };
      clear(list);
      if (!d.versions.length)
        list.append(el('li', { class: 'muted' }, 'No versions yet. They appear as you edit.'));
      for (const v of d.versions) {
        list.append(
          el(
            'li',
            { class: 'member version' },
            el(
              'span',
              { class: 'member-email' },
              el('strong', {}, v.label),
              el('small', { class: 'muted' }, ` ${when(v.created_at)} · ${v.objects} objects`),
            ),
            canEdit
              ? el(
                  'button',
                  {
                    class: 'btn small',
                    'aria-label': `Restore ${v.label} from ${when(v.created_at)}`,
                    onclick: () => void restore(v),
                  },
                  'Restore',
                )
              : null,
          ),
        );
      }
    } catch (e) {
      failed(e);
    }
  }

  async function restore(v: Version) {
    say('Restoring…', 'work');
    try {
      await boardCall(auth, 'POST', `${path}/${v.id}/restore`, {});
      say('Restored for everyone. ↶ (Ctrl+Z) undoes it.', 'ok');
    } catch (e) {
      failed(e);
    }
    await load();
  }

  async function save() {
    say('Saving…', 'work');
    try {
      await boardCall(auth, 'POST', path, { label: name.value });
      name.value = '';
      say('Version saved', 'ok');
    } catch (e) {
      failed(e);
    }
    await load();
  }

  const panel = el(
    'aside',
    { class: 'ai-panel share-panel hidden', 'aria-label': 'Version history' },
    el(
      'header',
      { class: 'ai-head' },
      el(
        'div',
        {},
        el('h2', {}, 'Version history'),
        el('p', { class: 'ai-desc' }, 'Saved automatically while the board is edited.'),
      ),
      el(
        'button',
        { class: 'ai-close', 'aria-label': 'Close history panel', onclick: () => button.click() },
        '×',
      ),
    ),
    msg,
    canEdit
      ? el(
          'section',
          { class: 'ai-card' },
          el(
            'form',
            {
              class: 'invite-form',
              onsubmit: (e) => {
                e.preventDefault();
                void save();
              },
            },
            name,
            el('button', { class: 'btn primary', type: 'submit' }, 'Save version'),
          ),
        )
      : null,
    el('section', { class: 'ai-card' }, el('h3', {}, 'Versions'), list),
  );
  const button = el(
    'button',
    {
      class: 'btn',
      onclick: () => {
        panel.classList.toggle('hidden');
        const open = !panel.classList.contains('hidden');
        button.setAttribute('aria-pressed', String(open));
        if (open) {
          say('');
          void load();
        }
      },
    },
    'History',
  );
  button.setAttribute('aria-pressed', 'false');
  return { panel, button };
}
