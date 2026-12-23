import { ApiError, boardCall, type BoardAuth } from './api.js';
import { clear, el } from './dom.js';

interface Job {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  error: string | null;
  result: {
    engine?: string;
    skipped?: string[];
    clusters?: { label: string; count: number }[];
    nodes?: number;
    edges?: number;
    summary?: {
      title?: string;
      themes: string[];
      decisions: string[];
      actions: string[];
      open_questions: string[];
    };
  } | null;
}

const POLL_MS = 1000;
const GIVE_UP_MS = 3 * 60_000;

/**
 * AI facilitator panel. The browser only enqueues a job and polls its status; the worker edits the
 * board through the sync service, so the result arrives like any other collaborator's change.
 */
export function createAiPanel(boardId: string, auth: BoardAuth, onDone: () => void) {
  const status = el('p', { class: 'ai-status muted', role: 'status', 'aria-live': 'polite' });
  const result = el('div', { class: 'ai-result' });
  const diagramText = el('textarea', {
    rows: '4',
    maxlength: '4000',
    placeholder: 'Describe a flow, e.g.\n(Start) -> Sign up -> Verify email -> (Done)',
    'aria-label': 'Diagram description',
  });
  const buttons: HTMLButtonElement[] = [];
  let timer: number | undefined;
  let busy = false;

  const setBusy = (b: boolean) => {
    busy = b;
    for (const x of buttons) x.disabled = b;
  };

  function show(job: Job) {
    clear(result);
    const r = job.result;
    if (job.status === 'failed') {
      status.textContent = `Failed: ${job.error ?? 'unknown error'}`;
      return;
    }
    status.textContent = `Done${r?.engine ? ` (${r.engine === 'fallback' ? 'built-in engine' : r.engine})` : ''}`;
    if (job.kind === 'cluster' && r?.clusters) {
      result.append(
        el('ul', {}, ...r.clusters.map((c) => el('li', {}, `${c.label} (${c.count})`))),
      );
    } else if (job.kind === 'diagram') {
      result.append(el('p', {}, `Added ${r?.nodes ?? 0} shapes and ${r?.edges ?? 0} connectors.`));
    } else if (job.kind === 'summary' && r?.summary) {
      const s = r.summary;
      const part = (title: string, items: string[]) =>
        items.length
          ? [el('h3', {}, title), el('ul', {}, ...items.map((i) => el('li', {}, i)))]
          : [];
      result.append(
        ...(s.title ? [el('h3', {}, s.title)] : []),
        ...part('Themes', s.themes),
        ...part('Decisions', s.decisions),
        ...part('Actions', s.actions),
        ...part('Open questions', s.open_questions),
        el('p', { class: 'muted' }, 'A summary sticky was also added to the board.'),
      );
    }
  }

  async function poll(id: string, startedAt: number) {
    try {
      const job = (await boardCall(auth, 'GET', `/api/ai/jobs/${id}`)) as unknown as Job;
      if (job.status === 'done' || job.status === 'failed') {
        setBusy(false);
        show(job);
        if (job.status === 'done') onDone();
        return;
      }
      status.textContent =
        job.status === 'queued' ? 'Queued…' : `Working… (attempt ${job.attempts})`;
    } catch (e) {
      if (e instanceof ApiError && e.status !== 429) {
        setBusy(false);
        status.textContent = `Could not read job status: ${e.message}`;
        return;
      }
    }
    if (Date.now() - startedAt > GIVE_UP_MS) {
      setBusy(false);
      status.textContent = 'Still running in the background; changes will appear when it finishes.';
      return;
    }
    timer = window.setTimeout(() => void poll(id, startedAt), POLL_MS);
  }

  async function run(kind: 'cluster' | 'diagram' | 'summary') {
    if (busy) return;
    clear(result);
    const body = kind === 'diagram' ? { text: diagramText.value } : {};
    if (kind === 'diagram' && !diagramText.value.trim()) {
      status.textContent = 'Describe the diagram first.';
      return;
    }
    setBusy(true);
    status.textContent = 'Sending…';
    try {
      const job = (await boardCall(
        auth,
        'POST',
        `/api/boards/${boardId}/ai/${kind}`,
        body,
      )) as unknown as Job;
      void poll(job.id, Date.now());
    } catch (e) {
      setBusy(false);
      status.textContent = e instanceof ApiError ? e.message : 'Network error';
    }
  }

  const action = (label: string, kind: 'cluster' | 'diagram' | 'summary', hint?: string) => {
    const b = el('button', { class: 'btn primary', onclick: () => void run(kind) }, label);
    buttons.push(b);
    return el('div', { class: 'ai-action' }, b, hint ? el('span', { class: 'muted' }, hint) : null);
  };

  const panel = el(
    'aside',
    { class: 'ai-panel hidden', 'aria-label': 'AI facilitator' },
    el('h2', {}, 'AI facilitator'),
    action('Cluster stickies', 'cluster', 'Group related notes into frames'),
    el('label', { class: 'ai-label' }, 'Text to diagram', diagramText),
    action('Draw diagram', 'diagram'),
    action('Summarise board', 'summary', 'Decisions, actions, open questions'),
    status,
    result,
  );
  const button = el(
    'button',
    {
      class: 'btn',
      onclick: () => {
        panel.classList.toggle('hidden');
        button.setAttribute('aria-pressed', String(!panel.classList.contains('hidden')));
      },
    },
    'AI',
  );
  button.setAttribute('aria-pressed', 'false');

  return {
    panel,
    button,
    dispose: () => window.clearTimeout(timer),
  };
}
