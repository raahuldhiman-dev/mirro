import { ApiError, authed, login, logout } from './api.js';
import { clear, el, icon } from './dom.js';
import { createNotificationBell } from './notifications.js';

export interface HomeActions {
  openBoard(id: string): void;
  onSignedOut(): void;
}

export function showLogin(root: HTMLElement, onDone: (name: string) => void) {
  clear(root);
  let registering = false;
  const msg = el('p', { class: 'error', role: 'alert' });
  const name = el('input', {
    type: 'text',
    autocomplete: 'name',
    placeholder: 'Your name',
    'aria-label': 'Name',
    class: 'hidden',
  });
  const email = el('input', {
    type: 'email',
    autocomplete: 'email',
    placeholder: 'Email',
    required: true,
    'aria-label': 'Email',
  });
  const pass = el('input', {
    type: 'password',
    autocomplete: 'current-password',
    placeholder: 'Password (min 10 characters)',
    required: true,
    minlength: '10',
    'aria-label': 'Password',
  });
  const submit = el('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  const toggle = el(
    'button',
    {
      class: 'link',
      type: 'button',
      onclick: () => {
        registering = !registering;
        name.classList.toggle('hidden', !registering);
        submit.textContent = registering ? 'Create account' : 'Sign in';
        toggle.textContent = registering
          ? 'Have an account? Sign in'
          : 'New here? Create an account';
      },
    },
    'New here? Create an account',
  );
  const form = el(
    'form',
    {
      class: 'center-card',
      onsubmit: async (e) => {
        e.preventDefault();
        msg.textContent = '';
        submit.disabled = true;
        try {
          const u = await login(
            email.value,
            pass.value,
            registering,
            name.value || email.value.split('@')[0]!,
          );
          onDone(u.name);
        } catch (err) {
          msg.textContent =
            err instanceof ApiError && err.status === 401
              ? 'Wrong email or password.'
              : err instanceof ApiError && err.status === 409
                ? 'That email is already registered.'
                : err instanceof ApiError && err.status === 429
                  ? 'Too many attempts. Wait a minute.'
                  : err instanceof ApiError && err.status === 400
                    ? 'Check the details: password needs 10+ characters.'
                    : 'Could not reach the server.';
        } finally {
          submit.disabled = false;
        }
      },
    },
    el(
      'div',
      { class: 'brand-row' },
      el('span', { class: 'logo', 'aria-hidden': 'true' }),
      el('h1', {}, 'Mirro'),
    ),
    el('p', { class: 'tagline' }, 'Think together on an infinite canvas, even offline.'),
    name,
    email,
    pass,
    submit,
    msg,
    toggle,
    el(
      'ul',
      { class: 'chips', 'aria-label': 'Highlights' },
      el('li', {}, 'Realtime'),
      el('li', {}, 'Works offline'),
      el('li', {}, 'AI facilitator'),
    ),
  );
  root.append(form);
  document.title = 'Sign in · Mirro';
}

interface Workspace {
  id: string;
  name: string;
  role: string;
}
interface BoardRow {
  id: string;
  title: string;
  shared_count?: number;
}

