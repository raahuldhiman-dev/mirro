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
    comments?: number;
    overview?: string;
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
export function createAiPanel(
  boardId: string,
  auth: BoardAuth,
  onDone: () => void,
  getSelection: () => string[] = () => [],
  showComments: () => void = () => undefined,
) {
  const status = el('p', { class: 'ai-status', role: 'status', 'aria-live': 'polite' });
  status.hidden = true;
  type Kind = 'work' | 'ok' | 'err' | 'info';
  const setStatus = (text: string, kind: Kind = 'info') => {
    status.textContent = text;
    status.dataset.kind = kind;
    status.hidden = !text;
  };
  const result = el('div', { class: 'ai-result' });
  const scope = el('p', { class: 'ai-scope' });
  /** Tells the user what Group notes / Write summary will act on. */
  const setSelectionCount = (n: number) => {
    scope.textContent =
      n > 0
        ? `Group notes and Write summary use your ${n} selected object${n === 1 ? '' : 's'}.`
        : 'Group notes and Write summary use the whole board. Select objects to limit them.';
    scope.dataset.mode = n > 0 ? 'selection' : 'board';
  };
  setSelectionCount(0);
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
      setStatus(`Failed: ${job.error ?? 'unknown error'}`, 'err');
      return;
    }
    setStatus(
      `Done${r?.engine ? ` · ${r.engine === 'fallback' ? 'built-in engine' : r.engine}` : ''}`,
      'ok',
    );
    // the AI model was skipped (rate limit, outage): say so, the built-in engine is much simpler
    const why =
      r?.engine === 'fallback' && r.skipped?.length
        ? /429|rate/i.test(r.skipped.join(' '))
          ? 'The AI model is rate-limited right now, so the simpler built-in engine was used. Try again in a minute.'
          : 'The AI model was unavailable, so the simpler built-in engine was used.'
        : '';
    if (why) result.append(el('p', { class: 'muted' }, why));
    if (job.kind === 'critique') {
      result.append(
        el('p', {}, r?.overview ?? ''),
        el('p', { class: 'muted' }, `${r?.comments ?? 0} comments were added to the board.`),
        el('button', { class: 'btn primary', onclick: showComments }, 'Read the comments'),
      );
      return;
    }
    result.append(
      el('p', { class: 'muted' }, 'Not what you wanted? ↶ (Ctrl+Z) undoes it for everyone.'),
    );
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
        ...(s.title ? [el('p', { class: 'ai-result-title' }, s.title)] : []),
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
        if (job.status === 'done' && job.kind !== 'critique') onDone();
        return;
      }
      setStatus(job.status === 'queued' ? 'Queued…' : `Working… (attempt ${job.attempts})`, 'work');
    } catch (e) {
      if (e instanceof ApiError && e.status !== 429) {
        setBusy(false);
        setStatus(`Could not read job status: ${e.message}`, 'err');
        return;
      }
    }
    if (Date.now() - startedAt > GIVE_UP_MS) {
      setBusy(false);
      setStatus('Still running in the background; changes will appear when it finishes.');
      return;
    }
    timer = window.setTimeout(() => void poll(id, startedAt), POLL_MS);
  }

  async function run(kind: 'cluster' | 'diagram' | 'summary' | 'critique') {
    if (busy) return;
    clear(result);
    const ids = getSelection();
    const body =
      kind === 'diagram'
        ? { text: diagramText.value }
        : ids.length
          ? { ids: ids.slice(0, 500) }
          : {};
    if (kind === 'diagram' && !diagramText.value.trim()) {
      setStatus('Describe the diagram first.', 'err');
      return;
    }
    setBusy(true);
    setStatus('Sending…', 'work');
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
      setStatus(e instanceof ApiError ? e.message : 'Network error', 'err');
    }
  }

  const card = (
    icon: string,
    title: string,
    desc: string,
    label: string,
    kind: 'cluster' | 'diagram' | 'summary' | 'critique',
    extra?: Node,
  ) => {
    const b = el('button', { class: 'btn primary ai-run', onclick: () => void run(kind) }, label);
    buttons.push(b);
    return el(
      'section',
      { class: 'ai-card' },
      el(
        'header',
        { class: 'ai-card-head' },
        el('span', { class: 'ai-icon', 'aria-hidden': 'true' }, icon),
        el('div', {}, el('h3', {}, title), el('p', { class: 'ai-desc' }, desc)),
      ),
      extra,
      b,
    );
  };

  const panel = el(
    'aside',
    { class: 'ai-panel hidden', 'aria-label': 'AI facilitator' },
    el(
      'header',
      { class: 'ai-head' },
      el(
        'div',
        {},
        el('h2', {}, 'AI facilitator'),
        el('p', { class: 'ai-desc' }, 'Edits appear live for everyone on the board.'),
      ),
      el(
        'button',
        { class: 'ai-close', 'aria-label': 'Close AI panel', onclick: () => button.click() },
        '×',
      ),
    ),
    scope,
    status,
    result,
    card(
      '▦',
      'Cluster stickies',
      'Group related notes into labelled frames.',
      'Group notes',
      'cluster',
    ),
    card(
      '⇢',
      'Text to diagram',
      'Ask for a system architecture, or write steps with arrows.',
      'Draw diagram',
      'diagram',
      diagramText,
    ),
    card(
      '≡',
      'Summarise board',
      'Decisions, actions and open questions.',
      'Write summary',
      'summary',
    ),
    card(
      '!',
      'Critique my system design',
      'Reviews the diagram and leaves comments on the weak spots.',
      'Review design',
      'critique',
    ),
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
    setSelectionCount,
    dispose: () => window.clearTimeout(timer),
  };
}
