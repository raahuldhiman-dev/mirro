// Cloudflare Worker in front of the static web app. It forwards /api/* and /healthz to the
// Railway api, so the browser and the eval hooks use one origin and the refresh cookie is
// first-party (it survives a reload in private windows). Everything else is a static file.
// The WebSocket still goes straight to the sync service, authenticated by its ticket.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      return fetch(new Request(env.API_ORIGIN + url.pathname + url.search, request));
    }
    return env.ASSETS.fetch(request);
  },
};
