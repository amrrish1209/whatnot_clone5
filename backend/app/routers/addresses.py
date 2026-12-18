"""Address book: multiple saved shipping/return addresses per user.

The address flagged ``is_default_shipping`` is mirrored onto
``users.shipping_address`` (JSON) so the existing bid/buy gate and order
snapshot logic continue to work without changes.
"""

import json
import logging
import os
import time
import urllib.parse
import urllib.request

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.address import parse_shipping_address, validate_shipping_address
from app import geo_google
from app.database import get_db
from app.models import User, UserAddress
from app.schemas import AddressBookIn
from app.security import get_current_user

router = APIRouter(prefix="/addresses", tags=["addresses"])
logger = logging.getLogger(__name__)

_USER_AGENT = "ShopOn/1.0 (https://whatnot-clone5.onrender.com)"
# Cloudflare Worker /geo/search proxy: Render and mobile networks are often
# blocked by public geocoder hosts (Photon refused, Nominatim 629), while
# Cloudflare's egress reaches them fine.
GEO_PROXY_BASE = os.getenv(
    "GEO_PROXY_BASE", "https://whatnot-clone5.roshanbabubl.workers.dev"
).rstrip("/")


class _GeoRows(list):
    """Worker result list with a `degraded` flag when a provider failed."""

    degraded = False


def _worker_results(q: str) -> list[dict]:
    url = f"{GEO_PROXY_BASE}/geo/search?" + urllib.parse.urlencode({"q": q})
    meta: dict = {}
    data = _get_json(url, timeout=12.0, meta=meta)
    headers = meta.get("headers")
    degraded = bool(headers is not None and headers.get("X-Geo-Degraded") == "1")
    rows = data.get("results") if isinstance(data, dict) else None
    out = _GeoRows()
    out.degraded = degraded
    for i, r in enumerate(rows or []):
        if not isinstance(r, dict):
            continue
        line = str(r.get("line") or "").strip()
        if not line:
            continue
        out.append(
            {
                "key": str(r.get("key") or f"w{i}"),
                "title": str(r.get("title") or line).strip(),
                "subtitle": str(r.get("subtitle") or "").strip(),
                "line": line,
                "line2": str(r.get("line2") or "").strip(),
                "city": str(r.get("city") or "").strip(),
                "state": str(r.get("state") or "").strip(),
                "postcode": str(r.get("postcode") or "").strip(),
                "country": str(r.get("country") or "").strip(),
                "src": str(r.get("src") or "").strip(),
                "type": str(r.get("type") or "").strip(),
                "landmark": 1 if r.get("landmark") else 0,
            }
        )
    return out


def _get_json(url: str, timeout: float = 8.0, meta: dict | None = None):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": _USER_AGENT, "Accept": "application/json", "Accept-Language": "en"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if meta is not None:
            meta["headers"] = resp.headers
        return json.loads(resp.read().decode("utf-8", "replace"))


def _first(*vals) -> str:
    for v in vals:
        s = str(v or "").strip()
        if s:
            return s
    return ""


def _uniq_list(parts) -> list[str]:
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


def _build_place(
    key: str,
    *,
    name: str,
    street: str,
    housenumber: str,
    city: str,
    state: str,
    postcode: str,
    country: str,
    extras: list[str],
) -> dict | None:
    street_line = " ".join(x for x in [housenumber, street] if x).strip()
    line = street_line or name
    if not line:
        return None
    title = name or line
    nm = name.lower()
    line2 = name if (name and street_line and nm != street_line.lower() and nm not in street_line.lower()) else ""
    subtitle_parts = [
        p for p in _uniq_list(list(extras) + [city, state, country])
        if p.lower() != title.lower()
    ]
    return {
        "key": key,
        "title": title,
        "subtitle": ", ".join(subtitle_parts),
        "line": line,
        "line2": line2,
        "city": city,
        "state": state,
        "postcode": postcode,
        "country": country,
    }


