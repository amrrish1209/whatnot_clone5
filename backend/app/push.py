"""FCM push sender (HTTP v1) for 'seller you follow is LIVE' alerts.

Uses a Firebase service-account key: signs a JWT (RS256 via PyJWT),
exchanges it for an OAuth2 access token, then POSTs to
/v1/projects/{project}/messages:send once per device token. When the
service-account env vars are not set, sending is a no-op
(push_configured=False) so go-live never depends on push being set up.
"""

import logging
import threading
import time

import httpx
import jwt as pyjwt

from app.config import settings
from app.notifications import add_notification

logger = logging.getLogger(__name__)

_token_cache: dict = {"value": "", "exp": 0.0}


def _private_key() -> str:
    return settings.FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY.strip().replace("\\n", "\n")


def _access_token() -> str:
    now = time.time()
    if _token_cache["value"] and _token_cache["exp"] > now + 60:
        return _token_cache["value"]
    email = settings.FIREBASE_SERVICE_ACCOUNT_EMAIL.strip()
    claims = {
        "iss": email,
        "sub": email,
        "aud": "https://oauth2.googleapis.com/token",
        "scope": "https://www.googleapis.com/auth/firebase.messaging",
        "iat": int(now),
        "exp": int(now) + 3600,
    }
    signed = pyjwt.encode(claims, _private_key(), algorithm="RS256")
    resp = httpx.post(
        "https://oauth2.googleapis.com/token",
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": signed,
        },
        timeout=15,
    )
    resp.raise_for_status()
    data = resp.json()
    _token_cache["value"] = data["access_token"]
    _token_cache["exp"] = now + int(data.get("expires_in", 3600))
    return _token_cache["value"]


def _short(token: str) -> str:
    """Log-safe token fingerprint: prefix + length only, never the token."""
    t = token or ""
    return f"{t[:10]}…(len={len(t)})" if t else "(empty)"


def _is_expo_token(token: str) -> bool:
    return token.startswith("ExponentPushToken") or token.startswith("ExpoPushToken")


def _fetch_expo_receipts(receipt_ids: list[str]) -> dict[str, dict]:
    """Fetch Expo push receipts for ticket ids (after a short delay handled
    by the caller). Returns {receipt_id: receipt}. Best-effort, never raises."""
    clean = [r for r in receipt_ids if r]
    if not clean:
        return {}
    try:
        resp = httpx.post(
            "https://exp.host/--/api/v2/push/getReceipts",
            json={"ids": clean},
            headers={"Accept": "application/json", "Content-Type": "application/json"},
            timeout=15,
        )
        if resp.status_code != 200:
            # Status only — never log response bodies (may echo tokens).
            logger.warning("Expo receipts fetch failed (%s)", resp.status_code)
            return {}
        data = (resp.json() or {}).get("data") or {}
        return {k: v for k, v in data.items() if isinstance(v, dict)}
    except Exception:
        logger.warning("Expo receipts fetch error", exc_info=True)
        return {}


def _open_db_session():
    """DB session honouring dependency overrides (tests), like
    notify_followers_live has always done."""
    from app.database import get_db, get_session_factory
    from app.main import app as _fastapi_app

    override_db = _fastapi_app.dependency_overrides.get(get_db)
    if override_db is not None:
        produced = override_db()
        return next(produced) if hasattr(produced, "__next__") else produced
    factory_fn = _fastapi_app.dependency_overrides.get(get_session_factory, get_session_factory)
    return factory_fn()()


def _prune_dead_tokens_db(dead_tokens) -> None:
    """Delete dead device tokens in a fresh session (delayed receipt path)."""
    from sqlalchemy import delete

    from app.models import PushToken

    db = _open_db_session()
    try:
        db.execute(delete(PushToken).where(PushToken.token.in_(list(dead_tokens))))
        db.commit()
    finally:
        db.close()


def _process_receipts(receipt_ids, ticket_by_id, receipts):
    """Log one line per receipt (short token fingerprint + status/error
    code only). Returns (unresolved_ids, dead_tokens, summaries) where
    summaries are diagnostic dicts {ticket_id, status, error} (no tokens)."""
    unresolved: list[str] = []
    dead: list[str] = []
    summaries: list[dict] = []
    for rid in receipt_ids:
        tok = ticket_by_id.get(rid, ("?", "?"))[0]
        rc = receipts.get(rid)
        if rc is None:
            unresolved.append(rid)
            summaries.append({"ticket_id": rid, "status": "missing", "error": ""})
            logger.info("push receipt missing device=%s ticket=%s", _short(tok), rid[:18])
            continue
        rstatus = str(rc.get("status") or "")
        rerr = str((rc.get("details") or {}).get("error") or rc.get("message") or "")
        summaries.append({"ticket_id": rid, "status": rstatus, "error": rerr})
        if rstatus == "ok":
            logger.info("push receipt ok device=%s ticket=%s", _short(tok), rid[:18])
        else:
            logger.warning(
                "push receipt error device=%s ticket=%s status=%s error=%s",
                _short(tok), rid[:18], rstatus or "-", rerr or "-",
            )
            if rerr == "DeviceNotRegistered":
                if tok not in dead:
                    dead.append(tok)
            else:
                unresolved.append(rid)
    return unresolved, dead, summaries


