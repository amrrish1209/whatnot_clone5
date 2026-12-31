"""WebSocket tests: /ws/stream/{stream_id}

Covers chat broadcast, seller pin + countdown + expiry settlement,
anti-sniping extension, bid rejections, and (at the DB layer, with
threads) that concurrent bids can never overwrite a higher bid.
"""

import random
import threading
import time
from datetime import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.websockets import WebSocketDisconnect

from app.database import Base, get_db, get_session_factory
from app.main import app
from app.models import Bid, PaymentMethod, Product, ProductStatus, Stream, User
from app.ws import BidRejected, place_bid_atomic


@pytest.fixture(scope="module")
def client():
    # The expiry sweeper runs on its own sessions every 2s; on this
    # fixture's single shared SQLite connection that can collide with a
    # concurrent request's transaction. Keep it off here (production
    # Postgres pools connections and is unaffected); the dedicated
    # sweeper test enables it explicitly.
    from app.config import settings as _settings

    _settings.EXPIRY_SWEEPER_ENABLED = False
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSession = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    from functools import partial

    app.dependency_overrides[get_db] = partial(_session, TestingSession)
    app.dependency_overrides[get_session_factory] = lambda: TestingSession
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()
    Base.metadata.drop_all(bind=engine)


def _session(factory):
    db = factory()
    try:
        yield db
    finally:
        db.close()


def register(client, email, username, role):
    r = client.post("/auth/register", json={
        "email": email, "username": username, "full_name": username,
        "password": "password123", "role": role, "country": "United Kingdom"})
    assert r.status_code == 201, r.text
    return r.json()["access_token"], r.json()["user"]


@pytest.fixture(scope="module")
def accounts(client):
    st, seller = register(client, "ws-seller@test.com", "wsseller", "seller")
    b1t, buyer1 = register(client, "ws-buyer1@test.com", "wsbuyer1", "buyer")
    b2t, buyer2 = register(client, "ws-buyer2@test.com", "wsbuyer2", "buyer")
    for tok in (b1t, b2t):  # payment method + delivery address required before bidding
        r = client.post("/payments/method", json={"payment_method_id": "pm_card_visa"}, headers={"Authorization": f"Bearer {tok}"})
        assert r.status_code == 201, r.text
        ra = client.put(
            "/auth/shipping-address",
            json={
                "line": "1 MG Road", "city": "Bengaluru", "state": "Karnataka",
                "postcode": "560001", "country": "India", "phone": "9876543210",
            },
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert ra.status_code == 200, ra.text
    return {"seller": (st, seller), "buyer1": (b1t, buyer1), "buyer2": (b2t, buyer2)}


def auth(tok):
    return {"Authorization": f"Bearer {tok}"}


def make_live_stream_and_product(client, accounts, start="100", buy_now=None):
    seller_tok, _ = accounts["seller"]
    s = client.post("/streams", json={"title": "WS Room", "category": "Sneakers"}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    body = {"title": "WS Lot", "description": "ws test", "category": "Sneakers",
            "condition": "New", "starting_price": start}
    if buy_now:
        body["buy_now_price"] = buy_now
    p = client.post(f"/streams/{stream['id']}/products", json=body, headers=auth(seller_tok))
    assert p.status_code == 201, p.text
    return stream, p.json()


def recv(conn):
    while True:
        m = conn.receive_json()
        if m.get("type") != "viewer:count":
            return m

def ws(client, stream_id, token):
    return client.websocket_connect(f"/ws/stream/{stream_id}?token={token}")


def test_ws_requires_valid_token(client, accounts):
    stream, _ = make_live_stream_and_product(client, accounts)
    with pytest.raises(WebSocketDisconnect):
        with ws(client, stream["id"], "") as conn:
            recv(conn)
    with pytest.raises(WebSocketDisconnect):
        with ws(client, stream["id"], "not-a-real-token") as conn:
            recv(conn)


def test_chat_broadcasts_to_whole_room(client, accounts):
    stream, _ = make_live_stream_and_product(client, accounts)
    t1, b1 = accounts["buyer1"]
    t2, b2 = accounts["buyer2"]
    with ws(client, stream["id"], t1) as a, ws(client, stream["id"], t2) as b:
        hello_a = recv(a)
        assert hello_a["type"] == "connected" and hello_a["user_id"] == b1["id"]
        hello_b = recv(b)
        assert hello_b["type"] == "connected" and hello_b["user_id"] == b2["id"]
        assert hello_b["auction"] is None
        a.send_json({"type": "chat", "text": "hello room!"})
        got_a = recv(a)
        got_b = recv(b)
        for got in (got_a, got_b):
            assert got["type"] == "chat"
            assert got["text"] == "hello room!"
            assert got["user_id"] == b1["id"]
            assert got["username"] == b1["username"]


def test_chat_history_sent_to_late_joiner(client, accounts):
    stream, _ = make_live_stream_and_product(client, accounts)
    t1, b1 = accounts["buyer1"]
    seller_tok, _ = accounts["seller"]
    with ws(client, stream["id"], t1) as a:
        assert recv(a)["type"] == "connected"
        a.send_json({"type": "chat", "text": "before you arrived!"})
        got = recv(a)
        assert got["type"] == "chat" and got["text"] == "before you arrived!"
    # A user joining after that message still sees it via chat_history.
    with ws(client, stream["id"], seller_tok) as late:
        assert recv(late)["type"] == "connected"
        hist = recv(late)
        assert hist["type"] == "chat_history"
        texts = [m["text"] for m in hist["messages"]]
        usernames = [m["username"] for m in hist["messages"]]
        assert "before you arrived!" in texts
        assert b1["username"] in usernames


def test_product_qa_assistant_answers_in_room(client, accounts):
    stream, _product = make_live_stream_and_product(client, accounts)
    t1, b1 = accounts["buyer1"]
    t2, b2 = accounts["buyer2"]
    with ws(client, stream["id"], t1) as a, ws(client, stream["id"], t2) as b:
        assert recv(a)["type"] == "connected"
        assert recv(b)["type"] == "connected"

        def exchange(sender, other, text):
            sender.send_json({"type": "chat", "text": text})
            for conn in (a, b):
                got = recv(conn)
                assert got["type"] == "chat" and got["text"] == text
            replies = [recv(a), recv(b)]
            for reply in replies:
                assert reply["type"] == "chat"
                assert reply["username"] == "Product Assistant"
            return replies[0]["text"]

        # On-topic price question -> answer from the listing (starts at 100).
        ans = exchange(a, b, "What is the price?")
        assert "£100" in ans
        # Off-topic question -> polite redirect back to the product.
        ans = exchange(b, a, "What is your favourite food?")
        assert "only help with questions about this product" in ans
        # Plain chat -> no assistant reply (next message is our pong).
        a.send_json({"type": "chat", "text": "hello room"})
        assert recv(a)["text"] == "hello room"
        assert recv(b)["text"] == "hello room"
        a.send_json({"type": "ping"})
        assert recv(a)["type"] == "pong"


def test_pin_starts_countdown_and_expiry_settles_unsold(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts)
    seller_tok, _ = accounts["seller"]
    buyer_tok, _ = accounts["buyer1"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], buyer_tok) as bconn:
        recv(sconn); recv(bconn)  # connected
        sconn.send_json({"type": "pin_product", "product_id": product["id"], "duration_seconds": 2})
        started_s = recv(sconn)
        started_b = recv(bconn)
        for started in (started_s, started_b):
            assert started["type"] == "auction:started"
            assert started["product_id"] == product["id"]
            assert 0 < started["remaining_seconds"] <= 2.0
        ended = recv(bconn)
        assert ended["type"] == "auction:ended"
        assert ended["status"] == "unsold"
        assert ended["winner_id"] is None and ended["order_id"] is None
    final = client.get(f"/products/{product['id']}").json()
    assert final["status"] == "unsold"


def test_bid_rejections_over_websocket(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts)
    seller_tok, _ = accounts["seller"]
    buyer_tok, _ = accounts["buyer1"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], buyer_tok) as bconn:
        recv(sconn); recv(bconn)
        # buyer pinning is rejected (unicast error; seller browser also hears nothing else yet)
        bconn.send_json({"type": "pin_product", "product_id": product["id"], "duration_seconds": 30})
        err = recv(bconn)
        assert err["type"] == "error" and "seller" in err["detail"].lower()
        # seller pins properly for 30s
        sconn.send_json({"type": "pin_product", "product_id": product["id"], "duration_seconds": 30})
        assert recv(sconn)["type"] == "auction:started"
        assert recv(bconn)["type"] == "auction:started"
        # too-low bid rejected, price unchanged
        bconn.send_json({"type": "place_bid", "product_id": product["id"], "amount": "50"})
        err = recv(bconn)
        assert err["type"] == "error" and "exceed" in err["detail"].lower()
        # seller self-bid rejected
        sconn.send_json({"type": "place_bid", "product_id": product["id"], "amount": "150"})
        err = recv(sconn)
        assert err["type"] == "error" and "own products" in err["detail"]


