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
  BLM: "St. BarthÃ©lemy",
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
  STP: "SÃ£o TomÃ© & PrÃ­ncipe",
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

type GeoDebug = { photon: string[]; nominatim: string[]; arcgis: string[]; google: string[] };

// Bump when the search pipeline/ranking changes so stale edge caches are skipped.
const GEO_SEARCH_VERSION = 'v5';
const GEO_ARCGIS_BASE = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer';

function geoQ(base: string, params: Record<string, string>): string {
  const qs = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');
  return `${base}?${qs}`;
}

function geoHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function geoNorm(s: any): string {
  return stripAccents(String(s ?? ''))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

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
      const row: any = geoPlace({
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
      if (row) row._landmark = geoIsLandmarkOsm(p.osm_key, p.osm_value);
      return row;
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
      const row: any = geoPlace({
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
      if (row) row._landmark = geoIsLandmarkOsm(item.category || item.class, item.type);
      return row;
    })
    .filter(Boolean);
}

// Map one structured ArcGIS candidate (from `suggest`+resolve or
// `findAddressCandidates`) to the app's place shape. Handles streets, house
// numbers, POIs, and localities (where the matched name is the address line).
function mapArcgisCandidate(a: any, prefix: string, idx: number): any | null {
  if (!a || typeof a !== 'object') return null;
  const score = Number(a.Score ?? 0);
  if (score && score < 70) return null;
  const addrType = String(a.Addr_type || '').trim();
  const cc = String(a.Country || '').trim().toUpperCase();
  const country = stripAccents(geoFirst(a.CntryName, ISO3_COUNTRY[cc], a.Country));
  const city = stripAccents(geoFirst(a.City, a.MetroArea));
  const district = stripAccents(String(a.District || '').trim());
  const subregion = stripAccents(String(a.Subregion || '').trim());
  const state = stripAccents(geoFirst(a.Region, a.RegionAbbr));
  const postcode = stripAccents(String(a.Postal || '').trim());
  const place = stripAccents(String(a.PlaceName || '').trim());
  const shortLabel = stripAccents(String(a.ShortLabel || '').trim());
  const isArea = addrType === 'Locality' || addrType === 'PostalLoc' || addrType === 'Postal' || addrType === 'Zone';
  const streetLine = stripAccents(
    geoFirst(
      a.StAddr,
      a.StName ? [a.AddNum, a.StPreDir, a.StName, a.StType].filter(Boolean).join(' ') : '',
      a.Address,
    ),
  );
  const matchAddr = stripAccents(String(a.Match_addr || '').trim());
  const title = geoFirst(place, shortLabel, isArea ? '' : streetLine, matchAddr);
  const line = isArea ? title : streetLine || title;
  if (!line || !title) return null;
  const nm = title.toLowerCase();
  const line2 =
    !isArea && place && streetLine && nm !== streetLine.toLowerCase() && !streetLine.toLowerCase().includes(nm)
      ? place
      : '';
  const subtitle = geoUniq([district, city, subregion, state, postcode, country])
    .filter((p) => p.toLowerCase() !== nm)
    .join(', ');
  return {
    key: `${prefix}-${idx}-${geoHash(`${title}|${city}|${postcode}|${district}`)}`,
    title,
    subtitle,
    line,
    line2,
    city,
    state,
    postcode,
    country,
    _type: addrType,
    _sub: subregion,
  };
}

function mapArcgis(j: any): any[] {
  const cands = Array.isArray(j?.candidates) ? j.candidates : [];
  return cands.map((c: any, i: number) => mapArcgisCandidate(c?.attributes || {}, 'af', i)).filter(Boolean);
}

// Google Maps lists user-contributed residential/local places (e.g. "VSK Nagar,
// Chenthooran Nagar, Nagercoil" or "6 street Meenakshi garden, Pound Rd") that
// OSM and ArcGIS simply don't have. The public Maps search JSON (no API key)
// returns them with structured address parts. Used as an additional provider
// merged/ranked with the others.
const GEO_GOOGLE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

async function geoFetchText(
  url: string,
  timeoutMs: number,
): Promise<{ text: string; enc: string; ct: string; dec: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': GEO_GOOGLE_UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
        'Accept-Encoding': 'gzip',
      },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const enc = String(r.headers.get('content-encoding') || '');
    const ct = String(r.headers.get('content-type') || '');
    let text = new TextDecoder().decode(bytes);
    let dec = '';
    // Some responses arrive still compressed despite automatic decoding
    // (HTTP 200, octet-stream, no Content-Encoding header). Handle gzip/br.
    const binary = bytes.length > 2 && bytes[0] < 0x20 && ![0x09, 0x0a, 0x0d].includes(bytes[0]);
    if (binary && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      try {
        const ds = new DecompressionStream('gzip');
        text = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).text();
        dec = 'gzip';
      } catch {
        // leave raw text; caller reports unexpected payload
      }
    } else if (binary) {
      try {
        const ds = new DecompressionStream('br' as any);
        text = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).text();
        dec = 'br';
      } catch (e: any) {
        dec = `br-err:${String(e?.message || e).slice(0, 30)}`;
      }
    }
    return { text, enc, ct, dec };
  } finally {
    clearTimeout(timer);
  }
}

