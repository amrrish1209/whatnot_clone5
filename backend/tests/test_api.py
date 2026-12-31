"""End-to-end API tests against a temporary SQLite database.

The same models/routes run on PostgreSQL in production (DATABASE_URL);
SQLite here only makes the suite runnable without a local PG password.
"""

import time
from datetime import datetime, timedelta, timezone

import jwt
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.config import settings
from app.database import Base, get_db
from app.main import app


@pytest.fixture(scope="module")
def client():
    # Tests store the Pollinations URL only; they must not hit the network.
    from app.config import settings

    settings.AI_IMAGE_PREFETCH = False
    # Real-card (Pokemon TCG) lookup is also networked: disable it for the
    # suite; dedicated tests monkeypatch it per-test.
    import app.imagegen as _imagegen

    _imagegen.pokemon_tcg_image_url = lambda term: None
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSession = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    def override_get_db():
        db = TestingSession()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()
    Base.metadata.drop_all(bind=engine)


def register(client, email, username, role, password="password123"):
    r = client.post(
        "/auth/register",
        json={
            "email": email,
            "username": username,
            "full_name": username.title(),
            "password": password,
            "role": role,
            "country": "United Kingdom",
        },
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["token_type"] == "bearer"
    assert body["user"]["role"] == role
    if role == "buyer":
        # Buyers need a valid delivery address before bidding.
        ra = client.put(
            "/auth/shipping-address",
            json={
                "line": "1 MG Road", "city": "Bengaluru", "state": "Karnataka",
                "postcode": "560001", "country": "India", "phone": "9876543210",
            },
            headers=auth(body["access_token"]),
        )
        assert ra.status_code == 200, ra.text
    return body["access_token"], body["user"]


def auth(token):
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(scope="module")
def accounts(client):
    seller_token, seller = register(client, "seller@example.com", "seller1", "seller")
    buyer_token, buyer = register(client, "buyer@example.com", "buyer1", "buyer")
    buyer2_token, buyer2 = register(client, "buyer2@example.com", "buyer2", "buyer")
    # Buyers must save a payment method before bidding.
    for tok in (buyer_token, buyer2_token):
        r = client.post("/payments/method", json={"payment_method_id": "pm_card_visa"}, headers=auth(tok))
        assert r.status_code == 201, r.text
    return {
        "seller": (seller_token, seller),
        "buyer": (buyer_token, buyer),
        "buyer2": (buyer2_token, buyer2),
    }


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_register_duplicate_email_conflict(client):
    register(client, "dupe@example.com", "dupeuser", "buyer")
    r = client.post(
        "/auth/register",
        json={
            "email": "dupe@example.com",
            "username": "someoneelse",
            "password": "password123",
            "role": "buyer",
        },
    )
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]


def test_check_email_reports_existing_account(client):
    register(client, "taken@example.com", "takenuser", "buyer")
    r = client.post("/auth/check-email", json={"email": "TAKEN@Example.com"})
    assert r.status_code == 200
    assert r.json() == {"exists": True}
    r = client.post("/auth/check-email", json={"email": "nobody@example.com"})
    assert r.status_code == 200
    assert r.json() == {"exists": False}


def test_register_short_password_rejected(client):
    r = client.post(
        "/auth/register",
        json={
            "email": "short@example.com",
            "username": "shorty",
            "password": "abc",
            "role": "buyer",
        },
    )
    assert r.status_code == 422


def test_login_wrong_password(client):
    r = client.post(
        "/auth/login", json={"email": "buyer@example.com", "password": "wrong-password"}
    )
    assert r.status_code == 401


def test_login_and_me(client, accounts):
    r = client.post(
        "/auth/login", json={"email": "buyer@example.com", "password": "password123"}
    )
    assert r.status_code == 200, r.text
    token = r.json()["access_token"]
    me = client.get("/auth/me", headers=auth(token))
    assert me.status_code == 200
    assert me.json()["email"] == "buyer@example.com"
    assert me.json()["role"] == "buyer"
    # No token / bad token rejected
    assert client.get("/auth/me").status_code == 401
    assert client.get("/auth/me", headers=auth("not-a-jwt")).status_code == 401


def _fake_google(monkeypatch, claims_by_credential):
    """Patch token verification: credential -> claims dict, or ValueError."""
    import app.routers.auth as auth_router

    def fake(credential):
        if credential not in claims_by_credential:
            raise ValueError("bad token")
        result = claims_by_credential[credential]
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(auth_router, "verify_google_credential", fake)


def test_google_login_creates_and_reuses_account(client, monkeypatch):
    _fake_google(monkeypatch, {
        "good-token": {
            "sub": "google-sub-1",
            "email": "Gina.Google@Example.com",
            "email_verified": True,
            "name": "Gina Google",
        }
    })
    r = client.post("/auth/google", json={"credential": "good-token", "role": "seller"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["user"]["email"] == "gina.google@example.com"
    assert body["user"]["role"] == "seller"
    assert body["user"]["username"] == "gina_google"
    assert body["user"]["full_name"] == "Gina Google"
    first_id = body["user"]["id"]
    # The returned JWT works like any other login token.
    me = client.get("/auth/me", headers=auth(body["access_token"]))
    assert me.status_code == 200 and me.json()["id"] == first_id

    # Returning Google user: same account, original role kept.
    r = client.post("/auth/google", json={"credential": "good-token", "role": "buyer"})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["id"] == first_id
    assert r.json()["user"]["role"] == "seller"


def test_social_signup_create_only_reports_existing_account(client, monkeypatch):
    _fake_google(monkeypatch, {
        "g-new": {
            "sub": "google-sub-signup",
            "email": "signup.google@example.com",
            "email_verified": True,
            "name": "Signup Google",
        },
        "g-new-again": {
            "sub": "google-sub-signup",
            "email": "signup.google@example.com",
            "email_verified": True,
            "name": "Signup Google",
        },
        "g-same-email-other-sub": {
            "sub": "google-sub-other",
            "email": "signup.google@example.com",
            "email_verified": True,
            "name": "Other Google",
        },
    })
    # First sign-up creates the account.
    r = client.post("/auth/google", json={"credential": "g-new", "create_only": True})
    assert r.status_code == 200, r.text
    # Signing up again with the same Google account reports it already exists.
    r = client.post("/auth/google", json={"credential": "g-new-again", "create_only": True})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]
    # Same email via another Google subject is also an existing account.
    r = client.post("/auth/google", json={"credential": "g-same-email-other-sub", "create_only": True})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]
    # Normal log in (no create_only) still works.
    r = client.post("/auth/google", json={"credential": "g-new-again", "role": "buyer"})
    assert r.status_code == 200, r.text


def test_google_login_links_existing_email_account(client, monkeypatch):
    _, existing = register(client, "linked@example.com", "linkeduser", "buyer")
    _fake_google(monkeypatch, {
        "link-token": {
            "sub": "google-sub-linked",
            "email": "Linked@Example.com",
            "email_verified": "true",
            "name": "Linked Person",
        }
    })
    r = client.post("/auth/google", json={"credential": "link-token", "role": "seller"})
    assert r.status_code == 200, r.text
    # Same pre-existing account (id + buyer role), now linked to Google.
    assert r.json()["user"]["id"] == existing["id"]
    assert r.json()["user"]["role"] == "buyer"


def test_google_login_username_collision_gets_suffix(client, monkeypatch):
    register(client, "first@example.com", "g_user", "buyer")
    _fake_google(monkeypatch, {
        "collide-token": {
            "sub": "google-sub-collide",
            "email": "guser@example.com",
            "email_verified": True,
            "name": "G User",
        }
    })
    r = client.post("/auth/google", json={"credential": "collide-token"})
    assert r.status_code == 200, r.text
    # Username derives from the display name ("g_user"), so the collision
    # with the pre-registered "g_user" gets the numeric suffix.
    assert r.json()["user"]["username"] == "g_user_1"


def test_google_login_rejects_bad_and_unverified(client, monkeypatch):
    _fake_google(monkeypatch, {
        "unverified-token": {
            "sub": "google-sub-unverified",
            "email": "unverified@example.com",
            "email_verified": False,
            "name": "Un Verified",
            "_raise": True,
        }
    })
    # Unknown/bad credential -> 401
    r = client.post("/auth/google", json={"credential": "not-a-real-token"})
    assert r.status_code == 401
    # Verification failure (e.g. unverified email) -> 401, no account
    import app.routers.auth as auth_router

    def raising(_credential):
        raise ValueError("Google email is not verified")

    monkeypatch.setattr(auth_router, "verify_google_credential", raising)
    r = client.post("/auth/google", json={"credential": "unverified-token"})
    assert r.status_code == 401


def _install_fake_admin(admin_id=999999):
    """Temporarily override require_admin with an in-memory admin user.

    The suite's DB is private to the client fixture, so instead of flipping
    is_admin on a stored row we substitute the dependency; the real
    non-admin gating is covered separately without the override.
    """
    from app.models import Role, User
    from app.routers.admin import require_admin

    fake = User(
        id=admin_id,
        email="boss@example.com",
        username="bossadmin",
        full_name="Boss Admin",
        hashed_password="unused",
        role=Role.SELLER,
        is_admin=True,
    )
    app.dependency_overrides[require_admin] = lambda: fake
    return fake


def _remove_fake_admin():
    from app.routers.admin import require_admin

    app.dependency_overrides.pop(require_admin, None)


def _fake_firebase(monkeypatch, claims_by_token):
    import app.routers.auth as auth_router
    from app.firebase_auth import FirebaseNotConfiguredError

    def fake(id_token):
        if id_token == "__not_configured__":
            raise FirebaseNotConfiguredError("no project")
        if id_token not in claims_by_token:
            raise ValueError("bad token")
        return claims_by_token[id_token]

    monkeypatch.setattr(auth_router, "verify_firebase_id_token", fake)


def test_firebase_login_creates_reuses_and_links(client, monkeypatch):
    _fake_firebase(monkeypatch, {
        "fb-token-1": {"sub": "fb-uid-1", "email": "Fred@Example.com", "name": "Fred Firebase"},
        "fb-token-2": {"sub": "fb-uid-2", "email": "linkedfb@example.com"},
    })
    r = client.post("/auth/firebase", json={"id_token": "fb-token-1", "role": "seller"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["user"]["email"] == "fred@example.com"
    assert body["user"]["role"] == "seller"
    assert body["user"]["username"] == "fred_firebase"
    assert body["user"]["full_name"] == "Fred Firebase"
    first_id = body["user"]["id"]
    # Returned JWT works like any other login.
    me = client.get("/auth/me", headers=auth(body["access_token"]))
    assert me.status_code == 200 and me.json()["id"] == first_id

    # Returning Firebase user: same account, original role kept.
    r = client.post("/auth/firebase", json={"id_token": "fb-token-1", "role": "buyer"})
    assert r.status_code == 200 and r.json()["user"]["id"] == first_id
    assert r.json()["user"]["role"] == "seller"

    # Existing password account with same email gets linked, role kept.
    _, existing = register(client, "linkedfb@example.com", "linkedfbuser", "buyer")
    r = client.post("/auth/firebase", json={"id_token": "fb-token-2", "role": "seller"})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["id"] == existing["id"]
    assert r.json()["user"]["role"] == "buyer"


def test_firebase_signup_create_only_reports_existing_account(client, monkeypatch):
    _fake_firebase(monkeypatch, {
        "fb-signup": {"sub": "fb-uid-signup", "email": "signup.fb@example.com", "name": "Signup Fb"},
        "fb-same-email": {"sub": "fb-uid-other", "email": "signup.fb@example.com"},
        "fb-existing-password": {"sub": "fb-uid-pw", "email": "pw.fb@example.com"},
    })
    register(client, "pw.fb@example.com", "pwfbuser", "buyer")

    # First sign-up creates the account.
    r = client.post("/auth/firebase", json={"id_token": "fb-signup", "create_only": True})
    assert r.status_code == 200, r.text
    # Signing up again reports the account already exists.
    r = client.post("/auth/firebase", json={"id_token": "fb-signup", "create_only": True})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]
    # Existing password account with the same email also reports it exists.
    r = client.post("/auth/firebase", json={"id_token": "fb-existing-password", "create_only": True})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]
    # Same email via another Firebase uid also reports it exists.
    r = client.post("/auth/firebase", json={"id_token": "fb-same-email", "create_only": True})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]
    # Normal log in still works.
    r = client.post("/auth/firebase", json={"id_token": "fb-signup"})
    assert r.status_code == 200, r.text


def test_firebase_login_rejects_bad_unconfigured_and_suspended(client, monkeypatch):
    _fake_firebase(monkeypatch, {
        "fb-good": {"sub": "fb-uid-good", "email": "goodfb@example.com", "name": "Good Fb"},
    })
    # Bad token -> 401
    assert client.post("/auth/firebase", json={"id_token": "nope"}).status_code == 401
    # Server not configured -> 503
    assert client.post("/auth/firebase", json={"id_token": "__not_configured__"}).status_code == 503

    # Suspended account -> 403 even with a valid Firebase token.
    r = client.post("/auth/firebase", json={"id_token": "fb-good"})
    assert r.status_code == 200, r.text
    uid = r.json()["user"]["id"]
    _install_fake_admin()
    try:
        assert client.post(f"/admin/users/{uid}/suspend", json={"suspended": True}).status_code == 200
    finally:
        _remove_fake_admin()
    assert client.post("/auth/firebase", json={"id_token": "fb-good"}).status_code == 403


