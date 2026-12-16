/**
 * Frontend + API proxy worker.
 *
 * The static PWA (./dist) is served from Workers assets. API paths are
 * proxied to the Render backend (FastAPI + Postgres + LiveKit tokens) so
 * the deployed app is same-origin and never hits CORS:
 *   /auth/*, /streams*, /products/*, /orders*, /payments/*,
 *   /images/*, /media/*, /health            -> pass-through
 *   /api/*                                  -> same, with /api stripped
 * WebSockets (feed + live rooms) connect straight to the Render backend
 * from the browser (see WS_BASE in src/App.tsx), so no WS proxying needed.
 */
const BACKEND = 'https://whatnot-clone5.onrender.com';

const PROXY_PREFIXES = ['/auth/', '/admin/', '/messages/', '/streams', '/products/', '/orders', '/payments/', '/images/', '/media/', '/health', '/follows', '/push/'];

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }): Promise<Response> {
    const url = new URL(request.url);
    const isApi =
      url.pathname.startsWith('/api/') ||
      PROXY_PREFIXES.some((p) => url.pathname.startsWith(p));

    if (isApi) {
      const targetPath = url.pathname.startsWith('/api/')
        ? url.pathname.slice(4) || '/'
        : url.pathname;
      const target = `${BACKEND}${targetPath}${url.search}`;
      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        redirect: 'follow',
      };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = request.body;
      }
      try {
        return await fetch(target, init);
      } catch {
        return Response.json(
          { detail: 'Backend is waking up or unreachable — try again in a few seconds.' },
          { status: 502 },
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