let geoRegionNames: Intl.DisplayNames | null = null;

function geoCountryFromCode(cc: string): string {
  const code = String(cc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return '';
  try {
    if (!geoRegionNames) geoRegionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    return stripAccents(String(geoRegionNames.of(code) || ''));
  } catch {
    return code === 'IN' ? 'India' : code;
  }
}

function geoPlusCodeStrip(s: string): string {
  return String(s || '')
    .replace(/^[0-9A-Z]{4,8}\+[0-9A-Z]{2,3}[,\s]+/i, '')
    .trim();
}

function geoGooglePlaceData(node: any): boolean {
  return (
    Array.isArray(node) &&
    node.length >= 40 &&
    typeof node[11] === 'string' &&
    !!node[11].trim() &&
    typeof node[18] === 'string' &&
    !!node[18].trim() &&
    Array.isArray(node[9]) &&
    typeof node[9][2] === 'number' &&
    typeof node[9][3] === 'number'
  );
}

function geoGoogleEntries(j: any): any[] {
  const out: any[] = [];
  const seen = new Set<string>();
  let visited = 0;
  const walk = (node: any, depth: number) => {
    if (depth > 8 || !Array.isArray(node) || visited > 30000) return;
    visited += 1;
    if (geoGooglePlaceData(node)) {
      const key = `${geoNorm(node[11])}|${Math.round(Number(node[9][2]) * 1e5)},${Math.round(Number(node[9][3]) * 1e5)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(node);
      }
      return;
    }
    for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
  };
  // Place arrays live in top-level bucket 64 for this endpoint; fall back to
  // scanning the whole payload if the bucket is missing/moved.
  if (Array.isArray(j?.[64])) walk(j[64], 0);
  if (!out.length) {
    visited = 0;
    walk(j, 0);
  }
  return out.slice(0, 10);
}

function geoMapGooglePlace(d: any, idx: number): any | null {
  const name = stripAccents(String(d?.[11] || '').trim());
  if (!name) return null;
  const st = Array.isArray(d?.[183]?.[1]) ? d[183][1] : [];
  const comps = (Array.isArray(d?.[2]) ? d[2] : [])
    .map((x: any) => stripAccents(String(x || '').trim()))
    .filter(Boolean);
  const rawArea = stripAccents(String(st[0] || '').trim());
  let streetLine = geoPlusCodeStrip(stripAccents(String(st[1] || st[2] || '').trim()));
  let rawCity = stripAccents(String(st[3] || '').trim());
  let postcode = stripAccents(String(st[4] || '').trim());
  let state = stripAccents(String(st[5] || '').trim());
  const countryAlias: Record<string, string> = {
    UK: 'United Kingdom',
    USA: 'United States',
    US: 'United States',
    IND: 'India',
  };
  let country = geoCountryFromCode(String(st[6] || '').trim());
  let areaParts = rawArea
    ? rawArea
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  // Fallback when Google's structured blob is absent (shapes vary over time).
  if (!st.length && comps.length) {
    const last = comps[comps.length - 1];
    const rest = comps.slice(0, -1);
    const tail = last
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const pm = (tail[tail.length - 1] || '').match(/^(.*?)\s+(\d{4,8})$/);
    if (pm) {
      postcode = postcode || pm[2];
      state = state || pm[1].trim();
    }
    if (tail[0]) rawCity = rawCity || tail[0];
    if (!country) country = countryAlias[last.toUpperCase()] || '';
    areaParts = rest;
  }
  // The structured blob sometimes omits the postal code even though the
  // display address carries it (e.g. "Nagercoil, Tamil Nadu 629002").
  if (!postcode && comps.length) {
    const pm = (comps[comps.length - 1] || '').match(/[\s,](\d{4,8})\s*$/);
    if (pm) postcode = pm[1];
  }
  if (!country) {
    const lastComp = comps[comps.length - 1] || '';
    country = countryAlias[lastComp.toUpperCase()] || geoCountryFromCode(lastComp) || '';
  }
  const cityParts = rawCity
    ? rawCity
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  let city = cityParts.length ? cityParts[cityParts.length - 1] : '';
  if (!city && state) city = state;
  const nameN = geoNorm(name);
  const extraAreas = areaParts.filter((p) => {
    const pn = geoNorm(p);
    return pn && pn !== nameN && !nameN.includes(pn);
  });
  let line = '';
  let line2 = '';
  if (streetLine) {
    line = geoUniq([streetLine, ...extraAreas]).join(', ');
    const ln = geoNorm(line);
    if (nameN && ln !== nameN && !ln.includes(nameN)) line2 = name;
  } else {
    line = name;
    line2 = geoUniq(extraAreas).join(', ');
  }
  if (!line) return null;
  const lineN = geoNorm(line);
  const subtitle = geoUniq([...areaParts, ...cityParts, state, postcode, country])
    .filter((p) => {
      const pn = geoNorm(p);
      return pn && pn !== nameN && pn !== lineN;
    })
    .join(', ');
  return {
    key: `go-${idx}-${geoHash(`${name}|${city}|${postcode}|${state}`)}`,
    title: name,
    subtitle,
    line,
    line2,
    city,
    state,
    postcode,
    country,
    _type: streetLine ? 'PointAddress' : 'Locality',
    _googleIdx: idx,
  };
}

async function googleMapsRows(q: string, dbg: GeoDebug): Promise<any[]> {
  const pageUrl = `https://www.google.com/maps/search/${encodeURIComponent(q)}?hl=en&gl=in`;
  const pageRes = await geoFetchText(pageUrl, 3500);
  const page = pageRes.text;
  const m = page.match(/<link href="(\/search\?tbm=map[^"]+)"/);
  let jsonUrl: string;
  if (m) {
    jsonUrl = `https://www.google.com${m[1].replace(/&amp;/g, '&')}`;
  } else {
    dbg.google.push(/consent\.google|captcha/i.test(page.slice(0, 4000)) ? 'consent/captcha page' : 'page has no map link');
    jsonUrl = geoQ('https://www.google.com/search', { tbm: 'map', authuser: '0', hl: 'en', gl: 'in', q });
  }
  let raw = '';
  let meta = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const jr = await geoFetchText(jsonUrl, 3500);
    raw = jr.text.trim();
    meta = `enc=${jr.enc || '-'} ct=${jr.ct || '-'}${jr.dec ? ' dec=' + jr.dec : ''}`;
    for (const pref of [")]}'", '/*""*/']) {
      if (raw.startsWith(pref)) raw = raw.slice(pref.length).trim();
    }
    if (raw.startsWith('[')) break;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 200));
  }
  if (!raw.startsWith('[')) {
    const head = raw.slice(0, 16).replace(/\s+/g, ' ');
    dbg.google.push(`unexpected payload (${raw.length}b, ${meta}): ${head}`);
    return [];
  }
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    dbg.google.push('json parse failed');
    return [];
  }
  const entries = geoGoogleEntries(j);
  const rows = entries.map((e, i) => geoMapGooglePlace(e, i)).filter(Boolean);
  dbg.google.push(`page=${page.length}b entries=${entries.length} rows=${rows.length}`);
  return rows;
}

