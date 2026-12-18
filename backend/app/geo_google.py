"""Direct (Render egress) fetch + parse of Google Maps search rows.

The Cloudflare Worker cannot reach `www.google.com` (HTTP 429 from
Cloudflare's shared egress IPs), but Render's egress can. When the worker
reports a degraded result (its own Google provider failed), the backend
fetches the Google Maps search payload itself, parses the place entries,
and re-ranks them together with the worker rows via the worker's
`/geo/merge` endpoint.
"""

import gzip
import html
import json
import re
import urllib.parse
import urllib.request
import unicodedata

GOOGLE_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

GEO_HEADERS = {
    "User-Agent": GOOGLE_UA,
    "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-IN,en;q=0.9",
}

ISO2_COUNTRY = {
    "US": "United States",
    "GB": "United Kingdom",
    "IN": "India",
    "AE": "United Arab Emirates",
    "DE": "Germany",
    "FR": "France",
    "BR": "Brazil",
    "CA": "Canada",
    "AU": "Australia",
    "JP": "Japan",
    "KR": "South Korea",
    "CN": "China",
    "NG": "Nigeria",
    "RU": "Russia",
    "ES": "Spain",
    "IT": "Italy",
    "NL": "Netherlands",
    "PL": "Poland",
    "TR": "Türkiye",
    "MX": "Mexico",
    "ID": "Indonesia",
    "TH": "Thailand",
    "ZA": "South Africa",
    "SE": "Sweden",
    "NO": "Norway",
    "CH": "Switzerland",
    "AT": "Austria",
    "BE": "Belgium",
    "SA": "Saudi Arabia",
    "EG": "Egypt",
    "PH": "Philippines",
    "VN": "Vietnam",
}

COUNTRY_ALIAS = {
    "UK": "United Kingdom",
    "USA": "United States",
    "US": "United States",
    "IND": "India",
    "GB": "United Kingdom",
}


def strip_accents(s: str) -> str:
    out: list[str] = []
    for ch in unicodedata.normalize("NFD", str(s)):
        if not unicodedata.combining(ch):
            out.append(ch)
    return "".join(out)


def geo_norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", strip_accents(str(s or "")).lower()).strip()


def geo_uniq(parts) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in parts:
        p = str(raw or "").strip()
        if not p:
            continue
        k = p.lower()
        if k in seen:
            continue
        seen.add(k)
        out.append(p)
    return out


def geo_hash(s: str) -> str:
    h = 5381
    for ch in str(s):
        h = ((h << 5) + h + ord(ch)) & 0xFFFFFFFF
    return format(h, "x")


def geo_pluscode_strip(s: str) -> str:
    return re.sub(r"^[0-9A-Z]{4,8}\+[0-9A-Z]{2,3}[,\s]+", "", str(s or ""), flags=re.IGNORECASE).strip()


def geo_country_from_code(cc: str) -> str:
    cc = str(cc or "").strip().upper()
    if len(cc) == 2 and cc in ISO2_COUNTRY:
        return ISO2_COUNTRY[cc]
    return ""


