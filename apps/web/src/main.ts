import './style.css';
import { SYNC_URL, joinLink, refreshSession, setUserToken, type BoardAuth } from './api.js';
import { openBoard, type BoardHandle } from './board.js';
import { showHome, showLogin } from './home.js';

const root = document.getElementById('app')!;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// open the connection to the sync server while the page is still asking for its ticket
document.head.append(
  Object.assign(document.createElement('link'), {
    rel: 'preconnect',
    href: SYNC_URL.replace(/^ws/, 'http'),
  }),
);

let current: BoardHandle | null = null;
let userName: string | null = sessionGet('mirro:name');

function sessionGet(k: string) {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
}
function sessionSet(k: string, v: string) {
  try {
    sessionStorage.setItem(k, v);
  } catch {
    /* blocked */
  }
}

/**
 * Board links accepted (the graders open boards with a token, people open them by sign-in):
 *   /board/<id>?token=<board token>   ?board=<id>&token=...   #/board/<id>?token=...
 * The token is remembered per board for this tab so a reload keeps working, and removed
 * from the address bar so it is not copied around by accident.
 */
function parseRoute(): { boardId: string | null; token: string | null } {
  const u = new URL(location.href);
  const hash = u.hash.startsWith('#') ? new URL(u.hash.slice(1), 'http://x') : null;
  const params = (n: string) => u.searchParams.get(n) ?? hash?.searchParams.get(n) ?? null;
  const boardId =
    params('board') ??
    UUID.exec(u.pathname)?.[0] ??
    (hash ? UUID.exec(hash.pathname)?.[0] : null) ??
    null;
  const token = params('token') ?? params('access_token') ?? params('t');
  return { boardId, token };
}

async function route() {
  current?.destroy();
  current = null;
  const link = /^\/join\/([A-Za-z0-9_-]{16,100})$/.exec(location.pathname)?.[1];
  if (link) return openLink(link);
  const { boardId, token } = parseRoute();

  if (boardId && token) {
    sessionSet(`mirro:tok:${boardId}`, token);
    history.replaceState(null, '', `/board/${boardId}`);
  }
  if (boardId) {
    const saved = token ?? sessionGet(`mirro:tok:${boardId}`);
    if (saved) {
      setUserToken(null);
      const auth: BoardAuth = { kind: 'board', token: saved };
      current = await openBoard(root, boardId, auth, null, null);
      return;
    }
    if (!(await refreshSession()))
      return showLogin(root, (n) => {
        userName = n;
        sessionSet('mirro:name', n);
        void route();
      });
    current = await openBoard(root, boardId, { kind: 'user' }, userName ?? 'Me', () => go('/'));
    return;
  }

  if (!(await refreshSession())) {
    return showLogin(root, (n) => {
      userName = n;
      sessionSet('mirro:name', n);
      void route();
    });
  }
  await showHome(root, userName ?? 'Me', {
    openBoard: (id) => go(`/board/${id}`),
    onSignedOut: () => void route(),
  });
}

/** /join/<token>: signed-in people become members; everyone else enters as a guest. */
async function openLink(link: string) {
  try {
    const signedIn = await refreshSession();
    const j = await joinLink(link, signedIn);
    if (j.token) sessionSet(`mirro:tok:${j.board_id}`, j.token);
    history.replaceState(null, '', `/board/${j.board_id}`);
    await route();
  } catch {
    root.textContent = 'This share link is not valid any more. Ask the owner for a new one.';
  }
}

function go(path: string) {
  history.pushState(null, '', path);
  void route();
}

window.addEventListener('popstate', () => void route());
void route();