def _schedule_receipt_recheck(receipt_ids, ticket_by_id) -> None:
    """Receipts lag delivery: re-fetch unresolved ones after a short delay
    on a daemon thread, log them, and prune DeviceNotRegistered tokens."""
    try:
        delay = int(getattr(settings, "PUSH_RECEIPT_DELAY_SECONDS", 60))
    except Exception:
        delay = 60
    delay = max(delay, 0)
    ids = list(receipt_ids)
    mapping = dict(ticket_by_id)

    def _run() -> None:
        try:
            if delay:
                time.sleep(delay)
            receipts = _fetch_expo_receipts(ids)
            _unresolved, dead, _summaries = _process_receipts(ids, mapping, receipts)
            if dead:
                _prune_dead_tokens_db(dead)
        except Exception:
            logger.warning("delayed Expo receipt recheck failed", exc_info=True)

    threading.Thread(target=_run, daemon=True, name="expo-receipt-recheck").start()


def _send_expo(tokens, title, body, data=None, wait_receipts=False) -> tuple[int, list[str], dict]:
    """Send via Expo's push service. Logs ticket + receipt proof per device
    (short token fingerprint + ticket/receipt status/error code only) and
    returns diagnostics {tickets:[...], receipts:[...]} for /push/test.
    wait_receipts (test button only): briefly re-fetch unresolved receipts
    so the caller gets a real receipt status instead of 'missing'."""
    payload = [
        {
            "to": t,
            "title": title,
            "body": body,
            "data": {k: str(v) for k, v in (data or {}).items()},
            "sound": "default",
            "channelId": "live",
            "priority": "high",
        }
        for t in tokens
    ]
    try:
        resp = httpx.post(
            "https://exp.host/--/api/v2/push/send",
            json=payload,
            headers={"Accept": "application/json", "Content-Type": "application/json"},
            timeout=15,
        )
        if resp.status_code != 200:
            # Status only — never log response bodies (may echo tokens).
            logger.warning("Expo push send failed (%s)", resp.status_code)
            return 0, [], {"tickets": [], "receipts": [], "http_status": resp.status_code}
        tickets = resp.json().get("data") or []
    except Exception:
        logger.warning("Expo push send error", exc_info=True)
        return 0, [], {"tickets": [], "receipts": [], "http_status": 0}
    sent = 0
    dead: list[str] = []
    receipt_ids: list[str] = []
    ticket_diags: list[dict] = []
    receipt_diags: list[dict] = []
    ticket_by_id: dict[str, tuple[str, str]] = {}  # receipt_id -> (token, ticket status)
    for tok, ticket in zip(tokens, tickets):
        if not isinstance(ticket, dict):
            logger.warning("push ticket[%s]=malformed", _short(tok))
            ticket_diags.append({"device": _short(tok), "status": "malformed", "error": "", "ticket_id": ""})
            continue
        status = str(ticket.get("status") or "")
        tid = str(ticket.get("id") or "")
        if status == "ok":
            sent += 1
            ticket_diags.append({"device": _short(tok), "status": "ok", "error": "", "ticket_id": tid})
            if tid:
                receipt_ids.append(tid)
                ticket_by_id[tid] = (tok, status)
            logger.info("push ticket ok device=%s ticket=%s", _short(tok), tid[:18] or "-")
        else:
            err = str((ticket.get("details") or {}).get("error") or ticket.get("message") or "?")
            ticket_diags.append({"device": _short(tok), "status": status or "error", "error": err, "ticket_id": tid})
            logger.warning("push ticket error device=%s status=%s error=%s", _short(tok), status or "-", err)
            if err == "DeviceNotRegistered":
                dead.append(tok)
    if receipt_ids:
        receipts = _fetch_expo_receipts(receipt_ids)
        unresolved, receipt_dead, receipt_diags = _process_receipts(receipt_ids, ticket_by_id, receipts)
        for tok in receipt_dead:
            if tok not in dead:
                dead.append(tok)
        if unresolved and wait_receipts:
            # Test-button path: receipts lag a few seconds; one short
            # synchronous retry gives the seller a real receipt status.
            time.sleep(4)
            receipts2 = _fetch_expo_receipts(unresolved)
            unresolved2, receipt_dead2, summaries2 = _process_receipts(unresolved, ticket_by_id, receipts2)
            by_id = {s["ticket_id"]: s for s in receipt_diags}
            by_id.update({s["ticket_id"]: s for s in summaries2})
            receipt_diags = [by_id[r] for r in receipt_ids if r in by_id]
            for tok in receipt_dead2:
                if tok not in dead:
                    dead.append(tok)
            unresolved = unresolved2
        if unresolved:
            # Not ready yet (or a non-DeviceNotRegistered error): recheck
            # after a short delay instead of guessing the outcome.
            _schedule_receipt_recheck(unresolved, ticket_by_id)
    return sent, dead, {"tickets": ticket_diags, "receipts": receipt_diags}