def _http_bytes(url: str, timeout: float = 12.0) -> bytes:
    req = urllib.request.Request(url, headers=GEO_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
    if body[:2] == b"\x1f\x8b":
        body = gzip.decompress(body)
    return body


def _strip_json_prefix(text: str) -> str:
    text = text.strip()
    idx = text.find("[")
    if idx > 0:
        before = text[:idx]
        if ")]}'" in before or '/*""*/' in before:
            text = text[idx:].strip()
    return text


def _fetch_json_text(url: str) -> str | None:
    body = _http_bytes(url, 12.0)
    text = _strip_json_prefix(body.decode("utf-8", "replace"))
    if not text.startswith("["):
        return None
    try:
        json.loads(text)
    except Exception:
        return None
    return text


def _fetch_google_json_url(q: str) -> str | None:
    page_url = f"https://www.google.com/maps/search/{urllib.parse.quote(q)}?hl=en&gl=in"
    try:
        body = _http_bytes(page_url, 12.0).decode("utf-8", "replace")
    except Exception:
        return None
    m = re.search(r'<link href="(/search\?tbm=map[^"]+)"', body)
    if not m:
        return None
    return "https://www.google.com" + html.unescape(m.group(1))


def _fetch_direct(q: str) -> str | None:
    url = "https://www.google.com/search?tbm=map&authuser=0&hl=en&gl=in&q=" + urllib.parse.quote(q)
    try:
        return _fetch_json_text(url)
    except Exception:
        return None


def fetch_google_payload(q: str) -> list | None:
    """Fetch the Google Maps search JSON for q. Returns None on failure."""
    try:
        json_url = _fetch_google_json_url(q)
        text = _fetch_json_text(json_url) if json_url else None
        if text is None:
            text = _fetch_direct(q)
        if text is None:
            return None
        return json.loads(text)
    except Exception:
        return None


def _is_google_place_data(node) -> bool:
    if not isinstance(node, list) or len(node) < 40:
        return False
    if not isinstance(node[11], str) or not node[11].strip():
        return False
    if not isinstance(node[18], str) or not node[18].strip():
        return False
    if not isinstance(node[9], list) or len(node[9]) < 4:
        return False
    return isinstance(node[9][2], (int, float)) and isinstance(node[9][3], (int, float))


def _geo_google_entries(j) -> list:
    out: list = []
    seen: set[str] = set()
    visited = 0

    def walk(node, depth: int) -> None:
        nonlocal visited
        if depth > 8 or not isinstance(node, list) or visited > 30000:
            return
        visited += 1
        if _is_google_place_data(node):
            key = f"{geo_norm(node[11])}|{round(node[9][2] * 1e5)},{round(node[9][3] * 1e5)}"
            if key not in seen:
                seen.add(key)
                out.append(node)
            return
        for item in node:
            walk(item, depth + 1)

    if isinstance(j, list) and len(j) > 64 and isinstance(j[64], list):
        walk(j[64], 0)
    if not out and isinstance(j, list):
        walk(j, 0)
    return out[:10]


def _as_str_list(values) -> list[str]:
    if not isinstance(values, list):
        return []
    out: list[str] = []
    for x in values:
        if not isinstance(x, str):
            continue
        p = strip_accents(x.strip())
        if p:
            out.append(p)
    return out


def geo_map_google_place(d: dict, idx: int) -> dict | None:
    """Map one Google Maps place blob to the app's row shape."""
    name = strip_accents(str(d[11] if len(d) > 11 else "").strip())
    if not name:
        return None
    st_node = d[183][1] if isinstance(d[183], list) and len(d[183]) > 1 and isinstance(d[183][1], list) else []
    st = st_node

    def _st(i: int) -> str:
        if len(st) > i and isinstance(st[i], str):
            return strip_accents(st[i])
        return ""

    comps = _as_str_list(d[2] if len(d) > 2 else [])
    raw_area = _st(0)
    street_line_raw = _st(1) or _st(2)
    street_line = geo_pluscode_strip(street_line_raw)
    raw_city = _st(3)
    postcode = _st(4)
    state = _st(5)
    cc = _st(6)
    country = geo_country_from_code(cc) or COUNTRY_ALIAS.get(cc.upper(), "")

    area_parts = [p.strip() for p in raw_area.split(",")] if raw_area else []
    area_parts = [p for p in area_parts if p]

    # Fallback when Google's structured blob is absent (shapes vary).
    if not st and comps:
        last = comps[-1]
        rest = comps[:-1]
        tail = [p.strip() for p in last.split(",")]
        tail = [p for p in tail if p]
        m = re.match(r"^(.*?)\s+(\d{4,8})$", tail[-1]) if tail else None
        if m:
            if not postcode:
                postcode = m.group(2)
            if not state:
                state = m.group(1).strip()
        if tail and not raw_city:
            raw_city = tail[0]
        if not country:
            country = COUNTRY_ALIAS.get(last.upper(), "")
        area_parts = rest

    # The structured blob sometimes omits the postal code even though the
    # display address carries it (e.g. "Nagercoil, Tamil Nadu 629002").
    if not postcode:
        for comp in reversed(comps):
            m = re.search(r"^(.*?)[\s,](\d{4,8})$", comp)
            if m:
                postcode = m.group(2)
                if not state and m.group(1).strip():
                    state = m.group(1).strip()
                break
    if not country and comps:
        last_comp = comps[-1]
        country = COUNTRY_ALIAS.get(last_comp.upper(), "") or geo_country_from_code(last_comp) or ""

    city_parts = [p.strip() for p in raw_city.split(",")] if raw_city else []
    city_parts = [p for p in city_parts if p]
    city = city_parts[-1] if city_parts else (state if state else "")
    name_n = geo_norm(name)
    extra_areas = [
        p
        for p in area_parts
        if geo_norm(p) and geo_norm(p) != name_n and not name_n.startswith(geo_norm(p))
    ]

    line = ""
    line2 = ""
    if street_line:
        line = ", ".join(geo_uniq([street_line] + extra_areas))
        ln = geo_norm(line)
        if name_n and ln != name_n and not ln.startswith(name_n):
            line2 = name
    else:
        line = name
        line2 = ", ".join(geo_uniq(extra_areas))

    if not line:
        return None
    line_n = geo_norm(line)
    subtitle = geo_uniq(
        area_parts + city_parts + [state, postcode, country]
    )
    subtitle = ", ".join(
        p
        for p in subtitle
        if p and geo_norm(p) != name_n and geo_norm(p) != line_n
    )

    return {
        "key": f"go-{idx}-{geo_hash(f'{name}|{city}|{postcode}|{state}')}",
        "title": name,
        "subtitle": subtitle,
        "line": line,
        "line2": line2,
        "city": city,
        "state": state,
        "postcode": postcode,
        "country": country,
        "src": "google",
        "type": "PointAddress" if street_line else "Locality",
    }


def fetch_google_rows(q: str, timeout: float = 12.0) -> list[dict]:
    """Fetch and parse Google Maps search rows for q. Returns [] on failure."""
    try:
        payload = fetch_google_payload(q)
        if payload is None:
            return []
        entries = _geo_google_entries(payload)
        rows = []
        for i, e in enumerate(entries):
            row = geo_map_google_place(e, i)
            if row:
                rows.append(row)
        return rows
    except Exception:
        return []


def debug_fetch_google(q: str) -> dict:
    """Diagnostics: did the Google fetch work, how many rows, any parse error."""
    result = {"ok": False, "error": None, "entries": 0, "rows": 0}
    try:
        payload = fetch_google_payload(q)
        if payload is None:
            result["error"] = "payload fetch failed"
            return result
        entries = _geo_google_entries(payload)
        rows = [r for r in (geo_map_google_place(e, i) for i, e in enumerate(entries)) if r]
        result["ok"] = True
        result["entries"] = len(entries)
        result["rows"] = len(rows)
        if rows:
            result["sample"] = rows[0]
        else:
            result["sample"] = None
        return result
    except Exception as exc:
        result["error"] = str(exc)
        return result
