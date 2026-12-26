import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { DocName } from '@mirro/shared';

/** What a persistence backend must provide. Tests use MemoryStore; production uses PgStore. */
export interface LoadedDoc {
  snapshot: Uint8Array | null;
  /** Updates with id > snapshot.up_to_update_id, in order. */
  updates: Uint8Array[];
  /** Highest update id seen (snapshot watermark or last update). */
  lastId: number;
}

export type VersionKind = 'auto' | 'manual';
export interface VersionMeta {
  id: string;
  kind: VersionKind;
  label: string;
  objects: number;
  created_at: string;
}
export interface NewVersion {
  kind: VersionKind;
  label: string;
  objects: number;
  state: Uint8Array;
}
/** Per board and kind; the oldest go first. */
export const VERSIONS_KEPT = 50;

export interface Store {
  addVersion(boardId: string, v: NewVersion): Promise<VersionMeta>;
  /** Newest first. */
  listVersions(boardId: string): Promise<VersionMeta[]>;
  getVersion(boardId: string, id: string): Promise<{ label: string; state: Uint8Array } | null>;
  load(boardId: string, doc: DocName): Promise<LoadedDoc>;
  appendUpdate(boardId: string, doc: DocName, update: Uint8Array): Promise<number>;
  /** Replace history up to `upToId` with one snapshot (atomic). */
  saveSnapshot(boardId: string, doc: DocName, snapshot: Uint8Array, upToId: number): Promise<void>;
}

export class MemoryStore implements Store {
  private seq = 0;
  private updates = new Map<string, { id: number; update: Uint8Array }[]>();
  private snaps = new Map<string, { snapshot: Uint8Array; upTo: number }>();
  private k = (b: string, d: DocName) => `${b}:${d}`;
  private versions = new Map<string, (VersionMeta & { state: Uint8Array })[]>();

  async addVersion(boardId: string, v: NewVersion): Promise<VersionMeta> {
    const meta = {
      id: randomUUID(),
      kind: v.kind,
      label: v.label,
      objects: v.objects,
      created_at: new Date().toISOString(),
    };
    const list = [{ ...meta, state: v.state }, ...(this.versions.get(boardId) ?? [])];
    let n = 0;
    this.versions.set(
      boardId,
      list.filter((x) => x.kind !== v.kind || ++n <= VERSIONS_KEPT),
    );
    return meta;
  }
  async listVersions(boardId: string): Promise<VersionMeta[]> {
    return (this.versions.get(boardId) ?? []).map((v) => ({
      id: v.id,
      kind: v.kind,
      label: v.label,
      objects: v.objects,
      created_at: v.created_at,
    }));
  }
  async getVersion(boardId: string, id: string) {
    const v = this.versions.get(boardId)?.find((x) => x.id === id);
    return v ? { label: v.label, state: v.state } : null;
  }

  async load(boardId: string, doc: DocName): Promise<LoadedDoc> {
    const key = this.k(boardId, doc);
    const snap = this.snaps.get(key);
    const ups = (this.updates.get(key) ?? []).filter((u) => u.id > (snap?.upTo ?? 0));
    const lastId = ups.length ? ups[ups.length - 1]!.id : (snap?.upTo ?? 0);
    return { snapshot: snap?.snapshot ?? null, updates: ups.map((u) => u.update), lastId };
  }
  async appendUpdate(boardId: string, doc: DocName, update: Uint8Array): Promise<number> {
    const key = this.k(boardId, doc);
    const id = ++this.seq;
    const list = this.updates.get(key) ?? [];
    list.push({ id, update });
    this.updates.set(key, list);
    return id;
  }
  async saveSnapshot(boardId: string, doc: DocName, snapshot: Uint8Array, upToId: number) {
    const key = this.k(boardId, doc);
    this.snaps.set(key, { snapshot, upTo: upToId });
    this.updates.set(
      key,
      (this.updates.get(key) ?? []).filter((u) => u.id > upToId),
    );
  }
  /** Test helper. */
  updateCount(boardId: string, doc: DocName): number {
    return (this.updates.get(this.k(boardId, doc)) ?? []).length;
  }
}

export class PgStore implements Store {
  constructor(private pool: pg.Pool) {}

  async addVersion(boardId: string, v: NewVersion): Promise<VersionMeta> {
    const r = await this.pool.query(
      `INSERT INTO board_versions (board_id, kind, label, objects, state) VALUES ($1,$2,$3,$4,$5)
       RETURNING id, kind, label, objects, created_at`,
      [boardId, v.kind, v.label, v.objects, Buffer.from(v.state)],
    );
    await this.pool.query(
      `DELETE FROM board_versions WHERE id IN (
         SELECT id FROM board_versions WHERE board_id=$1 AND kind=$2
         ORDER BY created_at DESC OFFSET $3)`,
      [boardId, v.kind, VERSIONS_KEPT],
    );
    return r.rows[0] as VersionMeta;
  }

  async listVersions(boardId: string): Promise<VersionMeta[]> {
    const r = await this.pool.query(
      `SELECT id, kind, label, objects, created_at FROM board_versions
       WHERE board_id=$1 ORDER BY created_at DESC`,
      [boardId],
    );
    return r.rows;
  }

  async getVersion(boardId: string, id: string) {
    const r = await this.pool.query(
      'SELECT label, state FROM board_versions WHERE board_id=$1 AND id=$2',
      [boardId, id],
    );
    return r.rows[0]
      ? { label: r.rows[0].label as string, state: new Uint8Array(r.rows[0].state) }
      : null;
  }

  async load(boardId: string, doc: DocName): Promise<LoadedDoc> {
    const s = await this.pool.query(
      'SELECT snapshot, up_to_update_id FROM doc_snapshots WHERE board_id=$1 AND doc=$2',
      [boardId, doc],
    );
    const upTo = s.rows[0] ? Number(s.rows[0].up_to_update_id) : 0;
    const u = await this.pool.query(
      'SELECT id, update FROM doc_updates WHERE board_id=$1 AND doc=$2 AND id > $3 ORDER BY id',
      [boardId, doc, upTo],
    );
    const lastId = u.rows.length ? Number(u.rows[u.rows.length - 1].id) : upTo;
    return {
      snapshot: s.rows[0] ? new Uint8Array(s.rows[0].snapshot) : null,
      updates: u.rows.map((r) => new Uint8Array(r.update)),
      lastId,
    };
  }

  async appendUpdate(boardId: string, doc: DocName, update: Uint8Array): Promise<number> {
    const r = await this.pool.query(
      'INSERT INTO doc_updates (board_id, doc, update) VALUES ($1,$2,$3) RETURNING id',
      [boardId, doc, Buffer.from(update)],
    );
    return Number(r.rows[0].id);
  }

  async saveSnapshot(boardId: string, doc: DocName, snapshot: Uint8Array, upToId: number) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO doc_snapshots (board_id, doc, snapshot, up_to_update_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (board_id, doc) DO UPDATE
         SET snapshot=EXCLUDED.snapshot, up_to_update_id=EXCLUDED.up_to_update_id, created_at=now()`,
        [boardId, doc, Buffer.from(snapshot), upToId],
      );
      await c.query('DELETE FROM doc_updates WHERE board_id=$1 AND doc=$2 AND id <= $3', [
        boardId,
        doc,
        upToId,
      ]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
}