def send_push_to_tokens(tokens, title, body, link="", data=None, wait_receipts=False) -> dict:
    """Send one notification to each device token.

    Expo tokens (ExponentPushToken...) go via Expo's push service (tickets +
    receipts logged, DeviceNotRegistered pruned by the caller via "dead").
    Other tokens go via FCM HTTP v1. Returns
    {"sent": n, "dead": [...], "configured": bool, "expo": diagnostics}.
    Never raises.
    """
    tokens = list(dict.fromkeys(t for t in tokens if t))
    if not tokens:
        return {"sent": 0, "dead": [], "configured": settings.firebase_push_configured, "expo": {"tickets": [], "receipts": []}}
    expo_tokens = [t for t in tokens if _is_expo_token(t)]
    fcm_tokens = [t for t in tokens if not _is_expo_token(t)]
    sent = 0
    dead: list[str] = []
    expo_diag: dict = {"tickets": [], "receipts": []}
    if expo_tokens:
        e_sent, e_dead, expo_diag = _send_expo(
            expo_tokens, title, body, data=data, wait_receipts=wait_receipts
        )
        sent += e_sent
        dead += e_dead
    tokens = fcm_tokens
    if not tokens:
        return {"sent": sent, "dead": dead, "configured": True, "expo": expo_diag}
    if not settings.firebase_push_configured:
        logger.info("push skipped (FCM service account not configured) for %d tokens", len(tokens))
        return {"sent": sent, "dead": dead, "configured": False, "expo": expo_diag}
    try:
        access = _access_token()
    except Exception:
        logger.warning("FCM access token exchange failed", exc_info=True)
        return {"sent": sent, "dead": dead, "configured": True, "expo": expo_diag}
    project = settings.FIREBASE_PROJECT_ID.strip()
    url = f"https://fcm.googleapis.com/v1/projects/{project}/messages:send"
    headers = {"Authorization": f"Bearer {access}", "Content-Type": "application/json"}
    for dev in tokens:
        msg = {
            "token": dev,
            "notification": {"title": title, "body": body},
            # HIGH priority + the app's "live" channel so Android wakes
            # the device and shows the alert even when the app is closed /
            # in doze (default-priority messages can be deferred for hours).
            "android": {
                "priority": "HIGH",
                "ttl": "3600s",
                "notification": {"channel_id": "live", "sound": "default"},
            },
            "data": {k: str(v) for k, v in (data or {}).items()},
            "webpush": {
                "notification": {"icon": "/pwa-512.png", "badge": "/pwa-192.png"},
            },
        }
        if link:
            msg["webpush"]["fcm_options"] = {"link": link}
        try:
            resp = httpx.post(url, json={"message": msg}, headers=headers, timeout=15)
            if resp.status_code == 200:
                sent += 1
                logger.info("push fcm ok device=%s channel=live", _short(dev))
            else:
                err = resp.text or ""
                if "UNREGISTERED" in err or ("INVALID_ARGUMENT" in err and "token" in err.lower()):
                    dead.append(dev)
                # Status + fingerprint only — never log bodies or tokens.
                logger.warning("push fcm failed device=%s status=%s", _short(dev), resp.status_code)
        except Exception:
            logger.warning("FCM send error", exc_info=True)
    return {"sent": sent, "dead": dead, "configured": True, "expo": expo_diag}


