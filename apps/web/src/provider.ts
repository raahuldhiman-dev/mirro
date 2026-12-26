import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';

/** Origin of an edit someone else made just now (not the initial load or a reconnect catch-up). */
export const REMOTE_LIVE = Symbol('remote-live');

/** Origin of the board state downloaded over HTTP: the server has it, so never send it back. */
export const SNAPSHOT = Symbol('snapshot');

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

export type Status = 'connecting' | 'connected' | 'offline' | 'paused';

export interface Ticket {
  ticket: string;
  role: string;
}

export interface ProviderOptions {
  doc: Y.Doc;
  /** ws(s)://sync-host */
  baseUrl: string;
  boardId: string;
  docName: 'content' | 'comments';
  /** Called before EVERY (re)connect: tickets are single-use, so each attempt needs a new one. */
  getTicket: () => Promise<Ticket>;
  awareness?: awarenessProtocol.Awareness;
  readOnly?: boolean;
  /** Ask the server for missing changes only after this settles (a state download in flight). */
  ready?: Promise<unknown>;
  onStatus?: (s: Status, synced: boolean) => void;
}

/**
 * Our own thin Yjs-over-WebSocket client (the stock y-websocket cannot refresh a single-use
 * ticket on reconnect). Offline behaviour: local edits keep applying to the local Y.Doc (and
 * IndexedDB); on reconnect we exchange state vectors (sync step 1/2) so both sides receive
 * exactly what they lack, which is the CRDT merge. No manual conflict handling anywhere.
 */
export class SyncProvider {
  status: Status = 'connecting';
  synced = false;
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private paused = false;

  constructor(private o: ProviderOptions) {
    o.doc.on('update', this.onDocUpdate);
    o.awareness?.on('update', this.onAwarenessUpdate);
    window.addEventListener('online', this.onOnline);
  }

  private set(status: Status) {
    this.status = status;
    this.o.onStatus?.(status, this.synced);
  }

  connect() {
    if (this.stopped || this.paused || this.ws) return;
    this.set('connecting');
    void this.open();
  }

  private async open() {
    let t: Ticket;
    try {
      t = await this.o.getTicket();
    } catch {
      return this.scheduleReconnect();
    }
    if (this.stopped || this.paused) return;
    const url = `${this.o.baseUrl}/ws/${this.o.boardId}/${this.o.docName}?ticket=${encodeURIComponent(t.ticket)}`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.synced = false;
      // Ask the server for what we lack; it answers step2, and also sends its own step1 so we
      // reply with what it lacks (that is how offline edits reach the server).
      const ask = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, this.o.doc);
        ws.send(encoding.toUint8Array(enc));
      };
      if (this.o.ready) void this.o.ready.finally(ask);
      else ask();
      const aw = this.o.awareness;
      if (aw && aw.getLocalState() !== null) {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_AWARENESS);
        encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(aw, [aw.clientID]));
        ws.send(encoding.toUint8Array(e));
      }
      this.set('connected');
    };

    ws.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        const apply = () => syncProtocol.readSyncMessage(dec, enc, this.o.doc, this);
        let sub: number;
        if (decoding.peekVarUint(dec) === syncProtocol.messageYjsUpdate) {
          // the outer transaction's origin wins, so the model can tell live edits from catch-up
          sub = syncProtocol.messageYjsUpdate;
          Y.transact(this.o.doc, apply, REMOTE_LIVE, false);
        } else sub = apply();
        if (sub === syncProtocol.messageYjsSyncStep2 && !this.synced) {
          this.synced = true;
          this.o.onStatus?.(this.status, true);
        }
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      } else if (type === MSG_AWARENESS && this.o.awareness) {
        awarenessProtocol.applyAwarenessUpdate(
          this.o.awareness,
          decoding.readVarUint8Array(dec),
          this,
        );
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.synced = false;
      // Remote awareness is deliberately NOT deleted here: y-protocols bumps a clock on delete,
      // after which the server's re-sent states look stale and are ignored. The UI hides peers
      // while offline instead, and the library's own 30 s timeout drops peers who really left.
      if (this.stopped) return;
      if (this.paused) return this.set('paused');
      this.set('offline');
      this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect() {
    if (this.stopped || this.paused) return;
    this.set('offline');
    // exponential backoff with jitter: 0.5s, 1s, 2s ... capped at 15s
    const delay = Math.min(15_000, 500 * 2 ** this.attempt++) * (0.7 + Math.random() * 0.6);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.ws = null;
      this.connect();
    }, delay);
  }

  private onOnline = () => {
    if (this.status === 'offline' && !this.ws) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.attempt = 0;
      this.connect();
    }
  };

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this || origin === REMOTE_LIVE || origin === SNAPSHOT || this.o.readOnly) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return; // offline: stays in the local doc, merged on reconnect
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    this.ws.send(encoding.toUint8Array(enc));
  };

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    const aw = this.o.awareness;
    if (!aw || origin === this || this.ws?.readyState !== WebSocket.OPEN) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      enc,
      awarenessProtocol.encodeAwarenessUpdate(aw, added.concat(updated, removed)),
    );
    this.ws.send(encoding.toUint8Array(enc));
  };

  /** Manual "work offline" switch (also handy to demo the offline merge). */
  pause() {
    this.paused = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.ws) this.ws.close();
    else this.set('paused');
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.attempt = 0;
    this.connect();
  }

  destroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    window.removeEventListener('online', this.onOnline);
    this.o.doc.off('update', this.onDocUpdate);
    this.o.awareness?.off('update', this.onAwarenessUpdate);
    this.ws?.close();
  }
}