export async function showHome(root: HTMLElement, userName: string, a: HomeActions) {
  clear(root);
  document.title = 'Boards · Mirro';
  const list = el('ul', { class: 'board-list' });
  const sharedList = el('ul', { class: 'board-list' });
  const sharedTitle = el('h2', { class: 'section-title hidden' }, 'Shared with you');
  const msg = el('p', { class: 'error', role: 'alert' });
  let wsId = '';
  let ready: Promise<void> = Promise.resolve(); // first load; wsId is empty until it ends

  /** One of your own boards: open it, rename it, or delete it. */
  function boardRow(b: BoardRow) {
    const li = el('li', { class: 'board-row' });
    const show = () => {
      clear(li);
      let sure: number | undefined;
      const del = el(
        'button',
        {
          class: 'btn small danger icon-btn',
          title: 'Delete board',
          'aria-label': `Delete ${b.title}`,
          onclick: async () => {
            if (sure === undefined) {
              // first click only arms the button; it disarms itself after 4 seconds
              clear(del);
              del.append('Click again to delete');
              del.classList.add('armed');
              sure = window.setTimeout(() => {
                sure = undefined;
                clear(del);
                del.append(
                  icon('M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6'),
                );
                del.classList.remove('armed');
              }, 4000);
              return;
            }
            window.clearTimeout(sure);
            try {
              await authed('DELETE', `/api/boards/${b.id}`);
              await load();
            } catch {
              msg.textContent = 'Could not delete the board.';
            }
          },
        },
        icon('M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6'),
      );
      li.append(
        el(
          'button',
          { class: 'board-link', onclick: () => a.openBoard(b.id) },
          b.title,
          b.shared_count
            ? el(
                'span',
                { class: 'role-tag plain' },
                `Shared with ${b.shared_count} ${b.shared_count === 1 ? 'person' : 'people'}`,
              )
            : el('span', { class: 'by' }, 'Private'),
        ),
        el(
          'button',
          {
            class: 'btn small icon-btn',
            title: 'Rename board',
            'aria-label': `Rename ${b.title}`,
            onclick: () => edit(),
          },
          icon('M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'),
        ),
        del,
      );
    };
    const edit = () => {
      clear(li);
      const input = el('input', {
        type: 'text',
        maxlength: '200',
        value: b.title,
        'aria-label': 'New board name',
      });
      const save = async () => {
        const t = input.value.trim();
        if (!t || t === b.title) return show();
        try {
          await authed('PATCH', `/api/boards/${b.id}`, { title: t });
          b.title = t;
        } catch {
          msg.textContent = 'Could not rename the board.';
        }
        show();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void save();
        if (e.key === 'Escape') show();
      });
      li.append(
        input,
        el('button', { class: 'btn small primary', onclick: () => void save() }, 'Save'),
        el('button', { class: 'btn small', onclick: show }, 'Cancel'),
      );
      input.focus();
      input.select();
    };
    show();
    return li;
  }

  const load = async () => {
    let wss = ((await authed('GET', '/api/workspaces')).workspaces ?? []) as Workspace[];
    if (!wss.length) {
      await authed('POST', '/api/workspaces', { name: 'My workspace' });
      wss = ((await authed('GET', '/api/workspaces')).workspaces ?? []) as Workspace[];
    }
    wsId = wss[0]!.id;
    const boards = ((await authed('GET', `/api/workspaces/${wsId}/boards`)).boards ??
      []) as BoardRow[];
    const shared = ((await authed('GET', '/api/boards/shared')).boards ?? []) as (BoardRow & {
      role: string;
      owner: string;
    })[];
    clear(sharedList);
    sharedTitle.classList.toggle('hidden', !shared.length);
    for (const b of shared) {
      sharedList.append(
        el(
          'li',
          {},
          el(
            'button',
            { class: 'board-link', onclick: () => a.openBoard(b.id) },
            b.title,
            el('span', { class: 'role-tag' }, b.role),
            b.owner ? el('span', { class: 'by' }, `shared by ${b.owner}`) : null,
          ),
        ),
      );
    }
    clear(list);
    if (!boards.length)
      list.append(el('li', { class: 'muted' }, 'No boards yet. Create your first one.'));
    for (const b of boards) list.append(boardRow(b));
  };

  const title = el('input', {
    type: 'text',
    placeholder: 'New board title',
    maxlength: '200',
    'aria-label': 'Board title',
  });
  const create = el(
    'form',
    {
      class: 'row',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!title.value.trim()) return;
        try {
          await ready;
          const b = await authed('POST', `/api/workspaces/${wsId}/boards`, {
            title: title.value.trim(),
          });
          a.openBoard(String(b.id));
        } catch {
          msg.textContent = 'Could not create the board.';
        }
      },
    },
    title,
    el('button', { class: 'btn primary', type: 'submit' }, 'Create board'),
  );

  root.append(
    el(
      'div',
      { class: 'center-card wide' },
      el(
        'header',
        { class: 'row between' },
        el(
          'div',
          { class: 'brand-row' },
          el('span', { class: 'logo', 'aria-hidden': 'true' }),
          el('h1', {}, 'Your boards'),
        ),
        createNotificationBell(),
        el(
          'span',
          { class: 'user' },
          `${userName} `,
          el(
            'button',
            {
              class: 'link',
              onclick: async () => {
                await logout();
                a.onSignedOut();
              },
            },
            'Sign out',
          ),
        ),
      ),
      create,
      msg,
      list,
      sharedTitle,
      sharedList,
    ),
  );
  try {
    ready = load();
    await ready;
  } catch {
    msg.textContent = 'Could not load boards.';
  }
}
