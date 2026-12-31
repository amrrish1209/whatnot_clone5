"""Public https share landing pages + Android App Links verification.

Shared links point at this backend's public host
(https://whatnot-clone5.onrender.com/room/{id} etc.) so WhatsApp &
co. render them clickable. With the app installed, Android verifies
/.well-known/assetlinks.json against the com.shoponliv signing cert
and opens the app directly (no browser chooser); without the app,
these pages show a preview and an "Open in ShopOn" button (app-scheme
deep link) instead of an error. If a custom domain is ever set via
SHOPON_PUBLIC_URL/FRONTEND_URL env vars, serve the same routes (and
assetlinks.json) from that host too.
"""

import html

from fastapi import APIRouter, Depends
from fastapi.responses import HTMLResponse, JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.models import Product, Stream, StreamStatus, User

router = APIRouter(tags=["landing"])

PUBLIC_HOST = "whatnot-clone5.onrender.com"
_PLACEHOLDER_HOSTS = ("shopon.app",)

# Android signing cert (release keystore, alias "shopon") — SHA-256.
_ASSETLINKS = [
    {
        "relation": ["delegate_permission/common.handle_all_urls"],
        "target": {
            "namespace": "android_app",
            "package_name": "com.shoponliv",
            "sha256_cert_fingerprints": [
                "C5:E5:18:66:62:B4:3A:3B:FC:BB:87:84:97:68:97:AB:85:1B:24:1F:12:50:A1:85:0E:2C:08:22:0C:F3:20:70"
            ],
        },
    }
]


def public_base_url() -> str:
    """Https origin for share/invite links. Falls back to this
    backend's public host while the configured URL is still the
    placeholder shopon.app domain (which does not exist)."""
    configured = (getattr(settings, "SHOPON_PUBLIC_URL", "") or "").strip().rstrip("/")
    if configured and not any(h in configured for h in _PLACEHOLDER_HOSTS):
        return configured
    legacy = (getattr(settings, "FRONTEND_URL", "") or "").strip().rstrip("/")
    if legacy and not any(h in legacy for h in _PLACEHOLDER_HOSTS):
        return legacy
    return f"https://{PUBLIC_HOST}"


@router.get("/.well-known/assetlinks.json")
def assetlinks():
    return JSONResponse(_ASSETLINKS)


def _esc(value) -> str:
    return html.escape(str(value or ""), quote=True)


def _fmt_dt(dt) -> str:
    if dt is None:
        return ""
    try:
        return dt.strftime("%a %d %b %Y, %I:%M %p UTC")
    except Exception:
        return str(dt)


def _page(*, title: str, heading: str, body: str, app_url: str, button: str = "Open in ShopOn", image: str = "", status: int = 200) -> HTMLResponse:
    og_image = f'<meta property="og:image" content="{_esc(image)}">' if image else ""
    doc = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{_esc(title)} · ShopOn</title>
