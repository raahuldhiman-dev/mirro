import { boardCall, type BoardAuth } from './api.js';
import { clear, el } from './dom.js';
import type { Obj } from './geometry.js';
import type { Comment, CommentsModel, Thread } from './model.js';

interface Person {
  id: string;
  name: string;
}

export interface CommentsPanelOptions {
  boardId: string;
  auth: BoardAuth;
  comments: CommentsModel;
  myName: string;
  canComment: boolean;
  selection: () => string[];
  getObject: (id: string) => Obj | undefined;
  /** Select and centre the object a thread is about. */
  show: (o: Obj) => void;
  /** Open threads per object, drawn as badges on the canvas. */
  setCounts: (counts: Map<string, number>) => void;
}

const time = (ts: number) =>
  new Date(ts).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/** "@Name" in the text -> that person's account id. Longest names first, so "Ann Lee" beats "Ann". */
export function mentionsIn(body: string, people: Person[]): string[] {
  let rest = body.toLowerCase();
  const out: string[] = [];
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const tag = `@${p.name.toLowerCase()}`;
    if (!p.name || !rest.includes(tag)) continue;
    out.push(p.id);
    rest = rest.split(tag).join(' ');
  }
  return out;
}

export function createCommentsPanel(o: CommentsPanelOptions) {
  let people: Person[] = [];
  let me: string | null = null;
  let replyTo: Comment | null = null;
  let showResolved = false;

  const list = el('div', { class: 'comment-list' });
  const target = el('div', { class: 'muted' });
  const suggest = el('div', { class: 'mention-list' });
  const input = el('textarea', {
    class: 'comment-input',
    placeholder: 'Write a comment… use @ to mention someone',
    maxlength: '2000',
    'aria-label': 'Comment text',
  });

  async function loadPeople() {
    try {
      const d = (await boardCall(o.auth, 'GET', `/api/boards/${o.boardId}/people`)) as unknown as {
        me: string | null;
        people: Person[];
      };
      me = d.me;
      people = d.people;
    } catch {
      /* offline: comments still work, without mention suggestions */
    }
  }

  function renderSuggestions() {
    clear(suggest);
    const typed = /(?:^|\s)@([^@\n]{0,30})$/.exec(input.value.slice(0, input.selectionStart));
    if (!typed) return;
    const q = typed[1]!.toLowerCase();
    const matches = people.filter((p) => p.id !== me && p.name.toLowerCase().startsWith(q));
    for (const p of matches.slice(0, 5)) {
      suggest.append(
        el(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: () => {
              const end = input.selectionStart;
              const start = end - typed[1]!.length;
              input.value = `${input.value.slice(0, start)}${p.name} ${input.value.slice(end)}`;
              clear(suggest);
              input.focus();
            },
          },
          `@${p.name}`,
        ),
      );
    }
  }
  input.addEventListener('input', renderSuggestions);
  input.addEventListener('focus', () => void loadPeople().then(renderSuggestions));

  function post() {
    const body = input.value.trim();
    if (!body) return;
    const parent = replyTo;
    o.comments.add(o.myName, body, parent ? parent.objectId : o.selection()[0], {
      parentId: parent?.id,
      authorId: me ?? undefined,
      mentions: mentionsIn(body, people),
    });
    input.value = '';
    replyTo = null;
    clear(suggest);
    render();
  }

  /** The body as text nodes, with @names emphasised. Never innerHTML. */
  function body(c: Comment) {
    const p = el('p', {});
    const names = people.map((x) => `@${x.name}`).sort((a, b) => b.length - a.length);
    const re = names.length
      ? new RegExp(`(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i')
      : null;
    for (const [i, part] of (re ? c.body.split(re) : [c.body]).entries())
      p.append(i % 2 ? el('mark', {}, part) : document.createTextNode(part));
    return p;
  }

  const one = (c: Comment, cls: string) =>
    el(
      'div',
      { class: cls },
      el('header', {}, el('strong', {}, c.author), el('time', {}, time(c.ts))),
      body(c),
    );

  function thread(t: Thread, selected: string[]) {
    const c = t.root;
    const obj = c.objectId ? o.getObject(c.objectId) : undefined;
    const card = el('article', {
      class:
        'comment' +
        (c.objectId && selected.includes(c.objectId) ? ' on' : '') +
        (t.resolved ? ' resolved' : ''),
      onclick: () => obj && o.show(obj),
    });
    card.append(one(c, 'root'), ...t.replies.map((r) => one(r, 'reply')));
    if (c.objectId)
      card.append(
        el(
          'small',
          {},
          obj
            ? `On: ${obj.type}${obj.text ? ' “' + obj.text.slice(0, 24) + '”' : ''}`
            : 'On a deleted object',
        ),
      );
    if (o.canComment)
      card.append(
        el(
          'footer',
          {},
          el(
            'button',
            {
              class: 'btn small',
              onclick: (e) => {
                e.stopPropagation();
                replyTo = c;
                render();
                input.focus();
              },
            },
            'Reply',
          ),
          el(
            'button',
            {
              class: 'btn small',
              onclick: (e) => {
                e.stopPropagation();
                o.comments.resolve(c.id, !t.resolved);
              },
            },
            t.resolved ? 'Reopen' : 'Resolve',
          ),
        ),
      );
    return card;
  }

  function render() {
    const threads = o.comments.threads();
    const selected = o.selection();
    const counts = new Map<string, number>();
    for (const t of threads)
      if (!t.resolved && t.root.objectId)
        counts.set(t.root.objectId, (counts.get(t.root.objectId) ?? 0) + 1 + t.replies.length);
    o.setCounts(counts);

    clear(list);
    const hidden = threads.filter((t) => t.resolved).length;
    const shown = threads.filter((t) => showResolved || !t.resolved);
    if (!shown.length) list.append(el('p', { class: 'muted' }, 'No open comments.'));
    for (const t of shown) list.append(thread(t, selected));
    if (hidden)
      list.append(
        el(
          'button',
          {
            class: 'link',
            onclick: () => {
              showResolved = !showResolved;
              render();
            },
          },
          showResolved ? 'Hide resolved' : `Show ${hidden} resolved`,
        ),
      );

    clear(target);
    if (replyTo) {
      target.append(
        `Replying to ${replyTo.author} `,
        el(
          'button',
          {
            class: 'link',
            onclick: () => {
              replyTo = null;
              render();
            },
          },
          'Cancel',
        ),
      );
    } else
      target.append(
        selected.length ? 'Commenting on the selected object' : 'Commenting on the board',
      );
  }

  const panel = el(
    'aside',
    { class: 'comments hidden', 'aria-label': 'Comments' },
    el('h2', {}, 'Comments'),
    list,
    o.canComment
      ? el(
          'div',
          { class: 'comment-form' },
          target,
          suggest,
          input,
          el('button', { class: 'btn primary', onclick: post }, 'Post'),
        )
      : el('p', { class: 'muted' }, 'Viewers can read comments but not write them.'),
  );
  o.comments.onChange(render);
  void loadPeople().then(render);
  return { panel, render };
}
