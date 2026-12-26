import { ApiError, boardCall, type BoardAuth } from './api.js';
import { clear, el } from './dom.js';

interface Member {
  user_id: string;
  email: string;
  role: string;
}

const ROLE_OPTIONS: [string, string][] = [
  ['editor', 'Editor: can edit'],
  ['commenter', 'Commenter: can comment'],
  ['viewer', 'Viewer: read only'],
  ['owner', 'Owner: full control'],
];

/** Share dialog (owners only): invite registered users by email and manage their role. */
export function createSharePanel(boardId: string, auth: BoardAuth) {
  const msg = el('p', { class: 'ai-status', role: 'status', 'aria-live': 'polite' });
  msg.hidden = true;
  const say = (text: string, kind: 'ok' | 'err' | 'work' = 'ok') => {
    msg.textContent = text;
    msg.dataset.kind = kind;
    msg.hidden = !text;
  };
  const list = el('ul', { class: 'member-list' });
  const email = el('input', {
    type: 'email',
    placeholder: 'teammate@example.com',
    autocomplete: 'off',
    'aria-label': 'Email to invite',
  });
  const roleSelect = (value: string, label: string) => {
    const s = el('select', { 'aria-label': label });
    for (const [v, text] of ROLE_OPTIONS) {
      const o = el('option', { value: v }, text);
      if (v === value) o.selected = true;
      s.append(o);
    }
    return s;
  };
  const inviteRole = roleSelect('editor', 'Role for the invitation');
  const path = `/api/boards/${boardId}/members`;

  async function load() {
    try {
      const d = (await boardCall(auth, 'GET', path)) as unknown as { members: Member[] };
      clear(list);
      if (!d.members.length) {
        list.append(
          el(
            'li',
            { class: 'muted' },
            'Only you so far. Invite someone who already has a Mirro account.',
          ),
        );
      }
      for (const m of d.members) {
        const sel = roleSelect(m.role, `Role of ${m.email}`);
        sel.addEventListener('change', () => void setRole(m.email, sel.value));
        list.append(
          el(
            'li',
            { class: 'member' },
            el('span', { class: 'member-email' }, m.email || m.user_id),
            sel,
            el(
              'button',
              {
                class: 'btn small',
                'aria-label': `Remove ${m.email}`,
                onclick: () => void remove(m),
              },
              'Remove',
            ),
          ),
        );
      }
    } catch (e) {
      say(e instanceof ApiError ? e.message : 'Could not load members', 'err');
    }
  }

  async function setRole(addr: string, role: string) {
    say('Saving…', 'work');
    try {
      await boardCall(auth, 'POST', path, { email: addr, role });
      say('Saved', 'ok');
    } catch (e) {
      say(friendly(e), 'err');
    }
    await load();
  }

  async function remove(m: Member) {
    try {
      await boardCall(auth, 'DELETE', `${path}?user_id=${encodeURIComponent(m.user_id)}`);
      say(`Removed ${m.email}`, 'ok');
    } catch (e) {
      say(friendly(e), 'err');
    }
    await load();
  }

  const friendly = (e: unknown) =>
    e instanceof ApiError
      ? e.status === 404
        ? 'No Mirro account with that email yet. They need to register first.'
        : e.status === 409
          ? 'You cannot change your own access.'
          : e.message
      : 'Network error';

  const invite = async () => {
    const addr = email.value.trim();
    if (!addr) return say('Enter an email address.', 'err');
    say('Inviting…', 'work');
    try {
      await boardCall(auth, 'POST', path, { email: addr, role: inviteRole.value });
      email.value = '';
      say(`${addr} can now open this board.`, 'ok');
    } catch (e) {
      say(friendly(e), 'err');
    }
    await load();
  };

  // ---- share links ----
  const linkPath = `/api/boards/${boardId}/links`;
  const linkList = el('ul', { class: 'member-list' });
  const linkOut = el('div', { class: 'invite-form hidden' });
  const linkRole = el('select', { 'aria-label': 'Role the link gives' });
  for (const [v, text] of ROLE_OPTIONS.filter(([v]) => v !== 'owner'))
    linkRole.append(el('option', { value: v }, text));
  linkRole.value = 'viewer';

  async function loadLinks() {
    try {
      const d = (await boardCall(auth, 'GET', linkPath)) as unknown as {
        links: { id: string; role: string; created_at: string }[];
      };
      clear(linkList);
      if (!d.links.length) linkList.append(el('li', { class: 'muted' }, 'No active links.'));
      for (const l of d.links)
        linkList.append(
          el(
            'li',
            { class: 'member' },
            el(
              'span',
              { class: 'member-email' },
              `${l.role} link · ${new Date(l.created_at).toLocaleDateString()}`,
            ),
            el(
              'button',
              {
                class: 'btn small',
                'aria-label': `Revoke ${l.role} link`,
                onclick: () => void revoke(l.id),
              },
              'Revoke',
            ),
          ),
        );
    } catch (e) {
      say(friendly(e), 'err');
    }
  }

  async function createLink() {
    try {
      const d = (await boardCall(auth, 'POST', linkPath, { role: linkRole.value })) as unknown as {
        token: string;
      };
      const url = `${location.origin}/join/${d.token}`;
      const field = el('input', { type: 'text', readonly: true, 'aria-label': 'Share link' });
      field.value = url;
      clear(linkOut);
      linkOut.append(
        field,
        el(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: () => {
              field.select();
              void navigator.clipboard?.writeText(url).then(() => say('Link copied', 'ok'));
            },
          },
          'Copy',
        ),
      );
      linkOut.classList.remove('hidden');
      say('Copy it now: the link is shown only once.', 'ok');
    } catch (e) {
      say(friendly(e), 'err');
    }
    await loadLinks();
  }

  async function revoke(id: string) {
    try {
      await boardCall(auth, 'DELETE', `${linkPath}/${id}`);
      linkOut.classList.add('hidden');
      say('Link revoked. Guests using it are disconnected.', 'ok');
    } catch (e) {
      say(friendly(e), 'err');
    }
    await loadLinks();
  }

  const panel = el(
    'aside',
    { class: 'ai-panel share-panel hidden', 'aria-label': 'Share board' },
    el(
      'header',
      { class: 'ai-head' },
      el(
        'div',
        {},
        el('h2', {}, 'Share board'),
        el('p', { class: 'ai-desc' }, 'Invite people who already have an account.'),
      ),
      el(
        'button',
        { class: 'ai-close', 'aria-label': 'Close share panel', onclick: () => button.click() },
        '×',
      ),
    ),
    msg,
    el(
      'section',
      { class: 'ai-card' },
      el(
        'form',
        {
          class: 'invite-form',
          onsubmit: (e) => {
            e.preventDefault();
            void invite();
          },
        },
        email,
        inviteRole,
        el('button', { class: 'btn primary', type: 'submit' }, 'Invite'),
      ),
    ),
    el(
      'section',
      { class: 'ai-card' },
      el('h3', {}, 'Share link'),
      el(
        'p',
        { class: 'ai-desc' },
        'Anyone with the link gets this role, with or without an account.',
      ),
      el(
        'div',
        { class: 'invite-form' },
        linkRole,
        el(
          'button',
          { class: 'btn primary', type: 'button', onclick: () => void createLink() },
          'Create link',
        ),
      ),
      linkOut,
      linkList,
    ),
    el('section', { class: 'ai-card' }, el('h3', {}, 'People with access'), list),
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
          void load();
          void loadLinks();
        }
      },
    },
    'Share',
  );
  button.setAttribute('aria-pressed', 'false');
  return {
    panel,
    button,
    close: () => button.getAttribute('aria-pressed') === 'true' && button.click(),
  };
}