def test_direct_messages_thread_isolation_and_validation(client):
    atok, alice = register(client, "alice.dm@example.com", "alicedm", "buyer")
    btok, bob = register(client, "bob.dm@example.com", "bobdm", "seller")
    ctok, carol = register(client, "carol.dm@example.com", "caroldm", "buyer")

    # Unauthenticated cannot send or read.
    assert client.post("/messages", json={"recipient_id": bob["id"], "body": "hi"}).status_code == 401
    assert client.get(f"/messages/thread/{bob['id']}").status_code == 401

    # Send alice -> bob (twice) and bob -> alice (once, after).
    r = client.post("/messages", json={"recipient_id": bob["id"], "body": " Is this available? "}, headers=auth(atok))
    assert r.status_code == 201, r.text
    assert r.json()["body"] == "Is this available?"
    assert r.json()["sender_username"] == "alicedm"
    assert client.post("/messages", json={"recipient_id": bob["id"], "body": "photo: /media/abc.jpg"}, headers=auth(atok)).status_code == 201
    assert client.post("/messages", json={"recipient_id": alice["id"], "body": "Yes — £10 starts!"}, headers=auth(btok)).status_code == 201

    # Both participants see the same ordered thread.
    for tok, other in ((atok, bob), (btok, alice)):
        r = client.get(f"/messages/thread/{other['id']}", headers=auth(tok))
        assert r.status_code == 200, r.text
        bodies = [m["body"] for m in r.json()]
        assert bodies == ["Is this available?", "photo: /media/abc.jpg", "Yes — £10 starts!"], bodies

    # A third user sees an empty thread with either party.
    r = client.get(f"/messages/thread/{alice['id']}", headers=auth(ctok))
    assert r.status_code == 200 and r.json() == []

    # Inbox summaries: both participants see the conversation (latest last),
    # the third user sees none.
    for tok, other in ((atok, bob), (btok, alice)):
        r = client.get("/messages/conversations", headers=auth(tok))
        assert r.status_code == 200, r.text
        convs = r.json()
        mine = [c for c in convs if c["user_id"] == other["id"]]
        assert len(mine) == 1 and mine[0]["last_body"] == "Yes — £10 starts!"
        assert mine[0]["username"] == other["username"]
    r = client.get("/messages/conversations", headers=auth(ctok))
    assert r.status_code == 200 and r.json() == []

    # Unread counts + roles on the inbox summaries (alice sent 2, bob sent 1).
    r = client.get("/messages/conversations", headers=auth(btok))
    bob_conv = [c for c in r.json() if c["user_id"] == alice["id"]][0]
    assert bob_conv["unread_count"] == 2 and bob_conv["role"] == "buyer"
    r = client.get("/messages/conversations", headers=auth(atok))
    alice_conv = [c for c in r.json() if c["user_id"] == bob["id"]][0]
    assert alice_conv["unread_count"] == 1 and alice_conv["role"] == "seller"

    # Opening a thread marks its incoming messages read.
    r = client.post(f"/messages/read/{alice['id']}", headers=auth(btok))
    assert r.status_code == 200 and r.json()["updated"] == 2
    r = client.get("/messages/conversations", headers=auth(btok))
    assert [c for c in r.json() if c["user_id"] == alice["id"]][0]["unread_count"] == 0
    assert client.post("/messages/read/99999999", headers=auth(btok)).status_code == 404

    # Compose user search finds people by username; empty query finds none.
    r = client.get("/messages/search-users?q=alice", headers=auth(btok))
    assert r.status_code == 200 and any(u["id"] == alice["id"] for u in r.json())
    assert client.get("/messages/search-users", headers=auth(btok)).json() == []
    assert client.get("/messages/search-users?q=alice").status_code == 401

    # Validation: whitespace-only 400, self-message 400, unknown recipient 404.
    assert client.post("/messages", json={"recipient_id": bob["id"], "body": "   "}, headers=auth(atok)).status_code == 400
    assert client.post("/messages", json={"recipient_id": alice["id"], "body": "note to self"}, headers=auth(atok)).status_code == 400
    assert client.post("/messages", json={"recipient_id": 99999999, "body": "hi"}, headers=auth(atok)).status_code == 404


def test_follows_and_go_live_push(client, monkeypatch):
    import app.push as pushmod

    btok, buyer = register(client, "buyer.push@example.com", "buyerpush", "buyer")
    stok, seller = register(client, "seller.push@example.com", "sellerpush", "seller")
    otok, other = register(client, "other.push@example.com", "otherpush", "buyer")

    # Unauthenticated cannot follow or register a device.
    assert client.post(f"/follows/{seller['id']}").status_code == 401
    assert client.post("/push/tokens", json={"token": "dev-x"}).status_code == 401

    # Self-follow 400, unknown seller 404, following a buyer 400.
    assert client.post(f"/follows/{seller['id']}", headers=auth(stok)).status_code == 400
    assert client.post("/follows/99999999", headers=auth(btok)).status_code == 404
    assert client.post(f"/follows/{other['id']}", headers=auth(btok)).status_code == 400

    # Follow is idempotent and listed.
    assert client.post(f"/follows/{seller['id']}", headers=auth(btok)).status_code == 201
    assert client.post(f"/follows/{seller['id']}", headers=auth(btok)).status_code == 201
    r = client.get("/follows", headers=auth(btok))
    assert r.status_code == 200 and [f["seller_id"] for f in r.json()] == [seller["id"]]

    # Device tokens: buyer registers one, the non-follower registers another.
    assert client.post("/push/tokens", json={"token": "dev-buyer-1"}, headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "dev-other-1"}, headers=auth(otok)).status_code == 201
    r = client.get("/push/status", headers=auth(btok))
    assert r.status_code == 200 and r.json()["registered_devices"] == 1

    # Go live pushes only to the follower's device (sender captured).
    calls = []

    def fake_send(tokens, title, body, link="", data=None):
        calls.append({"tokens": list(tokens), "title": title, "body": body, "link": link, "data": data})
        return {"sent": len(tokens), "dead": [], "configured": True}

    monkeypatch.setattr(pushmod, "send_push_to_tokens", fake_send)
    r = client.post("/streams", json={"title": "Push Test Live", "category": "Watches"}, headers=auth(stok))
    assert r.status_code == 201, r.text
    stream_id = r.json()["id"]
    r = client.patch(f"/streams/{stream_id}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200, r.text
    assert len(calls) == 1, calls
    assert calls[0]["tokens"] == ["dev-buyer-1"]
    assert "sellerpush" in calls[0]["title"] or seller["full_name"] in calls[0]["title"]
    assert f"room=be-stream-{stream_id}" in calls[0]["link"]

    # Re-patching live->live does not re-notify.
    r = client.patch(f"/streams/{stream_id}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200
    assert len(calls) == 1

    # Unfollow + token removal stop future alerts/status.
    assert client.delete(f"/follows/{seller['id']}", headers=auth(btok)).status_code == 200
    assert client.get("/follows", headers=auth(btok)).json() == []
    assert client.request("DELETE", "/push/tokens", json={"token": "dev-buyer-1"}, headers=auth(btok)).status_code == 200
    assert client.get("/push/status", headers=auth(btok)).json()["registered_devices"] == 0


def test_media_image_upload(client):
    stok, _seller = register(client, "seller.media@example.com", "sellermedia", "seller")
    png_1x1 = bytes.fromhex(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
        "0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082"
    )
    # Unauthenticated cannot upload.
    r = client.post("/media/image", files={"file": ("x.png", png_1x1, "image/png")})
    assert r.status_code == 401
    # PNG uploads and returns a /media/<file> URL.
    r = client.post("/media/image", files={"file": ("x.png", png_1x1, "image/png")}, headers=auth(stok))
    assert r.status_code == 201, r.text
    assert r.json()["url"].startswith("/media/") and r.json()["url"].endswith(".png")
    # HEIC (iPhone photos) is accepted too.
    r = client.post("/media/image", files={"file": ("x.heic", png_1x1, "image/heic")}, headers=auth(stok))
    assert r.status_code == 201, r.text
    assert r.json()["url"].endswith(".heic")


def test_expo_push_tokens_routed_via_expo_service(monkeypatch):
    import app.push as pushmod

    calls = []

    class Resp:
        status_code = 200
        text = "{}"

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    def fake_post(url, json=None, headers=None, timeout=None, data=None):
        calls.append({"url": url, "json": json})
        return Resp({"data": [{"status": "ok"}, {"status": "error", "details": {"error": "DeviceNotRegistered"}}]})

    monkeypatch.setattr(pushmod.httpx, "post", fake_post)
    # FCM unconfigured must not block Expo delivery.
    monkeypatch.setattr(pushmod.settings, "FIREBASE_SERVICE_ACCOUNT_EMAIL", "")
    monkeypatch.setattr(pushmod.settings, "FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY", "")
    result = pushmod.send_push_to_tokens(
        ["ExponentPushToken[abc]", "ExpoPushToken[def]"], "T", "B", data={"stream_id": 7}
    )
    assert calls and calls[0]["url"].endswith("/push/send")
    assert [m["to"] for m in calls[0]["json"]] == ["ExponentPushToken[abc]", "ExpoPushToken[def]"]
    assert result["sent"] == 1 and result["dead"] == ["ExpoPushToken[def]"] and result["configured"] is True
    assert result["expo"]["tickets"][1]["error"] == "DeviceNotRegistered"


def test_expo_receipt_device_not_registered_is_pruned(monkeypatch):
    import app.push as pushmod

    calls = []

    class Resp:
        status_code = 200
        text = "{}"

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    def fake_post(url, json=None, headers=None, timeout=None, data=None):
        calls.append({"url": url, "json": json})
        if url.endswith("/push/getReceipts"):
            return Resp({"data": {"receipt-1": {"status": "error", "details": {"error": "DeviceNotRegistered"}}}})
        return Resp({"data": [{"status": "ok", "id": "receipt-1"}]})

    monkeypatch.setattr(pushmod.httpx, "post", fake_post)
    monkeypatch.setattr(pushmod, "_schedule_receipt_recheck", lambda ids, by_id: None)
    result = pushmod.send_push_to_tokens(
        ["ExponentPushToken[abc]"], "T", "B", data={"stream_id": 7}
    )
    assert result["sent"] == 1
    assert result["dead"] == ["ExponentPushToken[abc]"]
    assert calls[0]["url"].endswith("/push/send")
    # Payload channel + priority must match the app's "live" channel.
    assert calls[0]["json"][0]["channelId"] == "live"
    assert calls[0]["json"][0]["priority"] == "high"
    assert calls[1]["url"].endswith("/push/getReceipts")
    assert calls[1]["json"] == {"ids": ["receipt-1"]}


def test_expo_ticket_error_surfaced_in_diagnostics(monkeypatch):
    import app.push as pushmod

    class Resp:
        status_code = 200
        text = "{}"

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    def fake_post(url, json=None, headers=None, timeout=None, data=None):
        return Resp({"data": [{"status": "error", "id": "t-err-1", "details": {"error": "InvalidCredentials"}}]})

    monkeypatch.setattr(pushmod.httpx, "post", fake_post)
    result = pushmod.send_push_to_tokens(["ExponentPushToken[abc]"], "T", "B", data={"type": "test"})
    assert result["sent"] == 0 and result["dead"] == []
    ticket = result["expo"]["tickets"][0]
    assert ticket["status"] == "error" and ticket["error"] == "InvalidCredentials"
    assert ticket["ticket_id"] == "t-err-1"


def test_push_token_register_dedupes_to_latest_only(client):
    btok, _buyer = register(client, "dedupe.buyer@example.com", "dedupebuyer", "buyer")
    assert client.post("/push/tokens", json={"token": "install-1"}, headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "install-2"}, headers=auth(btok)).status_code == 201
    assert client.get("/push/status", headers=auth(btok)).json()["registered_devices"] == 1
    # Re-registering an older install makes IT the current device again.
    assert client.post("/push/tokens", json={"token": "install-1"}, headers=auth(btok)).status_code == 201
    assert client.get("/push/status", headers=auth(btok)).json()["registered_devices"] == 1
    # Logout-style unregister removes the current device entirely.
    assert client.request("DELETE", "/push/tokens", json={"token": "install-1"}, headers=auth(btok)).status_code == 200
    assert client.get("/push/status", headers=auth(btok)).json()["registered_devices"] == 0


def test_push_test_endpoint_sends_to_current_user_only(client, monkeypatch):
    import app.push as pushmod

    btok, _buyer = register(client, "testpush.buyer@example.com", "testpushbuyer", "buyer")
    otok, _other = register(client, "testpush.other@example.com", "testpushother", "buyer")
    assert client.post("/push/tokens", json={"token": "ExponentPushToken[mine]"}, headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "ExponentPushToken[theirs]"}, headers=auth(otok)).status_code == 201

    calls = []

    def fake_send(tokens, title, body, link="", data=None, wait_receipts=False):
        calls.append({"tokens": list(tokens), "title": title, "body": body, "data": data, "wait_receipts": wait_receipts})
        return {
            "sent": len(tokens), "dead": [], "configured": True,
            "expo": {
                "tickets": [{"device": "Exponent…(len=22)", "status": "ok", "error": "", "ticket_id": "t-1"}],
                "receipts": [{"ticket_id": "t-1", "status": "ok", "error": ""}],
            },
        }

    monkeypatch.setattr(pushmod, "send_push_to_tokens", fake_send)

    # Unauthenticated cannot trigger a test push.
    assert client.post("/push/test").status_code == 401

    r = client.post("/push/test", headers=auth(btok))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["sent"] == 1 and body["devices"] == 1 and body["configured"] is True
    assert body["ticket_id"] == "t-1" and body["ticket_status"] == "ok" and body["ticket_error"] is None
    assert body["receipt_status"] == "ok" and body["receipt_error"] is None
    assert calls == [
        {
            "tokens": ["ExponentPushToken[mine]"],
            "title": "ShopOn test notification 🔴",
            "body": "Push is working — alerts for sellers you follow going live will arrive like this.",
            "data": {"type": "test"},
            "wait_receipts": True,
        }
    ]

    # An account with no registered device gets a friendly zero summary.
    ntok, _nodev = register(client, "testpush.nodev@example.com", "testpushnodev", "buyer")
    r = client.post("/push/test", headers=auth(ntok))
    assert r.status_code == 200
    assert r.json()["sent"] == 0 and r.json()["devices"] == 0
    assert len(calls) == 1


def test_fcm_payload_high_priority_default_channel(monkeypatch):
    import app.push as pushmod

    calls = []

    class Resp:
        status_code = 200
        text = "{}"

    def fake_post(url, json=None, headers=None, timeout=None, data=None):
        calls.append({"url": url, "json": json})
        return Resp()

    monkeypatch.setattr(pushmod.httpx, "post", fake_post)
    monkeypatch.setattr(pushmod, "_access_token", lambda: "test-access")
    monkeypatch.setattr(pushmod.settings, "FIREBASE_SERVICE_ACCOUNT_EMAIL", "svc@example.iam.gserviceaccount.com")
    monkeypatch.setattr(pushmod.settings, "FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY", "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----")
    monkeypatch.setattr(pushmod.settings, "FIREBASE_PROJECT_ID", "whatnot-clone5")
    result = pushmod.send_push_to_tokens(
        ["fcm-token-1"], "Seller is LIVE", "Show started", data={"stream_id": 3}
    )
    assert result["sent"] == 1
    msg = calls[0]["json"]["message"]
    # Closed/killed app must still wake and display: HIGH priority + channel.
    assert msg["android"]["priority"] == "HIGH"
    assert msg["android"]["notification"]["channel_id"] == "live"
    assert msg["notification"]["title"] == "Seller is LIVE"
    assert msg["data"]["stream_id"] == "3"


