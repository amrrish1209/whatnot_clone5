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

// ISO 3166-1 alpha-3 -> common English country name (for ArcGIS results).
const ISO3_COUNTRY: Record<string, string> = {
  ABW: "Aruba",
  AFG: "Afghanistan",
  AGO: "Angola",
  AIA: "Anguilla",
  ALA: "Aland Islands",
  ALB: "Albania",
  AND: "Andorra",
  ARE: "United Arab Emirates",
  ARG: "Argentina",
  ARM: "Armenia",
  ASM: "American Samoa",
  ATA: "Antarctica",
  ATF: "French Southern Territories",
  ATG: "Antigua & Barbuda",
  AUS: "Australia",
  AUT: "Austria",
  AZE: "Azerbaijan",
  BDI: "Burundi",
  BEL: "Belgium",
  BEN: "Benin",
  BES: "Caribbean Netherlands",
  BFA: "Burkina Faso",
  BGD: "Bangladesh",
  BGR: "Bulgaria",
  BHR: "Bahrain",
  BHS: "Bahamas",
  BIH: "Bosnia & Herzegovina",
  BLM: "St. Barthélemy",
  BLR: "Belarus",
  BLZ: "Belize",
  BMU: "Bermuda",
  BOL: "Bolivia",
  BRA: "Brazil",
  BRB: "Barbados",
  BRN: "Brunei",
  BTN: "Bhutan",
  BVT: "Bouvet Island",
  BWA: "Botswana",
  CAF: "Central African Republic",
  CAN: "Canada",
  CCK: "Cocos (Keeling) Islands",
  CHE: "Switzerland",
  CHL: "Chile",
  CHN: "China",
  CIV: "Cote d'Ivoire",
  CMR: "Cameroon",
  COD: "Congo (Kinshasa)",
  COG: "Congo (Brazzaville)",
  COK: "Cook Islands",
  COL: "Colombia",
  COM: "Comoros",
  CPV: "Cape Verde",
  CRI: "Costa Rica",
  CUB: "Cuba",
  CUW: "Curacao",
  CXR: "Christmas Island",
  CYM: "Cayman Islands",
  CYP: "Cyprus",
  CZE: "Czech Republic",
  DEU: "Germany",
  DJI: "Djibouti",
  DMA: "Dominica",
  DNK: "Denmark",
  DOM: "Dominican Republic",
  DZA: "Algeria",
  ECU: "Ecuador",
  EGY: "Egypt",
  ERI: "Eritrea",
  ESH: "Western Sahara",
  ESP: "Spain",
  EST: "Estonia",
  ETH: "Ethiopia",
  FIN: "Finland",
  FJI: "Fiji",
  FLK: "Falkland Islands",
  FRA: "France",
  FRO: "Faroe Islands",
  FSM: "Micronesia",
  GAB: "Gabon",
  GBR: "United Kingdom",
  GEO: "Georgia",
  GGY: "Guernsey",
  GHA: "Ghana",
  GIB: "Gibraltar",
  GIN: "Guinea",
  GLP: "Guadeloupe",
  GMB: "Gambia",
  GNB: "Guinea-Bissau",
  GNQ: "Equatorial Guinea",
  GRC: "Greece",
  GRD: "Grenada",
  GRL: "Greenland",
  GTM: "Guatemala",
  GUF: "French Guiana",
  GUM: "Guam",
  GUY: "Guyana",
  HKG: "Hong Kong",
  HMD: "Heard & McDonald Islands",
  HND: "Honduras",
  HRV: "Croatia",
  HTI: "Haiti",
  HUN: "Hungary",
  IDN: "Indonesia",
  IMN: "Isle of Man",
  IND: "India",
  IOT: "British Indian Ocean Territory",
  IRL: "Ireland",
  IRN: "Iran",
  IRQ: "Iraq",
  ISL: "Iceland",
  ISR: "Israel",
  ITA: "Italy",
  JAM: "Jamaica",
  JEY: "Jersey",
  JOR: "Jordan",
  JPN: "Japan",
  KAZ: "Kazakhstan",
  KEN: "Kenya",
  KGZ: "Kyrgyzstan",
  KHM: "Cambodia",
  KIR: "Kiribati",
  KNA: "St. Kitts & Nevis",
  KOR: "South Korea",
  KWT: "Kuwait",
  LAO: "Laos",
  LBN: "Lebanon",
  LBR: "Liberia",
  LBY: "Libya",
  LCA: "St. Lucia",
  LIE: "Liechtenstein",
  LKA: "Sri Lanka",
  LSO: "Lesotho",
  LTU: "Lithuania",
  LUX: "Luxembourg",
  LVA: "Latvia",
  MAC: "Macau",
  MAF: "St. Martin",
  MAR: "Morocco",
  MCO: "Monaco",
  MDA: "Moldova",
  MDG: "Madagascar",
  MDV: "Maldives",
  MEX: "Mexico",
  MHL: "Marshall Islands",
  MKD: "North Macedonia",
  MLI: "Mali",
  MLT: "Malta",
  MMR: "Myanmar (Burma)",
  MNE: "Montenegro",
  MNG: "Mongolia",
  MNP: "Northern Mariana Islands",
  MOZ: "Mozambique",
  MRT: "Mauritania",
  MSR: "Montserrat",
  MTQ: "Martinique",
  MUS: "Mauritius",
  MWI: "Malawi",
  MYS: "Malaysia",
  MYT: "Mayotte",
  NAM: "Namibia",
  NCL: "New Caledonia",
  NER: "Niger",
  NFK: "Norfolk Island",
  NGA: "Nigeria",
  NIC: "Nicaragua",
  NIU: "Niue",
  NLD: "Netherlands",
  NOR: "Norway",
  NPL: "Nepal",
  NRU: "Nauru",
  NZL: "New Zealand",
  OMN: "Oman",
  PAK: "Pakistan",
  PAN: "Panama",
  PCN: "Pitcairn Islands",
  PER: "Peru",
  PHL: "Philippines",
  PLW: "Palau",
  PNG: "Papua New Guinea",
  POL: "Poland",
  PRI: "Puerto Rico",
  PRK: "North Korea",
  PRT: "Portugal",
  PRY: "Paraguay",
  PSE: "Palestine",
  PYF: "French Polynesia",
  QAT: "Qatar",
  REU: "Reunion",
  ROU: "Romania",
  RUS: "Russia",
  RWA: "Rwanda",
  SAU: "Saudi Arabia",
  SDN: "Sudan",
  SEN: "Senegal",
  SGP: "Singapore",
  SGS: "South Georgia & South Sandwich Islands",
  SHN: "St. Helena",
  SJM: "Svalbard & Jan Mayen",
  SLB: "Solomon Islands",
  SLE: "Sierra Leone",
  SLV: "El Salvador",
  SMR: "San Marino",
  SOM: "Somalia",
  SPM: "St. Pierre & Miquelon",
  SRB: "Serbia",
  SSD: "South Sudan",
  STP: "São Tomé & Príncipe",
  SUR: "Suriname",
  SVK: "Slovakia",
  SVN: "Slovenia",
  SWE: "Sweden",
  SWZ: "Eswatini",
  SXM: "Sint Maarten",
  SYC: "Seychelles",
  SYR: "Syria",
  TCA: "Turks & Caicos Islands",
  TCD: "Chad",
  TGO: "Togo",
  THA: "Thailand",
  TJK: "Tajikistan",
  TKL: "Tokelau",
  TKM: "Turkmenistan",
  TLS: "Timor-Leste",
  TON: "Tonga",
  TTO: "Trinidad & Tobago",
  TUN: "Tunisia",
  TUR: "Turkey",
  TUV: "Tuvalu",
  TWN: "Taiwan",
  TZA: "Tanzania",
  UGA: "Uganda",
  UKR: "Ukraine",
  UMI: "U.S. Outlying Islands",
  URY: "Uruguay",
  USA: "United States",
  UZB: "Uzbekistan",
  VAT: "Vatican City",
  VCT: "St. Vincent & Grenadines",
  VEN: "Venezuela",
  VGB: "British Virgin Islands",
  VIR: "U.S. Virgin Islands",
  VNM: "Vietnam",
  VUT: "Vanuatu",
  WLF: "Wallis & Futuna",
  WSM: "Samoa",
  YEM: "Yemen",
  ZAF: "South Africa",
  ZMB: "Zambia",
  ZWE: "Zimbabwe",
};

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