// ArcGIS `suggest` finds local streets/localities/POIs that plain forward
// geocoding (`findAddressCandidates`) and OpenStreetMap often miss (e.g.
// "Meenakshi Garden Road, Thudiyalur" or "Thooppampatti VSK Nagar Joint Road").
// Each suggestion is resolved through its magicKey to get structured fields.
async function arcgisSuggestRows(q: string, dbg: GeoDebug, maxResolve = 8): Promise<any[]> {
  const sj = await geoFetchJson(
    geoQ(`${GEO_ARCGIS_BASE}/suggest`, {
      f: 'json',
      text: q,
      maxSuggestions: '10',
      langCode: 'en',
      forStorage: 'false',
    }),
    3500,
  );
  const sugs = (Array.isArray(sj?.suggestions) ? sj.suggestions : []).slice(0, maxResolve);
  dbg.arcgis.push(`suggest(${q})=${sugs.length}`);
  if (!sugs.length) return [];
  const resolved = await Promise.all(
    sugs.map(async (s: any, i: number) => {
      if (!s?.magicKey || !s?.text) return null;
      try {
        const j = await geoFetchJson(
          geoQ(`${GEO_ARCGIS_BASE}/findAddressCandidates`, {
            f: 'json',
            magicKey: String(s.magicKey),
            SingleLine: String(s.text),
            outFields: '*',
            maxLocations: '1',
            langCode: 'en',
            forStorage: 'false',
          }),
          3500,
        );
        const c = Array.isArray(j?.candidates) ? j.candidates[0] : null;
        const row = mapArcgisCandidate(c?.attributes, `as${i}`, i);
        if (row) row._suggestIdx = i;
        return row;
      } catch {
        return null;
      }
    }),
  );
  const rows = resolved.filter(Boolean);
  dbg.arcgis.push(`suggest-resolved(${q})=${rows.length}/${sugs.length}`);
  return rows;
}