def test_pin_default_duration_is_10_seconds(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts)
    seller_tok, _ = accounts["seller"]
    with ws(client, stream["id"], seller_tok) as sconn:
        recv(sconn)
        sconn.send_json({"type": "pin_product", "product_id": product["id"]})  # no duration -> default
        started = recv(sconn)
        assert started["type"] == "auction:started"
        assert 9.0 < started["remaining_seconds"] <= 10.0, started


def test_feed_broadcasts_stream_and_product_created(client, accounts):
    seller_tok, _ = accounts["seller"]
    with client.websocket_connect("/ws/feed") as feed:
        hello = feed.receive_json()
        assert hello["type"] == "feed_connected"
        r = client.post(
            "/streams",
            json={"title": "Feed Room", "category": "Sneakers"},
            headers=auth(seller_tok),
        )
        assert r.status_code == 201, r.text
        stream = r.json()
        msg = feed.receive_json()
        assert msg["type"] == "stream_created"
        assert msg["stream"]["id"] == stream["id"]
        assert msg["stream"]["title"] == "Feed Room"
        r = client.post(
            f"/streams/{stream['id']}/products",
            json={"title": "Feed Lot", "starting_price": "10"},
            headers=auth(seller_tok),
        )
        assert r.status_code == 201, r.text
        msg = feed.receive_json()
        assert msg["type"] == "product_created"
        assert msg["product"]["title"] == "Feed Lot"
        assert msg["product"]["stream_id"] == stream["id"]


