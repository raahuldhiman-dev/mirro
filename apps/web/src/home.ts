import { ApiError, authed, login, logout } from './api.js';
import { clear, el } from './dom.js';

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
    for (const b of boards) {
      list.append(
        el(
          'li',
          {},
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
        ),
      );
    }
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
    await load();
  } catch {
    msg.textContent = 'Could not load boards.';
  }
}
