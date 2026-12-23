import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import type { DocName } from '@mirro/shared';
import type { Store } from './store.js';

const LOAD_ORIGIN = Symbol('load');

export interface DocManagerOptions {
  /** Compact after this many appended updates since the last snapshot. */
  compactAfterUpdates?: number;
  /** Evict from memory after this many ms with no connections. */
  idleMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

export interface DocEntry {
  boardId: string;
  name: DocName;
  doc: Y.Doc;
  awareness: Awareness;
  conns: Set<unknown>;
  lastActive: number;
  /** Persistence work is serialised through this chain so ids stay ordered. */
  chain: Promise<void>;
  lastId: number;
  sinceSnapshot: number;
}

/**
 * Owns one live Y.Doc per (board, doc-name). This is the single writer: WebSocket clients
 * and REST (via internal HTTP) all mutate the same in-memory doc, so Node's single thread
 * linearises concurrent writes. Every change is appended to the store; compaction folds
 * history into a snapshot.
 */
export class DocManager {
  private entries = new Map<string, DocEntry>();
  private loading = new Map<string, Promise<DocEntry>>();
  private compactAfter: number;
  private idleMs: number;
  private log: (msg: string, err?: unknown) => void;
  private sweeper?: NodeJS.Timeout;

  constructor(
    private store: Store,
    opts: DocManagerOptions = {},
  ) {
    this.compactAfter = opts.compactAfterUpdates ?? 200;
    this.idleMs = opts.idleMs ?? 5 * 60_000;
    this.log = opts.log ?? ((m, e) => console.error(m, e ?? ''));
  }

  startSweeper(): void {
    this.sweeper = setInterval(() => void this.evictIdle(), 60_000);
    this.sweeper.unref();
  }

  async get(boardId: string, name: DocName): Promise<DocEntry> {
    const key = `${boardId}:${name}`;
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastActive = Date.now();
      return existing;
    }
    let p = this.loading.get(key);
    if (!p) {
      p = this.load(boardId, name).finally(() => this.loading.delete(key));
      this.loading.set(key, p);
    }
    const entry = await p;
    this.entries.set(key, entry);
    return entry;
  }

  private async load(boardId: string, name: DocName): Promise<DocEntry> {
    const loaded = await this.store.load(boardId, name);
    const doc = new Y.Doc();
    doc.transact(() => {
      if (loaded.snapshot) Y.applyUpdate(doc, loaded.snapshot);
      for (const u of loaded.updates) Y.applyUpdate(doc, u);
    }, LOAD_ORIGIN);

    const entry: DocEntry = {
      boardId,
      name,
      doc,
      awareness: new Awareness(doc),
      conns: new Set(),
      lastActive: Date.now(),
      chain: Promise.resolve(),
      lastId: loaded.lastId,
      sinceSnapshot: loaded.updates.length,
    };
    // Awareness holds ephemeral cursor state only; never persisted.
    entry.awareness.setLocalState(null);

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === LOAD_ORIGIN) return;
      this.enqueue(entry, async () => {
        entry.lastId = await this.store.appendUpdate(boardId, name, update);
        entry.sinceSnapshot++;
        if (entry.sinceSnapshot >= this.compactAfter) await this.compact(entry);
      });
    });
    return entry;
  }

  private enqueue(entry: DocEntry, job: () => Promise<void>): void {
    entry.chain = entry.chain
      .then(job)
      .catch((e) => this.log(`persist failed ${entry.boardId}`, e));
  }

  /**
   * Snapshot = full current state, watermark = last id appended so far. Updates queued after
   * the watermark may already be inside the snapshot; replaying them later is harmless because
   * Yjs updates are idempotent.
   */
  private async compact(entry: DocEntry): Promise<void> {
    const snapshot = Y.encodeStateAsUpdate(entry.doc);
    await this.store.saveSnapshot(entry.boardId, entry.name, snapshot, entry.lastId);
    entry.sinceSnapshot = 0;
  }

  /** Wait until everything applied so far is durable. Used on shutdown and in tests. */
  async flush(): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => e.chain));
  }

  /**
   * The board was deleted: disconnect everyone and forget its in-memory docs. Pending writes finish
   * first (the board row still exists at this point), so nothing is persisted for a missing board.
   */
  async drop(boardId: string): Promise<void> {
    for (const name of ['content', 'comments'] as const) {
      const key = `${boardId}:${name}`;
      const e = this.entries.get(key);
      if (!e) continue;
      this.entries.delete(key);
      for (const c of e.conns)
        (c as { close?: (code: number, why: string) => void }).close?.(4404, 'board deleted');
      await e.chain;
      e.awareness.destroy();
      e.doc.destroy();
    }
  }

  async evictIdle(now = Date.now()): Promise<void> {
    for (const [key, e] of this.entries) {
      if (e.conns.size === 0 && now - e.lastActive > this.idleMs) {
        await e.chain;
        if (e.conns.size === 0) {
          this.entries.delete(key);
          e.awareness.destroy();
          e.doc.destroy();
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await this.flush();
  }

  get size(): number {
    return this.entries.size;
  }
}