def test_anti_sniping_extension_and_winner_at_expiry(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts, start="100")
    seller_tok, _ = accounts["seller"]
    b1_tok, buyer1 = accounts["buyer1"]
    b2_tok, buyer2 = accounts["buyer2"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, \
         ws(client, stream["id"], b1_tok) as c1, \
         ws(client, stream["id"], b2_tok) as c2:
        recv(sconn); recv(c1); recv(c2)
        sconn.send_json({"type": "pin_product", "product_id": pid, "duration_seconds": 3, "extension_seconds": 5, "window_seconds": 10})
        started = recv(c2)
        assert started["type"] == "auction:started"
        started_ends = datetime.fromisoformat(started["ends_at"])
        recv(sconn); recv(c1)  # drain their auction_started

        # Bid inside the final 5s (only ~3s left) -> +5s extension.
        c1.send_json({"type": "place_bid", "product_id": pid, "amount": "120"})
        placed = recv(c2)
        assert placed["type"] == "bid:placed" and float(placed["amount"]) == 120
        assert placed["extended"] is True
        delta = (datetime.fromisoformat(placed["ends_at"]) - started_ends).total_seconds()
        assert 4.0 <= delta <= 6.0, f"expected ~5s extension, got {delta}"
        ext = recv(c2)
        assert ext["type"] == "auction:extended" and ext["extension_seconds"] == 5
        # drain other sockets' copies of bid_placed + auction_extended
        for conn in (sconn, c1):
            assert recv(conn)["type"] == "bid:placed"
            assert recv(conn)["type"] == "auction:extended"

        # Buyer2 outbids with ~7s left (inside the <=10s anti-sniping window) -> extends again.
        c2.send_json({"type": "place_bid", "product_id": pid, "amount": "150"})
        placed2 = recv(c2)
        assert placed2["type"] == "bid:placed" and float(placed2["amount"]) == 150
        assert placed2["extended"] is True
        for conn in (sconn, c1):
            assert recv(conn)["type"] == "bid:placed"
            assert recv(conn)["type"] == "auction:extended"

        # Countdown (3s + 5s + 5s extensions) expires -> sold to buyer2 with an order.
        assert recv(c2)["type"] == "auction:extended"  # drain buyer2's copy
        ended = recv(c2)
        assert ended["type"] == "auction:ended"
        assert ended["status"] == "sold"
        assert ended["winner_id"] == buyer2["id"]
        assert float(ended["amount"]) == 150
        assert ended["order_id"] is not None
    orders = client.get("/orders", headers=auth(b2_tok)).json()
    mine = [o for o in orders if o["product_id"] == pid]
    assert len(mine) == 1 and float(mine[0]["amount"]) == 150


def test_bid_extends_by_default_unless_seller_disables(client, accounts):
    """Standard (non-sudden-death) rule: a bid inside the last 10s extends
    the deadline by 5s by default. An explicit extension_seconds=0 at
    start (the web app's default "Off") still disables it entirely."""
    stream, product = make_live_stream_and_product(client, accounts, start="100")
    seller_tok, _ = accounts["seller"]
    b1_tok, _buyer1 = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, \
         ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "pin_product", "product_id": pid, "duration_seconds": 3})
        started = recv(c1)
        assert started["type"] == "auction:started"
        started_ends = datetime.fromisoformat(started["ends_at"])
        recv(sconn)
        c1.send_json({"type": "place_bid", "product_id": pid, "amount": "120"})
        placed = recv(c1)
        assert placed["type"] == "bid:placed" and float(placed["amount"]) == 120
        assert placed.get("extended")
        delta = (datetime.fromisoformat(placed["ends_at"]) - started_ends).total_seconds()
        assert 4.0 < delta < 5.6, f"default anti-sniping should add ~5s, moved {delta}s"
        assert recv(sconn)["type"] == "bid:placed"

    stream2, product2 = make_live_stream_and_product(client, accounts, start="100")
    pid2 = product2["id"]
    with ws(client, stream2["id"], seller_tok) as sconn, \
         ws(client, stream2["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "pin_product", "product_id": pid2, "duration_seconds": 3,
                         "extension_seconds": 0})
        started = recv(c1)
        assert started["type"] == "auction:started"
        started_ends = datetime.fromisoformat(started["ends_at"])
        recv(sconn)
        c1.send_json({"type": "place_bid", "product_id": pid2, "amount": "120"})
        placed = recv(c1)
        assert placed["type"] == "bid:placed" and float(placed["amount"]) == 120
        assert not placed.get("extended")
        delta = (datetime.fromisoformat(placed["ends_at"]) - started_ends).total_seconds()
        assert abs(delta) < 0.5, f"explicit extension 0 must not move timer, moved {delta}s"
        assert recv(sconn)["type"] == "bid:placed"