function geoTokenHit(fieldTok: string, qTok: string): boolean {
  if (fieldTok === qTok) return true;
  // Allow partial typing ("meenakshi gar" -> "garden") and plural/short
  // variants ("garden" -> "gardens", "nagar" -> "nagaram"), but not longer
  // unrelated names ("meenakshi" must not match "meenakshipuram").
  return qTok.length >= 3 && fieldTok.startsWith(qTok) && fieldTok.length - qTok.length <= 3;
}

// OSM landmarks (towers, attractions, museums, historic sites...) should rank
// above same-named businesses when a landmark name is searched.
function geoIsLandmarkOsm(key: any, val: any): boolean {
  const k = String(key || '').toLowerCase();
  const v = String(val || '').toLowerCase();
  if (!k) return false;
  if (k === 'tourism' || k === 'historic' || k === 'man_made' || k === 'heritage' || k === 'ruins') return true;
  if (
    k === 'building' &&
    ['civic', 'government', 'museum', 'cathedral', 'church', 'mosque', 'temple', 'stadium', 'hotel'].includes(v)
  )
    return true;
  if (k === 'amenity' && ['arts_centre', 'theatre', 'planetarium', 'place_of_worship', 'clock'].includes(v)) return true;
  return ['attraction', 'tower', 'monument', 'memorial', 'castle', 'palace', 'museum', 'arts_centre', 'viewpoint', 'lighthouse', 'fountain', 'statue', 'artwork'].includes(v);
}

// Relevance of a candidate to the typed query: query tokens found in the
// title weigh most, then address line, then city/state/country; exact and
// title-superset matches get a bonus, and higher-signal source/address types
// win ties (so real streets/localities surface above fuzzy POIs).
function geoScore(row: any, q: string): number {
  const qTokens = geoNorm(q).split(' ').filter(Boolean);
  if (!qTokens.length) return 0;
  const titleTokens = geoNorm(row.title).split(' ').filter(Boolean);
  const lineTokens = geoNorm(`${row.line} ${row.line2}`).split(' ').filter(Boolean);
  const locTokens = geoNorm([row.subtitle, row.city, row.state, row.postcode, row.country].join(' '))
    .split(' ')
    .filter(Boolean);
  let got = 0;
  let total = 0;
  let titleHits = 0;
  for (const t of qTokens) {
    const w = Math.max(2, t.length);
    total += w * 3;
    const inTitle = titleTokens.some((ft) => geoTokenHit(ft, t));
    if (inTitle) titleHits += 1;
    const mult = inTitle
      ? 3
      : lineTokens.some((ft) => geoTokenHit(ft, t))
        ? 2.5
        : locTokens.some((ft) => geoTokenHit(ft, t))
          ? 2
          : 0;
    got += w * mult;
  }
  let score = total > 0 ? got / total : 0;
  row._cov = score;
  const tNorm = geoNorm(row.title);
  if (tNorm === geoNorm(q)) {
    score += 0.2;
  } else if (titleHits === qTokens.length && titleTokens.length > qTokens.length) {
    score += 0.12 * (qTokens.length / titleTokens.length);
  }
  if (row._landmark) score += 0.3;
  const type = String(row._type || '');
  if (type === 'StreetName') score += 0.05;
  else if (type === 'Locality' || type === 'PostalLoc') score += 0.04;
  else if (type === 'PointAddress' || type === 'Subaddress' || type === 'StreetAddress') score += 0.025;
  const src = String(row._src || '');
  if (src === 'photon') score += 0.06;
  else if (src === 'nominatim') score += 0.05;
  else if (src === 'arcgis-suggest')
    score += 0.02 - Math.min(7, Number(row._suggestIdx ?? 0)) * 0.001 - (row._retry ? 0.012 : 0);
  else if (src === 'arcgis-find') score += 0.01 - Math.min(5, Number(row._findIdx ?? 0)) * 0.001;
  else if (src === 'google') {
    score += 0.07 - Math.min(9, Number(row._googleIdx ?? 0)) * 0.002;
    const qp = qTokens.slice(0, Math.min(2, qTokens.length)).join(' ');
    if (qTokens.length >= 2 && tNorm.startsWith(qp) && tNorm !== geoNorm(q)) score += 0.02;
  }
  return score;
}

