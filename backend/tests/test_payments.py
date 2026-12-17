
def recv(conn):
    while True:
        m = conn.receive_json()
        if m.get("type") != "viewer:count":
            return m


"""Payments tests: saved payment methods + automatic winner charging.

Runs against the fake Stripe gateway (no STRIPE_SECRET_KEY set), which
simulates Stripe test-mode PaymentIntents deterministically:
  pm_card_visa                -> succeeded (visa …4242)
  pm_card_chargeDeclined      -> requires_payment_method (declined)
  pm_card_authenticationRequired -> requires_action
"""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base, get_db, get_session_factory
from app.main import app


@pytest.fixture(scope="module")
def client():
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
    app.dependency_overrides[get_session_factory] = lambda: TestingSession
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()
    Base.metadata.drop_all(bind=engine)


def register(client, email, username, role):
    r = client.post("/auth/register", json={
        "email": email, "username": username, "full_name": username,
        "password": "password123", "role": role, "country": "United Kingdom"})
    assert r.status_code == 201, r.text
    tok = r.json()["access_token"]
    if role == "buyer":
        ra = client.put(
            "/auth/shipping-address",
            json={
                "line": "1 MG Road", "city": "Bengaluru", "state": "Karnataka",
                "postcode": "560001", "country": "India", "phone": "9876543210",
            },
            headers=auth(tok),
        )
        assert ra.status_code == 200, ra.text
    return tok, r.json()["user"]


def auth(tok):
    return {"Authorization": f"Bearer {tok}"}


def save_pm(client, tok, pm_id, default=True):
    r = client.post("/payments/method", json={"payment_method_id": pm_id, "set_as_default": default}, headers=auth(tok))
    assert r.status_code == 201, r.text
    return r.json()


@pytest.fixture(scope="module")
def seller(client):
    tok, user = register(client, "pay-seller@test.com", "payseller", "seller")
    return tok, user


