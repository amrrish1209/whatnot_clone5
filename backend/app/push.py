"""FCM push sender (HTTP v1) for 'seller you follow is LIVE' alerts.

Uses a Firebase service-account key: signs a JWT (RS256 via PyJWT),
exchanges it for an OAuth2 access token, then POSTs to
/v1/projects/{project}/messages:send once per device token. When the
service-account env vars are not set, sending is a no-op
(push_configured=False) so go-live never depends on push being set up.
"""

import logging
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


def _is_expo_token(token: str) -> bool:
    return token.startswith("ExponentPushToken") or token.startswith("ExpoPushToken")


def _send_expo(tokens, title, body, data=None) -> tuple[int, list[str]]:
    """Send via Expo's push service (no service-account key needed)."""
    payload = [
        {
            "to": t,
            "title": title,
            "body": body,
            "data": {k: str(v) for k, v in (data or {}).items()},
            "sound": "default",
            "channelId": "default",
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
            logger.warning("Expo push send failed (%s): %s", resp.status_code, (resp.text or "")[:300])
            return 0, []
        tickets = resp.json().get("data") or []
    except Exception:
        logger.warning("Expo push send error", exc_info=True)
        return 0, []
    sent = 0
    dead: list[str] = []
    for tok, ticket in zip(tokens, tickets):
        if isinstance(ticket, dict) and ticket.get("status") == "ok":
            sent += 1
        elif isinstance(ticket, dict) and (ticket.get("details") or {}).get("error") == "DeviceNotRegistered":
            dead.append(tok)
    return sent, dead


def send_push_to_tokens(tokens, title, body, link="", data=None) -> dict:
    """Send one notification to each device token.

    Web/Android tokens go via FCM HTTP v1; Expo Go/dev-build tokens
    (ExponentPushToken...) go via Expo's push service. Returns
    {"sent": n, "dead": [...], "configured": bool}. Never raises.
    """
    tokens = [t for t in tokens if t]
    if not tokens:
        return {"sent": 0, "dead": [], "configured": settings.firebase_push_configured}
    expo_tokens = [t for t in tokens if _is_expo_token(t)]
    fcm_tokens = [t for t in tokens if not _is_expo_token(t)]
    sent = 0
    dead: list[str] = []
    if expo_tokens:
        e_sent, e_dead = _send_expo(expo_tokens, title, body, data=data)
        sent += e_sent
        dead += e_dead
    tokens = fcm_tokens
    if not tokens:
        return {"sent": sent, "dead": dead, "configured": True}
    if not settings.firebase_push_configured:
        logger.info("push skipped (FCM service account not configured) for %d tokens", len(tokens))
        return {"sent": sent, "dead": dead, "configured": False}
    try:
        access = _access_token()
    except Exception:
        logger.warning("FCM access token exchange failed", exc_info=True)
        return {"sent": sent, "dead": dead, "configured": True}
    project = settings.FIREBASE_PROJECT_ID.strip()
    url = f"https://fcm.googleapis.com/v1/projects/{project}/messages:send"
    headers = {"Authorization": f"Bearer {access}", "Content-Type": "application/json"}
    for dev in tokens:
        msg = {
            "token": dev,
            "notification": {"title": title, "body": body},
            # HIGH priority + the app's "default" channel so Android wakes
            # the device and shows the alert even when the app is closed /
            # in doze (default-priority messages can be deferred for hours).
            "android": {
                "priority": "HIGH",
                "ttl": "3600s",
                "notification": {"channel_id": "default", "sound": "default"},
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
            else:
                err = resp.text or ""
                if "UNREGISTERED" in err or ("INVALID_ARGUMENT" in err and "token" in err.lower()):
                    dead.append(dev)
                logger.warning("FCM send failed (%s): %s", resp.status_code, err[:300])
        except Exception:
            logger.warning("FCM send error", exc_info=True)
    return {"sent": sent, "dead": dead, "configured": True}


def notify_followers_live(stream_id: int) -> None:
    """Background task: push 'seller is LIVE' to every follower's devices."""
    from sqlalchemy import delete, select

    from app.database import get_db, get_session_factory
    from app.models import Follow, PushToken, Stream, User

    # Respect dependency overrides (tests override get_db / the session
    # factory, same pattern as the lifespan admin seeding in app/main.py).
    from app.main import app as _fastapi_app

    db = None
    override_db = _fastapi_app.dependency_overrides.get(get_db)
    if override_db is not None:
        produced = override_db()
        db = next(produced) if hasattr(produced, "__next__") else produced
    if db is None:
        factory_fn = _fastapi_app.dependency_overrides.get(get_session_factory, get_session_factory)
        db = factory_fn()()
    try:
        stream = db.get(Stream, stream_id)
        if stream is None:
            return
        seller = db.get(User, stream.seller_id)
        seller_name = (seller.full_name or seller.username) if seller else "A seller you follow"
        follower_ids = db.scalars(
            select(Follow.follower_id).where(Follow.seller_id == stream.seller_id)
        ).all()
        for uid in dict.fromkeys(follower_ids):
            add_notification(
                db,
                user_id=uid,
                type="seller_live",
                title=f"{seller_name} is LIVE 🔴",
                body=f"{stream.title} just started — tap to watch",
                data={"stream_id": stream.id, "seller_id": stream.seller_id},
            )
        db.commit()
        tokens = db.scalars(
            select(PushToken.token)
            .join(Follow, Follow.follower_id == PushToken.user_id)
            .where(Follow.seller_id == stream.seller_id)
        ).all()
        logger.info(
            "notify_followers_live stream=%s seller=%s follower_devices=%d",
            stream.id, stream.seller_id, len(tokens),
        )
        if not tokens:
            return
        link = f"{settings.FRONTEND_URL.rstrip('/')}/?app=1&room=be-stream-{stream.id}"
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