def test_admin_push_diagnostics(client):
    btok, buyer = register(client, "diag.buyer@example.com", "diagbuyer", "buyer")
    stok, seller = register(client, "diag.seller@example.com", "diagseller", "seller")
    assert client.post(f"/follows/{seller['id']}", headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "diag-device-token-1"}, headers=auth(btok)).status_code == 201

    # Non-admin cannot read diagnostics.
    assert client.get(f"/admin/push-diagnostics?user_id={buyer['id']}", headers=auth(btok)).status_code == 403

    _install_fake_admin()
    try:
        r = client.get(f"/admin/push-diagnostics?user_id={buyer['id']}")
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["user"]["username"] == "diagbuyer"
        assert [f["seller_id"] for f in body["following"]] == [seller["id"]]
        assert len(body["push_devices"]) == 1 and body["push_devices"][0]["token_prefix"] == "diag-device-"
        assert body["follower_count"] == 0
        r = client.get(f"/admin/push-diagnostics?user_id={seller['id']}")
        assert r.json()["follower_count"] == 1
        assert client.get("/admin/push-diagnostics?user_id=99999999").status_code == 404
    finally:
        _remove_fake_admin()


def test_admin_endpoints_reject_non_admin(client, accounts):
    buyer_token, _ = accounts["buyer"]
    seller_token, seller = accounts["seller"]
    assert client.get("/admin/stats", headers=auth(buyer_token)).status_code == 403
    assert client.get("/admin/users", headers=auth(seller_token)).status_code == 403
    r = client.post(f"/admin/users/{seller['id']}/suspend", json={"suspended": True}, headers=auth(buyer_token))
    assert r.status_code == 403
    r = client.post(f"/admin/users/{seller['id']}/kyc", json={"status_value": "verified"}, headers=auth(buyer_token))
    assert r.status_code == 403


def test_admin_stats_users_suspend_and_kyc(client):
    _install_fake_admin()
    try:
        # Fresh accounts for deterministic assertions.
        _, victim = register(client, "victim@example.com", "victim1", "buyer")
        _, kseller = register(client, "kseller@example.com", "kseller1", "seller")

        # --- stats include the fields the Admin UI cards render ---
        r = client.get("/admin/stats")
        assert r.status_code == 200, r.text
        stats = r.json()
        for field in ("users", "buyers", "sellers", "admins", "sellers_live",
                      "buyers_today", "pending_kyc", "streams", "streams_live",
                      "products", "orders", "gross_sales"):
            assert field in stats, field
        assert stats["buyers_today"] >= 1  # victim + suite buyers signed up today
        assert stats["pending_kyc"] >= 1  # kseller (and suite sellers) start pending

        # --- user summaries carry kyc_status / has_card ---
        r = client.get("/admin/users?role=seller&status=all")
        assert r.status_code == 200
        rows = {u["id"]: u for u in r.json()}
        assert kseller["id"] in rows
        assert rows[kseller["id"]]["kyc_status"] == "pending"
        assert rows[kseller["id"]]["has_card"] is False

        # Pending filter (sellers): only KYC-pending sellers.
        r = client.get("/admin/users?role=seller&status=pending")
        assert all(u["kyc_status"] == "pending" for u in r.json())
        assert kseller["id"] in {u["id"] for u in r.json()}

        # --- Approve KYC ---
        r = client.post(f"/admin/users/{kseller['id']}/kyc", json={"status_value": "verified"})
        assert r.status_code == 200, r.text
        assert r.json()["kyc_status"] == "verified"
        # KYC on a buyer is rejected; bogus status rejected; unknown user 404.
        assert client.post(f"/admin/users/{victim['id']}/kyc", json={"status_value": "verified"}).status_code == 400
        assert client.post(f"/admin/users/{kseller['id']}/kyc", json={"status_value": "maybe"}).status_code == 400
        assert client.post("/admin/users/99999999/kyc", json={"status_value": "verified"}).status_code == 404

        # Detail endpoint shows the updated KYC status too.
        r = client.get(f"/admin/users/{kseller['id']}")
        assert r.status_code == 200 and r.json()["kyc_status"] == "verified"

        # --- Suspend blocks login; Activate restores it ---
        r = client.post(f"/admin/users/{victim['id']}/suspend", json={"suspended": True})
        assert r.status_code == 200, r.text
        assert r.json()["is_active"] is False
        login = client.post("/auth/login", json={"email": "victim@example.com", "password": "password123"})
        assert login.status_code == 403

        # Status filters reflect the suspension.
        r = client.get("/admin/users?role=buyer&status=suspended")
        assert victim["id"] in {u["id"] for u in r.json()}
        r = client.get("/admin/users?role=buyer&status=active")
        assert victim["id"] not in {u["id"] for u in r.json()}

        r = client.post(f"/admin/users/{victim['id']}/suspend", json={"suspended": False})
        assert r.status_code == 200 and r.json()["is_active"] is True
        login = client.post("/auth/login", json={"email": "victim@example.com", "password": "password123"})
        assert login.status_code == 200

        # Unknown user 404.
        assert client.post("/admin/users/99999999/suspend", json={"suspended": True}).status_code == 404
    finally:
        _remove_fake_admin()


def test_admin_cannot_suspend_own_account(client):
    _, victim = register(client, "selfvictim@example.com", "selfvictim", "buyer")
    _install_fake_admin(admin_id=victim["id"])
    try:
        r = client.post(f"/admin/users/{victim['id']}/suspend", json={"suspended": True})
        assert r.status_code == 400
    finally:
        _remove_fake_admin()


def test_admin_user_detail_extras(client):
    # Seller registers with a phone number and hosts a categorized stream.
    r = client.post("/auth/register", json={
        "email": "detailuser@example.com",
        "username": "detailuser",
        "full_name": "Detail User",
        "password": "password123",
        "role": "seller",
        "country": "United Kingdom",
        "phone": "+44 7000 000001",
    })
    assert r.status_code == 201, r.text
    seller_token = r.json()["access_token"]
    seller = r.json()["user"]
    assert seller["phone"] == "+44 7000 000001"

    # Phone is editable in Account Controls (PATCH /auth/me).
    r = client.patch("/auth/me", json={"phone": "+44 7000 000002"}, headers=auth(seller_token))
    assert r.status_code == 200 and r.json()["phone"] == "+44 7000 000002"

    r = client.post(
        "/streams",
        json={"title": "Detail Sneaker Drop", "category": "Sneakers"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    stream = r.json()

    _install_fake_admin()
    try:
        r = client.get(f"/admin/users/{seller['id']}")
        assert r.status_code == 200, r.text
        detail = r.json()
        assert detail["phone"] == "+44 7000 000002"
        assert detail["primary_category"] == "Sneakers"
        assert float(detail["pending_payout"]) == 0
        assert detail["payout_account"] == ""
        assert len(detail["recent_streams"]) == 1
        rs = detail["recent_streams"][0]
        assert rs["id"] == stream["id"]
        assert rs["title"] == "Detail Sneaker Drop"
        assert float(rs["gross_sales"]) == 0
        assert rs["date"] is not None

        # Buyer with no purchases: empty category/streams, phone ''.
        _, buyer = register(client, "detailbuyer@example.com", "detailbuyer", "buyer")
        r = client.get(f"/admin/users/{buyer['id']}")
        assert r.status_code == 200
        assert r.json()["phone"] == ""
        assert r.json()["primary_category"] == ""
        assert r.json()["recent_streams"] == []
    finally:
        _remove_fake_admin()


def test_buyer_cannot_create_stream(client, accounts):
    buyer_token, _ = accounts["buyer"]
    r = client.post(
        "/streams", json={"title": "Nope", "category": "Comics"}, headers=auth(buyer_token)
    )
    assert r.status_code == 403


def test_end_show_settles_running_auction(client, accounts):
    seller_token, _ = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]
    s = client.post("/streams", json={"title": "End Settling Show", "category": "Sneakers"}, headers=auth(seller_token))
    assert s.status_code == 201, s.text
    stream = s.json()
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"}, headers=auth(seller_token))
    assert r.status_code == 200 and r.json()["status"] == "live" and r.json()["last_seen_at"]
    p = client.post(
        f"/streams/{stream['id']}/products",
        json={"title": "End Test Lot", "description": "", "category": "Sneakers", "starting_price": "100"},
        headers=auth(seller_token),
    )
    assert p.status_code == 201, p.text
    product = p.json()
    r = client.patch(f"/products/{product['id']}/status", json={"status": "live"}, headers=auth(seller_token))
    assert r.status_code == 200, r.text
    r = client.post(f"/products/{product['id']}/bids", json={"amount": "120"}, headers=auth(buyer_token))
    assert r.status_code == 201, r.text

    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "ended"}, headers=auth(seller_token))
    assert r.status_code == 200, r.text
    ended = r.json()
    assert ended["status"] == "ended"
    assert ended["ended_at"] is not None
    assert ended["viewer_count"] == 0

    prod = client.get(f"/products/{product['id']}").json()
    assert prod["status"] == "sold"
    orders = client.get("/orders", headers=auth(buyer_token)).json()
    assert any(o["product_id"] == product["id"] and float(o["amount"]) == 120 for o in orders)
    live_ids = [x["id"] for x in client.get("/streams", params={"status": "live"}).json()]
    assert stream["id"] not in live_ids


