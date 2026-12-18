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

const GEO_UA = 'ShopOn/1.0 (https://whatnot-clone5.roshanbabubl.workers.dev)';

function geoFirst(...vals: any[]): string {
  for (const v of vals) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return '';
}

function geoUniq(parts: any[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const p = String(raw ?? '').trim();
    if (!p) continue;
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

function geoPlace(opts: {
  key: string;
  name: string;
  street: string;
  housenumber: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
  extras: string[];
}) {
  const { key, name, street, housenumber, city, state, postcode, country, extras } = opts;
  const streetLine = [housenumber, street].filter(Boolean).join(' ').trim();
  const line = streetLine || name;
  if (!line) return null;
  const title = name || line;
  const nm = name.toLowerCase();
  const line2 = name && streetLine && nm !== streetLine.toLowerCase() && !streetLine.toLowerCase().includes(nm) ? name : '';
  const subtitle = geoUniq([...extras, city, state, country])
    .filter((p) => p.toLowerCase() !== title.toLowerCase())
    .join(', ');
  return { key, title, subtitle, line, line2, city, state, postcode, country };
}

/** Server-side worldwide geocoding for the mobile app (via Render backend).
 *  Photon first, Nominatim fallback. Runs on Cloudflare's egress so it works
 *  even where Render/mobile networks are blocked by the upstream hosts. */
async function handleGeoSearch(url: URL): Promise<Response> {
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 2) return Response.json({ results: [] });
  let results: any[] = [];
  try {
    const r = await fetch(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=8&lang=en`,
      { headers: { 'User-Agent': GEO_UA, Accept: 'application/json' } },
    );
    if (r.ok) {
      const j: any = await r.json();
      const feats = Array.isArray(j?.features) ? j.features : [];
      results = feats
        .map((f: any, i: number) => {
          const p = f?.properties || {};
          const city = geoFirst(p.city, p.town, p.village, p.municipality, p.district);
          return geoPlace({
            key: `p${String(p.osm_type || '')}${String(p.osm_id || i)}-${i}`,
            name: String(p.name || '').trim(),
            street: String(p.street || '').trim(),
            housenumber: String(p.housenumber || '').trim(),
            city,
            state: geoFirst(p.state, p.county),
            postcode: String(p.postcode || '').trim(),
            country: String(p.country || '').trim(),
            extras: [String(p.locality || ''), p.district && p.district !== city ? String(p.district) : ''],
          });
        })
        .filter(Boolean);
    }
  } catch {
    // fall through to Nominatim
  }
  if (results.length === 0) {
    try {
      const r = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&addressdetails=1&limit=8`,
        { headers: { 'User-Agent': GEO_UA, Accept: 'application/json' } },
      );
      if (r.ok) {
        const j: any = await r.json();
        const arr = Array.isArray(j) ? j : [];
        results = arr
          .map((item: any, i: number) => {
            if (!item || typeof item !== 'object') return null;
            const a = item.address || {};
            let name = String(item.name || '').trim();
            const road = geoFirst(a.road, a.pedestrian, a.path, a.footway);
            if (!name && !road) name = String(item.display_name || '').split(',')[0].trim();
            const city = geoFirst(a.city, a.town, a.village, a.municipality, a.hamlet);
            return geoPlace({
              key: `n${i}-${item.place_id ?? i}`,
              name,
              street: road,
              housenumber: String(a.house_number || '').trim(),
              city,
              state: geoFirst(a.state, a.region, a.county),
              postcode: String(a.postcode || '').trim(),
              country: String(a.country || '').trim(),
              extras: [String(a.suburb || ''), String(a.neighbourhood || ''), String(a.city_district || ''), String(a.county || '')],
            });
          })
          .filter(Boolean);
      }
    } catch {
      // give up with empty results
    }
  }
  return Response.json(
    { results },
    { headers: { 'Cache-Control': 'public, max-age=300' } },
  );
}

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }): Promise<Response> {
    const url = new URL(request.url);
    // Worldwide address search proxy for the mobile app (called by the
    // Render backend; mobile never talks to geocoder hosts directly).
    if (url.pathname === '/geo/search') {
      return handleGeoSearch(url);
    }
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