type GeoDebug = { photon: string[]; nominatim: string[]; arcgis: string[] };

async function geoFetchJson(url: string, timeoutMs: number): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': GEO_UA, Accept: 'application/json', 'Accept-Language': 'en' },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function mapPhoton(j: any): any[] {
  const feats = Array.isArray(j?.features) ? j.features : [];
  return feats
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

function mapNominatim(j: any): any[] {
  const arr = Array.isArray(j) ? j : [];
  return arr
    .map((item: any, i: number) => {
      if (!item || typeof item !== 'object') return null;
      const a = item.address || {};
      const nd = item.namedetails || {};
      let name = String(nd['name:en'] || item.name || '').trim();
      const road = geoFirst(nd['road:en'], a.road, a.pedestrian, a.path, a.footway);
      if (!name && !road) name = String(item.display_name || '').split(',')[0].trim();
      const city = geoFirst(a.city, a.town, a.village, a.municipality, a.hamlet);
      // Without a house number, use the place/street name as the address line
      // (e.g. "Tokyo Tower", "Berlin Hauptbahnhof") instead of an odd road tag.
      const house = String(a.house_number || '').trim();
      const useHouse = !!house && !!road;
      return geoPlace({
        key: `n${i}-${item.place_id ?? i}`,
        name,
        street: useHouse ? road : name || road,
        housenumber: useHouse ? house : '',
        city,
        state: geoFirst(nd['state:en'], a.state, a.region, a.county),
        postcode: String(a.postcode || '').trim(),
        country: geoFirst(nd['country:en'], a.country),
        extras: [String(a.suburb || ''), String(a.neighbourhood || ''), String(a.city_district || ''), String(a.county || '')],
      });
    })
    .filter(Boolean);
}