def test_stream_heartbeat_and_stale_expiry(client, accounts, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from app.routers import streams as streams_router

    seller_token, _ = accounts["seller"]
    s = client.post("/streams", json={"title": "Heartbeat Show", "category": "Music"}, headers=auth(seller_token))
    stream = s.json()
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"}, headers=auth(seller_token))
    assert r.status_code == 200 and r.json()["last_seen_at"]
    r = client.post(f"/streams/{stream['id']}/heartbeat", headers=auth(seller_token))
    assert r.status_code == 200, r.text
    assert r.json()["last_seen_at"] is not None
    # Buyer cannot heartbeat someone else's stream.
    buyer_token, _ = accounts["buyer"]
    assert client.post(f"/streams/{stream['id']}/heartbeat", headers=auth(buyer_token)).status_code == 403

    # Seller vanishes: 10 minutes pass with no heartbeat -> next reads expire it.
    monkeypatch.setattr(
        streams_router, "utcnow", lambda: datetime.now(timezone.utc) + timedelta(minutes=10)
    )
    # Expired on read; buyer default list now excludes it (ended), history includes it.
    assert stream["id"] not in {x["id"] for x in client.get("/streams").json()}
    listed = {x["id"]: x for x in client.get("/streams?include_ended=true").json()}
    assert listed[stream["id"]]["status"] == "ended"
    assert listed[stream["id"]]["ended_at"] is not None


def test_going_live_ends_sellers_other_live_shows(client, accounts):
    seller_token, _ = accounts["seller"]
    a = client.post("/streams", json={"title": "First Live Show", "category": "Comics"}, headers=auth(seller_token)).json()
    b = client.post("/streams", json={"title": "Second Live Show", "category": "Comics"}, headers=auth(seller_token)).json()
    assert client.patch(f"/streams/{a['id']}/status", json={"status": "live"}, headers=auth(seller_token)).status_code == 200
    assert client.patch(f"/streams/{b['id']}/status", json={"status": "live"}, headers=auth(seller_token)).status_code == 200
    test_ids = {a["id"], b["id"]}
    live_ids = {x["id"] for x in client.get("/streams", params={"status": "live"}).json()} & test_ids
    assert live_ids == {b["id"]}
    assert client.get(f"/streams/{a['id']}").json()["status"] == "ended"


def test_stream_cover_url_round_trip(client, accounts):
    seller_token, _ = accounts["seller"]
    r = client.post(
        "/streams",
        json={"title": "Covered Show", "category": "Sneakers", "cover_url": "/media/cover-1.jpg"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    stream = r.json()
    assert stream["cover_url"] == "/media/cover-1.jpg"
    got = client.get(f"/streams/{stream['id']}").json()
    assert got["cover_url"] == "/media/cover-1.jpg"
    # Omitted cover defaults to empty (the app falls back to a category cover).
    r2 = client.post("/streams", json={"title": "No Cover"}, headers=auth(seller_token))
    assert r2.status_code == 201 and r2.json()["cover_url"] == ""


@pytest.fixture(scope="module")
def live_product(client, accounts):
    seller_token, seller = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]

    r = client.post(
        "/streams",
        json={"title": "Sneaker Drops Live", "category": "Sneakers"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    stream = r.json()
    assert stream["seller_id"] == seller["id"]
    assert stream["status"] == "scheduled"

    r = client.patch(
        f"/streams/{stream['id']}/status",
        json={"status": "live"},
        headers=auth(seller_token),
    )
    assert r.status_code == 200 and r.json()["status"] == "live"
    assert r.json()["started_at"] is not None

    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Retro High UK 9",
            "description": "Deadstock, original box",
            "category": "Sneakers",
            "condition": "Deadstock",
            "starting_price": "100.00",
            "buy_now_price": "300.00",
        },
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    product = r.json()
    assert product["status"] == "queued"
    assert float(product["current_price"]) == 100.0

    # Bids are rejected while queued
    r = client.post(f"/products/{product['id']}/bids", json={"amount": "110"}, headers=auth(buyer_token))
    assert r.status_code == 409

    r = client.patch(
        f"/products/{product['id']}/status",
        json={"status": "live"},
        headers=auth(seller_token),
    )
    assert r.status_code == 200 and r.json()["status"] == "live"
    return {"stream": stream, "product": product}


def test_bidding_rules(client, accounts, live_product):
    seller_token, _ = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]
    buyer2_token, _ = accounts["buyer2"]
    pid = live_product["product"]["id"]

    # Seller cannot bid on own product
    r = client.post(f"/products/{pid}/bids", json={"amount": "150"}, headers=auth(seller_token))
    assert r.status_code == 403

    # Bid must exceed current price (100)
    r = client.post(f"/products/{pid}/bids", json={"amount": "100"}, headers=auth(buyer_token))
    assert r.status_code == 400

    r = client.post(f"/products/{pid}/bids", json={"amount": "120"}, headers=auth(buyer_token))
    assert r.status_code == 201, r.text
    bid = r.json()
    assert bid["user_id"] == buyer["id"]
    assert bid["product_id"] == pid
    assert float(bid["amount"]) == 120.0
    assert bid["created_at"]

    # Second buyer must beat 120
    r = client.post(f"/products/{pid}/bids", json={"amount": "115"}, headers=auth(buyer2_token))
    assert r.status_code == 400
    r = client.post(f"/products/{pid}/bids", json={"amount": "150"}, headers=auth(buyer2_token))
    assert r.status_code == 201

    history = client.get(f"/products/{pid}/bids")
    assert history.status_code == 200
    amounts = [float(b["amount"]) for b in history.json()]
    assert amounts == [150.0, 120.0]  # highest first

    product = client.get(f"/products/{pid}").json()
    assert float(product["current_price"]) == 150.0


def test_close_auction_creates_order_autocharge_and_ship(client, accounts, live_product):
    seller_token, seller = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]
    buyer2_token, buyer2 = accounts["buyer2"]
    pid = live_product["product"]["id"]

    # Buyer cannot close someone else's auction
    r = client.post(f"/products/{pid}/close", headers=auth(buyer_token))
    assert r.status_code == 403

    r = client.post(f"/products/{pid}/close", headers=auth(seller_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["product"]["status"] == "sold"
    order = body["order"]
    assert order is not None
    assert order["buyer_id"] == buyer2["id"]  # highest bidder at 150
    assert order["seller_id"] == seller["id"]
    assert float(order["amount"]) == 150.0
    # Winner is charged automatically against their saved card at settlement.
    assert order["status"] == "paid"
    assert order["payment_status"] == "succeeded"
    assert order["payment_intent_id"] and order["payment_intent_id"].startswith("pi_test_")
    assert order["paid_at"] is not None

    # No double-close / no order overwriting
    r = client.post(f"/products/{pid}/close", headers=auth(seller_token))
    assert r.status_code == 409

    # Already paid: manual pay / retry are conflicts now
    r = client.patch(
        f"/orders/{order['id']}/status", json={"status": "paid"}, headers=auth(buyer2_token)
    )
    assert r.status_code == 409
    r = client.post(f"/orders/{order['id']}/retry-payment", headers=auth(buyer2_token))
    assert r.status_code == 409

    # Seller ships the auto-paid order

    r = client.patch(
        f"/orders/{order['id']}/status", json={"status": "shipped"}, headers=auth(seller_token)
    )
    assert r.status_code == 200 and r.json()["status"] == "shipped"

    # Orders list is scoped to the requesting user
    mine = client.get("/orders", headers=auth(buyer2_token)).json()
    assert [o["id"] for o in mine] == [order["id"]]
    other = client.get("/orders", headers=auth(buyer_token)).json()
    assert all(o["id"] != order["id"] for o in other)


def test_buy_now_closes_immediately(client, accounts, live_product):
    seller_token, _ = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]
    stream_id = live_product["stream"]["id"]

    r = client.post(
        f"/streams/{stream_id}/products",
        json={"title": "Instant Grail", "starting_price": "10", "buy_now_price": "50"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    pid = r.json()["id"]
    r = client.patch(
        f"/products/{pid}/status", json={"status": "live"}, headers=auth(seller_token)
    )
    assert r.status_code == 200

    r = client.post(f"/products/{pid}/bids", json={"amount": "50"}, headers=auth(buyer_token))
    assert r.status_code == 201, r.text

    product = client.get(f"/products/{pid}").json()
    assert product["status"] == "sold"
    orders = client.get("/orders", headers=auth(buyer_token)).json()
    instant = [o for o in orders if o["product_id"] == pid]
    assert len(instant) == 1
    assert float(instant[0]["amount"]) == 50.0


def test_list_streams_filter(client, accounts, live_product):
    r = client.get("/streams?status=live")
    assert r.status_code == 200
    assert any(s["id"] == live_product["stream"]["id"] for s in r.json())
    r = client.get("/streams?category=NoSuchCategory")
    assert r.json() == []


def test_streams_buyer_default_excludes_ended_and_limit_etag(client, accounts):
    stok, _ = accounts["seller"]
    ended = _seq_stream(client, stok, sequential=False)
    r = client.patch(f"/streams/{ended['id']}/status", json={"status": "ended"}, headers=auth(stok))
    assert r.status_code == 200, r.text

    # Default (buyer) list: ended excluded server-side.
    r = client.get("/streams?limit=500")
    assert r.status_code == 200
    assert all(s["status"] != "ended" for s in r.json())
    assert not any(s["id"] == ended["id"] for s in r.json())

    # Explicit status / include_ended still works (seller history).
    r = client.get("/streams?status=ended&limit=500")
    assert any(s["id"] == ended["id"] for s in r.json())
    r = client.get("/streams?include_ended=true&limit=500")
    assert any(s["id"] == ended["id"] for s in r.json())

    # Limit respected.
    r = client.get("/streams?status=live,scheduled&limit=2")
    assert r.status_code == 200 and len(r.json()) <= 2

    # ETag: second conditional request is a 304 with no body.
    r1 = client.get("/streams?status=live,scheduled&limit=5")
    assert r1.status_code == 200 and r1.headers.get("etag")
    r2 = client.get(
        "/streams?status=live,scheduled&limit=5",
        headers={"If-None-Match": r1.headers["etag"]},
    )
    assert r2.status_code == 304


def test_update_profile_and_change_password(client):
    tok, user = register(client, "settings-user@test.com", "settingsuser", "buyer")
    # Unauthenticated update is rejected.
    assert client.patch("/auth/me", json={"full_name": "Nope"}).status_code == 401
    # Update name + country, reflected by /me.
    r = client.patch(
        "/auth/me",
        json={"full_name": "Settings Person", "country": "Canada"},
        headers=auth(tok),
    )
    assert r.status_code == 200, r.text
    assert r.json()["full_name"] == "Settings Person"
    assert r.json()["country"] == "Canada"
    assert r.json()["email"] == "settings-user@test.com"  # email unchanged
    me = client.get("/auth/me", headers=auth(tok)).json()
    assert me["full_name"] == "Settings Person" and me["country"] == "Canada"

    # Wrong current password -> 401; short new password -> 422.
    r = client.post(
        "/auth/change-password",
        json={"current_password": "not-it", "new_password": "newpassword123"},
        headers=auth(tok),
    )
    assert r.status_code == 401, r.text
    r = client.post(
        "/auth/change-password",
        json={"current_password": "password123", "new_password": "short"},
        headers=auth(tok),
    )
    assert r.status_code == 422, r.text

    # Correct change: old password stops working, new one logs in.
    r = client.post(
        "/auth/change-password",
        json={"current_password": "password123", "new_password": "newpassword123"},
        headers=auth(tok),
    )
    assert r.status_code == 200, r.text
    old_login = client.post(
        "/auth/login", json={"email": "settings-user@test.com", "password": "password123"}
    )
    assert old_login.status_code == 401
    new_login = client.post(
        "/auth/login", json={"email": "settings-user@test.com", "password": "newpassword123"}
    )
    assert new_login.status_code == 200


def test_product_video_url_and_upload(client, accounts):
    seller_token, _ = accounts["seller"]
    buyer_token, _ = accounts["buyer"]
    stream = client.post(
        "/streams",
        json={"title": "Video Lot Show", "category": "Collectibles"},
        headers=auth(seller_token),
    ).json()

    # Product created with a video link round-trips through the API.
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Video demo lot",
            "starting_price": "10.00",
            "video_url": "https://example.com/product.mp4",
        },
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    product = r.json()
    assert product["video_url"] == "https://example.com/product.mp4"
    # No image supplied -> automatic AI image backfills async (create is instant).
    fetched = _wait_for_product_image(client, product["id"])
    assert fetched["image_url"].startswith("https://image.pollinations.ai/prompt/")
    assert "Video+demo+lot" in fetched["image_url"]
    assert len(fetched["image_url"]) <= 500

    # Owner can attach/replace media afterwards; buyers cannot.
    r = client.patch(
        f"/products/{product['id']}/media",
        json={"video_url": "/media/abc123.mp4"},
        headers=auth(buyer_token),
    )
    assert r.status_code == 403
    r = client.patch(
        f"/products/{product['id']}/media",
        json={"video_url": "/media/abc123.mp4", "image_url": "https://example.com/p.jpg"},
        headers=auth(seller_token),
    )
    assert r.status_code == 200, r.text
    assert r.json()["video_url"] == "/media/abc123.mp4"
    assert r.json()["image_url"] == "https://example.com/p.jpg"

    # Sellers can upload a video file; it is served back from /media/.
    r = client.post(
        "/media/video",
        files={"file": ("clip.mp4", b"fake-video-bytes", "video/mp4")},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    url = r.json()["url"]
    assert url.startswith("/media/") and url.endswith(".mp4")
    served = client.get(url)
    assert served.status_code == 200
    assert served.content == b"fake-video-bytes"

    # Buyers cannot upload (seller role required).
    r = client.post(
        "/media/video",
        files={"file": ("clip.mp4", b"x", "video/mp4")},
        headers=auth(buyer_token),
    )
    assert r.status_code == 403


def _make_stream(client, seller_token, title="AI Image Show", status=None):
    r = client.post(
        "/streams",
        json={"title": title, "category": "Collectibles"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    stream = r.json()
    if status:
        r = client.patch(
            f"/streams/{stream['id']}/status",
            json={"status": status},
            headers=auth(seller_token),
        )
        assert r.status_code == 200, r.text
        stream = r.json()
    return stream


def _wait_for_product_image(client, product_id, timeout=15.0):
    """Product-create backfills images async: poll until filled (or timeout)."""
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        last = client.get(f"/products/{product_id}").json()
        if (last.get("image_url") or "").strip():
            return last
        time.sleep(0.1)
    return last


def test_product_without_image_gets_ai_image(client, accounts):
    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Pikachu Trading Card",
            "category": "Trading Cards",
            "description": "Holographic rare card, near mint",
            "condition": "Excellent",
            "starting_price": "25.00",
        },
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    # Create returns immediately (placeholder); the backfill thread fills it.
    product = _wait_for_product_image(client, r.json()["id"])
    url = product["image_url"]
    assert url.startswith("https://image.pollinations.ai/prompt/")
    assert "Pikachu+Trading+Card" in url
    assert "nologo=true" in url
    # Stable prompt-based seed: same typed words -> same cached image.
    from app.imagegen import build_product_image_prompt, seed_for_prompt

    expected_seed = seed_for_prompt(
        build_product_image_prompt(
            "Pikachu Trading Card", "Trading Cards", "Holographic rare card, near mint", "Excellent"
        )
    )
    assert f"seed={expected_seed}" in url
    assert len(url) <= 500


def test_product_with_image_keeps_seller_image(client, accounts):
    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Seller Photo Lot",
            "image_url": "https://example.com/seller-photo.jpg",
            "starting_price": "10.00",
        },
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    assert r.json()["image_url"] == "https://example.com/seller-photo.jpg"


def test_product_blank_image_url_gets_ai_image(client, accounts):
    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    for blank in ("", "   "):
        r = client.post(
            f"/streams/{stream['id']}/products",
            json={"title": "Blank Image Lot", "image_url": blank, "starting_price": "10.00"},
            headers=auth(seller_token),
        )
        assert r.status_code == 201, r.text
        fetched = _wait_for_product_image(client, r.json()["id"])
        assert fetched["image_url"].startswith("https://image.pollinations.ai/prompt/")


def test_ai_image_prompt_and_url_helpers():
    from app.imagegen import build_product_image_prompt, pollinations_image_url, product_image_url

    prompt = build_product_image_prompt(
        "Retro High Chicago UK 9", "Sneakers", "Classic 2015 reissue", "Excellent"
    )
    assert "Retro High Chicago UK 9" in prompt
    assert "Sneakers product photo" in prompt
    assert "Excellent condition" in prompt

    url = product_image_url("A", "B", "C", "D", seed=7, base_url="https://image.pollinations.ai/prompt")
    assert url.startswith("https://image.pollinations.ai/prompt/")
    assert "seed=7" in url

    # Very long titles still fit the 500-char image_url column.
    long_url = pollinations_image_url(
        "word " * 200, seed=1, base_url="https://image.pollinations.ai/prompt"
    )
    assert len(long_url) <= 500


def _fake_jpeg(width: int, height: int) -> bytes:
    """Minimal JPEG header (SOF0) + padding — enough for the dimension parser."""
    return (
        b"\xff\xd8\xff\xc0\x00\x11\x08"
        + height.to_bytes(2, "big")
        + width.to_bytes(2, "big")
        + b"\x00" * 2048
    )


def test_image_dimensions_and_placeholder_detection():
    from app.imagegen import image_dimensions, is_placeholder_image

    assert image_dimensions(_fake_jpeg(768, 768)) == (768, 768)
    assert image_dimensions(_fake_jpeg(1024, 576)) == (1024, 576)
    assert is_placeholder_image(_fake_jpeg(1024, 576))
    assert not is_placeholder_image(_fake_jpeg(768, 768))
    assert image_dimensions(b"not an image") is None
    assert not is_placeholder_image(b"not an image")


def test_fetch_generated_image_retries_past_busy_placeholder():
    from app.imagegen import fetch_generated_image

    calls = []

    def transport(url, timeout):
        calls.append(url)
        if len(calls) < 3:
            return 200, "image/jpeg", _fake_jpeg(1024, 576)  # busy placeholder
        return 200, "image/jpeg", _fake_jpeg(768, 768)

    data = fetch_generated_image(
        "https://image.pollinations.ai/prompt/x", attempts=3, timeout=1, delay=0, transport=transport
    )
    assert data == _fake_jpeg(768, 768)
    assert len(calls) == 3


def test_fetch_generated_image_gives_up_when_always_busy():
    from app.imagegen import fetch_generated_image

    def transport(url, timeout):
        return 200, "image/jpeg", _fake_jpeg(1024, 576)

    assert (
        fetch_generated_image("https://x/y", attempts=2, timeout=1, delay=0, transport=transport)
        is None
    )


def test_product_without_image_self_hosts_generated_image(client, accounts, monkeypatch):
    from app.config import settings
    from app.routers.media import UPLOAD_DIR

    fake = _fake_jpeg(768, 768)
    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr("app.routers.auction.fetch_generated_image", lambda *a, **k: fake)

    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    saved = None
    try:
        r = client.post(
            f"/streams/{stream['id']}/products",
            json={"title": "Self Hosted Lot", "starting_price": "10.00"},
            headers=auth(seller_token),
        )
        assert r.status_code == 201, r.text
        product = _wait_for_product_image(client, r.json()["id"], timeout=30)
        assert product["image_url"] == f"/media/ai/product-{product['id']}.jpg"
        saved = UPLOAD_DIR / "ai" / f"product-{product['id']}.jpg"
        assert saved.read_bytes() == fake
    finally:
        if saved is not None:
            saved.unlink(missing_ok=True)


def test_product_image_busy_fallback_to_blank(client, accounts, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr("app.routers.auction.fetch_generated_image", lambda *a, **k: None)

    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={"title": "Busy Lot", "starting_price": "10.00"},
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    # No busy placeholder is ever stored/shown: blank -> emoji tile in the UI.
    assert r.json()["image_url"] == ""


def test_stable_seed_same_typed_words_same_url():
    from app.imagegen import build_product_image_prompt, product_image_url, seed_for_prompt

    args = ("Red sports car", "Cars", "Fast luxury sports car", "Excellent")
    a = product_image_url(*args, seed=None, base_url="https://image.pollinations.ai/prompt")
    b = product_image_url(*args, seed=None, base_url="https://image.pollinations.ai/prompt")
    assert a == b
    assert f"seed={seed_for_prompt(build_product_image_prompt(*args))}" in a
    # Category prompt hints are included for the new shop categories.
    assert "automotive vehicle car" in build_product_image_prompt(*args)
    assert "footwear shoes sneakers" in build_product_image_prompt("Running shoes", "Shoes", "", "New")
    assert "fashion dress clothing" in build_product_image_prompt("Summer dress", "Dress", "", "New")


def test_find_sample_image_matches_typed_words():
    from app.imagegen import find_sample_image

    hit = find_sample_image("Red sports car", "Cars", "Fast luxury sports car")
    assert hit is not None and hit.name == "cars-sports-car.jpg" and hit.is_file()
    # Same words in the wrong category do not match.
    assert find_sample_image("Red sports car", "Shoes", "Fast luxury sports car") is None
    # Unknown words fall through to normal generation.
    assert find_sample_image("Mystery item", "Cars", "nothing known") is None


def test_product_with_sample_words_uses_stored_image_instantly(client, accounts, monkeypatch):
    from app.config import settings
    from app.imagegen import SAMPLE_DIR
    from app.routers.media import UPLOAD_DIR

    def boom(*a, **k):
        raise AssertionError("fresh generation must not be called for a stored sample")

    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr("app.routers.auction.fetch_generated_image", boom)

    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    saved = None
    try:
        r = client.post(
            f"/streams/{stream['id']}/products",
            json={
                "title": "Red sports car",
                "category": "Cars",
                "description": "Fast luxury sports car",
                "condition": "Excellent",
                "starting_price": "9000",
            },
            headers=auth(seller_token),
        )
        assert r.status_code == 201, r.text
        product = _wait_for_product_image(client, r.json()["id"])
        assert product["image_url"] == f"/media/ai/product-{product['id']}.jpg"
        saved = UPLOAD_DIR / "ai" / f"product-{product['id']}.jpg"
        assert saved.read_bytes() == (SAMPLE_DIR / "cars-sports-car.jpg").read_bytes()
    finally:
        if saved is not None:
            saved.unlink(missing_ok=True)


def test_find_real_card_image_uses_pokemon_tcg(monkeypatch):
    from app.imagegen import find_real_card_image

    seen = []

    def fake(term):
        seen.append(term)
        return f"https://images.pokemontcg.io/test/{term.lower()}_hires.png"

    monkeypatch.setattr("app.imagegen.pokemon_tcg_image_url", fake)
    # Generic Pokemon listing -> iconic Pikachu scan.
    assert find_real_card_image("Pokemon", "Trading Cards", "Classic card") == (
        "https://images.pokemontcg.io/test/pikachu_hires.png"
    )
    # Specific names win over the generic default (incl. common misspelling).
    assert "charizard" in find_real_card_image("Charizard Pokemon card", "Trading Cards", "")
    assert "pikachu" in find_real_card_image("pokeman card", "Trading Cards", "")
    # Non-Pokemon products do not trigger a lookup (AI fallback handles them).
    before = list(seen)
    assert find_real_card_image("Nike running shoes", "Shoes", "Lightweight shoes") is None
    assert seen == before


def test_create_pokemon_product_uses_real_card_image(client, accounts, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr(
        "app.routers.auction.find_real_card_image",
        lambda *a, **k: "https://images.pokemontcg.io/base1/4_hires.png",
    )

    def boom(*a, **k):
        raise AssertionError("AI generation must not run when a real card image exists")

    monkeypatch.setattr("app.routers.auction.fetch_generated_image", boom)
    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Pokemon",
            "category": "Trading Cards",
            "description": "Classic Pokemon card",
            "starting_price": "25.00",
        },
        headers=auth(seller_token),
    )
    assert r.status_code == 201, r.text
    fetched = _wait_for_product_image(client, r.json()["id"])
    assert fetched["image_url"] == "https://images.pokemontcg.io/base1/4_hires.png"


def test_backfill_stream_images_fills_blank_products(client, accounts, monkeypatch):
    from app.config import settings
    from app.routers.media import UPLOAD_DIR

    seller_token, _ = accounts["seller"]
    buyer_token, _ = accounts["buyer"]
    stream = _make_stream(client, seller_token)

    # Create two blank-image products (images disabled at creation time).
    monkeypatch.setattr(settings, "AI_PRODUCT_IMAGES", False)
    ids = {}
    for key, body in {
        "pokemon": {"title": "Pokemon", "category": "Trading Cards",
                    "description": "Classic Pokemon card", "starting_price": "25.00"},
        "shoes": {"title": "Nike Air shoes", "category": "Shoes",
                  "description": "Colorful Nike Air shoes", "starting_price": "60.00"},
    }.items():
        r = client.post(f"/streams/{stream['id']}/products", json=body, headers=auth(seller_token))
        assert r.status_code == 201, r.text
        assert r.json()["image_url"] == ""
        ids[key] = r.json()["id"]

    # Backfill: Pokemon -> real card scan; shoes -> AI/self-hosted image.
    monkeypatch.setattr(settings, "AI_PRODUCT_IMAGES", True)
    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr(
        "app.routers.auction.find_real_card_image",
        lambda title, *a, **k: (
            "https://images.pokemontcg.io/base1/58_hires.png" if "pokemon" in title.lower() else None
        ),
    )
    monkeypatch.setattr(
        "app.routers.auction.fetch_generated_image", lambda *a, **k: _fake_jpeg(768, 768)
    )

    saved = UPLOAD_DIR / "ai" / f"product-{ids['shoes']}.jpg"
    try:
        # Buyers cannot backfill someone else's room.
        r = client.post(f"/streams/{stream['id']}/backfill-images", headers=auth(buyer_token))
        assert r.status_code == 403, r.text

        r = client.post(f"/streams/{stream['id']}/backfill-images", headers=auth(seller_token))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["count"] == 2
        assert set(body["updated"]) == {ids["pokemon"], ids["shoes"]}

        products = {p["id"]: p for p in client.get(f"/streams/{stream['id']}/products").json()}
        assert products[ids["pokemon"]]["image_url"] == (
            "https://images.pokemontcg.io/base1/58_hires.png"
        )
        assert products[ids["shoes"]]["image_url"] == f"/media/ai/product-{ids['shoes']}.jpg"
        assert saved.is_file()
    finally:
        saved.unlink(missing_ok=True)


def test_backfill_repairs_missing_self_hosted_files(client, accounts, monkeypatch):
    """Redeploys wipe ephemeral uploads: backfill must recreate lost
    /media/ai copies (sample copy, or regenerated AI image)."""
    from app.config import settings
    from app.imagegen import SAMPLE_DIR
    from app.routers.media import UPLOAD_DIR

    seller_token, _ = accounts["seller"]
    stream = _make_stream(client, seller_token)

    # Products pointing at self-hosted files that do not exist (lost copies).
    ids = {}
    for key, body in {
        "sample": {"title": "Red sports car", "category": "Cars",
                   "description": "Fast luxury sports car",
                   "image_url": "/media/ai/product-999999.jpg", "starting_price": "9000"},
        "ai": {"title": "Nike Air shoes", "category": "Shoes",
               "description": "Colorful Nike Air shoes",
               "image_url": "/media/ai/product-999998.jpg", "starting_price": "60"},
    }.items():
        r = client.post(f"/streams/{stream['id']}/products", json=body, headers=auth(seller_token))
        assert r.status_code == 201, r.text
        ids[key] = r.json()["id"]

    fake_ai = _fake_jpeg(768, 768)
    monkeypatch.setattr(settings, "AI_IMAGE_PREFETCH", True)
    monkeypatch.setattr("app.routers.auction.fetch_generated_image", lambda *a, **k: fake_ai)

    saved = [
        UPLOAD_DIR / "ai" / f"product-{ids['sample']}.jpg",
        UPLOAD_DIR / "ai" / f"product-{ids['ai']}.jpg",
    ]
    try:
        r = client.post(f"/streams/{stream['id']}/backfill-images", headers=auth(seller_token))
        assert r.status_code == 200, r.text
        assert {ids["sample"], ids["ai"]} <= set(r.json()["updated"])

        products = {p["id"]: p for p in client.get(f"/streams/{stream['id']}/products").json()}
        assert products[ids["sample"]]["image_url"] == f"/media/ai/product-{ids['sample']}.jpg"
        assert saved[0].read_bytes() == (SAMPLE_DIR / "cars-sports-car.jpg").read_bytes()
        assert products[ids["ai"]]["image_url"] == f"/media/ai/product-{ids['ai']}.jpg"
        assert saved[1].read_bytes() == fake_ai
    finally:
        for path in saved:
            path.unlink(missing_ok=True)
# ---------------------------------------------------------------- LiveKit

LK_SECRET = "test-livekit-secret-at-least-32-bytes"


def _configure_livekit(monkeypatch, configured=True):
    monkeypatch.setattr(settings, "LIVEKIT_API_KEY", "APItestkey123" if configured else "")
    monkeypatch.setattr(settings, "LIVEKIT_API_SECRET", LK_SECRET if configured else "")
    monkeypatch.setattr(settings, "LIVEKIT_URL", "wss://test-project.livekit.cloud" if configured else "")
    monkeypatch.setattr(settings, "LIVEKIT_WS_URL", "")


def _decode_lk(token):
    return jwt.decode(
        token, LK_SECRET, algorithms=["HS256"], options={"verify_aud": False}
    )


def test_livekit_token_unconfigured_returns_503(client, accounts, monkeypatch):
    _configure_livekit(monkeypatch, configured=False)
    seller_token, _ = accounts["seller"]
    buyer_token, _ = accounts["buyer"]
    stream = _make_stream(client, seller_token, status="live")

    for tok in (seller_token, buyer_token):
        r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(tok))
        assert r.status_code == 503, r.text
        assert "LiveKit" in r.json()["detail"]

    # Login is still required.
    r = client.post(f"/streams/{stream['id']}/livekit-token")
    assert r.status_code == 401


def test_livekit_publisher_and_viewer_token_grants(client, accounts, monkeypatch):
    _configure_livekit(monkeypatch, configured=True)
    seller_token, seller = accounts["seller"]
    buyer_token, buyer = accounts["buyer"]
    stream = _make_stream(client, seller_token)  # scheduled for now

    # Owner seller may preview/publish before the show goes live.
    r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(seller_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["participant_role"] == "publisher"
    assert body["can_publish"] is True
    assert body["can_subscribe"] is True
    assert body["ws_url"] == "wss://test-project.livekit.cloud"
    assert body["room_name"] == f"stream-{stream['id']}"
    assert body["identity"] == f"seller-{seller['id']}"
    grants = _decode_lk(body["token"])["video"]
    assert grants["roomJoin"] is True
    assert grants["room"] == f"stream-{stream['id']}"
    assert grants["canPublish"] is True
    assert grants["canSubscribe"] is True

    # Buyers cannot join until the stream is live.
    r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(buyer_token))
    assert r.status_code == 409

    r = client.patch(
        f"/streams/{stream['id']}/status",
        json={"status": "live"},
        headers=auth(seller_token),
    )
    assert r.status_code == 200, r.text

    # Buyer: subscribe-only viewer token.
    r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(buyer_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["participant_role"] == "viewer"
    assert body["can_publish"] is False
    assert body["identity"] == f"buyer-{buyer['id']}"
    grants = _decode_lk(body["token"])["video"]
    assert grants["canPublish"] is False
    assert grants["canSubscribe"] is True
    assert grants["canPublishData"] is False

    # A seller who does not own the stream is only a viewer.
    other_token, _ = register(client, "other-seller@test.com", "otherseller", "seller")
    r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(other_token))
    assert r.status_code == 200, r.text
    assert r.json()["participant_role"] == "viewer"
    assert r.json()["can_publish"] is False

    # Ended streams hand out no tokens.
    r = client.patch(
        f"/streams/{stream['id']}/status",
        json={"status": "ended"},
        headers=auth(seller_token),
    )
    assert r.status_code == 200, r.text
    r = client.post(f"/streams/{stream['id']}/livekit-token", headers=auth(seller_token))
    assert r.status_code == 409


def test_livekit_token_unknown_stream_404(client, accounts, monkeypatch):
    _configure_livekit(monkeypatch, configured=True)
    seller_token, _ = accounts["seller"]
    r = client.post("/streams/999999/livekit-token", headers=auth(seller_token))
    assert r.status_code == 404


def test_shipping_address_required_to_bid(client, accounts):
    seller_token, _seller = accounts["seller"]
    # Fresh buyer WITHOUT a saved address (raw register bypasses the
    # helper's auto-address) but WITH a payment method.
    r = client.post("/auth/register", json={
        "email": "noaddr-buyer@test.com", "username": "noaddrbuyer",
        "full_name": "No Addr", "password": "password123",
        "role": "buyer", "country": "India",
    })
    assert r.status_code == 201, r.text
    tok = r.json()["access_token"]
    pm = client.post("/payments/method", json={"payment_method_id": "pm_card_visa"}, headers=auth(tok))
    assert pm.status_code == 201, pm.text

    s = client.post("/streams", json={"title": "Addr Room", "category": "Sneakers"}, headers=auth(seller_token))
    assert s.status_code == 201, s.text
    p = client.post(
        f"/streams/{s.json()['id']}/products",
        json={"title": "Addr Lot", "description": "x", "category": "Sneakers",
              "condition": "New", "starting_price": "10"},
        headers=auth(seller_token),
    )
    assert p.status_code == 201, p.text
    pid = p.json()["id"]
    live = client.patch(f"/products/{pid}/status", json={"status": "live"}, headers=auth(seller_token))
    assert live.status_code == 200, live.text

    blocked = client.post(f"/products/{pid}/bids", json={"amount": "12"}, headers=auth(tok))
    assert blocked.status_code == 400, blocked.text
    assert "delivery address" in blocked.text

    bad = client.put("/auth/shipping-address", json={
        "line": "1 MG Road", "city": "Bengaluru", "state": "Karnataka",
        "postcode": "123", "country": "India",
    }, headers=auth(tok))
    assert bad.status_code == 400, bad.text

    ok = client.put("/auth/shipping-address", json={
        "line": "1 MG Road", "city": "Bengaluru", "state": "Karnataka",
        "postcode": "560001", "country": "India", "phone": "9876543210",
    }, headers=auth(tok))
    assert ok.status_code == 200, ok.text
    assert ok.json()["address"]["postcode"] == "560001"

    got = client.get("/auth/shipping-address", headers=auth(tok))
    assert got.status_code == 200, got.text
    assert got.json()["address"]["city"] == "Bengaluru"

    bid = client.post(f"/products/{pid}/bids", json={"amount": "12"}, headers=auth(tok))
    assert bid.status_code == 201, bid.text

    closed = client.post(f"/products/{pid}/close", headers=auth(seller_token))
    assert closed.status_code == 200, closed.text
    orders = client.get("/orders", headers=auth(tok)).json()
    mine = [o for o in orders if o["product_id"] == pid]
    assert len(mine) == 1
    assert mine[0]["shipping_address"]["postcode"] == "560001"
    assert mine[0]["shipping_address"]["city"] == "Bengaluru"


def test_notifications_inbox_and_referrals(client, accounts):
    seller_token, seller = accounts["seller"]
    buyer_token, _buyer = accounts["buyer"]

    fol = client.post(f"/follows/{seller['id']}", headers=auth(buyer_token))
    assert fol.status_code in (201, 409), fol.text

    s = client.post("/streams", json={"title": "Notif Room", "category": "Sneakers"}, headers=auth(seller_token))
    assert s.status_code == 201, s.text
    sid = s.json()["id"]
    p = client.post(
        f"/streams/{sid}/products",
        json={"title": "Notif Lot", "description": "x", "category": "Sneakers",
              "condition": "New", "starting_price": "10"},
        headers=auth(seller_token),
    )
    assert p.status_code == 201, p.text
    pid = p.json()["id"]
    lp = client.patch(f"/products/{pid}/status", json={"status": "live"}, headers=auth(seller_token))
    assert lp.status_code == 200, lp.text
    ls = client.patch(f"/streams/{sid}/status", json={"status": "live"}, headers=auth(seller_token))
    assert ls.status_code == 200, ls.text

    notifs = client.get("/notifications", headers=auth(buyer_token)).json()
    live_n = [n for n in notifs if n["type"] == "seller_live" and n["data"] and n["data"].get("stream_id") == sid]
    assert len(live_n) == 1, notifs[:3]

    read = client.post(f"/notifications/{live_n[0]['id']}/read", headers=auth(buyer_token))
    assert read.status_code == 200, read.text
    after = client.get("/notifications", headers=auth(buyer_token)).json()
    assert [n for n in after if n["id"] == live_n[0]["id"]][0]["is_read"] is True

    bid = client.post(f"/products/{pid}/bids", json={"amount": "12"}, headers=auth(buyer_token))
    assert bid.status_code == 201, bid.text
    closed = client.post(f"/products/{pid}/close", headers=auth(seller_token))
    assert closed.status_code == 200, closed.text

    notifs = client.get("/notifications", headers=auth(buyer_token)).json()
    won = [n for n in notifs if n["type"] == "auction_won" and n["data"] and n["data"].get("product_id") == pid]
    assert len(won) == 1, notifs[:3]
    seller_notifs = client.get("/notifications", headers=auth(seller_token)).json()
    sold = [n for n in seller_notifs if n["type"] == "item_sold" and n["data"] and n["data"].get("product_id") == pid]
    assert len(sold) == 1, seller_notifs[:3]

    ra = client.post("/notifications/read-all", headers=auth(buyer_token))
    assert ra.status_code == 200, ra.text
    cnt = client.get("/notifications/unread-count", headers=auth(buyer_token)).json()
    assert cnt["count"] == 0

    me = client.get("/referrals/me", headers=auth(seller_token))
    assert me.status_code == 200, me.text
    code = me.json()["code"]
    assert code and code in me.json()["invite_url"]

    r = client.post("/auth/register", json={
        "email": "refbuyer@test.com", "username": "refbuyer",
        "full_name": "Ref Buyer", "password": "password123",
        "role": "buyer", "country": "India", "referral_code": code,
    })
    assert r.status_code == 201, r.text

    me2 = client.get("/referrals/me", headers=auth(seller_token)).json()
    assert me2["invited_count"] >= 1
    entry = [x for x in me2["referrals"] if x["username"] == "refbuyer"]
    assert len(entry) == 1 and entry[0]["rewarded"] is False

def test_address_book_crud_and_default_sync(client):
    tok, _user = register(client, "addrbook@test.com", "addrbook", "buyer")
    # Legacy address saved by register() appears as the default shipping entry.
    r = client.get("/addresses", headers=auth(tok))
    assert r.status_code == 200, r.text
    items = r.json()["addresses"]
    assert len(items) == 1 and items[0]["is_default_shipping"] is True
    first_id = items[0]["id"]

    # Create a worldwide (UK) address; not default yet, flagged return.
    r = client.post("/addresses", json={
        "full_name": "Amrrish Roahan", "line": "10 Downing Street", "line2": "Flat 2",
        "city": "London", "state": "Greater London", "postcode": "SW1A 2AA",
        "country": "United Kingdom", "is_default_shipping": False,
        "is_return_address": True,
    }, headers=auth(tok))
    assert r.status_code == 201, r.text
    second = r.json()
    assert second["country"] == "United Kingdom" and second["is_return_address"] is True
    assert second["is_default_shipping"] is False

    # India validation still enforced.
    bad = client.post("/addresses", json={
        "full_name": "X", "line": "1 MG Road", "city": "Bengaluru",
        "state": "Karnataka", "postcode": "123", "country": "India",
    }, headers=auth(tok))
    assert bad.status_code == 400

    # Mark second default -> user.shipping_address mirrors it.
    r = client.post(f"/addresses/{second['id']}/default", headers=auth(tok))
    assert r.status_code == 200 and r.json()["is_default_shipping"] is True
    saved = client.get("/auth/shipping-address", headers=auth(tok)).json()["address"]
    assert saved["line"] == "10 Downing Street" and saved["line2"] == "Flat 2"
    assert saved["full_name"] == "Amrrish Roahan"
    assert saved["country"] == "United Kingdom"

    # Update second -> keeps default and mirrors the edit.
    r = client.put(f"/addresses/{second['id']}", json={
        "full_name": "Amrrish Roahan", "line": "11 Downing Street", "line2": "Flat 3",
        "city": "London", "state": "Greater London", "postcode": "SW1A 2AA",
        "country": "United Kingdom", "is_default_shipping": True,
        "is_return_address": False,
    }, headers=auth(tok))
    assert r.status_code == 200, r.text
    saved = client.get("/auth/shipping-address", headers=auth(tok)).json()["address"]
    assert saved["line"] == "11 Downing Street"

    # Delete default -> first becomes default and mirrors it again.
    r = client.delete(f"/addresses/{second['id']}", headers=auth(tok))
    assert r.status_code == 200
    items = client.get("/addresses", headers=auth(tok)).json()["addresses"]
    assert len(items) == 1 and items[0]["id"] == first_id
    assert items[0]["is_default_shipping"] is True
    saved = client.get("/auth/shipping-address", headers=auth(tok)).json()["address"]
    assert saved["line"] == "1 MG Road"

    # Delete all -> shipping address cleared.
    r = client.delete(f"/addresses/{first_id}", headers=auth(tok))
    assert r.status_code == 200
    assert client.get("/addresses", headers=auth(tok)).json()["addresses"] == []
    assert client.get("/auth/shipping-address", headers=auth(tok)).json()["address"] is None

    # Ownership: another user cannot edit/delete someone elses address.
    other_tok, _ = register(client, "otheraddr@test.com", "otheraddr", "buyer")
    r = client.post("/addresses", json={
        "full_name": "O", "line": "2 MG Road", "city": "Pune",
        "state": "Maharashtra", "postcode": "411001", "country": "India",
    }, headers=auth(other_tok))
    oid = r.json()["id"]
    assert client.put(f"/addresses/{oid}", json={
        "full_name": "O", "line": "Hacked", "city": "Pune",
        "state": "Maharashtra", "postcode": "411001", "country": "India",
    }, headers=auth(tok)).status_code == 404
    assert client.delete(f"/addresses/{oid}", headers=auth(tok)).status_code == 404

def test_address_search_proxy_and_fallback(client, monkeypatch):
    from app.routers import addresses as addr_router

    # Never hit Google from tests (degraded/empty worker path).
    monkeypatch.setattr(addr_router.geo_google, "fetch_google_rows", lambda q: [])

    # Worker proxy first: when it returns results, direct geocoders are skipped.
    monkeypatch.setattr(addr_router, "_worker_results", lambda q: [{
        "key": "w1", "title": "Meenakshi Garden Main",
        "subtitle": "Nagercoil, Tamil Nadu, India",
        "line": "Meenakshi Garden Main", "line2": "",
        "city": "Nagercoil", "state": "Tamil Nadu", "postcode": "629002",
        "country": "India",
    }])
    direct_called = {"n": 0}

    def direct_should_not_run(q):
        direct_called["n"] += 1
        return []

    monkeypatch.setattr(addr_router, "_photon_results", direct_should_not_run)
    r = client.get("/addresses/search", params={"q": "Meenakshi garden Nagercoil"})
    assert r.status_code == 200, r.text
    assert r.json()["results"][0]["title"] == "Meenakshi Garden Main"
    assert direct_called["n"] == 0

    # Worker empty/failing -> direct Photon.
    monkeypatch.setattr(addr_router, "_worker_results", lambda q: [])
    monkeypatch.setattr(addr_router, "_photon_results", lambda q: [{
        "key": "p1", "title": "Photon Place", "subtitle": "India",
        "line": "Photon Place", "line2": "", "city": "X", "state": "Y",
        "postcode": "560001", "country": "India",
    }])
    r = client.get("/addresses/search", params={"q": "Photon Place"})
    assert r.json()["results"][0]["title"] == "Photon Place"

    called = {"n": 0}

    def boom(q):
        called["n"] += 1
        raise RuntimeError("blocked")

    monkeypatch.setattr(addr_router, "_photon_results", boom)
    assert client.get("/addresses/search", params={"q": "M"}).json()["results"] == []
    assert called["n"] == 0

    # Direct providers fail -> Nominatim fallback.
    monkeypatch.setattr(addr_router, "_nominatim_results", lambda q: [{
        "key": "n1", "title": "10 Downing Street",
        "subtitle": "London, England, United Kingdom",
        "line": "10 Downing Street", "line2": "", "city": "London",
        "state": "England", "postcode": "SW1A 2AA", "country": "United Kingdom",
    }])
    r = client.get("/addresses/search", params={"q": "10 Downing Street"})
    assert r.status_code == 200
    assert r.json()["results"][0]["country"] == "United Kingdom"

    monkeypatch.setattr(addr_router, "_nominatim_results", boom)
    r = client.get("/addresses/search", params={"q": "somewhere"})
    assert r.status_code == 200 and r.json()["results"] == []


def test_worker_results_mapping_and_sanitizing(monkeypatch):
    from app.routers import addresses as addr_router

    sample = {"results": [
        {"key": "p1", "title": "Meenakshi Garden Main", "subtitle": "Nagercoil, India",
         "line": "Meenakshi Garden Main", "line2": "", "city": "Nagercoil",
         "state": "Tamil Nadu", "postcode": "629002", "country": "India"},
        {"title": "No line", "line": ""},
        "garbage",
    ]}
    monkeypatch.setattr(addr_router, "_get_json", lambda url, timeout=8.0, meta=None: sample)
    rows = addr_router._worker_results("Meenakshi")
    assert len(rows) == 1 and rows[0]["city"] == "Nagercoil"
    assert rows[0]["line2"] == ""
    assert rows.degraded is False

    # Worker flags a degraded response (its Google provider failed).
    def degraded_json(url, timeout=8.0, meta=None):
        meta["headers"] = {"X-Geo-Degraded": "1"}
        return sample

    monkeypatch.setattr(addr_router, "_get_json", degraded_json)
    rows = addr_router._worker_results("Meenakshi")
    assert len(rows) == 1 and rows.degraded is True


def test_address_search_degraded_fetches_google_and_merges(client, monkeypatch):
    from app.routers import addresses as addr_router

    worker_row = {
        "key": "w1", "title": "Nagaraja Temple", "subtitle": "Nagercoil, India",
        "line": "Nagarajacoil Road", "line2": "Nagaraja Temple",
        "city": "Nagercoil", "state": "Tamil Nadu", "postcode": "629001",
        "country": "India", "src": "arcgis-find", "type": "Locality",
    }
    google_row = {
        "key": "go1", "title": "VSK Nagar", "subtitle": "Chenthooran Nagar, Nagercoil, Tamil Nadu, 629002, India",
        "line": "VSK Nagar", "line2": "Chenthooran Nagar",
        "city": "Nagercoil", "state": "Tamil Nadu", "postcode": "629002",
        "country": "India", "src": "google", "type": "Locality",
    }
    degraded_rows = addr_router._GeoRows([worker_row])
    degraded_rows.degraded = True
    monkeypatch.setattr(addr_router, "_worker_results", lambda q: degraded_rows)
    monkeypatch.setattr(addr_router.geo_google, "fetch_google_rows", lambda q: [google_row])
    merged_args = {}

    def fake_merge(q, rows, extra):
        merged_args["q"] = q
        merged_args["rows"] = [dict(r) for r in rows]
        merged_args["extra"] = [dict(r) for r in extra]
        return [google_row, worker_row]

    monkeypatch.setattr(addr_router, "_geo_merge_rows", fake_merge)
    r = client.get("/addresses/search", params={"q": "vsk nagar nagercoil tamil nadu"})
    assert r.status_code == 200, r.text
    assert r.json()["results"][0]["title"] == "VSK Nagar"
    assert merged_args["q"] == "vsk nagar nagercoil tamil nadu"
    assert merged_args["extra"][0]["src"] == "google"
    assert merged_args["rows"][0]["title"] == "Nagaraja Temple"


def test_google_maps_place_mapping():
    from app import geo_google

    d = [None] * 184
    d[11] = "VSK Nagar"
    d[18] = "VSK Nagar, Chenthooran Nagar, Nagercoil, Tamil Nadu 629002, India"
    d[9] = [None, None, 8.18, 77.43]
    d[2] = ["Chenthooran Nagar", "Nagercoil, Tamil Nadu 629002", "India"]
    # Structured blob omits the postal code (None) but carries city/state.
    d[183] = [None, ["Chenthooran Nagar", None, None, "Nagercoil", None, "Tamil Nadu", "IN"]]
    row = geo_google.geo_map_google_place(d, 0)
    assert row is not None
    assert row["title"] == "VSK Nagar"
    assert row["city"] == "Nagercoil" and row["state"] == "Tamil Nadu"
    assert row["postcode"] == "629002"  # parsed from the display components
    assert row["country"] == "India"
    assert row["line"] == "VSK Nagar" and row["line2"] == "Chenthooran Nagar"
    assert row["src"] == "google"


def test_photon_and_nominatim_result_mapping(monkeypatch):
    from app.routers import addresses as addr_router

    photon = {"features": [{
        "properties": {
            "name": "Meenakshi Garden Main", "street": "Meenakshi Garden Main",
            "housenumber": "6", "city": "Nagercoil", "state": "Tamil Nadu",
            "postcode": "629002", "country": "India", "district": "Kanyakumari",
            "locality": "Ozhuginasery", "osm_type": "W", "osm_id": 123,
        }
    }]}
    monkeypatch.setattr(addr_router, "_get_json", lambda url, timeout=8.0: photon)
    rows = addr_router._photon_results("Meenakshi")
    assert len(rows) == 1
    row = rows[0]
    assert row["line"] == "6 Meenakshi Garden Main"
    assert row["title"] == "Meenakshi Garden Main"
    assert row["line2"] == ""
    assert row["city"] == "Nagercoil" and row["postcode"] == "629002"
    assert "Ozhuginasery" in row["subtitle"] and "India" in row["subtitle"]

    nominatim = [{
        "place_id": 9, "name": "10 Downing Street",
        "address": {
            "house_number": "10", "road": "Downing Street", "city": "London",
            "state": "England", "postcode": "SW1A 2AA", "country": "United Kingdom",
            "suburb": "Westminster",
        },
    }]
    monkeypatch.setattr(addr_router, "_get_json", lambda url, timeout=8.0: nominatim)
    rows = addr_router._nominatim_results("10 Downing Street")
    assert len(rows) == 1
    row = rows[0]
    assert row["line"] == "10 Downing Street" and row["city"] == "London"
    assert row["country"] == "United Kingdom" and row["title"] == "10 Downing Street"


# ---------------------------------------------------------------------------
# Server-authoritative auction duration + sequential roll (REST paths)
# ---------------------------------------------------------------------------

def _seq_stream(client, stok, sequential=False):
    r = client.post("/streams", json={"title": "Seq REST", "category": "Watches"},
                    headers=auth(stok))
    assert r.status_code == 201, r.text
    stream = r.json()
    if sequential:
        r = client.post(f"/streams/{stream['id']}/sequential",
                        json={"sequential": True}, headers=auth(stok))
        assert r.status_code == 200 and r.json()["sequential"] is True, r.text
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"},
                     headers=auth(stok))
    assert r.status_code == 200, r.text
    return stream


def _seq_product(client, stok, stream_id, title, duration=30, sudden=False, pos=None):
    body = {"title": title, "category": "Watches", "starting_price": "100",
            "duration_seconds": duration, "sudden_death": sudden}
    if pos is not None:
        body["queue_position"] = pos
    r = client.post(f"/streams/{stream_id}/products", json=body, headers=auth(stok))
    assert r.status_code == 201, r.text
    return r.json()


def _products_by_id(client, stream_id):
    return {p["id"]: p for p in client.get(f"/streams/{stream_id}/products").json()}


def _parse_dt(iso):
    dt = datetime.fromisoformat(iso)
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _ends_delta(iso):
    return (_parse_dt(iso) - datetime.now(timezone.utc)).total_seconds()


def test_product_duration_saved_defaulted_and_patchable(client, accounts):
    stok, _ = accounts["seller"]
    stream = _seq_stream(client, stok, sequential=True)
    saved = _seq_product(client, stok, stream["id"], "Timed", duration=10, sudden=True)
    assert saved["duration_seconds"] == 10 and saved["sudden_death"] is True
    default = client.post(
        f"/streams/{stream['id']}/products",
        json={"title": "Plain", "category": "Watches", "starting_price": "50"},
        headers=auth(stok),
    )
    assert default.status_code == 201, default.text
    assert default.json()["duration_seconds"] == 10  # app-wide default auction length
    assert default.json()["sudden_death"] is False

    r = client.patch(f"/products/{saved['id']}", json={"duration_seconds": 15, "sudden_death": False},
                     headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["duration_seconds"] == 15 and r.json()["sudden_death"] is False
    fetched = client.get(f"/products/{saved['id']}").json()
    assert fetched["duration_seconds"] == 15


def test_share_landing_pages_and_assetlinks(client, accounts):
    stok, seller = accounts["seller"]
    stream = _seq_stream(client, stok, sequential=False)
    p = _seq_product(client, stok, stream["id"], "Landing Lot", duration=30, pos=0)

    r = client.get("/.well-known/assetlinks.json")
    assert r.status_code == 200, r.text
    data = r.json()
    assert data[0]["target"]["package_name"] == "com.shoponliv"
    assert data[0]["target"]["sha256_cert_fingerprints"][0].startswith("C5:E5")

    r = client.get(f"/room/{stream['id']}")
    assert r.status_code == 200, r.text
    assert "Seq REST" in r.text and f"shopon://room/{stream['id']}" in r.text

    r = client.get(f"/show/{stream['id']}")
    # This stream is LIVE, so the /show landing buttons into the room.
    assert r.status_code == 200 and f"shopon://room/{stream['id']}" in r.text

    r = client.get(f"/product/{p['id']}")
    assert r.status_code == 200, r.text
    assert "Landing Lot" in r.text and f"shopon://product/{p['id']}" in r.text

    r = client.get(f"/shop/{seller['id']}")
    assert r.status_code == 200 and f"shopon://shop/{seller['id']}" in r.text

    # Invalid ids: friendly pages, not server errors.
    for path in ("/room/999999999", "/product/999999999", "/shop/999999999"):
        r = client.get(path)
        assert r.status_code == 404, (path, r.text)
        assert "not found" in r.text.lower()

    # Referral invite is a real https link on the public host + landing.
    me = client.get("/referrals/me", headers=auth(stok)).json()
    assert me["invite_url"].startswith("https://whatnot-clone5.onrender.com/invite/")
    r = client.get(f"/invite/{me['code']}")
    assert r.status_code == 200, r.text
    assert "invited you to ShopOn" in r.text


def _giveaway_product(client, accounts, duration=60):
    stok, _ = accounts["seller"]
    stream = _seq_stream(client, stok, sequential=False)
    r = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Free Cap",
            "category": "Hats",
            "starting_price": "0",
            "listing_type": "giveaway",
            "giveaway_duration_seconds": duration,
            "stock": 1,
        },
        headers=auth(stok),
    )
    assert r.status_code == 201, r.text
    p = r.json()
    assert float(p["starting_price"]) == 0 and float(p["current_price"]) == 0
    assert p["giveaway_duration_seconds"] == duration
    assert p["giveaway_state"] == "idle"
    return stream, p


def test_giveaway_enter_duplicate_seller_and_draw(client, accounts):
    stok, _seller = accounts["seller"]
    btok, buyer = accounts["buyer"]
    b2tok, buyer2 = accounts["buyer2"]
    _stream, p = _giveaway_product(client, accounts)
    pid = p["id"]

    # Cannot enter before the seller starts; buyers cannot start it.
    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(btok))
    assert r.status_code == 409
    assert client.post(f"/products/{pid}/giveaway/start", headers=auth(btok)).status_code == 403

    r = client.post(f"/products/{pid}/giveaway/start", headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["giveaway_state"] == "running" and r.json()["giveaway_ends_at"]

    # Seller cannot enter their own giveaway.
    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(stok))
    assert r.status_code == 403

    # Zero entries cannot draw.
    r = client.post(f"/products/{pid}/giveaway/draw", headers=auth(stok))
    assert r.status_code == 400

    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(btok))
    assert r.status_code == 200, r.text
    assert r.json()["entered"] is True and r.json()["entrants_count"] == 1
    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(b2tok))
    assert r.status_code == 200 and r.json()["entrants_count"] == 2

    # Duplicate blocked.
    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(btok))
    assert r.status_code == 409 and r.json()["detail"] == "Already entered"

    state = client.get(f"/products/{pid}/giveaway", headers=auth(btok)).json()
    assert state["state"] == "running" and state["entered_by_me"] is True
    assert state["entrants_count"] == 2

    entries = client.get(f"/products/{pid}/giveaway/entries", headers=auth(stok))
    assert entries.status_code == 200, entries.text
    assert entries.json()["count"] == 2
    assert {e["username"] for e in entries.json()["entries"]} == {buyer["username"], buyer2["username"]}
    assert client.get(f"/products/{pid}/giveaway/entries", headers=auth(btok)).status_code == 403

    # Buyer cannot draw; seller draws exactly one winner.
    assert client.post(f"/products/{pid}/giveaway/draw", headers=auth(btok)).status_code == 403
    r = client.post(f"/products/{pid}/giveaway/draw", headers=auth(stok))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["winner_user_id"] in (buyer["id"], buyer2["id"])
    assert body["product"]["giveaway_state"] == "drawn"
    assert body["product"]["giveaway_winner_user_id"] == body["winner_user_id"]
    assert body["product"]["giveaway_drawn_at"]
    order = body["order"]
    assert order is not None and float(order["amount"]) == 0 and order["status"] == "paid"
    assert order["buyer_id"] == body["winner_user_id"]

    # Cannot draw twice; cannot enter after close.
    assert client.post(f"/products/{pid}/giveaway/draw", headers=auth(stok)).status_code == 409
    assert client.post(f"/products/{pid}/giveaway/enter", headers=auth(btok)).status_code == 409

    # Winner has the free order + in-app notification; the loser has neither order.
    winner_tok = btok if body["winner_user_id"] == buyer["id"] else b2tok
    loser_tok = b2tok if body["winner_user_id"] == buyer["id"] else btok
    winner_orders = [o for o in client.get("/orders", headers=auth(winner_tok)).json() if o["product_id"] == pid]
    assert len(winner_orders) == 1 and float(winner_orders[0]["amount"]) == 0
    loser_orders = [o for o in client.get("/orders", headers=auth(loser_tok)).json() if o["product_id"] == pid]
    assert loser_orders == []
    notifs = client.get("/notifications", headers=auth(winner_tok)).json()
    assert any(n["type"] == "giveaway_won" for n in notifs)


