import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { Awareness } from 'y-protocols/awareness';
import { ApiError, SYNC_URL, boardCall, boardState, type BoardAuth } from './api.js';
import { createAiPanel } from './ai.js';
import { createSharePanel } from './share.js';
import { createHistoryPanel } from './history.js';
import { createToolButtons } from './extras.js';
import { CanvasController, type Tool } from './canvas.js';
import { createCommentsPanel } from './comments.js';
import { createNotificationBell } from './notifications.js';
import { clear, el, icon } from './dom.js';
import { BoardModel, CommentsModel } from './model.js';
import { SNAPSHOT, SyncProvider, type Status, type Ticket } from './provider.js';

const TOOLS: { tool: Tool; label: string; key: string; icon: string[] }[] = [
  { tool: 'select', label: 'Select', key: 'V', icon: ['M5 3l14 8-6.2 1.8L11 19z'] },
  { tool: 'sticky', label: 'Sticky note', key: 'N', icon: ['M5 4h14v11l-5 5H5z', 'M14 20v-5h5'] },
  { tool: 'rect', label: 'Rectangle', key: 'R', icon: ['M4 6h16v12H4z'] },
  { tool: 'ellipse', label: 'Ellipse', key: 'E', icon: ['M3 12a9 6 0 1 0 18 0a9 6 0 1 0-18 0'] },
  { tool: 'text', label: 'Text', key: 'T', icon: ['M5 6V4h14v2', 'M12 4v16', 'M9 20h6'] },
  {
    tool: 'connector',
    label: 'Connector',
    key: 'C',
    icon: ['M5 19c0-7 5-3 8-7s2-7 6-7', 'M15 4.5h4.5V9'],
  },
  { tool: 'frame', label: 'Frame', key: 'F', icon: ['M4 4h16v16H4z', 'M4 9h16'] },
];
const COLORS = [
  '#fde68a',
  '#fca5a5',
  '#a7f3d0',
  '#bfdbfe',
  '#ddd6fe',
  '#fbcfe8',
  '#e5e7eb',
  '#ffffff',
];
const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  editor: 'Editor',
  commenter: 'Commenter',
  viewer: 'Viewer',
};

const roleKey = (id: string) => `mirro:role:${id}`;
const hue = (n: number) => `hsl(${(n * 47) % 360} 70% 42%)`;

export interface BoardHandle {
  destroy(): void;
}