def _photon_results(q: str) -> list[dict]:
    """Worldwide geocoding via Photon (OpenStreetMap)."""
    url = "https://photon.komoot.io/api/?" + urllib.parse.urlencode(
        {"q": q, "limit": 8, "lang": "en"}
    )
    data = _get_json(url)
    feats = data.get("features") if isinstance(data, dict) else []
    out: list[dict] = []
    for i, f in enumerate(feats or []):
        p = (f or {}).get("properties") or {}
        city = _first(p.get("city"), p.get("town"), p.get("village"), p.get("municipality"), p.get("district"))
        state = _first(p.get("state"), p.get("county"))
        place = _build_place(
            key=f"p{str(p.get('osm_type') or '')}{str(p.get('osm_id') or i)}-{i}",
            name=str(p.get("name") or "").strip(),
            street=str(p.get("street") or "").strip(),
            housenumber=str(p.get("housenumber") or "").strip(),
            city=city,
            state=state,
            postcode=str(p.get("postcode") or "").strip(),
            country=str(p.get("country") or "").strip(),
            extras=[str(p.get("locality") or ""), str(p.get("district") or "") if p.get("district") != city else ""],
        )
        if place:
            out.append(place)
    return out


def _nominatim_results(q: str) -> list[dict]:
    """Fallback geocoder: OSM Nominatim (accepts a proper User-Agent)."""
    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
        {
            "q": q,
            "format": "jsonv2",
            "addressdetails": 1,
            "namedetails": 1,
            "accept-language": "en",
            "limit": 8,
        }
    )
    data = _get_json(url)
    out: list[dict] = []
    for i, item in enumerate(data if isinstance(data, list) else []):
        if not isinstance(item, dict):
            continue
        a = item.get("address") or {}
        nd = item.get("namedetails") or {}
        name = str(nd.get("name:en") or item.get("name") or "").strip()
        road = _first(nd.get("road:en"), a.get("road"), a.get("pedestrian"), a.get("path"), a.get("footway"))
        if not name and not road:
            # Fall back to the first component of display_name.
            name = str(item.get("display_name") or "").split(",")[0].strip()
        city = _first(a.get("city"), a.get("town"), a.get("village"), a.get("municipality"), a.get("hamlet"))
        state = _first(nd.get("state:en"), a.get("state"), a.get("region"), a.get("county"))
        house = str(a.get("house_number") or "").strip()
        use_house = bool(house) and bool(road)
        place = _build_place(
            key=f"n{i}-{item.get('place_id', i)}",
            name=name,
            street=road if use_house else (name or road),
            housenumber=house if use_house else "",
            city=city,
            state=state,
            postcode=str(a.get("postcode") or "").strip(),
            country=_first(nd.get("country:en"), a.get("country")),
            extras=[str(a.get("suburb") or ""), str(a.get("neighbourhood") or ""), str(a.get("city_district") or ""), str(a.get("county") or "")],
        )
        if place:
            out.append(place)
    return out


# Small in-process cache for geocoder results (queries are typed character by
# character and users retry the same searches). Bounded to avoid growth.
_SEARCH_TTL_S = 300.0
_SEARCH_CACHE: dict[str, tuple[float, list[dict]]] = {}
_SEARCH_CACHE_MAX = 400


def _cache_get(key: str) -> list[dict] | None:
    hit = _SEARCH_CACHE.get(key)
    if not hit:
        return None
    at, rows = hit
    if time.monotonic() - at > _SEARCH_TTL_S:
        _SEARCH_CACHE.pop(key, None)
        return None
    return [dict(r) for r in rows]


