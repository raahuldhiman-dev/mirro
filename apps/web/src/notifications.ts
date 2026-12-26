import { authed } from './api.js';
import { clear, el } from './dom.js';

interface Notification {
  id: string;
  board_id: string;
  board_title: string;
  kind: 'mention' | 'reply';
  from_name: string;
  snippet: string;
  created_at: string;
  read: boolean;
}

const POLL_MS = 15_000;

/** The bell: unread mentions and replies for the signed-in user. Polls while it is on screen. */
export function createNotificationBell() {
  const list = el('ul', { class: 'notif-list hidden', 'aria-label': 'Notifications' });
  const button = el(
    'button',
    {
      class: 'btn',
      'aria-label': 'Notifications',
      onclick: () => {
        list.classList.toggle('hidden');
        if (!list.classList.contains('hidden')) void open();
      },
    },
    '🔔',
  );
  const node = el('div', { class: 'notif' }, button, list);
  let items: Notification[] = [];

  function render(unread: number) {
    button.textContent = unread ? `🔔 ${unread}` : '🔔';
    button.classList.toggle('primary', unread > 0);
    clear(list);
    if (!items.length) list.append(el('li', { class: 'muted' }, 'No mentions or replies yet.'));
    for (const n of items)
      list.append(
        el(
          'li',
          {},
          el(
            'a',
            { href: `/board/${n.board_id}?comments=1`, class: n.read ? '' : 'unread' },
            el(
              'strong',
              {},
              `${n.from_name} ${n.kind === 'reply' ? 'replied to you' : 'mentioned you'}`,
            ),
            el('span', {}, n.snippet),
            el(
              'small',
              { class: 'muted' },
              `${n.board_title} · ${new Date(n.created_at).toLocaleString()}`,
            ),
          ),
        ),
      );
  }

  async function load() {
    try {
      const d = (await authed('GET', '/api/notifications')) as unknown as {
        notifications: Notification[];
        unread: number;
      };
      items = d.notifications;
      render(d.unread);
    } catch {
      /* offline or signed out: keep what is shown */
    }
  }

  async function open() {
    await load();
    await authed('POST', '/api/notifications/read', {}).catch(() => undefined);
    button.textContent = '🔔';
    button.classList.remove('primary');
  }

  const timer = window.setInterval(() => {
    if (!node.isConnected) return window.clearInterval(timer);
    if (!document.hidden && list.classList.contains('hidden')) void load();
  }, POLL_MS);
  void load();
  return node;
}