def test_giveaway_enter_after_cancel_and_end_show_cancels(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    b2tok, _buyer2 = accounts["buyer2"]
    stream, p = _giveaway_product(client, accounts)
    pid = p["id"]

    assert client.post(f"/products/{pid}/giveaway/start", headers=auth(stok)).status_code == 200
    assert client.post(f"/products/{pid}/giveaway/enter", headers=auth(btok)).status_code == 200

    r = client.post(f"/products/{pid}/giveaway/cancel", headers=auth(stok))
    assert r.status_code == 200 and r.json()["giveaway_state"] == "cancelled"

    # Enter after cancel/close is blocked.
    assert client.post(f"/products/{pid}/giveaway/enter", headers=auth(b2tok)).status_code == 409

    # Seller can restart after a cancel (entries are kept), then End Show
    # before any draw cancels cleanly: no winner, no order.
    assert client.post(f"/products/{pid}/giveaway/start", headers=auth(stok)).status_code == 200
    r = client.post(f"/products/{pid}/giveaway/enter", headers=auth(b2tok))
    assert r.status_code == 200 and r.json()["entrants_count"] == 2

    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "ended"}, headers=auth(stok))
    assert r.status_code == 200, r.text
    fetched = client.get(f"/products/{pid}").json()
    assert fetched["giveaway_state"] == "cancelled"
    assert fetched["giveaway_winner_user_id"] is None
    assert client.post(f"/products/{pid}/giveaway/draw", headers=auth(stok)).status_code == 409
    for tok in (btok, b2tok):
        orders = [o for o in client.get("/orders", headers=auth(tok)).json() if o["product_id"] == pid]
        assert orders == []


