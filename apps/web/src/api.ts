// A production build always calls its own origin, where apps/web/worker.js forwards /api/*.
// Not configurable there on purpose: a hosting dashboard variable once overrode .env.production.
export const API_URL = import.meta.env.DEV
  ? ((import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:4000')
  : '';
export const SYNC_URL =
  (import.meta.env.VITE_SYNC_URL as string | undefined) ?? 'ws://localhost:4001';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** In-memory only: the short-lived access token is never written to localStorage (XSS-safe). */
let userToken: string | null = null;
export const setUserToken = (t: string | null) => (userToken = t);

async function raw(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(API_URL + path, {
    method,
    credentials: 'include', // refresh cookie
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, String(data.error ?? res.statusText));
  return data;
}

/** Trade the httpOnly refresh cookie for a fresh access token. Returns false if signed out. */
export async function refreshSession(): Promise<boolean> {
  try {
    const d = await raw('POST', '/api/auth/refresh', null);
    userToken = d.access_token as string;
    return true;
  } catch {
    userToken = null;
    return false;
  }
}

/** Call with the user's token; on 401 refresh once and retry. */
export async function authed(method: string, path: string, body?: unknown) {
  try {
    return await raw(method, path, userToken, body);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && (await refreshSession())) {
      return raw(method, path, userToken, body);
    }
    throw e;
  }
}

export async function login(email: string, password: string, register = false, name = '') {
  const d = await raw('POST', register ? '/api/auth/register' : '/api/auth/login', null, {
    email,
    password,
    ...(register ? { name } : {}),
  });
  userToken = d.access_token as string;
  return d.user as { id: string; email: string; name: string };
}

export async function logout() {
  await raw('POST', '/api/auth/logout', null).catch(() => undefined);
  userToken = null;
}

/** The board's content as one Yjs update, or null if it cannot be fetched (offline, refused). */
export async function boardState(auth: BoardAuth, boardId: string): Promise<Uint8Array | null> {
  const token = auth.kind === 'board' ? auth.token : userToken;
  try {
    const res = await fetch(`${API_URL}/api/boards/${boardId}/state`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** How the board view authenticates: a board-scoped token from the URL, or the signed-in user. */
export type BoardAuth = { kind: 'board'; token: string } | { kind: 'user' };

export async function boardCall(auth: BoardAuth, method: string, path: string, body?: unknown) {
  return auth.kind === 'board' ? raw(method, path, auth.token, body) : authed(method, path, body);
}

/** Open a share link: members are added to the board, guests get a token for it. */
export async function joinLink(token: string, signedIn: boolean) {
  const d = signedIn
    ? await authed('POST', '/api/links/join', { token })
    : await raw('POST', '/api/links/join', null, { token });
  return d as { board_id: string; role: string; token?: string };
}