def test_place_bid_atomic_concurrent_threads(tmp_path):
    """DB-layer race: many threads bid at once; the price must end at the
    maximum bid and accepted bids must be strictly increasing (a lower
    concurrent bid can never overwrite a higher one)."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'race.db'}",
        connect_args={"timeout": 30, "check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine)
    Factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    db = Factory()
    seller = User(email="race-seller@test.com", username="raceseller", full_name="S",
                  hashed_password="x", role="seller")
    db.add(seller); db.commit(); db.refresh(seller)
    stream = Stream(seller_id=seller.id, title="Race", category="Sneakers")
    db.add(stream); db.commit(); db.refresh(stream)
    product = Product(stream_id=stream.id, seller_id=seller.id, title="Race Lot",
                      starting_price=100, current_price=100,
                      status=ProductStatus.LIVE, queue_position=0)
    db.add(product); db.commit(); db.refresh(product)
    pid = product.id
    bidder_ids = []
    for i in range(4):
        u = User(email=f"race-b{i}@test.com", username=f"raceb{i}", full_name="B",
                 hashed_password="x", role="buyer",
                 shipping_address='{"line": "1 MG Road", "city": "Bengaluru", '
                                  '"state": "Karnataka", "postcode": "560001", '
                                  '"country": "India", "phone": "9876543210"}')
        db.add(u); db.commit(); db.refresh(u)
        bidder_ids.append(u.id)
        db.add(PaymentMethod(user_id=u.id, provider="stripe_fake",
                             provider_payment_method_id=f"pm_card_visa_race{i}",
                             provider_customer_id=f"cus_test_{u.id}",
                             brand="visa", last4="4242", is_default=True))
        db.commit()
    db.close()

    # Spaced by the minimum increment at this price (£2 at £100+) so the
    # maximum bid is always acceptable whenever its thread runs.
    amounts = list(range(102, 125, 2))  # 102, 104, ..., 124
    random.Random(42).shuffle(amounts)
    outcomes: dict[int, str] = {}
    guard = threading.Lock()

    def worker(amount):
        user_id = bidder_ids[amount % len(bidder_ids)]
        for _attempt in range(60):
            try:
                place_bid_atomic(Factory, product_id=pid, user_id=user_id,
                                 amount=amount)
                with guard:
                    outcomes[amount] = "accepted"
                return
            except BidRejected:
                with guard:
                    outcomes[amount] = "rejected"
                return
            except Exception:
                time.sleep(0.03)  # sqlite "database is locked" -> retry the tx
        with guard:
            outcomes[amount] = "error"

    threads = [threading.Thread(target=worker, args=(a,)) for a in amounts]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)

    db = Factory()
    final = db.get(Product, pid)
    accepted = db.scalars(
        select(Bid.amount).where(Bid.product_id == pid).order_by(Bid.id)
    ).all()
    db.close()

    assert outcomes[124] == "accepted", outcomes
    assert float(final.current_price) == 124, final.current_price
    accepted_f = [float(a) for a in accepted]
    assert accepted_f, "expected at least the winning bid"
    assert accepted_f[-1] == 124
    assert all(b > a for a, b in zip(accepted_f, accepted_f[1:])), accepted_f
    assert max(accepted_f) == 124


# --------------------------------------------------------------------------
# Phase 3 live extras: pre-bids, cancel auction, flash sale, offers,
# giveaways, end show.
# --------------------------------------------------------------------------

def _make_product(client, accounts, stream_title="P3 Room", **overrides):
    seller_tok, _ = accounts["seller"]
    s = client.post("/streams", json={"title": stream_title, "category": "Collectibles"}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    body = {"title": "P3 Lot", "description": "phase3", "category": "Collectibles",
            "condition": "New", "starting_price": "100"}
    body.update(overrides)
    p = client.post(f"/streams/{stream['id']}/products", json=body, headers=auth(seller_tok))
    assert p.status_code == 201, p.text
    return stream, p.json()


def test_pre_bids_then_start_at_highest_pre_bid(client, accounts):
    stream, product = _make_product(client, accounts, allow_pre_bids=True)
    seller_tok, _ = accounts["seller"]
    b1_tok, _ = accounts["buyer1"]
    b2_tok, _ = accounts["buyer2"]
    pid = product["id"]
    # Pre-bids on a queued product (REST) update the current price.
    r = client.post(f"/products/{pid}/bids", json={"amount": "120"}, headers=auth(b1_tok))
    assert r.status_code == 201, r.text
    r = client.post(f"/products/{pid}/bids", json={"amount": "135"}, headers=auth(b2_tok))
    assert r.status_code == 201, r.text
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "start_auction", "product_id": pid, "duration_seconds": 30})
        started = recv(c1)
        assert started["type"] == "auction:started"
        assert float(started["current_price"]) == 135  # starts at highest pre-bid


def test_cancel_auction_returns_to_queue_no_order(client, accounts):
    stream, product = _make_product(client, accounts)
    seller_tok, _ = accounts["seller"]
    b1_tok, _ = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "pin_product", "product_id": pid, "duration_seconds": 30})
        recv(c1); recv(sconn)
        c1.send_json({"type": "place_bid", "product_id": pid, "amount": "150"})
        assert recv(c1)["type"] == "bid:placed"
        recv(sconn)
        sconn.send_json({"type": "cancel_auction", "product_id": pid})
        cancelled = recv(c1)
        assert cancelled["type"] == "auction:cancelled"
    final = client.get(f"/products/{pid}").json()
    assert final["status"] == "queued" and float(final["current_price"]) == 100
    assert client.get(f"/products/{pid}/bids").json() == []
    orders = client.get("/orders", headers=auth(b1_tok)).json()
    assert [o for o in orders if o["product_id"] == pid] == []


def test_flash_sale_price_applies_to_buy_now(client, accounts):
    stream, product = _make_product(
        client, accounts, listing_type="buy_now", buy_now_price="200", stock=2, flash_sale=True,
    )
    seller_tok, _ = accounts["seller"]
    b1_tok, _ = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "flash_sale", "product_id": pid, "percent": 25, "duration_seconds": 120})
        upd = recv(c1)
        assert upd["type"] == "store:updated"
        assert float(upd["product"]["flash_price"]) == 150
        recv(sconn)
        c1.send_json({"type": "buy_now", "product_id": pid})
        claimed = recv(c1)
        assert claimed["type"] == "buy_now:claimed" and float(claimed["price"]) == 150
        assert claimed["stock_remaining"] == 1


def test_offer_decline_then_accept_creates_order(client, accounts):
    stream, product = _make_product(
        client, accounts, listing_type="buy_now", buy_now_price="200", stock=2, accept_offers=True,
    )
    seller_tok, _ = accounts["seller"]
    b1_tok, buyer1 = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        c1.send_json({"type": "make_offer", "product_id": pid, "amount": "150"})
        created = recv(sconn)
        assert created["type"] == "offer:created"
        offer1 = created["offer"]["id"]
        recv(c1)
        sconn.send_json({"type": "decline_offer", "offer_id": offer1})
        declined = recv(c1)
        assert declined["type"] == "offer:updated" and declined["offer"]["status"] == "declined"
        recv(sconn)
        c1.send_json({"type": "make_offer", "product_id": pid, "amount": "160"})
        created2 = recv(sconn)
        offer2 = created2["offer"]["id"]
        recv(c1)
        sconn.send_json({"type": "accept_offer", "offer_id": offer2})
        updated = recv(c1)
        assert updated["type"] == "offer:updated" and updated["offer"]["status"] == "accepted"
        claimed = recv(c1)
        assert claimed["type"] == "buy_now:claimed" and float(claimed["price"]) == 160
    final = client.get(f"/products/{pid}").json()
    assert final["stock"] == 1
    orders = client.get("/orders", headers=auth(b1_tok)).json()
    mine = [o for o in orders if o["product_id"] == pid]
    assert len(mine) == 1 and float(mine[0]["amount"]) == 160


def test_giveaway_random_winner_and_no_entrant_case(client, accounts):
    stream, product = _make_product(
        client, accounts, listing_type="giveaway", starting_price="1", stock=1,
    )
    seller_tok, _ = accounts["seller"]
    # Giveaways start/enter only while the show is live now.
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"}, headers=auth(seller_tok))
    assert r.status_code == 200, r.text
    b1_tok, buyer1 = accounts["buyer1"]
    b2_tok, buyer2 = accounts["buyer2"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, \
         ws(client, stream["id"], b1_tok) as c1, \
         ws(client, stream["id"], b2_tok) as c2:
        recv(sconn); recv(c1); recv(c2)
        sconn.send_json({"type": "giveaway_start", "product_id": pid, "duration_seconds": 2})
        for conn in (sconn, c1, c2):
            assert recv(conn)["type"] == "giveaway:started"
        for conn in (sconn, c1, c2):
            assert recv(conn)["type"] == "store:updated"
        c1.send_json({"type": "giveaway_enter", "product_id": pid})
        for conn in (sconn, c1, c2):
            assert recv(conn)["type"] == "giveaway:entered"
        c2.send_json({"type": "giveaway_enter", "product_id": pid})
        for conn in (sconn, c1, c2):
            assert recv(conn)["type"] == "giveaway:entered"
        winner_msg = recv(c1)
        assert winner_msg["type"] == "giveaway:winner"
        assert winner_msg["winner_id"] in (buyer1["id"], buyer2["id"])
        winner_tok = b1_tok if winner_msg["winner_id"] == buyer1["id"] else b2_tok
        orders = client.get("/orders", headers=auth(winner_tok)).json()
        mine = [o for o in orders if o["product_id"] == pid]
        assert len(mine) == 1 and float(mine[0]["amount"]) == 0
        assert mine[0]["payment_status"] == "free_giveaway"
    final = client.get(f"/products/{pid}").json()
    assert final["stock"] == 0 and final["status"] == "sold"

    # No entrants: ends with no winner, product returns to the queue.
    stream2, product2 = _make_product(client, accounts, stream_title="P3 Empty Giveaway",
                                      listing_type="giveaway", starting_price="1", stock=1)
    r = client.patch(f"/streams/{stream2['id']}/status", json={"status": "live"}, headers=auth(seller_tok))
    assert r.status_code == 200, r.text
    pid2 = product2["id"]
    with ws(client, stream2["id"], seller_tok) as sconn, ws(client, stream2["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "giveaway_start", "product_id": pid2, "duration_seconds": 2})
        recv(sconn); recv(c1)  # giveaway:started
        recv(sconn); recv(c1)  # store:updated
        ended = recv(c1)
        assert ended["type"] == "giveaway:ended" and ended["winner_id"] is None
    final2 = client.get(f"/products/{pid2}").json()
    assert final2["stock"] == 1 and final2["status"] == "queued"


def test_end_show_cancels_running_auction_no_order(client, accounts):
    stream, product = _make_product(client, accounts)
    seller_tok, _ = accounts["seller"]
    b1_tok, _ = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "pin_product", "product_id": pid, "duration_seconds": 30})
        recv(c1); recv(sconn)
        c1.send_json({"type": "place_bid", "product_id": pid, "amount": "150"})
        assert recv(c1)["type"] == "bid:placed"
        recv(sconn)
        sconn.send_json({"type": "end_show"})
        ended = recv(c1)
        assert ended["type"] == "show:ended"
    final = client.get(f"/products/{pid}").json()
    assert final["status"] == "queued" and float(final["current_price"]) == 100
    assert client.get(f"/products/{pid}/bids").json() == []
    orders = client.get("/orders", headers=auth(b1_tok)).json()
    assert [o for o in orders if o["product_id"] == pid] == []
    assert client.get(f"/streams/{stream['id']}").json()["status"] == "ended"


# --------------------------------------------------------------------------
# Sequential workflow: pin (showcase) -> start (timer) -> sold -> next item,
# sudden-death mode, and fixed-price Buy It Now stock.
# --------------------------------------------------------------------------

def test_pin_item_showcases_without_timer_then_start_auction(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts, start="100")
    seller_tok, _ = accounts["seller"]
    buyer_tok, _ = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], buyer_tok) as bconn:
        recv(sconn); recv(bconn)
        # Pin only: item:pinned, status pinned, no ends_at / timer.
        sconn.send_json({"type": "pin_item", "product_id": pid})
        pinned = recv(bconn)
        assert pinned["type"] == "item:pinned" and pinned["product_id"] == pid
        assert pinned["product"]["status"] == "pinned"
        assert pinned["product"]["auction_ends_at"] is None
        recv(sconn)  # drain seller copy
        # Bids are rejected while merely showcasing.
        bconn.send_json({"type": "place_bid", "product_id": pid, "amount": "150"})
        err = recv(bconn)
        assert err["type"] == "error" and "not open" in err["detail"]
        # Start a 10s standard auction.
        sconn.send_json({"type": "start_auction", "product_id": pid, "duration_seconds": 10, "sudden_death": False})
        started = recv(bconn)
        assert started["type"] == "auction:started"
        assert started["sudden_death"] is False and started["mode"] == "standard"
        assert 9.0 < started["remaining_seconds"] <= 10.0
        assert started["server_time"] > 0 and started["ends_at"]
        recv(sconn)  # drain seller copy
        # A late joiner resyncs: connected carries the running auction.
        with ws(client, stream["id"], buyer_tok) as late:
            hello = recv(late)
            assert hello["type"] == "connected"
            assert hello["auction"] is not None
            assert hello["auction"]["product_id"] == pid
            assert hello["auction"]["ends_at"] == started["ends_at"]


def test_sudden_death_never_extends_and_ends_on_time(client, accounts):
    stream, product = make_live_stream_and_product(client, accounts, start="100")
    seller_tok, _ = accounts["seller"]
    b1_tok, buyer1 = accounts["buyer1"]
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({"type": "start_auction", "product_id": pid, "duration_seconds": 3, "sudden_death": True})
        started = recv(c1)
        assert started["type"] == "auction:started"
        assert started["sudden_death"] is True and started["is_sudden_death"] is True
        assert started["mode"] == "sudden_death"
        recv(sconn)
        started_ends = datetime.fromisoformat(started["ends_at"])
        # Bid with ~3s left: sudden death must NOT extend the deadline.
        c1.send_json({"type": "place_bid", "product_id": pid, "amount": "120"})
        placed = recv(c1)
        assert placed["type"] == "bid:placed" and placed["extended"] is False
        assert datetime.fromisoformat(placed["ends_at"]) == started_ends
        recv(sconn)  # drain seller bid copy
        ended = recv(c1)
        assert ended["type"] == "auction:ended"
        assert ended["status"] == "sold" and ended["winner_id"] == buyer1["id"]
        assert ended["winner_username"] == buyer1["username"]
        assert float(ended["amount"]) == 120


def test_buy_now_stock_decrements_and_sells_out(client, accounts):
    seller_tok, _ = accounts["seller"]
    buyer_tok, buyer1 = accounts["buyer1"]
    s = client.post("/streams", json={"title": "BuyNow Room", "category": "Sneakers"}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    p = client.post(
        f"/streams/{stream['id']}/products",
        json={
            "title": "Fixed Price Hoodie", "category": "Fashion", "condition": "New",
            "starting_price": "80", "buy_now_price": "80",
            "listing_type": "buy_now", "stock": 2,
        },
        headers=auth(seller_tok),
    )
    assert p.status_code == 201, p.text
    product = p.json()
    assert product["listing_type"] == "buy_now" and product["stock"] == 2
    pid = product["id"]
    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], buyer_tok) as bconn:
        recv(sconn); recv(bconn)
        # First purchase: stock 2 -> 1, still available.
        bconn.send_json({"type": "buy_now", "product_id": pid})
        claimed = recv(bconn)
        assert claimed["type"] == "buy_now:claimed"
        assert claimed["stock_remaining"] == 1 and float(claimed["price"]) == 80
        recv(bconn)  # store:updated copy
        recv(sconn)  # claimed copy
        recv(sconn)  # store:updated copy
        # Second purchase (other buyer account reuses buyer1): stock 0 -> sold.
        bconn.send_json({"type": "buy_now", "product_id": pid})
        claimed2 = recv(bconn)
        assert claimed2["type"] == "buy_now:claimed" and claimed2["stock_remaining"] == 0
        recv(bconn)  # store:updated copy
        recv(sconn); recv(sconn)
        # Third purchase rejected: out of stock.
        bconn.send_json({"type": "buy_now", "product_id": pid})
        err = recv(bconn)
        assert err["type"] == "error" and "stock" in err["detail"].lower()
    final = client.get(f"/products/{pid}").json()
    assert final["stock"] == 0 and final["status"] == "sold"
    orders = client.get("/orders", headers=auth(buyer_tok)).json()
    mine = [o for o in orders if o["product_id"] == pid]
    assert len(mine) == 2 and all(float(o["amount"]) == 80 for o in mine)


def test_stage_mode_broadcast_and_connected_resync(client, accounts):
    stream, product = _make_product(client, accounts, stream_title='StageMode Room')
    seller_tok, _ = accounts['seller']
    b1_tok, _ = accounts['buyer1']
    with ws(client, stream['id'], seller_tok) as sconn, ws(client, stream['id'], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({'type': 'stage_mode', 'mode': 'camera'})
        m = recv(c1)
        assert m['type'] == 'stage:mode' and m['mode'] == 'camera'
        recv(sconn)
        sconn.send_json({'type': 'stage_mode', 'mode': 'image'})
        m2 = recv(c1)
        assert m2['type'] == 'stage:mode' and m2['mode'] == 'image'
        recv(sconn)
    # Late joiner learns the current stage mode from the connected payload.
    with ws(client, stream['id'], b1_tok) as late:
        first = recv(late)
        assert first['type'] == 'connected' and first.get('stage_mode') == 'image'


def test_batch_lot_number_fields_roundtrip(client, accounts):
    seller_tok, _ = accounts['seller']
    b1_tok, _ = accounts['buyer1']
    s = client.post('/streams', json={'title': 'Batch Room', 'category': 'Collectibles'}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    created = []
    for i in (1, 2, 3):
        p = client.post(f"/streams/{stream['id']}/products", json={
            'title': f'Batch Card #{i}', 'description': 'batch', 'category': 'Collectibles',
            'condition': 'New', 'starting_price': '10',
            'lot_number': i, 'lot_total': 3,
        }, headers=auth(seller_tok))
        assert p.status_code == 201, p.text
        created.append(p.json())
    assert [c['lot_number'] for c in created] == [1, 2, 3]
    assert all(c['lot_total'] == 3 and c['stock'] == 1 for c in created)
    # Pinned payload (and therefore the buyer badge) carries the numbers.
    with ws(client, stream['id'], seller_tok) as sconn, ws(client, stream['id'], b1_tok) as c1:
        recv(sconn); recv(c1)
        sconn.send_json({'type': 'pin_item', 'product_id': created[1]['id']})
        pinned = recv(c1)
        assert pinned['type'] == 'item:pinned'
        assert pinned['product']['lot_number'] == 2 and pinned['product']['lot_total'] == 3
        recv(sconn)


def test_change_email_requires_password_and_uniqueness(client, accounts):
    tok, user = register(client, "emailchange@example.com", "emailchanger", "buyer")
    # Wrong password -> 401, email unchanged.
    r = client.patch("/auth/me", json={"email": "newemail@example.com", "current_password": "wrong-password"}, headers=auth(tok))
    assert r.status_code == 401, r.text
    # Correct password -> email updated, login with new email works.
    r = client.patch("/auth/me", json={"email": "newemail@example.com", "current_password": "password123"}, headers=auth(tok))
    assert r.status_code == 200, r.text
    assert r.json()["email"] == "newemail@example.com"
    login = client.post("/auth/login", json={"email": "newemail@example.com", "password": "password123"})
    assert login.status_code == 200, login.text
    # Email login is case-insensitive (mobile keyboards autocapitalize).
    upper = client.post("/auth/login", json={"email": "NEWEMAIL@EXAMPLE.COM", "password": "password123"})
    assert upper.status_code == 200, upper.text
    # Duplicate email -> 409.
    tok2, _ = register(client, "emailother@example.com", "emailother", "buyer")
    r = client.patch("/auth/me", json={"email": "newemail@example.com", "current_password": "password123"}, headers=auth(tok2))
    assert r.status_code == 409, r.text


def test_stream_payload_includes_seller_identity(client, accounts):
    seller_tok, seller = accounts["seller"]
    s = client.post("/streams", json={"title": "Identity Room", "category": "Collectibles"}, headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    assert stream["seller_username"] == "wsseller"
    assert stream["seller_name"] == "wsseller"
    listed = client.get("/streams").json()
    mine = [x for x in listed if x["id"] == stream["id"]]
    assert mine and mine[0]["seller_username"] == "wsseller"


def test_admin_endpoints_require_admin_and_list_users(client, accounts):
    seller_tok, seller = accounts["seller"]
    b2_tok, _ = accounts["buyer2"]
    # Non-admins are rejected.
    assert client.get("/admin/stats", headers=auth(b2_tok)).status_code == 403
    assert client.get("/admin/users", headers=auth(b2_tok)).status_code == 403
    # The startup-seeded admin account (default demo credentials) works.
    login = client.post("/auth/login", json={"email": "admin@whatnot-clone.app", "password": "Admin12345"})
    assert login.status_code == 200, login.text
    assert login.json()["user"]["is_admin"] is True
    b1_tok = login.json()["access_token"]
    stats = client.get("/admin/stats", headers=auth(b1_tok))
    assert stats.status_code == 200, stats.text
    body = stats.json()
    assert body["users"] >= 3 and body["admins"] >= 1 and "gross_sales" in body
    users = client.get("/admin/users?q=wsseller", headers=auth(b1_tok))
    assert users.status_code == 200, users.text
    rows = users.json()
    assert len(rows) == 1 and rows[0]["username"] == "wsseller" and rows[0]["role"] == "seller"
    # Admin accounts never appear in the buyer/seller lists.
    sellers_list = client.get("/admin/users?role=seller", headers=auth(b1_tok)).json()
    assert all(not u["is_admin"] for u in sellers_list)
    buyers_today_stats = client.get("/admin/stats", headers=auth(b1_tok)).json()
    assert buyers_today_stats["sellers"] == len(sellers_list)
    assert "products_count" in rows[0] and "total_earned" in rows[0]
    detail = client.get(f"/admin/users/{seller['id']}", headers=auth(b1_tok))
    assert detail.status_code == 200, detail.text
    assert detail.json()["email"] == seller["email"]
    assert client.get("/admin/users/999999", headers=auth(b1_tok)).status_code == 404


def test_viewer_count_excludes_seller(client, accounts):
    """Real presence: seller alone counts 0, one buyer watching counts 1,
    and the count drops back to 0 when that buyer leaves."""
    stream, _ = make_live_stream_and_product(client, accounts)
    st, _seller = accounts["seller"]
    b1t, _b1 = accounts["buyer1"]

    def recv_viewer_count(conn):
        while True:
            m = conn.receive_json()
            if m.get("type") == "viewer:count":
                return m["viewer_count"]

    with ws(client, stream["id"], st) as seller_conn:
        hello = recv(seller_conn)
        assert hello["type"] == "connected"
        assert hello["viewer_count"] == 0  # seller alone is not a viewer
        assert recv_viewer_count(seller_conn) == 0  # drain own-join broadcast
        with ws(client, stream["id"], b1t) as buyer_conn:
            assert recv_viewer_count(seller_conn) == 1
            hello_b = recv(buyer_conn)
            assert hello_b["viewer_count"] == 1
        assert recv_viewer_count(seller_conn) == 0


def _recv_until(conn, mtype, product_id=None, max_frames=40):
    """Receive frames (skipping viewer:count) until the wanted type/product."""
    for _ in range(max_frames):
        m = recv(conn)
        if m.get("type") == mtype and (product_id is None or m.get("product_id") == product_id):
            return m
    raise AssertionError(f"did not receive {mtype} for product {product_id}")


def test_sequential_roll_auto_starts_next_items(client, accounts):
    """Server-authoritative durations + sequential roll over WS:
    item1 (2s, extension off) sold -> item2 (3s, saved sudden-death)
    auto-starts -> sold -> item3 (2s) auto-starts -> unsold at expiry ->
    queue:finished. No seller taps between items."""
    seller_tok, _seller = accounts["seller"]
    b1_tok, buyer1 = accounts["buyer1"]
    s = client.post("/streams", json={"title": "Seq Roll", "category": "Sneakers", "sequential": True, "lot_count": 3},
                    headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    assert stream["sequential"] is True
    r = client.patch(f"/streams/{stream['id']}/status", json={"status": "live"}, headers=auth(seller_tok))
    assert r.status_code == 200, r.text
    items = []
    for i, (dur, sudden) in enumerate([(2, False), (3, True), (2, False)]):
        p = client.post(
            f"/streams/{stream['id']}/products",
            json={"title": f"Seq Lot {i + 1}", "category": "Sneakers", "starting_price": "100",
                  "duration_seconds": dur, "sudden_death": sudden, "queue_position": i},
            headers=auth(seller_tok),
        )
        assert p.status_code == 201, p.text
        body = p.json()
        assert body["duration_seconds"] == dur and body["sudden_death"] is sudden
        items.append(body)
    p1, p2, p3 = (i["id"] for i in items)

    with ws(client, stream["id"], seller_tok) as sconn, ws(client, stream["id"], b1_tok) as bconn:
        recv(sconn); recv(bconn)
        # Start item 1 with NO duration in the message: server uses its
        # saved 2s. extension_seconds=0 keeps this deterministic (the
        # default standard rule would extend on a late bid).
        sconn.send_json({"type": "start_auction", "product_id": p1, "extension_seconds": 0})
        started1 = _recv_until(bconn, "auction:started", p1)
        assert 1.0 < started1["remaining_seconds"] <= 2.05
        bconn.send_json({"type": "place_bid", "product_id": p1, "amount": "120"})
        _recv_until(bconn, "bid:placed", p1)
        ended1 = _recv_until(bconn, "auction:ended", p1)
        assert ended1["status"] == "sold" and ended1["winner_id"] == buyer1["id"]
        assert ended1["next_product_id"] == p2
        # Next lot is READY/waiting (pinned, no countdown, no auto-start).
        assert ended1.get("next_auction") is None
        assert ended1["next_product"]["status"] == "pinned"
        # Bids are rejected until the seller starts Lot 2.
        bconn.send_json({"type": "place_bid", "product_id": p2, "amount": "130"})
        err = _recv_until(bconn, "error")
        assert "start this lot soon" in err["detail"]
        # Seller taps Start Lot 2 (saved 3s + sudden-death drive it).
        sconn.send_json({"type": "start_auction", "product_id": p2})
        started2 = _recv_until(bconn, "auction:started", p2)
        assert 2.0 < started2["remaining_seconds"] <= 3.05
        assert started2["sudden_death"] is True and started2["mode"] == "sudden_death"
        bconn.send_json({"type": "place_bid", "product_id": p2, "amount": "130"})
        placed2 = _recv_until(bconn, "bid:placed", p2)
        assert placed2["extended"] is False
        assert placed2["ends_at"] == started2["ends_at"]  # sudden death: no extension
        ended2 = _recv_until(bconn, "auction:ended", p2)
        assert ended2["status"] == "sold" and ended2["next_product_id"] == p3
        assert ended2["next_product"]["status"] == "pinned"
        sconn.send_json({"type": "start_auction", "product_id": p3})
        started3 = _recv_until(bconn, "auction:started", p3)
        assert 1.0 < started3["remaining_seconds"] <= 2.05
        # No bid on item 3: unsold at expiry, then the queue is finished.
        ended3 = _recv_until(bconn, "auction:ended", p3)
        assert ended3["status"] == "unsold" and ended3["winner_id"] is None
        assert ended3["next_product_id"] is None
        finished = _recv_until(bconn, "queue:finished")
        assert finished["stream_id"] == stream["id"]

    products = {p["id"]: p for p in client.get(f"/streams/{stream['id']}/products").json()}
    assert products[p1]["status"] == "sold"
    assert products[p2]["status"] == "sold"
    assert products[p3]["status"] == "unsold"
    orders = [o for o in client.get("/orders", headers=auth(b1_tok)).json()
              if o["product_id"] in (p1, p2, p3)]
    assert {o["product_id"] for o in orders} == {p1, p2}
    amounts = {o["product_id"]: float(o["amount"]) for o in orders}
    assert amounts[p1] == 120 and amounts[p2] == 130


def test_expiry_sweeper_settles_and_rolls_without_any_socket(client, accounts, monkeypatch):
    """Safety net: an auction started over REST (no WS countdown task,
    nobody in the room) still auto-closes at its deadline and rolls to
    the next queued item via the background expiry sweeper."""
    from app.config import settings as _settings

    monkeypatch.setattr(_settings, "EXPIRY_SWEEPER_ENABLED", True)
    seller_tok, _seller = accounts["seller"]
    s = client.post("/streams", json={"title": "Sweeper Room", "category": "Sneakers", "sequential": True, "lot_count": 2},
                    headers=auth(seller_tok))
    assert s.status_code == 201, s.text
    stream = s.json()
    assert client.patch(f"/streams/{stream['id']}/status", json={"status": "live"},
                        headers=auth(seller_tok)).status_code == 200
    p1 = client.post(f"/streams/{stream['id']}/products", json={
        "title": "Sweep 1", "category": "Sneakers", "starting_price": "100",
        "duration_seconds": 1, "sudden_death": True, "queue_position": 0}, headers=auth(seller_tok)).json()
    p2 = client.post(f"/streams/{stream['id']}/products", json={
        "title": "Sweep 2", "category": "Sneakers", "starting_price": "100",
        "duration_seconds": 30, "queue_position": 1}, headers=auth(seller_tok)).json()
    # Touch a room socket once so the sweeper is running, then leave.
    with ws(client, stream["id"], seller_tok) as sconn:
        recv(sconn)
    r = client.patch(f"/products/{p1['id']}/status", json={"status": "live"}, headers=auth(seller_tok))
    assert r.status_code == 200 and r.json()["auction_ends_at"] is not None
    time.sleep(3.2)  # past the 1s deadline + a sweeper cycle; no reads yet
    products = {p["id"]: p for p in client.get(f"/streams/{stream['id']}/products").json()}
    assert products[p1["id"]]["status"] == "unsold"
    assert products[p2["id"]]["status"] == "pinned"  # readied without any seller tap