def _cache_put(key: str, rows: list[dict]) -> None:
    if len(_SEARCH_CACHE) >= _SEARCH_CACHE_MAX:
        # Drop the oldest quarter (insertion order ≈ age in modern Python).
        for old in list(_SEARCH_CACHE.keys())[: _SEARCH_CACHE_MAX // 4]:
            _SEARCH_CACHE.pop(old, None)
    _SEARCH_CACHE[key] = (time.monotonic(), [dict(r) for r in rows])


def _geo_merge_rows(q: str, rows: list[dict], extra: list[dict]) -> list[dict]:
    """Re-rank worker rows + directly fetched Google rows via the worker
    `/geo/merge` endpoint (same geoScore/geoDedupeKey rules)."""
    payload = {"q": q, "rows": list(rows) + list(extra)}
    req = urllib.request.Request(
        f"{GEO_PROXY_BASE}/geo/merge",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": _USER_AGENT},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10.0) as resp:
        data = json.loads(resp.read().decode("utf-8", "replace"))
    return data.get("results") or []


@router.get("/search")
def search_addresses(q: str = Query(default="", max_length=200)):
    """Worldwide address search proxied through the backend (mobile clients may
    not be able to reach public geocoders directly). Tries the Cloudflare
    Worker geo proxy first, then direct Photon, then Nominatim."""
    query = q.strip()
    if len(query) < 2:
        return {"results": []}
    cache_key = f"v6:{query.lower()}"
    cached = _cache_get(cache_key)
    if cached is not None:
        return {"results": cached}
    results: list[dict] = []
    for name, fn in (
        ("geo-proxy", _worker_results),
        ("photon", _photon_results),
        ("nominatim", _nominatim_results),
    ):
        try:
            results = fn(query)
        except Exception as exc:  # network / upstream errors -> next provider
            logger.warning("Address search (%s) failed: %s", name, exc)
            results = []
        if results:
            break
    # If the worker response was degraded (its own Google provider failed
    # because Cloudflare egress gets HTTP 429 from Google), fetch Google rows
    # directly (Render egress reaches Google) and re-rank them together with
    # the worker rows via the worker's /geo/merge endpoint.
    degraded = isinstance(results, list) and bool(getattr(results, "degraded", False))
    if degraded or not results:
        try:
            g_rows = geo_google.fetch_google_rows(query)
        except Exception as exc:
            logger.warning("Direct Google fetch failed: %s", exc)
            g_rows = []
        if g_rows:
            try:
                results = _geo_merge_rows(query, results, g_rows)
            except Exception as exc:
                logger.warning("geo/merge failed: %s", exc)
                results = None
                g_rows = []
    # Do not cache a degraded worker response: the next search should retry it.
    if results and not getattr(results, "degraded", False):
        _cache_put(cache_key, results)
    return {"results": results if results is not None else []}


def _serialize(a: UserAddress) -> dict:
    return {
        "id": a.id,
        "full_name": a.full_name,
        "line": a.line1,
        "line2": a.line2,
        "city": a.city,
        "state": a.state,
        "postcode": a.postcode,
        "country": a.country,
        "phone": a.phone,
        "is_default_shipping": bool(a.is_default_shipping),
        "is_return_address": bool(a.is_return_address),
        "created_at": a.created_at.isoformat() if a.created_at else None,
    }


def shipping_json(a: UserAddress) -> str:
    """JSON blob stored on users.shipping_address / orders.shipping_address."""
    return json.dumps(
        {
            "full_name": a.full_name,
            "line": a.line1,
            "line2": a.line2,
            "city": a.city,
            "state": a.state,
            "postcode": a.postcode,
            "country": a.country,
            "phone": a.phone,
        }
    )


def _rows(db: Session, user_id: int) -> list[UserAddress]:
    return list(
        db.scalars(
            select(UserAddress)
            .where(UserAddress.user_id == user_id)
            .order_by(UserAddress.is_default_shipping.desc(), UserAddress.id.asc())
        )
    )


def _legacy_migrate(db: Session, user: User) -> None:
    """If the user saved an address before the address book existed, surface
    it as the default shipping entry."""
    if _rows(db, user.id):
        return
    parsed = parse_shipping_address(user.shipping_address)
    if not parsed:
        return
    try:
        norm = validate_shipping_address(parsed)
    except ValueError:
        return
    row = UserAddress(
        user_id=user.id,
        full_name=norm["full_name"] or user.full_name or user.username,
        line1=norm["line"],
        line2=norm["line2"],
        city=norm["city"],
        state=norm["state"],
        postcode=norm["postcode"],
        country=norm["country"],
        phone=norm["phone"],
        is_default_shipping=True,
        is_return_address=False,
    )
    db.add(row)
    db.commit()


def _sync_default(db: Session, user: User) -> None:
    """Ensure there is a default shipping address (if any exist) and mirror it
    onto users.shipping_address."""
    rows = _rows(db, user.id)
    if not rows:
        user.shipping_address = None
        db.commit()
        return
    default = next((r for r in rows if r.is_default_shipping), None)
    if default is None:
        default = rows[0]
        default.is_default_shipping = True
        db.flush()
    user.shipping_address = shipping_json(default)
    db.commit()


def _normalize(payload: AddressBookIn, user: User) -> dict:
    data = payload.model_dump()
    norm = validate_shipping_address(data)
    if not norm["full_name"]:
        norm["full_name"] = (user.full_name or user.username or "Customer")[:120]
    return norm


def _apply(row: UserAddress, norm: dict) -> None:
    row.full_name = norm["full_name"]
    row.line1 = norm["line"]
    row.line2 = norm["line2"]
    row.city = norm["city"]
    row.state = norm["state"]
    row.postcode = norm["postcode"]
    row.country = norm["country"]
    row.phone = norm["phone"]


@router.get("")
def list_addresses(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _legacy_migrate(db, current_user)
    rows = _rows(db, current_user.id)
    return {"addresses": [_serialize(r) for r in rows]}


@router.post("", status_code=status.HTTP_201_CREATED)
def create_address(
    payload: AddressBookIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        norm = _normalize(payload, current_user)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    existing = _rows(db, current_user.id)
    make_default = bool(payload.is_default_shipping) or not existing
    if make_default:
        db.execute(
            update(UserAddress)
            .where(UserAddress.user_id == current_user.id)
            .values(is_default_shipping=False)
        )
    row = UserAddress(
        user_id=current_user.id,
        is_default_shipping=make_default,
        is_return_address=bool(payload.is_return_address),
    )
    _apply(row, norm)
    db.add(row)
    db.flush()
    if make_default:
        current_user.shipping_address = shipping_json(row)
    db.commit()
    db.refresh(row)
    return _serialize(row)


@router.put("/{address_id}")
def update_address(
    address_id: int,
    payload: AddressBookIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    try:
        norm = _normalize(payload, current_user)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    _apply(row, norm)
    row.is_return_address = bool(payload.is_return_address)
    if payload.is_default_shipping and not row.is_default_shipping:
        db.execute(
            update(UserAddress)
            .where(UserAddress.user_id == current_user.id, UserAddress.id != row.id)
            .values(is_default_shipping=False)
        )
        row.is_default_shipping = True
    elif not payload.is_default_shipping and row.is_default_shipping:
        other = next(
            (r for r in _rows(db, current_user.id) if r.id != row.id),
            None,
        )
        if other is not None:
            row.is_default_shipping = False
            other.is_default_shipping = True
    db.flush()
    _sync_default(db, current_user)
    db.refresh(row)
    return _serialize(row)


@router.post("/{address_id}/default")
def set_default_address(
    address_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    db.execute(
        update(UserAddress)
        .where(UserAddress.user_id == current_user.id)
        .values(is_default_shipping=False)
    )
    row.is_default_shipping = True
    db.flush()
    current_user.shipping_address = shipping_json(row)
    db.commit()
    db.refresh(row)
    return _serialize(row)


@router.delete("/{address_id}")
def delete_address(
    address_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    db.delete(row)
    db.flush()
    _sync_default(db, current_user)
    return {"ok": True}