def test_rest_sequential_roll_on_lazy_expiry_and_bid_after_end(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=True)
    p1 = _seq_product(client, stok, stream["id"], "One", duration=1, sudden=True, pos=0)
    p2 = _seq_product(client, stok, stream["id"], "Two", duration=2, sudden=True, pos=1)

    r = client.patch(f"/products/{p1['id']}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["auction_ends_at"] is not None
    assert 0 < _ends_delta(r.json()["auction_ends_at"]) <= 1.5  # now + saved 1s

    r = client.post(f"/products/{p1['id']}/bids", json={"amount": "120"}, headers=auth(btok))
    assert r.status_code == 201, r.text

    time.sleep(1.3)
    # Bid after the deadline: settled by lazy expiry and rejected, never accepted.
    r = client.post(f"/products/{p1['id']}/bids", json={"amount": "150"}, headers=auth(btok))
    assert r.status_code == 409, r.text
    assert r.json()["detail"] == "Auction ended"

    products = _products_by_id(client, stream["id"])
    assert products[p1["id"]]["status"] == "sold"
    assert float(products[p1["id"]]["current_price"]) == 120  # late bid not accepted
    # Sequential roll READIED item 2 (pinned/waiting, no countdown yet).
    assert products[p2["id"]]["status"] == "pinned"
    assert products[p2["id"]]["auction_ends_at"] is None
    # Bids rejected until the seller starts Lot 2.
    r = client.post(f"/products/{p2['id']}/bids", json={"amount": "130"}, headers=auth(btok))
    assert r.status_code == 409 and r.json()["detail"] == "Seller will start this lot soon"
    # Seller starts Lot 2: deadline = its saved 2s from the tap.
    r = client.patch(f"/products/{p2['id']}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["auction_ends_at"] is not None
    assert 0 < _ends_delta(r.json()["auction_ends_at"]) <= 2.5
    orders = [o for o in client.get("/orders", headers=auth(btok)).json()
              if o["product_id"] == p1["id"]]
    assert len(orders) == 1 and float(orders[0]["amount"]) == 120


def test_rest_manual_close_rolls_and_end_show_stops_everything(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=True)
    p1 = _seq_product(client, stok, stream["id"], "One", duration=30, pos=0)
    p2 = _seq_product(client, stok, stream["id"], "Two", duration=30, pos=1)
    p3 = _seq_product(client, stok, stream["id"], "Three", duration=30, pos=2)

    assert client.patch(f"/products/{p1['id']}/status", json={"status": "live"},
                        headers=auth(stok)).status_code == 200
    assert client.post(f"/products/{p1['id']}/bids", json={"amount": "120"},
                       headers=auth(btok)).status_code == 201

    r = client.post(f"/products/{p1['id']}/close", headers=auth(stok))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["product"]["status"] == "sold" and body["order"] is not None
    assert body["next_product"] is not None and body["next_product"]["id"] == p2["id"]
    assert body["next_product"]["status"] == "pinned"  # ready/waiting, not started
    assert body["next_product"]["auction_ends_at"] is None

    # Seller starts Lot 2, then bidding works.
    assert client.patch(f"/products/{p2['id']}/status", json={"status": "live"},
                        headers=auth(stok)).status_code == 200
    assert client.post(f"/products/{p2['id']}/bids", json={"amount": "130"},
                       headers=auth(btok)).status_code == 201
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "ended"},
                     headers=auth(stok))
    assert r.status_code == 200, r.text

    products = _products_by_id(client, stream["id"])
    assert products[p2["id"]]["status"] == "sold"  # settled by End Show
    assert products[p3["id"]]["status"] == "queued"  # never auto-started
    assert all(p["status"] != "live" for p in products.values())