<meta property="og:title" content="{_esc(title)}">
<meta property="og:description" content="Watch live on ShopOn">
<meta property="og:type" content="website">{og_image}
<style>
body{{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#fff;color:#161415;margin:0;padding:24px}}
.card{{max-width:520px;margin:32px auto;border:1px solid #E8E6E3;border-radius:16px;padding:24px}}
.badge{{display:inline-block;background:#D81F36;color:#fff;font-weight:800;font-size:12px;border-radius:999px;padding:4px 10px;margin-bottom:12px}}
.badge.gold{{background:#FFE406;color:#282527}}
h1{{font-size:22px;margin:0 0 8px}}
p{{color:#6B6769;line-height:1.5}}
img.cover{{width:100%;border-radius:12px;margin-bottom:14px}}
a.btn{{display:block;text-align:center;background:#FFE406;color:#282527;font-weight:800;font-size:16px;border-radius:999px;padding:14px 20px;text-decoration:none;margin-top:18px}}
a.show{{display:block;padding:10px 0;color:#161415;font-weight:600;text-decoration:none;border-bottom:1px solid #F0EEEC}}
.small{{font-size:13px;color:#6B6769;margin-top:12px}}
</style></head><body><div class="card">
{body}
<a class="btn" href="{_esc(app_url)}">{_esc(button)}</a>
<p class="small">Tap “Open in ShopOn” to watch in the app. If nothing happens, the ShopOn app isn’t installed on this phone yet — install it, then tap again.</p>
</div></body></html>"""
    return HTMLResponse(doc, status_code=status)


def _seller_label(user: User | None) -> str:
    if user is None:
        return "a seller"
    return user.full_name or user.username or "a seller"


def _upcoming_links(db: Session, seller_id: int) -> str:
    rows = db.scalars(
        select(Stream)
        .where(Stream.seller_id == seller_id, Stream.status.in_([StreamStatus.LIVE, StreamStatus.SCHEDULED]))
        .order_by(Stream.scheduled_at)
        .limit(5)
    ).all()
    if not rows:
        return "<p>No live or upcoming shows right now — check back soon.</p>"
    parts = []
    for s in rows:
        label = "LIVE" if s.status == StreamStatus.LIVE else f"Starts {_fmt_dt(s.scheduled_at)}"
        path = f"/room/{s.id}" if s.status == StreamStatus.LIVE else f"/show/{s.id}"
        parts.append(f'<a class="show" href="{path}">{_esc(s.title)} — {_esc(label)}</a>')
    return "".join(parts)


def _stream_page(db: Session, stream: Stream | None, *, want: str) -> HTMLResponse:
    if stream is None:
        return _page(
            title="Show not found",
            heading="Show not found",
            body="<h1>Show not found</h1><p>This show link may be invalid or the show may have been removed.</p>",
            app_url="shopon://",
            button="Open ShopOn",
            status=404,
        )
    seller = db.get(User, stream.seller_id)
    seller_name = _seller_label(seller)
    cover = stream.cover_url or ""
    image = cover if cover.startswith("http") else (f"{public_base_url()}{cover}" if cover.startswith("/") else "")
    img_html = f'<img class="cover" src="{_esc(image)}" alt="">' if image else ""
    if stream.status == StreamStatus.LIVE:
        body = (
            f'{img_html}<span class="badge">LIVE</span>'
            f"<h1>{_esc(stream.title)}</h1>"
            f"<p>with {_esc(seller_name)} on ShopOn — join the live show, bid and buy in the app.</p>"
        )
        return _page(title=f"Watch live: {stream.title}", heading=stream.title, body=body, app_url=f"shopon://room/{stream.id}", image=image)
    if stream.status == StreamStatus.SCHEDULED:
        body = (
            f'{img_html}<span class="badge gold">COMING UP</span>'
            f"<h1>{_esc(stream.title)}</h1>"
            f"<p>Starts {_esc(_fmt_dt(stream.scheduled_at))} with {_esc(seller_name)} on ShopOn.</p>"
        )
        return _page(title=f"{stream.title} on ShopOn", heading=stream.title, body=body, app_url=f"shopon://show/{stream.id}", image=image)
    # Ended: friendly page + seller's live/upcoming shows.
    body = (
        f'{img_html}<span class="badge gold">ENDED</span>'
        f"<h1>This show has ended</h1>"
        f"<p>{_esc(stream.title)} with {_esc(seller_name)} is over. Here’s what’s live or coming up next:</p>"
        + _upcoming_links(db, stream.seller_id)
    )
    return _page(title=f"{stream.title} has ended", heading="This show has ended", body=body, app_url=f"shopon://shop/{stream.seller_id}", button="See their shows in ShopOn", image=image)


@router.get("/room/{stream_id}")
def landing_room(stream_id: int, db: Session = Depends(get_db)):
    return _stream_page(db, db.get(Stream, stream_id), want="room")


@router.get("/show/{stream_id}")
def landing_show(stream_id: int, db: Session = Depends(get_db)):
    return _stream_page(db, db.get(Stream, stream_id), want="show")


@router.get("/product/{product_id}")
def landing_product(product_id: int, db: Session = Depends(get_db)):
    product = db.get(Product, product_id)
    if product is None:
        return _page(
            title="Product not found",
            heading="Product not found",
            body="<h1>Product not found</h1><p>This product link may be invalid or the item may have been removed.</p>",
            app_url="shopon://",
            button="Open ShopOn",
            status=404,
        )
    seller = db.get(User, product.seller_id)
    stream = db.get(Stream, product.stream_id)
    price = product.current_price or product.starting_price or 0
    giveaway = (product.listing_type or "") == "giveaway"
    price_text = "Free giveaway entry" if giveaway else f"£{price}"
    image = product.image_url or ""
    img_url = image if image.startswith("http") else (f"{public_base_url()}{image}" if image.startswith("/") else "")
    img_html = f'<img class="cover" src="{_esc(img_url)}" alt="">' if img_url else ""
    live_note = ""
    if stream is not None and stream.status == StreamStatus.LIVE:
        live_note = f'<p><a href="/room/{stream.id}">Watch the live show →</a></p>'
    body = (
        f'{img_html}<span class="badge gold">PRODUCT</span>'
        f"<h1>{_esc(product.title)}</h1>"
        f"<p>{_esc(price_text)} · seller {_esc(_seller_label(seller))}</p>"
        f"<p>{_esc(product.description or '')}</p>"
        f"{live_note}"
    )
    return _page(title=product.title, heading=product.title, body=body, app_url=f"shopon://product/{product.id}", image=img_url)


@router.get("/shop/{seller_id}")
def landing_shop(seller_id: int, db: Session = Depends(get_db)):
    seller = db.get(User, seller_id)
    if seller is None:
        return _page(
            title="Seller not found",
            heading="Seller not found",
            body="<h1>Seller not found</h1><p>This shop link may be invalid.</p>",
            app_url="shopon://",
            button="Open ShopOn",
            status=404,
        )
    body = (
        f"<h1>{_esc(_seller_label(seller))}</h1>"
        f"<p>Live and upcoming shows on ShopOn:</p>"
        + _upcoming_links(db, seller_id)
    )
    return _page(title=_seller_label(seller), heading=_seller_label(seller), body=body, app_url=f"shopon://shop/{seller_id}", button="Open their shop in ShopOn")


@router.get("/invite/{code}")
def landing_invite(code: str, db: Session = Depends(get_db)):
    inviter = db.scalar(select(User).where(User.referral_code == code))
    if inviter is None:
        return _page(
            title="Invite not found",
            heading="Invite not found",
            body="<h1>Invite not found</h1><p>This invite link may be invalid or expired.</p>",
            app_url="shopon://account",
            button="Open ShopOn",
            status=404,
        )
    body = (
        f"<h1>{_esc(_seller_label(inviter))} invited you to ShopOn 🎁</h1>"
        f"<p>Join live shopping shows, bid and win — and use invite code "
        f"<strong>{_esc(code)}</strong> when you sign up.</p>"
    )
    return _page(title="You’re invited to ShopOn", heading="You’re invited", body=body, app_url="shopon://account", button="Open ShopOn to join")
