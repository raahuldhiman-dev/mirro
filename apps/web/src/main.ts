import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

const SYNC_URL = (import.meta.env.VITE_SYNC_URL as string | undefined) ?? 'ws://localhost:4001';
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let provider: WebsocketProvider | null = null;
let ydoc: Y.Doc | null = null;

function render() {
  const list = $('list');
  list.replaceChildren();
  if (!ydoc) return;
  for (const [k, v] of ydoc.getMap('objects').entries()) {
    const li = document.createElement('li');
    li.textContent = `${k} = ${String(v)}`; // textContent: never innerHTML
    list.append(li);
  }
}

$('connect').addEventListener('click', () => {
  provider?.destroy();
  ydoc?.destroy();
  ydoc = new Y.Doc();
  // Local IndexedDB replica arrives with the real client; for now state lives in memory.
  const board = $<HTMLInputElement>('board').value.trim();
  const role = $<HTMLSelectElement>('role').value;
  provider = new WebsocketProvider(`${SYNC_URL}/ws/${board}`, 'content', ydoc, {
    params: { dev_role: role },
  });
  provider.on('status', (e: { status: string }) => {
    $('status').textContent = e.status;
  });
  ydoc.getMap('objects').observe(render);
  for (const id of ['set', 'del', 'toggle']) $<HTMLButtonElement>(id).disabled = false;
  render();
});

$('set').addEventListener('click', () => {
  const k = $<HTMLInputElement>('key').value;
  if (k && ydoc) ydoc.getMap('objects').set(k, $<HTMLInputElement>('val').value);
});
$('del').addEventListener('click', () => {
  const k = $<HTMLInputElement>('key').value;
  if (k && ydoc) ydoc.getMap('objects').delete(k);
});
$('toggle').addEventListener('click', () => {
  if (!provider) return;
  if (provider.shouldConnect) {
    provider.disconnect();
    $('toggle').textContent = 'Go online';
  } else {
    provider.connect();
    $('toggle').textContent = 'Go offline';
  }
});