def make_product(client, seller_tok, start="100", buy_now=None, live=True):
    s = client.post("/streams", json={"title": "Pay Room", "category": "Sneakers"}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    body = {"title": "Pay Lot", "starting_price": start}
    if buy_now:
        body["buy_now_price"] = buy_now
    p = client.post(f"/streams/{s.json()['id']}/products", json=body, headers=auth(seller_tok))
    assert p.status_code == 201, p.text
    product = p.json()
    if live:
        r = client.patch(f"/products/{product['id']}/status", json={"status": "live"}, headers=auth(seller_tok))
        assert r.status_code == 200, r.text
    return s.json(), product


def test_save_list_default_and_delete_payment_method(client):
    tok, buyer = register(client, "pay-buyer@test.com", "paybuyer", "buyer")
    visa = save_pm(client, tok, "pm_card_visa")
    assert visa["brand"] == "visa" and visa["last4"] == "4242"
    assert visa["is_default"] is True
    assert visa["provider_customer_id"] == f"cus_test_{buyer['id']}"
    assert visa["provider"] == "stripe_fake"

    mc = save_pm(client, tok, "pm_card_mastercard")
    assert mc["brand"] == "mastercard" and mc["last4"] == "5555" and mc["is_default"] is True

    methods = client.get("/payments/methods", headers=auth(tok)).json()
    assert len(methods) == 2
    assert methods[0]["id"] == mc["id"]  # default first

    # Deleting the default promotes the remaining card.
    r = client.delete(f"/payments/methods/{mc['id']}", headers=auth(tok))
    assert r.status_code == 204
    methods = client.get("/payments/methods", headers=auth(tok)).json()
    assert len(methods) == 1 and methods[0]["id"] == visa["id"] and methods[0]["is_default"] is True

    # Another user cannot delete it; unauthenticated list is rejected.
    tok2, _ = register(client, "pay-other@test.com", "payother", "buyer")
    assert client.delete(f"/payments/methods/{visa['id']}", headers=auth(tok2)).status_code == 404
    assert client.get("/payments/methods").status_code == 401


def test_bid_requires_saved_payment_method(client, seller):
    seller_tok, _ = seller
    tok, _buyer = register(client, "pay-nocard@test.com", "paynocard", "buyer")
    _stream, product = make_product(client, seller_tok)
    pid = product["id"]

    r = client.post(f"/products/{pid}/bids", json={"amount": "120"}, headers=auth(tok))
    assert r.status_code == 402, r.text
    assert "payment method" in r.json()["detail"].lower()

    with client.websocket_connect(f"/ws/stream/{product['stream_id']}?token={tok}") as conn:
        assert recv(conn)["type"] == "connected"
        conn.send_json({"type": "place_bid", "product_id": pid, "amount": "120"})
        err = recv(conn)
        assert err["type"] == "error" and "payment method" in err["detail"].lower()

    save_pm(client, tok, "pm_card_visa")
    r = client.post(f"/products/{pid}/bids", json={"amount": "120"}, headers=auth(tok))
    assert r.status_code == 201, r.text


def test_declined_card_pending_then_retry_with_good_card(client, seller):
    seller_tok, _ = seller
    tok, buyer = register(client, "pay-declined@test.com", "paydeclined", "buyer")
    save_pm(client, tok, "pm_card_chargeDeclined")
    _stream, product = make_product(client, seller_tok, start="100")
    pid = product["id"]

    r = client.post(f"/products/{pid}/bids", json={"amount": "120"}, headers=auth(tok))
    assert r.status_code == 201, r.text

    closed = client.post(f"/products/{pid}/close", headers=auth(seller_tok))
    assert closed.status_code == 200, closed.text
    order = closed.json()["order"]
    assert order["buyer_id"] == buyer["id"]
    assert order["status"] == "pending_payment"  # declined -> not paid
    assert order["payment_status"] == "requires_payment_method"
    assert order["payment_intent_id"].startswith("pi_test_")
    assert "declined" in order["payment_error"].lower()
    assert order["paid_at"] is None
    declined_intent = order["payment_intent_id"]

    # Seller cannot retry someone else's payment.
    assert client.post(f"/orders/{order['id']}/retry-payment", headers=auth(seller_tok)).status_code == 404

    # Buyer saves a working card as default and retries.
    save_pm(client, tok, "pm_card_visa")
    r = client.post(f"/orders/{order['id']}/retry-payment", headers=auth(tok))
    assert r.status_code == 200, r.text
    retried = r.json()
    assert retried["status"] == "paid"
    assert retried["payment_status"] == "succeeded"
    assert retried["payment_intent_id"].startswith("pi_test_")
    assert retried["payment_intent_id"] != declined_intent
    assert retried["paid_at"] is not None
    assert float(retried["amount"]) == 120


def test_buy_now_http_auto_charges(client, seller):
    seller_tok, _ = seller
    tok, buyer = register(client, "pay-buynow@test.com", "paybuynow", "buyer")
    save_pm(client, tok, "pm_card_visa")
    _stream, product = make_product(client, seller_tok, start="50", buy_now="200")
    pid = product["id"]

    r = client.post(f"/products/{pid}/bids", json={"amount": "200"}, headers=auth(tok))
    assert r.status_code == 201, r.text
    orders = client.get("/orders", headers=auth(tok)).json()
    mine = [o for o in orders if o["product_id"] == pid]
    assert len(mine) == 1
    assert mine[0]["status"] == "paid"
    assert mine[0]["payment_status"] == "succeeded"
    assert mine[0]["payment_intent_id"].startswith("pi_test_")
    assert float(mine[0]["amount"]) == 200
    assert mine[0]["buyer_id"] == buyer["id"]


def test_ws_buy_now_auto_charges(client, seller):
    seller_tok, _ = seller
    tok, buyer = register(client, "pay-wsbuyer@test.com", "paywsbuyer", "buyer")
    save_pm(client, tok, "pm_card_visa")
    stream, product = make_product(client, seller_tok, start="50", buy_now="200", live=False)
    pid = product["id"]

    with client.websocket_connect(f"/ws/stream/{stream['id']}?token={seller_tok}") as sconn, \
         client.websocket_connect(f"/ws/stream/{stream['id']}?token={tok}") as bconn:
        recv(sconn); recv(bconn)
        sconn.send_json({"type": "pin_product", "product_id": pid, "duration_seconds": 30})
        assert recv(sconn)["type"] == "auction:started"
        assert recv(bconn)["type"] == "auction:started"
        bconn.send_json({"type": "place_bid", "product_id": pid, "amount": "200"})
        placed = recv(bconn)
        assert placed["type"] == "bid:placed"
        ended = recv(bconn)
        assert ended["type"] == "auction:ended" and ended["status"] == "sold"
        assert ended["winner_id"] == buyer["id"] and ended["order_id"] is not None
        order_id = ended["order_id"]

    order = client.get(f"/orders/{order_id}", headers=auth(tok)).json()
    assert order["status"] == "paid"
    assert order["payment_status"] == "succeeded"
    assert order["payment_intent_id"].startswith("pi_test_")
    assert float(order["amount"]) == 200