def dedupe_user_push_tokens(db, user_id: int, keep_token: str) -> int:
    """Keep only `keep_token` for this user; delete every other token row
    (stale installs). Returns how many were removed. Caller commits."""
    from sqlalchemy import delete, select

    from app.models import PushToken

    rows = db.scalars(select(PushToken).where(PushToken.user_id == user_id)).all()
    stale = [r.token for r in rows if r.token != keep_token]
    if stale:
        db.execute(delete(PushToken).where(PushToken.token.in_(stale)))
    return len(stale)


def notify_followers_live(stream_id: int) -> None:
    """Background task: push 'seller is LIVE' to every follower's devices."""
    from sqlalchemy import delete, select

    from app.models import Follow, PushToken, ShowReminder, Stream, User

    # Respect dependency overrides (tests override get_db / the session
    # factory, same pattern as the lifespan admin seeding in app/main.py).
    db = _open_db_session()
    try:
        stream = db.get(Stream, stream_id)
        if stream is None:
            return
        seller = db.get(User, stream.seller_id)
        seller_name = (seller.full_name or seller.username) if seller else "A seller you follow"
        follower_ids = db.scalars(
            select(Follow.follower_id).where(Follow.seller_id == stream.seller_id)
        ).all()
        # "Remind me" users for this specific show get the go-live alert too.
        reminder_ids = db.scalars(
            select(ShowReminder.user_id).where(ShowReminder.stream_id == stream.id)
        ).all()
        audience_ids = list(dict.fromkeys([*follower_ids, *reminder_ids]))
        for uid in audience_ids:
            add_notification(
                db,
                user_id=uid,
                type="seller_live",
                title=f"{seller_name} is LIVE 🔴",
                body=f"{stream.title} just started — tap to watch",
                data={"stream_id": stream.id, "seller_id": stream.seller_id},
            )
        db.commit()
        # Followers + this show's reminder users ONLY — never broadcast.
        tokens = list(dict.fromkeys(db.scalars(
            select(PushToken.token).where(PushToken.user_id.in_(audience_ids))
        ).all())) if audience_ids else []
        logger.info(
            "notify_followers_live stream=%s seller=%s followers=%d reminders=%d follower_devices=%d channel=live",
            stream.id, stream.seller_id, len(dict.fromkeys(follower_ids)), len(dict.fromkeys(reminder_ids)), len(tokens),
        )
        if not tokens:
            return
        link = f"{settings.FRONTEND_URL.rstrip('/')}/?app=1&room=be-stream-{stream.id}"
        # Log proof per device (short fingerprint only, never full tokens).
        for t in tokens:
            logger.info(
                "push attempt stream=%s seller=%s device=%s channel=live",
                stream.id, stream.seller_id, _short(t),
            )
        result = send_push_to_tokens(
            tokens,
            f"{seller_name} is LIVE 🔴",
            f"{stream.title} just started — tap to watch",
            link=link,
            data={
                "stream_id": stream.id,
                "seller_id": stream.seller_id,
                "room": f"be-stream-{stream.id}",
            },
        )
        logger.info(
            "notify_followers_live stream=%s sent=%s dead=%d configured=%s",
            stream.id, result["sent"], len(result["dead"]), result["configured"],
        )
        if result["dead"]:
            db.execute(delete(PushToken).where(PushToken.token.in_(result["dead"])))
            db.commit()
    except Exception:
        logger.warning("notify_followers_live failed", exc_info=True)
    finally:
        db.close()


def notify_giveaway_winner(user_id: int, product_title: str, stream_id: int, product_id: int, order_id: int | None = None) -> None:
    """Push 'you won the giveaway' to the winner's devices (best-effort).

    The in-app notification row is created by the draw itself inside its
    transaction; this only attempts device delivery and prunes dead
    tokens. Never raises and never logs full tokens.
    """
    from sqlalchemy import delete, select

    from app.models import PushToken

    db = _open_db_session()
    try:
        tokens = list(dict.fromkeys(db.scalars(
            select(PushToken.token).where(PushToken.user_id == user_id)
        ).all()))
        if not tokens:
            return
        result = send_push_to_tokens(
            tokens,
            "🎁 You won a giveaway!",
            f"You won {product_title} — it's free! Check your orders to confirm delivery.",
            data={
                "type": "giveaway_won",
                "stream_id": stream_id,
                "product_id": product_id,
                "order_id": order_id,
            },
        )
        logger.info(
            "notify_giveaway_winner user=%s product=%s sent=%s dead=%d configured=%s",
            user_id, product_id, result["sent"], len(result["dead"]), result["configured"],
        )
        if result["dead"]:
            db.execute(delete(PushToken).where(PushToken.token.in_(result["dead"])))
            db.commit()
    except Exception:
        logger.warning("notify_giveaway_winner failed", exc_info=True)
    finally:
        db.close()