function mapArcgis(j: any): any[] {
  const cands = Array.isArray(j?.candidates) ? j.candidates : [];
  return cands
    .map((c: any, i: number) => {
      const a = c?.attributes || {};
      const score = Number(a.Score ?? c?.score ?? 0);
      if (score < 70) return null;
      const cc = String(a.Country || '').trim().toUpperCase();
      const country = ISO3_COUNTRY[cc] || stripAccents(String(a.Country || '').trim());
      const city = stripAccents(geoFirst(a.City, a.MetroArea));
      const state = stripAccents(geoFirst(a.Region, a.RegionAbbr));
      const postcode = stripAccents(String(a.Postal || '').trim());
      const place = stripAccents(String(a.PlaceName || '').trim());
      const streetLine = stripAccents(
        geoFirst(
          a.StAddr,
          a.StName ? [a.AddNum, a.StPreDir, a.StName, a.StType].filter(Boolean).join(' ') : '',
        ),
      );
      const title = place || stripAccents(geoFirst(a.ShortLabel, a.Match_addr, a.Place_addr)) || streetLine;
      const line = streetLine || title;
      if (!line) return null;
      const line2 =
        place && streetLine && place.toLowerCase() !== streetLine.toLowerCase() && !streetLine.toLowerCase().includes(place.toLowerCase())
          ? place
          : '';
      const subtitle = geoUniq([
        stripAccents(String(a.Nbrhd || '')),
        stripAccents(String(a.Subregion || '')),
        stripAccents(String(a.District || '')),
        city,
        state,
        postcode,
        country,
      ])
        .filter((p) => p.toLowerCase() !== title.toLowerCase())
        .join(', ');
      return { key: `a${i}-${title.length}-${i}`, title, subtitle, line, line2, city, state, postcode, country };
    })
    .filter(Boolean);
}

/** Server-side worldwide geocoding for the mobile app (via Render backend).
 *  Three providers are raced in parallel:
 *   - Photon (richest results) gets a ~1s head start when its origin is healthy;
 *   - Nominatim (reliable, good for landmarks/full addresses);
 *   - ArcGIS World Geocoder (reliable, good address coverage) as a last resort
 *     while Photon's origin is in one of its periodic HTTP 521 bursts.
 *  Runs on Cloudflare's egress so it works even where Render/mobile networks
 *  are blocked by the upstream hosts. */
