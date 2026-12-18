// Worldwide address search via the backend proxy (`GET /addresses/search`).
// The backend queries Photon (OpenStreetMap) with a Nominatim fallback, so
// mobile devices only need to reach our own API — direct geocoder hosts are
// often unreachable from phone networks.
import { apiBase } from './api';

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

export async function searchPlaces(query: string, signal?: AbortSignal): Promise<PlaceResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const res = await fetch(`${apiBase()}/addresses/search?q=${encodeURIComponent(q)}`, { signal });
  if (!res.ok) throw new Error(`Address search failed (${res.status})`);
  const json = await res.json();
  const rows = Array.isArray(json?.results) ? json.results : [];
  return rows.map((r: any, i: number) => ({
    key: String(r?.key || `r-${i}`),
    title: String(r?.title || r?.line || ''),
    subtitle: String(r?.subtitle || ''),
    line: String(r?.line || ''),
    line2: String(r?.line2 || ''),
    city: String(r?.city || ''),
    state: String(r?.state || ''),
    postcode: String(r?.postcode || ''),
    country: String(r?.country || ''),
  }));
}
