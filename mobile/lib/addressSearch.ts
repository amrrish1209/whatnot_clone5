// Worldwide address search via Photon (OpenStreetMap) — no API key,
// returns full structured address fields so the form auto-fills.
export type PlaceResult = {
  key: string;
  title: string;
  subtitle: string;
  line: string;
  line2: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
};

function uniq(parts: (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const p = String(raw || '').trim();
    if (!p) continue;
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

export async function searchPlaces(query: string, signal?: AbortSignal): Promise<PlaceResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const url =
    `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=8&lang=en`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Address search failed (${res.status})`);
  const json = await res.json();
  const feats = Array.isArray(json?.features) ? json.features : [];
  const out: PlaceResult[] = [];
  feats.forEach((f: any, i: number) => {
    const p = f?.properties || {};
    const streetLine = [p.housenumber, p.street].filter(Boolean).join(' ').trim();
    const name = String(p.name || '').trim();
    const line = streetLine || name;
    if (!line) return;
    const city = String(p.city || p.town || p.village || p.municipality || p.district || '').trim();
    const state = String(p.state || p.county || '').trim();
    const postcode = String(p.postcode || '').trim();
    const country = String(p.country || '').trim();
    const title = name || line;
    const line2 = name && streetLine && name.toLowerCase() !== streetLine.toLowerCase() ? name : '';
    // Subtitle mirrors the app reference: locality/district, city, state, country.
    let subtitleParts = uniq([
      p.locality,
      p.district && p.district !== city ? p.district : '',
      city,
      state,
      country,
    ]);
    // Avoid repeating the title at the start of the subtitle.
    subtitleParts = subtitleParts.filter((x) => x.toLowerCase() !== title.toLowerCase());
    const subtitle = subtitleParts.join(', ');
    out.push({
      key: `${String(p.osm_type || '')}${String(p.osm_id || i)}-${i}`,
      title,
      subtitle,
      line,
      line2,
      city,
      state,
      postcode,
      country,
    });
  });
  return out;
}