async function handleGeoSearch(url: URL, ctx?: ExecutionContext): Promise<Response> {
  const q = (url.searchParams.get('q') || '').trim();
  const debug = url.searchParams.get('debug') === '1';
  const dbg: GeoDebug = { photon: [], nominatim: [], arcgis: [] };
  if (q.length < 2) return Response.json({ results: [], ...(debug ? { _debug: dbg } : {}) });

  // Edge-cache successful searches (Photon's origin is periodically overloaded).
  const cache = (caches as any)?.default as Cache | undefined;
  const cacheKey = new Request(
    `https://geo-search.shopon.internal/v2?q=${encodeURIComponent(q.toLowerCase())}`,
    { method: 'GET' },
  );
  if (cache && !debug) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      // cache unavailable: continue uncached
    }
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&addressdetails=1&namedetails=1&accept-language=en&limit=8`;
  const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=8&lang=en`;
  const arcUrl =
    `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?` +
    `SingleLine=${encodeURIComponent(q)}&f=json&maxLocations=6&outFields=*&langCode=en&forStorage=false`;

  // Nominatim task (reliable, no retry needed).
  const nomTask: Promise<any[]> = (async () => {
    try {
      const j = await geoFetchJson(nomUrl, 4500);
      const n = Array.isArray(j) ? j.length : -1;
      dbg.nominatim.push(`rows=${n}`);
      return mapNominatim(j);
    } catch (e: any) {
      dbg.nominatim.push(e?.name === 'AbortError' ? 'timeout' : String(e?.message || e));
      return [];
    }
  })();

  // ArcGIS task (reliable; used when the OSM providers return nothing).
  const arcTask: Promise<any[]> = (async () => {
    try {
      const j = await geoFetchJson(arcUrl, 4500);
      const cands = Array.isArray(j?.candidates) ? j.candidates.length : -1;
      dbg.arcgis.push(`cands=${cands}`);
      return mapArcgis(j);
    } catch (e: any) {
      dbg.arcgis.push(e?.name === 'AbortError' ? 'timeout' : String(e?.message || e));
      return [];
    }
  })();

  // Photon task: resolve as soon as any attempt returns a valid HTTP response
  // (even an empty feature list); keep retrying HTTP 521 bursts until deadline.
  const photonTask: Promise<{ rows: any[]; ok: boolean }> = (async () => {
    const t0 = Date.now();
    const deadline = t0 + 5000;
    for (let attempt = 1; attempt <= 14; attempt++) {
      try {
        const j = await geoFetchJson(photonUrl, 4000);
        const feats = Array.isArray(j?.features) ? j.features.length : 0;
        if (debug) dbg.photon.push(`try${attempt}: feats=${feats} @${Date.now() - t0}ms`);
        return { rows: mapPhoton(j), ok: true };
      } catch (e: any) {
        if (debug) dbg.photon.push(`try${attempt}: ${e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)} @${Date.now() - t0}ms`);
        if (Date.now() + 350 >= deadline) break;
        await sleep(350);
      }
    }
    return { rows: [], ok: false };
  })();

  let results: any[] = [];
  let settledBy: 'photon' | 'nominatim' | 'nominatim-locality' | 'arcgis' | 'none' = 'none';
  let photonDone = false;
  let photonRows: any[] = [];
  let nomRows: any[] = [];
  let arcRows: any[] = [];
  const nomP = nomTask.then((r) => { nomRows = r; });
  const arcP = arcTask.then((r) => { arcRows = r; });
  const phoP: Promise<any> = photonTask.then((r) => { photonRows = r.rows; photonDone = true; });

  // 1) Photon head start: when healthy it returns the richest results in <1s.
  await Promise.race([phoP, sleep(1100)]);
  if (photonDone && photonRows.length > 0) {
    results = photonRows;
    settledBy = 'photon';
  } else {
    // 2) Nominatim (reliable) and 3) ArcGIS (broad address coverage).
    await Promise.race([Promise.all([nomP, arcP]), sleep(1600)]);
    if (nomRows.length > 0) {
      results = nomRows;
      settledBy = 'nominatim';
    } else if (arcRows.length > 0) {
      // ArcGIS often resolves a locality without a postcode; look the locality
      // up in Nominatim so the auto-filled form has city/state/postal code.
      const top = arcRows[0];
      if (top && top.city && !top.postcode) {
        const locQ = [top.city, top.state, top.country].filter(Boolean).join(', ');
        const locUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(locQ)}&format=jsonv2&addressdetails=1&namedetails=1&accept-language=en&limit=3`;
        try {
          const j = await geoFetchJson(locUrl, 3500);
          const locRows = mapNominatim(j);
          if (debug) dbg.nominatim.push(`locality(${top.city}) rows=${locRows.length}`);
          if (locRows.length > 0) {
            results = locRows;
            settledBy = 'nominatim-locality';
          } else {
            results = arcRows;
            settledBy = 'arcgis';
          }
        } catch (e: any) {
          if (debug) dbg.nominatim.push(`locality(${top.city}): ${e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)}`);
          results = arcRows;
          settledBy = 'arcgis';
        }
      } else {
        results = arcRows;
        settledBy = 'arcgis';
      }
    } else if (!photonDone) {
      // Nothing from Nominatim/ArcGIS: give Photon a little longer.
      await Promise.race([phoP, sleep(2500)]);
      if (photonDone && photonRows.length > 0) {
        results = photonRows;
        settledBy = 'photon';
      }
    } else if (photonRows.length > 0) {
      results = photonRows;
      settledBy = 'photon';
    }
  }

  const body: any = { results };
  if (debug) body._debug = { ...dbg, settledBy };
  const resp = Response.json(body, {
    // Only cache successful non-empty responses; empty ones should be retried.
    headers: { 'Cache-Control': results.length > 0 ? 'public, max-age=21600' : 'no-store' },
  });
  if (cache && results.length > 0 && !debug) {
    const put = cache.put(cacheKey, resp.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(put);
  }
  return resp;
}

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Worldwide address search proxy for the mobile app (called by the
    // Render backend; mobile never talks to geocoder hosts directly).
    if (url.pathname === '/geo/search') {
      return handleGeoSearch(url, ctx);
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