function geoDedupeKey(row: any): string {
  const t = geoNorm(row.title);
  const pc = geoNorm(row.postcode);
  if (pc) return `${t}|p:${pc}|${geoNorm(row.country)}`;
  return `${t}|s:${geoNorm(row.state)}|${geoNorm(row.country)}`;
}

const GEO_GOOD_COV = 0.75;

function geoRankRows(rows: any[], q: string, limit = 8): any[] {
  const scored = rows.map((r) => ({ r, score: geoScore(r, q) }));
  const ranked = scored.filter((x) => (x.r._cov || 0) > 0).sort((a, b) => b.score - a.score);
  // Candidates that match (almost) every query token go first; if fewer than
  // `limit` do (typos / missing locality / city-qualified unknown places),
  // fill the remaining slots with the best partial matches.
  const good = scored.filter((x) => x.r._cov >= GEO_GOOD_COV).sort((a, b) => b.score - a.score);
  // If a few strong matches exist, return only those (no noisy city-only
  // filler). When only 1-2 strong matches exist (e.g. a city-qualified query
  // with no local match) top up with the best partial matches; when none do,
  // rank all partial matches.
  const pool =
    good.length >= 3
      ? good
      : good.length > 0
        ? [...good, ...ranked.filter((x) => x.r._cov < GEO_GOOD_COV)]
        : ranked;
  const seen = new Set<string>();
  const perTitle: Record<string, number> = {};
  const out: any[] = [];
  for (const { r } of pool) {
    const dk = geoDedupeKey(r);
    if (seen.has(dk)) continue;
    const tk = geoNorm(r.title);
    const cnt = perTitle[tk] || 0;
    if (cnt >= 2) continue;
    seen.add(dk);
    perTitle[tk] = cnt + 1;
    r._rank = out.length;
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

function geoPublic(row: any) {
  return {
    key: row.key,
    title: row.title,
    subtitle: row.subtitle,
    line: row.line,
    line2: row.line2,
    city: row.city,
    state: row.state,
    postcode: row.postcode,
    country: row.country,
    src: row._src || '',
    type: row._type || '',
    landmark: row._landmark ? 1 : 0,
  };
}

const GEO_SETTLEMENT_TYPES = new Set([
  'city',
  'town',
  'village',
  'hamlet',
  'suburb',
  'neighbourhood',
  'quarter',
  'residential',
  'administrative',
  'municipality',
  'locality',
  'isolated_dwelling',
  'allotments',
  'city_district',
  'borough',
]);

// Extract a postal code for an ArcGIS locality from raw Nominatim results,
// accepting only a same-named settlement in the same state (never a bus stop,
// platform, or a same-named place in another district).
function geoLocalityPostcode(j: any, r: any): string {
  const arr = Array.isArray(j) ? j : [];
  const want = geoNorm(r.city);
  const wantState = geoNorm(r.state);
  if (!want) return '';
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || item.class || '').toLowerCase();
    if (!GEO_SETTLEMENT_TYPES.has(type)) continue;
    if (geoNorm(item.name || '') !== want) continue;
    const a = item.address || {};
    if (wantState && a.state && geoNorm(a.state) !== wantState) continue;
    const postcode = stripAccents(String(a.postcode || '').trim());
    if (postcode) return postcode;
  }
  return '';
}