def test_sequential_off_does_not_roll(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=False)
    p1 = _seq_product(client, stok, stream["id"], "One", duration=1, sudden=True, pos=0)
    p2 = _seq_product(client, stok, stream["id"], "Two", duration=30, pos=1)
    assert client.patch(f"/products/{p1['id']}/status", json={"status": "live"},
                        headers=auth(stok)).status_code == 200
    assert client.post(f"/products/{p1['id']}/bids", json={"amount": "120"},
                       headers=auth(btok)).status_code == 201
    time.sleep(1.3)
    products = _products_by_id(client, stream["id"])  # lazy expiry settles item 1
    assert products[p1["id"]]["status"] == "sold"
    assert products[p2["id"]]["status"] == "queued"  # no roll when OFF


def test_skip_live_item_rolls_to_next(client, accounts):
    stok, _ = accounts["seller"]
    stream = _seq_stream(client, stok, sequential=True)
    p1 = _seq_product(client, stok, stream["id"], "One", duration=30, pos=0)
    p2 = _seq_product(client, stok, stream["id"], "Two", duration=30, pos=1)
    assert client.patch(f"/products/{p1['id']}/status", json={"status": "live"},
                        headers=auth(stok)).status_code == 200
    r = client.post(f"/products/{p1['id']}/skip", headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["product"]["status"] == "cancelled"
    assert r.json()["order"] is None
    assert r.json()["next_product"]["id"] == p2["id"]
    assert r.json()["next_product"]["status"] == "pinned"  # ready/waiting
    products = _products_by_id(client, stream["id"])
    assert products[p1["id"]]["status"] == "cancelled"
    assert products[p2["id"]]["status"] == "pinned"


def test_rest_anti_sniping_extends_unless_sudden_death(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=False)
    std = _seq_product(client, stok, stream["id"], "Std", duration=3, sudden=False, pos=0)
    sd = _seq_product(client, stok, stream["id"], "SD", duration=3, sudden=True, pos=1)

    r = client.patch(f"/products/{std['id']}/status", json={"status": "live"}, headers=auth(stok))
    ends1 = r.json()["auction_ends_at"]
    assert client.post(f"/products/{std['id']}/bids", json={"amount": "120"},
                       headers=auth(btok)).status_code == 201
    ends2 = client.get(f"/products/{std['id']}").json()["auction_ends_at"]
    delta = (_parse_dt(ends2) - _parse_dt(ends1)).total_seconds()
    assert 4.0 < delta < 5.6  # standard mode: +5s extension on a late bid

    r = client.patch(f"/products/{sd['id']}/status", json={"status": "live"}, headers=auth(stok))
    ends3 = r.json()["auction_ends_at"]
    assert client.post(f"/products/{sd['id']}/bids", json={"amount": "120"},
                       headers=auth(btok)).status_code == 201
    ends4 = client.get(f"/products/{sd['id']}").json()["auction_ends_at"]
    delta = (_parse_dt(ends4) - _parse_dt(ends3)).total_seconds()
    assert abs(delta) < 0.5  # sudden death: ends exactly at the deadline


def _future_iso(**kw):
    return (datetime.now(timezone.utc) + timedelta(**kw)).isoformat()


def test_scheduled_at_validation_reminders_and_go_live_push(client, accounts, monkeypatch):
    import app.push as pushmod

    stok, seller = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    b2tok, _buyer2 = accounts["buyer2"]

    # Past scheduled_at rejected server-side.
    r = client.post("/streams", json={"title": "Past Show", "scheduled_at": _future_iso(hours=-1)},
                    headers=auth(stok))
    assert r.status_code == 422 and "future" in r.json()["detail"]

    r = client.post("/streams", json={"title": "Coming Show", "category": "Watches",
                                      "scheduled_at": _future_iso(hours=3)}, headers=auth(stok))
    assert r.status_code == 201, r.text
    stream = r.json()
    assert stream["scheduled_at"] is not None and stream["status"] == "scheduled"

    # Patch: past rejected, future accepted and returned.
    r = client.patch(f"/streams/{stream['id']}", json={"scheduled_at": _future_iso(hours=-2)},
                     headers=auth(stok))
    assert r.status_code == 422 and "future" in r.json()["detail"]
    r = client.patch(f"/streams/{stream['id']}", json={"scheduled_at": _future_iso(hours=5),
                                                       "title": "Coming Show 2"},
                     headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["title"] == "Coming Show 2" and r.json()["scheduled_at"] is not None

    # Remind-me: idempotent, per-user state, auth required.
    assert client.post(f"/streams/{stream['id']}/remind").status_code == 401
    r = client.post(f"/streams/{stream['id']}/remind", headers=auth(b2tok))
    assert r.status_code == 200 and r.json() == {"remind": True, "count": 1}
    r = client.post(f"/streams/{stream['id']}/remind", headers=auth(b2tok))
    assert r.json() == {"remind": True, "count": 1}
    assert client.get(f"/streams/{stream['id']}/remind", headers=auth(btok)).json()["remind"] is False

    # Go-live push goes to follower (btok) AND reminder user (b2tok).
    assert client.post(f"/follows/{seller['id']}", headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "dev-follower"}, headers=auth(btok)).status_code == 201
    assert client.post("/push/tokens", json={"token": "dev-reminder"}, headers=auth(b2tok)).status_code == 201
    calls = []

    def fake_send(tokens, title, body, link="", data=None):
        calls.append({"tokens": list(tokens), "title": title, "body": body})
        return {"sent": len(tokens), "dead": [], "configured": True}

    monkeypatch.setattr(pushmod, "send_push_to_tokens", fake_send)
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200, r.text
    assert len(calls) == 1 and set(calls[0]["tokens"]) == {"dev-follower", "dev-reminder"}

    # Once live, new reminders are refused.
    r = client.post(f"/streams/{stream['id']}/remind", headers=auth(btok))
    assert r.status_code == 409


def test_planned_lot_count_validation_and_patch(client, accounts):
    stok, _ = accounts["seller"]
    r = client.post("/streams", json={"title": "Too Many", "planned_lot_count": 101}, headers=auth(stok))
    assert r.status_code == 422
    r = client.post("/streams", json={"title": "Zero Lots", "planned_lot_count": 0}, headers=auth(stok))
    assert r.status_code == 422
    r = client.post("/streams", json={"title": "Twenty", "sequential": True, "planned_lot_count": 20},
                    headers=auth(stok))
    assert r.status_code == 201, r.text
    assert r.json()["planned_lot_count"] == 20 and r.json()["sequential"] is True
    r = client.patch(f"/streams/{r.json()['id']}", json={"planned_lot_count": 25}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["planned_lot_count"] == 25


def test_generic_lots_generate_roll_and_order_lot_number(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=True)

    # Sequential OFF stream cannot generate lots.
    manual = client.post("/streams", json={"title": "Manual"}, headers=auth(stok)).json()
    r = client.post(f"/streams/{manual['id']}/lots", json={"count": 3}, headers=auth(stok))
    assert r.status_code == 409

    # 101 lots rejected by schema validation.
    r = client.post(f"/streams/{stream['id']}/lots", json={"count": 101}, headers=auth(stok))
    assert r.status_code == 422

    r = client.post(f"/streams/{stream['id']}/lots", json={
        "count": 3, "title": "Pokemon cards", "starting_price": "100",
        "duration_seconds": 1, "sudden_death": True}, headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["created"] == 3 and r.json()["lot_count"] == 3 and r.json()["first_lot_number"] == 1

    # Idempotent without append.
    r = client.post(f"/streams/{stream['id']}/lots", json={"count": 3}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["created"] == 0 and r.json()["already"] is True

    products = client.get(f"/streams/{stream['id']}/products").json()
    assert [p["lot_number"] for p in products] == [1, 2, 3]
    assert all(p["title"] == "Pokemon cards" and p["duration_seconds"] == 1 for p in products)

    # Lot 1 runs, buyer wins it, lazy expiry rolls to Lot 2.
    p1, p2 = products[0], products[1]
    assert client.patch(f"/products/{p1['id']}/status", json={"status": "live"}, headers=auth(stok)).status_code == 200
    assert client.post(f"/products/{p1['id']}/bids", json={"amount": "120"}, headers=auth(btok)).status_code == 201
    time.sleep(1.3)
    products = _products_by_id(client, stream["id"])
    assert products[p1["id"]]["status"] == "sold"
    assert products[p2["id"]]["status"] == "pinned"  # ready/waiting for seller start
    live_stream = client.get(f"/streams/{stream['id']}").json()
    assert live_stream["current_lot"] == 2 and live_stream["lot_count"] == 3

    orders = [o for o in client.get("/orders", headers=auth(btok)).json() if o["product_id"] == p1["id"]]
    assert len(orders) == 1
    assert orders[0]["lot_number"] == 1
    assert orders[0]["product_title"] == "Pokemon cards"
    assert float(orders[0]["amount"]) == 120

    # Append during live: numbering continues, total updates.
    r = client.post(f"/streams/{stream['id']}/lots", json={"count": 2, "append": True}, headers=auth(stok))
    assert r.status_code == 200, r.text
    assert r.json()["created"] == 2 and r.json()["lot_count"] == 5 and r.json()["first_lot_number"] == 4
    products = _products_by_id(client, stream["id"])
    assert sorted(p["lot_number"] for p in products.values()) == [1, 2, 3, 4, 5]


def test_go_live_readies_lot1_only_when_sequential(client, accounts):
    stok, _ = accounts["seller"]
    # Sequential ON: going live makes Lot 1 READY (pinned, no countdown
    # until the seller taps Start Lot 1 auction); duration default 10s.
    s = client.post("/streams", json={"title": "AutoStart", "sequential": True, "lot_count": 3},
                    headers=auth(stok)).json()
    r = client.post(f"/streams/{s['id']}/lots", json={"count": 3}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["created"] == 3 and r.json()["first_product_id"]
    assert all(p["status"] == "queued" and p["duration_seconds"] == 10
               for p in client.get(f"/streams/{s['id']}/products").json())
    r = client.patch(f"/streams/{s['id']}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200, r.text
    products = _products_by_id(client, s["id"])
    first = min(products.values(), key=lambda p: p["lot_number"])
    assert first["status"] == "pinned" and first["auction_ends_at"] is None
    others = [p for p in products.values() if p["id"] != first["id"]]
    assert all(p["status"] == "queued" for p in others)
    assert client.get(f"/streams/{s['id']}").json()["current_lot"] == 1

    # Manual (sequential OFF): going live leaves Lot 1 queued for the seller.
    m = client.post("/streams", json={"title": "Manual Start"}, headers=auth(stok)).json()
    p = _seq_product(client, stok, m["id"], "Manual Lot", duration=30)
    assert client.patch(f"/streams/{m['id']}/status", json={"status": "live"}, headers=auth(stok)).status_code == 200
    assert client.get(f"/products/{p['id']}").json()["status"] == "queued"


def test_sequential_requires_valid_lot_count(client, accounts):
    stok, _ = accounts["seller"]
    # Sequential ON without a count (and out-of-range handled by schema).
    r = client.post("/streams", json={"title": "No Count", "sequential": True}, headers=auth(stok))
    assert r.status_code == 422 and "1 to 100" in r.json()["detail"]
    r = client.post("/streams", json={"title": "Hundred", "sequential": True, "lot_count": 100},
                    headers=auth(stok))
    assert r.status_code == 201 and r.json()["lot_count"] == 100
    # Manual by default: no count needed.
    r = client.post("/streams", json={"title": "Manual Show"}, headers=auth(stok))
    assert r.status_code == 201 and r.json()["sequential"] is False
    manual_id = r.json()["id"]
    # Turning sequential ON via PATCH without a count is rejected too.
    r = client.patch(f"/streams/{manual_id}", json={"sequential": True}, headers=auth(stok))
    assert r.status_code == 422 and "1 to 100" in r.json()["detail"]
    r = client.patch(f"/streams/{manual_id}", json={"sequential": True, "lot_count": 3}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["lot_count"] == 3


def test_recorded_video_mode_validation_and_pause(client, accounts):
    import time as _time

    stok, _ = accounts["seller"]
    # Recorded without a video URL is rejected.
    r = client.post("/streams", json={"title": "No Video", "video_mode": "recorded"}, headers=auth(stok))
    assert r.status_code == 422 and "recorded video" in r.json()["detail"]
    # Invalid mode rejected by schema.
    r = client.post("/streams", json={"title": "Bad Mode", "video_mode": "hologram"}, headers=auth(stok))
    assert r.status_code == 422

    r = client.post("/streams", json={
        "title": "Recorded Show", "video_mode": "recorded",
        "recorded_video_url": "/media/abc123.mp4", "video_duration_seconds": 600}, headers=auth(stok))
    assert r.status_code == 201, r.text
    stream = r.json()
    assert stream["video_mode"] == "recorded" and stream["recorded_video_url"] == "/media/abc123.mp4"
    assert stream["video_duration_seconds"] == 600 and stream["video_paused"] is False

    # Pause (idempotent-ish) then resume accumulates paused seconds.
    r = client.post(f"/streams/{stream['id']}/video-pause", json={"paused": True}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["video_paused"] is True
    assert r.json()["video_pause_started_at"] is not None
    _time.sleep(0.3)
    r = client.post(f"/streams/{stream['id']}/video-pause", json={"paused": False}, headers=auth(stok))
    assert r.status_code == 200 and r.json()["video_paused"] is False
    assert r.json()["video_total_paused_seconds"] >= 0.25

    # Camera-mode shows cannot pause playback.
    cam = client.post("/streams", json={"title": "Camera Show"}, headers=auth(stok)).json()
    r = client.post(f"/streams/{cam['id']}/video-pause", json={"paused": True}, headers=auth(stok))
    assert r.status_code == 409

    # Clearing the video while recorded is rejected.
    r = client.patch(f"/streams/{stream['id']}", json={"recorded_video_url": ""}, headers=auth(stok))
    assert r.status_code == 422


def test_share_counters_increment(client, accounts):
    stok, _ = accounts["seller"]
    btok, _buyer = accounts["buyer"]
    stream = _seq_stream(client, stok, sequential=False)
    prod = _seq_product(client, stok, stream["id"], "Shareable", duration=10)
    assert stream.get("share_count", 0) == 0 and prod.get("share_count", 0) == 0

    assert client.post(f"/streams/{stream['id']}/share").status_code == 401
    r = client.post(f"/streams/{stream['id']}/share", headers=auth(btok))
    assert r.status_code == 200 and r.json()["share_count"] == 1
    r = client.post(f"/streams/{stream['id']}/share", headers=auth(btok))
    assert r.status_code == 200 and r.json()["share_count"] == 2
    assert client.post("/streams/99999999/share", headers=auth(btok)).status_code == 404

    r = client.post(f"/products/{prod['id']}/share", headers=auth(btok))
    assert r.status_code == 200 and r.json()["share_count"] == 1
    assert client.post("/products/99999999/share", headers=auth(btok)).status_code == 404
    assert client.get(f"/products/{prod['id']}").json()["share_count"] == 1


def test_streams_list_live_first_then_soonest(client, accounts):
    stok, _ = accounts["seller"]
    later = client.post("/streams", json={"title": "Later", "scheduled_at": _future_iso(days=2)},
                        headers=auth(stok)).json()
    sooner = client.post("/streams", json={"title": "Sooner", "scheduled_at": _future_iso(hours=1)},
                         headers=auth(stok)).json()
    live = client.post("/streams", json={"title": "Live One"}, headers=auth(stok)).json()
    r = client.patch(f"/streams/{live['id']}/status", json={"status": "live"}, headers=auth(stok))
    assert r.status_code == 200, r.text

    ids = [s["id"] for s in client.get("/streams").json()]
    assert ids.index(live["id"]) < ids.index(sooner["id"]) < ids.index(later["id"])