/** Mounts the whole board experience into `root`. Resolves once the first role is known. */
export async function openBoard(
  root: HTMLElement,
  boardId: string,
  auth: BoardAuth,
  userName: string | null,
  onBack: (() => void) | null,
): Promise<BoardHandle> {
  clear(root);
  const fail = (msg: string): BoardHandle => {
    root.append(
      el('div', { class: 'center-card' }, el('h1', {}, 'Cannot open board'), el('p', {}, msg)),
    );
    return { destroy() {} };
  };

  // Start downloading the board at once, alongside the ticket and the socket.
  const download = boardState(auth, boardId);

  // The first ticket also tells us our role. It is reused for the first content connection.
  let first: Ticket | null = null;
  try {
    first = (await boardCall(
      auth,
      'POST',
      `/api/boards/${boardId}/ws-ticket`,
    )) as unknown as Ticket;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 404)) {
      return fail(
        e.status === 401
          ? 'Your session or token is not valid (it may have expired).'
          : 'You do not have access to this board.',
      );
    }
    // network failure: fall through and work from the local replica if we have one
  }
  const role = first?.role ?? safeGet(roleKey(boardId)) ?? 'viewer';
  if (first) safeSet(roleKey(boardId), role);
  const canEdit = role === 'owner' || role === 'editor';
  const canComment = role !== 'viewer';

  // ---- documents: local replica first (IndexedDB), then the network ----
  const contentDoc = new Y.Doc();
  const commentsDoc = new Y.Doc();
  const idbContent = new IndexeddbPersistence(`mirro:${boardId}:content`, contentDoc);
  const idbComments = new IndexeddbPersistence(`mirro:${boardId}:comments`, commentsDoc);
  await Promise.race([
    Promise.all([idbContent.whenSynced, idbComments.whenSynced]),
    new Promise((r) => setTimeout(r, 1500)),
  ]);

  const loaded = download.then((update) => {
    if (update) Y.applyUpdate(contentDoc, update, SNAPSHOT);
  });

  const model = new BoardModel(contentDoc, canEdit);
  const comments = new CommentsModel(commentsDoc);
  const awareness = new Awareness(contentDoc);
  const myName = userName ?? `Guest (${ROLE_LABEL[role] ?? role})`;
  awareness.setLocalState({ user: { name: myName, color: hue(awareness.clientID) }, cursor: null });

  let accessLost = false;
  const fetchTicket = async (): Promise<Ticket> => {
    try {
      return (await boardCall(
        auth,
        'POST',
        `/api/boards/${boardId}/ws-ticket`,
      )) as unknown as Ticket;
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        accessLost = true; // removed from the board, or the link was revoked
        statusEl.textContent = 'Your access to this board was removed';
        statusEl.className = 'badge status off';
      }
      throw e;
    }
  };
  let firstUsed = false;
  const contentTicket = async () => {
    if (first && !firstUsed) {
      firstUsed = true;
      return first;
    }
    return fetchTicket();
  };

  // ---- UI ----
  const statusEl = el(
    'span',
    { class: 'badge status', role: 'status', 'aria-live': 'polite' },
    'Connecting…',
  );
  const presenceEl = el('div', { class: 'presence', 'aria-label': 'People on this board' });
  const canvas = el('canvas', {
    class: 'canvas',
    tabindex: '0',
    'aria-label': 'Whiteboard canvas',
  });
  const hint = el(
    'div',
    { class: 'empty-hint hidden' },
    el('strong', {}, canEdit ? 'A blank canvas' : 'This board is empty'),
    el(
      'p',
      {},
      canEdit
        ? 'Double-click anywhere to add a sticky note, or pick a tool on the left.'
        : 'Content will appear here as soon as someone adds it.',
    ),
    canEdit
      ? el(
          'ul',
          {},
          el('li', {}, 'N sticky'),
          el('li', {}, 'R rectangle'),
          el('li', {}, 'Ctrl+scroll zoom'),
          el('li', {}, 'AI clusters, diagrams, summaries'),
        )
      : null,
  );
  const stage = el('main', { class: 'stage' }, canvas, hint);
  const toolButtons = new Map<Tool, HTMLButtonElement>();

  // Assigned once, after the toolbar exists: toolbar button handlers need to reference it.
  // eslint-disable-next-line prefer-const
  let ctl: CanvasController;
  const toolbar = el('nav', { class: 'tools', 'aria-label': 'Tools' });
  for (const t of TOOLS) {
    const b = el(
      'button',
      {
        class: 'tool',
        title: `${t.label} (${t.key})`,
        'aria-label': t.label,
        disabled: !canEdit && t.tool !== 'select',
        onclick: () => ctl.setTool(t.tool),
      },
      icon(...t.icon),
    );
    toolButtons.set(t.tool, b);
    toolbar.append(b);
  }

  const palette = el('div', { class: 'palette hidden', 'aria-label': 'Colour' });
  for (const c of COLORS) {
    palette.append(
      el('button', {
        class: 'swatch',
        style: `background:${c}`,
        title: c,
        'aria-label': `Colour ${c}`,
        onclick: () => ctl.setColor(c),
      }),
    );
  }
  const delBtn = el(
    'button',
    { class: 'btn small', onclick: () => ctl.deleteSelection() },
    'Delete',
  );
  palette.append(delBtn);

  const undoBtn = el(
    'button',
    {
      class: 'btn',
      title: 'Undo (Ctrl+Z)',
      'aria-label': 'Undo',
      disabled: true,
      onclick: () => model.undo.undo(),
    },
    '↶',
  );
  const redoBtn = el(
    'button',
    {
      class: 'btn',
      title: 'Redo (Ctrl+Shift+Z)',
      'aria-label': 'Redo',
      disabled: true,
      onclick: () => model.undo.redo(),
    },
    '↷',
  );
  const syncUndo = () => {
    undoBtn.disabled = model.undo.undoStack.length === 0;
    redoBtn.disabled = model.undo.redoStack.length === 0;
  };
  for (const ev of ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const)
    model.undo.on(ev, syncUndo);

  let paused = false;
  const offlineBtn = el(
    'button',
    {
      class: 'btn',
      title: 'Disconnect to work offline, reconnect to merge',
      onclick: () => {
        paused = !paused;
        for (const p of providers) {
          if (paused) p.pause();
          else p.resume();
        }
        offlineBtn.textContent = paused ? 'Go online' : 'Work offline';
        offlineBtn.setAttribute('aria-pressed', String(paused));
      },
    },
    'Work offline',
  );
  offlineBtn.setAttribute('aria-pressed', 'false');

  const commentsUi = createCommentsPanel({
    boardId,
    auth,
    comments,
    myName,
    canComment,
    selection: () => [...(ctl?.selection ?? [])],
    getObject: (id) => model.get(id),
    show: (obj) => {
      ctl.select([obj.id]);
      ctl.centerOn(obj);
    },
    setCounts: (counts) => ctl?.setCommentCounts(counts),
  });
  const commentsPanel = commentsUi.panel;
  const commentsBtn = el(
    'button',
    {
      class: 'btn',
      onclick: () => {
        commentsPanel.classList.toggle('hidden');
        commentsBtn.setAttribute(
          'aria-pressed',
          String(!commentsPanel.classList.contains('hidden')),
        );
        ctl.invalidate();
      },
    },
    'Comments',
  );
  commentsBtn.setAttribute('aria-pressed', 'false');

  const ai = canEdit
    ? createAiPanel(
        boardId,
        auth,
        () => ctl.fit(stage.clientWidth > 720 ? 380 : 0),
        () => [...ctl.selection],
        () => commentsBtn.click(),
      )
    : null;

  const share = role === 'owner' ? createSharePanel(boardId, auth) : null;
  const history = createHistoryPanel(boardId, auth, canEdit);
  // The right-hand panels (AI, Share, History, Comments) all live in the same corner: one at a time.
  const panels = [
    ai && { button: ai.button, open: () => !ai.panel.classList.contains('hidden') },
    share && { button: share.button, open: () => !share.panel.classList.contains('hidden') },
    { button: history.button, open: () => !history.panel.classList.contains('hidden') },
    { button: commentsBtn, open: () => !commentsPanel.classList.contains('hidden') },
  ].filter((x): x is { button: HTMLButtonElement; open: () => boolean } => !!x);
  for (const me of panels) {
    // runs after the button's own toggle handler, so open() already reflects the new state
    me.button.addEventListener('click', () => {
      if (!me.open()) return;
      for (const other of panels) if (other !== me && other.open()) other.button.click();
    });
  }

  const extras = createToolButtons(model, () => ctl, canEdit);

  const bar = el(
    'header',
    { class: 'bar' },
    onBack
      ? el('button', { class: 'btn', onclick: onBack }, '← Boards')
      : el('strong', { class: 'brand' }, 'Mirro'),
    statusEl,
    el('span', { class: 'badge role' }, ROLE_LABEL[role] ?? role),
    presenceEl,
    el('span', { class: 'spacer' }),
    undoBtn,
    redoBtn,
    offlineBtn,
    el(
      'button',
      { class: 'btn', 'aria-label': 'Zoom out', onclick: () => ctl.zoomBy(1 / 1.25) },
      '−',
    ),
    el('button', { class: 'btn', 'aria-label': 'Zoom in', onclick: () => ctl.zoomBy(1.25) }, '+'),
    el('button', { class: 'btn', title: 'Fit all content (0)', onclick: () => ctl.fit() }, 'Fit'),
    ...extras.buttons,
    ai?.button,
    share?.button,
    history.button,
    commentsBtn,
    auth.kind === 'user' ? createNotificationBell() : null,
  );

  const shell = el(
    'div',
    { class: 'board' },
    bar,
    toolbar,
    stage,
    palette,
    commentsPanel,
    ai?.panel,
    share?.panel,
    history.panel,
  );
  shell.append(extras.layer);
  root.append(shell);

  ctl = new CanvasController({
    canvas,
    host: stage,
    model,
    awareness,
    canEdit,
    onTool: (t) => toolButtons.forEach((b, k) => b.classList.toggle('active', k === t)),
    onSelection: (ids) => {
      palette.classList.toggle('hidden', !(canEdit && ids.length > 0));
      ai?.setSelectionCount(ids.length);
      commentsUi.render();
    },
  });
  ctl.setTool('select');

  // ---- sync ----
  let contentStatus: Status = 'connecting';
  let contentSynced = false;
  let fitted = false;
  const updateHint = () =>
    hint.classList.toggle('hidden', !(contentSynced && model.objects().length === 0));
  model.onChange(updateHint);
  const setStatus = () => {
    const [text, cls] =
      contentStatus === 'connected' && contentSynced
        ? ['Live', 'ok']
        : contentStatus === 'connected'
          ? ['Syncing…', 'warn']
          : contentStatus === 'connecting'
            ? ['Connecting…', 'warn']
            : contentStatus === 'paused'
              ? ['Offline mode: changes saved locally', 'off']
              : ['Offline: changes saved locally, will merge on reconnect', 'off'];
    const online = contentStatus === 'connected';
    ctl.setPeersVisible(online);
    renderPresence();
    if (accessLost) return;
    statusEl.textContent = text;
    statusEl.className = `badge status ${cls}`;
    if (contentStatus === 'connected' && contentSynced && !fitted) {
      fitted = true;
      if (model.objects().length) ctl.fit(); // first load: bring existing content into view
    }
  };

  const content = new SyncProvider({
    doc: contentDoc,
    baseUrl: SYNC_URL,
    boardId,
    docName: 'content',
    getTicket: contentTicket,
    awareness,
    readOnly: !canEdit,
    ready: loaded,
    onStatus: (s, synced) => {
      contentStatus = s;
      contentSynced = synced;
      setStatus();
      updateHint();
    },
  });
  const commentsProv = new SyncProvider({
    doc: commentsDoc,
    baseUrl: SYNC_URL,
    boardId,
    docName: 'comments',
    getTicket: fetchTicket,
    readOnly: !canComment,
  });
  const providers = [content, commentsProv];
  content.connect();
  // comments wait for the board, so they do not compete with it for a slow connection
  void loaded.finally(() => commentsProv.connect());
  // show what we already have (download or IndexedDB) without waiting for the socket
  void loaded.finally(() => {
    updateHint();
    if (!fitted && model.objects().length) {
      fitted = true;
      ctl.fit();
    }
  });

  // ---- presence ----
  function renderPresence() {
    clear(presenceEl);
    awareness.getStates().forEach((st, id) => {
      const u = st.user as { name: string; color: string } | undefined;
      if (!u) return;
      const me = id === awareness.clientID;
      if (!me && contentStatus !== 'connected') return; // peers are unknown while offline
      presenceEl.append(
        el(
          'span',
          {
            class: 'avatar',
            style: `background:${u.color}`,
            title: me ? `${u.name} (you)` : u.name,
          },
          u.name
            .replace(/[^A-Za-z0-9]/g, '')
            .slice(0, 2)
            .toUpperCase() || '?',
        ),
      );
    });
  }
  awareness.on('change', renderPresence);
  renderPresence();

  commentsUi.render();
  model.onChange(commentsUi.render);
  if (new URLSearchParams(location.search).has('comments')) commentsBtn.click();

  document.title = 'Board · Mirro';
  canvas.focus();
  // Test hook for the browser QA scripts. Vite strips this from production builds.
  if (import.meta.env.DEV)
    (window as unknown as Record<string, unknown>).__mirro = { model, ctl, comments, awareness };

  return {
    destroy() {
      ai?.dispose();
      extras.dispose();
      providers.forEach((p) => p.destroy());
      ctl.destroy();
      awareness.destroy();
      void idbContent.destroy();
      void idbComments.destroy();
      contentDoc.destroy();
      commentsDoc.destroy();
      clear(root);
    },
  };
}

function safeGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function safeSet(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage may be blocked */
  }
}