/** Server-side worldwide geocoding for the mobile app (via Render backend).
 *  Providers run in parallel and their candidates are merged/ranked:
 *   - Photon (rich OSM results, gets a ~1s head start when healthy);
 *   - Nominatim (reliable for landmarks/full addresses);
 *   - ArcGIS World Geocoder `suggest` + resolve (finds local streets,
 *     localities and POIs that OSM lacks or fuzzy-matches poorly);
 *   - ArcGIS `findAddressCandidates` (structured addresses, low priority).
 *  Runs on Cloudflare's egress so it works even where Render/mobile networks
 *  are blocked by the upstream hosts. */
async function handleGeoSearch(url: URL, ctx?: ExecutionContext): Promise<Response> {
  const q = (url.searchParams.get('q') || '').trim().replace(/\s+/g, ' ');
  const debug = url.searchParams.get('debug') === '1';
  const dbg: GeoDebug = { photon: [], nominatim: [], arcgis: [], google: [] };
  if (q.length < 2) return Response.json({ results: [], ...(debug ? { _debug: dbg } : {}) });

  // Edge-cache successful searches (Photon's origin is periodically overloaded).
  const cache = (caches as any)?.default as Cache | undefined;
  const cacheKey = new Request(
    `https://geo-search.shopon.internal/${GEO_SEARCH_VERSION}?q=${encodeURIComponent(q.toLowerCase())}`,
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
  const nomUrl = geoQ('https://nominatim.openstreetmap.org/search', {
    q,
    format: 'jsonv2',
    addressdetails: '1',
    namedetails: '1',
    'accept-language': 'en',
    limit: '8',
  });
  const photonUrl = geoQ('https://photon.komoot.io/api/', { q, limit: '8', lang: 'en' });
  const arcUrl = geoQ(`${GEO_ARCGIS_BASE}/findAddressCandidates`, {
    SingleLine: q,
    f: 'json',
    maxLocations: '6',
    outFields: '*',
    langCode: 'en',
    forStorage: 'false',
  });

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

  // ArcGIS task (structured forward geocoding, lowest priority in the merge).
  const arcTask: Promise<any[]> = (async () => {
    try {
      const j = await geoFetchJson(arcUrl, 4500);
      const cands = Array.isArray(j?.candidates) ? j.candidates.length : -1;
      dbg.arcgis.push(`find cands=${cands}`);
      const rows = mapArcgis(j);
      rows.forEach((r: any, i: number) => {
        r._findIdx = i;
      });
      return rows;
    } catch (e: any) {
      dbg.arcgis.push(`find: ${e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)}`);
      return [];
    }
  })();

  // ArcGIS suggest task: street/locality/POI autocomplete + structured resolve.
  // If a city-qualified query has no suggestions (e.g. "vsk nagar nagercoil"),
  // retry once without the trailing city token so the place name still finds
  // its real street/locality rows; those retry rows rank below exact matches.
  const arcSuggestTask: Promise<any[]> = (async () => {
    try {
      let rows = await arcgisSuggestRows(q, dbg, 8);
      if (!rows.length) {
        const toks = q.split(' ').filter(Boolean);
        if (toks.length >= 3) {
          const shortQ = toks.slice(0, -1).join(' ');
          const retry = await arcgisSuggestRows(shortQ, dbg, 5);
          if (retry.length) {
            retry.forEach((r: any) => {
              r._retry = true;
            });
            rows = retry;
          }
        }
      }
      return rows;
    } catch (e: any) {
      dbg.arcgis.push(`suggest: ${e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)}`);
      return [];
    }
  })();

  // Google Maps task: surfaces user-contributed local places/streets that OSM
  // and ArcGIS lack (e.g. "VSK Nagar" in Chenthooran Nagar, Nagercoil).
  const googleTask: Promise<any[]> = (async () => {
    try {
      return await googleMapsRows(q, dbg);
    } catch (e: any) {
      dbg.google.push(e?.name === 'AbortError' ? 'timeout' : String(e?.message || e));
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

  let photonDone = false;
  let photonRows: any[] = [];
  let nomRows: any[] = [];
  let arcRows: any[] = [];
  let arcSuggestRows: any[] = [];
  let googleRows: any[] = [];
  let googleSettled = false;
  const nomP = nomTask.then((r) => { nomRows = r; });
  const arcP = arcTask.then((r) => { arcRows = r; });
  const arcSP = arcSuggestTask.then((r) => { arcSuggestRows = r; });
  const gooP: Promise<any> = googleTask.then((r) => { googleRows = r; googleSettled = true; });
  const phoP: Promise<any> = photonTask.then((r) => { photonRows = r.rows; photonDone = true; });

  // 1) Photon head start: when healthy it returns rich results in <1s.
  await Promise.race([phoP, sleep(1100)]);
  // 2) Let Nominatim + ArcGIS (find + suggest) + Google finish; they carry
  //    local street/locality data OSM may lack, so always merge them in.
  await Promise.race([Promise.all([nomP, arcP, arcSP, gooP]), sleep(3800)]);
  // Google needs two sequential requests; if it is still pending give it a
  // short extra window only when it hasn't settled yet.
  if (!googleSettled) await Promise.race([gooP, sleep(900)]);

  const collect = (): any[] => {
    const all: any[] = [];
    photonRows.forEach((r) => { r._src = 'photon'; all.push(r); });
    nomRows.forEach((r) => { r._src = 'nominatim'; all.push(r); });
    arcSuggestRows.forEach((r) => { r._src = 'arcgis-suggest'; all.push(r); });
    arcRows.forEach((r) => { r._src = 'arcgis-find'; all.push(r); });
    googleRows.forEach((r) => { r._src = 'google'; all.push(r); });
    return all;
  };

  let selected = geoRankRows(collect(), q);
  if (!selected.length && !photonDone) {
    // Nothing from Nominatim/ArcGIS yet: give Photon a little longer.
    await Promise.race([phoP, sleep(1800)]);
    selected = geoRankRows(collect(), q);
  }

  // ArcGIS localities often lack a postal code; merge a verified postal code
  // from Nominatim (same-named settlement in the same state) into the matched
  // row without replacing the matched name.
  const enrichTargets = selected
    .filter(
      (r) =>
        String(r._src || '').startsWith('arcgis') &&
        /^(Locality|PostalLoc|Postal)$/.test(String(r._type || '')) &&
        !r.postcode &&
        r.city,
    )
    .slice(0, 2);
  let enrichP: Promise<any> | null = null;
  if (enrichTargets.length) {
    enrichP = (async () => {
      await Promise.all(
        enrichTargets.map(async (r) => {
          const locQ = geoUniq([
            r.city,
            r._sub && geoNorm(r._sub) !== geoNorm(r.city) ? r._sub : '',
            r.state,
            r.country,
          ])
            .filter(Boolean)
            .join(', ');
          try {
            const j = await geoFetchJson(
              geoQ('https://nominatim.openstreetmap.org/search', {
                q: locQ,
                format: 'jsonv2',
                addressdetails: '1',
                namedetails: '1',
                'accept-language': 'en',
                limit: '3',
              }),
              2600,
            );
            const pc = geoLocalityPostcode(j, r);
            if (debug) dbg.nominatim.push(`locality(${locQ}) postcode=${pc || '-'}`);
            if (!pc) return;
            r.postcode = pc;
            const parts = String(r.subtitle || '')
              .split(', ')
              .map((p) => p.trim())
              .filter(Boolean);
            if (!parts.some((p) => p.toLowerCase() === pc.toLowerCase())) {
              const cIdx = parts.findIndex((p) => p.toLowerCase() === String(r.country || '').toLowerCase());
              if (cIdx >= 0) parts.splice(cIdx, 0, pc);
              else parts.push(pc);
              r.subtitle = geoUniq(parts).join(', ');
            }
          } catch (e: any) {
            if (debug)
              dbg.nominatim.push(
                `locality(${r.city}): ${e?.name === 'AbortError' ? 'timeout' : String(e?.message || e)}`,
              );
          }
        }),
      );
    })();
    await Promise.race([enrichP, sleep(2000)]);
    // Re-rank after enrichment: newly merged postal codes make some rows
    // duplicates of already-present rows (e.g. ArcGIS locality vs Google),
    // and dedupe/per-title limits are applied on the final data.
    selected = geoRankRows(collect(), q);
  }

  const srcs = new Set(selected.map((r) => String(r._src || '')));
  const settledBy =
    selected.length === 0
      ? 'none'
      : srcs.size > 1
        ? 'merged'
        : srcs.has('photon')
          ? 'photon'
          : srcs.has('nominatim')
            ? 'nominatim'
            : srcs.has('arcgis-suggest')
              ? 'arcgis-suggest'
              : srcs.has('google')
                ? 'google'
                : 'arcgis';
  const results = selected.map(geoPublic);
  const body: any = { results };
  if (debug)
    body._debug = {
      ...dbg,
      settledBy,
      selected: selected.map((r) => ({
        src: r._src,
        title: r.title,
        line: r.line,
        line2: r.line2,
        pc: r.postcode,
        city: r.city,
        state: r.state,
        country: r.country,
        dk: geoDedupeKey(r),
        cov: Math.round((r._cov || 0) * 1000) / 1000,
        score: Math.round(geoScore(r, q) * 1000) / 1000,
      })),
    };
  // If the Google provider failed (rate-limited etc.), the response is
  // "degraded": it may still be useful from other providers, but the caller
  // (backend) must fetch Google rows itself and re-rank the merged set.
  const googleOk = dbg.google.some((s: any) => typeof s === 'string' && s.startsWith('page='));
  const degraded = !googleOk;
  const resp = Response.json(body, {
    // Empty responses are retried; degraded ones are cached briefly since the
    // backend re-merges fresh Google rows anyway.
    headers: {
      'Cache-Control':
        results.length === 0 ? 'no-store' : degraded ? 'public, max-age=1800' : 'public, max-age=21600',
      ...(degraded ? { 'X-Geo-Degraded': '1' } : {}),
    },
  });
  if (cache && results.length > 0 && !debug) {
    const put = cache.put(cacheKey, resp.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(put);
  }
  // Keep this request's context alive until any provider/enrichment tasks we
  // stopped waiting on settle (avoids dangling promise continuations after
  // the response has been sent).
  const inFlight: Promise<any>[] = [phoP, nomP, arcP, arcSP, gooP].map((p) => Promise.resolve(p).catch(() => {}));
  if (enrichP) inFlight.push((enrichP as Promise<any>).catch(() => {}));
  if (ctx?.waitUntil) {
    for (const p of inFlight) ctx.waitUntil(p);
  } else {
    await Promise.all(inFlight);
  }
  return resp;
}

// Re-rank a caller-provided set of rows (used when the backend fetched
// Google rows directly because the worker's own Google provider failed).
// Rows must carry the public fields plus `src`/`type` (as emitted by
// geoPublic), so the same geoScore/geoDedupeKey rules apply.
function geoInternalFromPublic(r: any, i: number): any {
  const row: any = { ...r };
  if (!row._src) row._src = String(r.src || 'photon');
  if (!row._type) row._type = String(r.type || '');
  if (r.landmark) row._landmark = true;
  if (row._src === 'google') {
    if (!['PointAddress', 'Subaddress', 'StreetAddress', 'StreetName', 'Locality', 'PostalLoc', 'Postal', 'Zone'].includes(String(row._type))) {
      row._type = row.line2 ? 'PointAddress' : 'Locality';
    }
  }
  if (!row.key) row.key = `merged-${i}`;
  return row;
}

async function handleGeoMerge(request: Request): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json({ results: [] });
  }
  const q = String((body && body.q) || '').trim().replace(/\s+/g, ' ');
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  if (q.length < 2) return Response.json({ results: [] });
  let googleIdx = 0;
  const internal = rows.map((r: any, i: number) => {
    const row = geoInternalFromPublic(r, i);
    // Google rows are appended after the worker's own rows; their rank bonus
    // must follow their position within the Google list, not the mixed list.
    if (row._src === 'google') row._googleIdx = googleIdx++;
    return row;
  });
  const selected = geoRankRows(internal, q);
  return Response.json({ results: selected.map(geoPublic) });
}

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Worldwide address search proxy for the mobile app (called by the
    // Render backend; mobile never talks to geocoder hosts directly).
    if (url.pathname === '/geo/search') {
      return handleGeoSearch(url, ctx);
    }
    if (url.pathname === '/geo/merge') {
      return handleGeoMerge(request);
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
          { detail: 'Backend is waking up or unreachable â€” try again in a few seconds.' },
          { status: 502 },
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
};
