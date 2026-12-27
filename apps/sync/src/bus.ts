/**
 * The link between sync instances. With REDIS_URL set, every instance publishes what happens on it
 * to one Redis channel and applies what the others publish, so people connected to different
 * instances share one board. Without it there is one instance and none of this runs.
 */
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import type { DocName } from '@mirro/shared';

export type Kind =
  | 'update' // a Yjs update made on that instance
  | 'awareness' // cursors and names
  | 'hello' // "this is my state vector, send me what I lack"
  | 'disconnect' // someone's access changed: close the board's sockets
  | 'drop'; // the board was deleted

export interface Message {
  kind: Kind;
  boardId: string;
  name: DocName;
  payload: Uint8Array;
}

export interface Bus {
  publish(m: Message): void;
  subscribe(onMessage: (m: Message) => void, onReconnect: () => void): void;
  close(): Promise<void>;
}

/** The sender id lets an instance ignore its own messages, which Redis also delivers to it. */
export function encode(from: string, m: Message): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarString(e, from);
  encoding.writeVarString(e, m.kind);
  encoding.writeVarString(e, m.boardId);
  encoding.writeVarString(e, m.name);
  encoding.writeVarUint8Array(e, m.payload);
  return encoding.toUint8Array(e);
}

export function decode(data: Uint8Array): Message & { from: string } {
  const d = decoding.createDecoder(data);
  return {
    from: decoding.readVarString(d),
    kind: decoding.readVarString(d) as Kind,
    boardId: decoding.readVarString(d),
    name: decoding.readVarString(d) as DocName,
    payload: decoding.readVarUint8Array(d),
  };
}

const CHANNEL = 'mirro:sync';

export class RedisBus implements Bus {
  private id = randomUUID();
  private pub: Redis;
  private sub: Redis; // a subscribed connection cannot publish, hence two

  constructor(url: string, log: (msg: string, err?: unknown) => void = console.error) {
    // family 0 accepts IPv6, which private networks such as Railway's use
    const options = { family: 0, maxRetriesPerRequest: null };
    this.pub = new Redis(url, options);
    this.sub = new Redis(url, options);
    for (const c of [this.pub, this.sub]) c.on('error', (e) => log('redis error', e.message));
  }

  publish(m: Message) {
    this.pub.publish(CHANNEL, Buffer.from(encode(this.id, m))).catch(() => {
      // lost messages are recovered by the state-vector exchange
    });
  }

  subscribe(onMessage: (m: Message) => void, onReconnect: () => void) {
    this.sub.on('messageBuffer', (_channel: Buffer, data: Buffer) => {
      const m = decode(data);
      if (m.from !== this.id) onMessage(m);
    });
    this.sub.on('ready', () => {
      void this.sub.subscribe(CHANNEL).then(onReconnect);
    });
  }

  async close() {
    this.pub.disconnect();
    this.sub.disconnect();
  }
}
