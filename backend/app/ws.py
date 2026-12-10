"""Real-time stream rooms over WebSockets: /ws/stream/{stream_id}

Protocol (JSON messages, JWT via ?token=<access_token>):

Client -> server
  {"type": "chat", "text": "..."}                          broadcast to room
  {"type": "pin_product", "product_id": 1,
   "duration_seconds": 30}                                 seller only: calls
                                                             the product live
                                                             and (re)starts its
                                                             countdown timer
  {"type": "place_bid", "product_id": 1, "amount": "120"}  atomic bid (below)
  {"type": "ping"}

Server -> client
  {"type": "connected", "stream_id": ..., "user_id": ...,
   "auction": {...} | null}
  {"type": "chat", "user_id": ..., "username": ..., "text": ..., "created_at": ...}
  {"type": "auction_started", "product_id": ..., "current_price": ...,
   "ends_at": ..., "remaining_seconds": ...}
  {"type": "bid_placed", "product_id": ..., "bid_id": ..., "user_id": ...,
   "amount": ..., "current_price": ..., "ends_at": ..., "extended": bool}
  {"type": "auction_extended", "product_id": ..., "ends_at": ...,
   "remaining_seconds": ..., "extension_seconds": 5}
  {"type": "auction_ended", "product_id": ..., "status": "sold"|"unsold",
   "winner_id": ..., "winning_bid_id": ..., "amount": ..., "order_id": ...}
  {"type": "error", "detail": ...}        (unicast to the sender only)
  {"type": "pong"}

Atomic bids
-----------
`place_bid_atomic` runs in one transaction per bid:
  1. SELECT the product row FOR UPDATE (PostgreSQL row-level lock;
     serializes writers on that product across all app processes).
  2. An atomic compare-and-swap UPDATE ... WHERE current_price <
     :amount additionally guarantees the stored price can never move
     backwards, even if a lock is unavailable (e.g. SQLite) — a stale
     low bid matches 0 rows and is rejected instead of overwriting.
  3. Insert the Bid row, sync current_price, and if the amount reaches
     buy_now_price settle (create the Order) in the same transaction.
Anti-sniping: a bid accepted while the pinned countdown has <= 5s left
pushes the deadline out by 5 seconds (per-stream asyncio lock keeps the
in-memory timer and the DB transaction from racing settlement).
"""

import asyncio
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from sqlalchemy import select, update

from app.database import get_session_factory
from app.events import feed_manager, product_payload
from app.models import Bid, PaymentMethod, Product, ProductStatus, Role, Stream, User
from app.payments import charge_winner
from app.product_qa import PRODUCT_QA_USERNAME, answer_product_question, is_product_question
from app.routers.auction import _close_product
from app.security import user_from_token

ANTI_SNIPING_WINDOW_SECONDS = 5.0
ANTI_SNIPING_EXTENSION_SECONDS = 5.0
DEFAULT_AUCTION_DURATION_SECONDS = 30.0

router = APIRouter(tags=["websockets"])


class BidRejected(Exception):
    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


# --------------------------------------------------------------------------
# Connection manager + per-stream auction state (in-process)
# --------------------------------------------------------------------------

@dataclass
class AuctionState:
    product_id: int
    ends_at_monotonic: float
    task: asyncio.Task | None = None

    def remaining(self) -> float:
        return self.ends_at_monotonic - time.monotonic()

    def ends_at_iso(self) -> str:
        return (
            datetime.now(timezone.utc) + timedelta(seconds=max(0.0, self.remaining()))
        ).isoformat()


class ConnectionManager:
    def __init__(self) -> None:
        self._rooms: dict[int, set[WebSocket]] = {}
        # Recent chat per room (in-memory, like the auction timers): a
        # late joiner is replayed the last CHAT_HISTORY_LIMIT messages so
        # they can see what was said before they arrived.
        self._chat_history: dict[int, list[dict]] = {}

    def append_chat(self, stream_id: int, payload: dict) -> None:
        history = self._chat_history.setdefault(stream_id, [])
        history.append(payload)
        if len(history) > 100:
            self._chat_history[stream_id] = history[-100:]

    def chat_history(self, stream_id: int) -> list[dict]:
        return list(self._chat_history.get(stream_id, []))

    async def connect(self, stream_id: int, ws: WebSocket) -> None:
        await ws.accept()
        self._rooms.setdefault(stream_id, set()).add(ws)

    def disconnect(self, stream_id: int, ws: WebSocket) -> None:
        room = self._rooms.get(stream_id)
        if room:
            room.discard(ws)
            if not room:
                self._rooms.pop(stream_id, None)

    async def broadcast(self, stream_id: int, payload: dict) -> None:
        for ws in list(self._rooms.get(stream_id, set())):
            try:
                await ws.send_json(payload)
            except Exception:
                self.disconnect(stream_id, ws)


manager = ConnectionManager()
_auctions: dict[int, AuctionState] = {}
_stream_locks: dict[int, asyncio.Lock] = {}
_product_qa_last: dict[tuple[int, int], float] = {}  # (stream_id, user_id) -> monotonic time


def _current_product_dict(session_factory, stream_id: int) -> dict | None:
    """Listing fields for the lot the Product Assistant should talk about:
    the pinned auction product if any, else the first live/queued lot."""
    db = session_factory()
    try:
        stream = db.get(Stream, stream_id)
        if stream is None:
            return None
        products = db.scalars(
            select(Product)
            .where(Product.stream_id == stream_id)
            .order_by(Product.queue_position)
        ).all()
        if not products:
            return None
        product = None
        state = _auctions.get(stream_id)
        if state is not None:
            product = next((p for p in products if p.id == state.product_id), None)
        if product is None:
            product = (
                next((p for p in products if p.status == ProductStatus.LIVE), None)
                or next((p for p in products if p.status == ProductStatus.QUEUED), None)
                or products[0]
            )
        seller = db.get(User, stream.seller_id)
        return {
            "title": product.title,
            "description": product.description,
            "category": product.category,
            "condition": product.condition,
            "current_price": str(product.current_price),
            "buy_now_price": str(product.buy_now_price) if product.buy_now_price is not None else None,
            "status": product.status.value,
            "seller_name": (seller.full_name or seller.username) if seller else None,
        }
    finally:
        db.close()


def _stream_lock(stream_id: int) -> asyncio.Lock:
    return _stream_locks.setdefault(stream_id, asyncio.Lock())


# --------------------------------------------------------------------------
# Atomic bid processing (also unit-tested directly, without sockets)
# --------------------------------------------------------------------------

def place_bid_atomic(session_factory, *, product_id: int, user_id: int, amount: Decimal) -> dict:
    """Place one bid in a single transaction.

    Returns {"bid": Bid, "product": Product, "order": Order|None}.
    Raises BidRejected for unknown/closed products, self-bids, and any
    amount that is not strictly above the price stored *inside* the
    transaction (row lock + atomic CAS update — see module docstring).
    """
    db = session_factory()
    try:
        product = db.scalar(
            select(Product).where(Product.id == product_id).with_for_update()
        )
        if product is None:
            raise BidRejected("Product not found")
        if product.seller_id == user_id:
            raise BidRejected("Sellers cannot bid on their own products")
        if product.status != ProductStatus.LIVE:
            raise BidRejected(
                f"Product is not open for bidding (status: {product.status.value})"
            )
        has_pm = db.scalar(
            select(PaymentMethod.id).where(PaymentMethod.user_id == user_id).limit(1)
        )
        if has_pm is None:
            raise BidRejected(
                "Save a payment method before bidding (POST /payments/method)"
            )
        # Atomic compare-and-swap: only moves the price UP.
        result = db.execute(
            update(Product)
            .where(
                Product.id == product_id,
                Product.status == ProductStatus.LIVE,
                Product.current_price < amount,
            )
            .values(current_price=amount)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            db.rollback()
            current = db.scalar(
                select(Product.current_price).where(Product.id == product_id)
            )
            raise BidRejected(f"Bid must exceed the current price of {current}")
        bid = Bid(
            product_id=product_id,
            stream_id=product.stream_id,
            user_id=user_id,
            amount=amount,
        )
        db.add(bid)
        db.flush()
        db.expire(product)
        order = None
        if product.buy_now_price is not None and amount >= product.buy_now_price:
            order = _close_product(db, product)  # same transaction
        db.commit()
        if order is not None:
            order = charge_winner(db, order)  # automatic charge on Buy Now win
        db.refresh(bid)
        db.refresh(product)
        if order is not None:
            db.refresh(order)
        return {"bid": bid, "product": product, "order": order}
    except BidRejected:
        raise
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def _settle_product(session_factory, product_id: int) -> dict | None:
    """Close a live product at countdown expiry (sold to high bid or unsold)."""
    db = session_factory()
    try:
        product = db.get(Product, product_id)
        if product is None or product.status != ProductStatus.LIVE:
            return None
        order = _close_product(db, product)
        db.commit()
        db.refresh(product)
        if order is not None:
            order = charge_winner(db, order)  # automatic charge at countdown expiry
        return {
            "product_id": product.id,
            "status": product.status.value,
            "winner_id": order.buyer_id if order else None,
            "winning_bid_id": order.bid_id if order else None,
            "amount": str(order.amount) if order else None,
            "order_id": order.id if order else None,
        }
    finally:
        db.close()


async def _countdown(stream_id: int, product_id: int, session_factory) -> None:
    """Wait until the (possibly extended) deadline, then settle + broadcast."""
    try:
        while True:
            state = _auctions.get(stream_id)
            if state is None or state.product_id != product_id:
                return
            remaining = state.remaining()
            if remaining <= 0:
                break
            await asyncio.sleep(min(remaining, 0.25))
        async with _stream_lock(stream_id):
            state = _auctions.get(stream_id)
            if state is None or state.product_id != product_id or state.remaining() > 0:
                return
            _auctions.pop(stream_id, None)
            payload = _settle_product(session_factory, product_id)
        if payload:
            await manager.broadcast(stream_id, {"type": "auction_ended", **payload})
            feed_manager.publish({
                "type": "product_updated",
                "product": {"id": payload["product_id"], "status": payload["status"]},
            })
    except asyncio.CancelledError:
        return


# --------------------------------------------------------------------------
# WebSocket endpoint
# --------------------------------------------------------------------------

@router.websocket("/ws/feed")
async def feed_socket(websocket: WebSocket):
    """Public home-feed channel: stream/product changes are pushed here
    so open home pages refresh without a manual reload."""
    await feed_manager.connect(websocket)
    try:
        await websocket.send_json({"type": "feed_connected"})
        while True:
            msg = await websocket.receive_json()
            if isinstance(msg, dict) and msg.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
    except Exception:
        pass
    finally:
        feed_manager.disconnect(websocket)


def _auction_payload(state: AuctionState, product: Product) -> dict:
    return {
        "product_id": state.product_id,
        "current_price": str(product.current_price),
        "ends_at": state.ends_at_iso(),
        "remaining_seconds": round(max(0.0, state.remaining()), 3),
    }


@router.websocket("/ws/stream/{stream_id}")
async def stream_socket(
    websocket: WebSocket,
    stream_id: int,
    session_factory=Depends(get_session_factory),
):
    # --- authenticate (browsers cannot set WS headers -> ?token=) ---
    token = websocket.query_params.get("token") or websocket.headers.get("authorization", "").removeprefix("Bearer ").strip()
    db = session_factory()
    try:
        user: User | None = user_from_token(db, token) if token else None
        stream_exists = db.get(Stream, stream_id) is not None
    finally:
        db.close()
    if user is None:
        await websocket.close(code=4401)  # unauthenticated
        return
    if not stream_exists:
        await websocket.close(code=4404)  # no such stream
        return

    await manager.connect(stream_id, websocket)
    state = _auctions.get(stream_id)
    await websocket.send_json({
        "type": "connected",
        "stream_id": stream_id,
        "user_id": user.id,
        "username": user.username,
        "role": user.role.value,
        "auction": (
            {"product_id": state.product_id, "ends_at": state.ends_at_iso(),
             "remaining_seconds": round(max(0.0, state.remaining()), 3)}
            if state else None
        ),
    })
    # Replay recent chat so late joiners see the conversation so far.
    history = manager.chat_history(stream_id)
    if history:
        await websocket.send_json({"type": "chat_history", "messages": history})

    async def send_error(detail: str) -> None:
        await websocket.send_json({"type": "error", "detail": detail})

    try:
        while True:
            try:
                msg = await websocket.receive_json()
            except Exception:
                break
            if not isinstance(msg, dict):
                await send_error("Message must be a JSON object")
                continue
            mtype = msg.get("type")

            # ------------------------------------------------------ chat
            if mtype in ("chat", "chat_message", "message"):
                text = str(msg.get("text") or msg.get("content") or "").strip()
                if not text:
                    await send_error("Chat text is required")
                    continue
                if len(text) > 1000:
                    await send_error("Chat text is too long (max 1000 characters)")
                    continue
                payload = {
                    "type": "chat",
                    "user_id": user.id,
                    "username": user.username,
                    "text": text,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                }
                manager.append_chat(stream_id, payload)
                await manager.broadcast(stream_id, payload)

                # Product-only Q&A: answer questions about the current lot
                # from its listing data (per-user cooldown avoids chat spam).
                if user.username != PRODUCT_QA_USERNAME and is_product_question(text):
                    now = time.monotonic()
                    key = (stream_id, user.id)
                    if now - _product_qa_last.get(key, 0.0) >= 5.0:
                        _product_qa_last[key] = now
                        product = _current_product_dict(session_factory, stream_id)
                        answer = answer_product_question(text, product) if product else None
                        if answer:
                            apayload = {
                                "type": "chat",
                                "user_id": 0,
                                "username": PRODUCT_QA_USERNAME,
                                "text": answer,
                                "created_at": datetime.now(timezone.utc).isoformat(),
                            }
                            manager.append_chat(stream_id, apayload)
                            await manager.broadcast(stream_id, apayload)

            # ------------------------------------------------------ ping
            elif mtype == "ping":
                await websocket.send_json({"type": "pong"})

            # ------------------------------------------------------ pin / countdown
            elif mtype in ("pin_product", "pin", "start_auction"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                try:
                    duration = float(msg.get("duration_seconds") or msg.get("duration") or DEFAULT_AUCTION_DURATION_SECONDS)
                except (TypeError, ValueError):
                    await send_error("duration_seconds must be a number")
                    continue
                duration = min(max(duration, 1.0), 3600.0)

                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can pin a product")
                            continue
                        if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD, ProductStatus.CANCELLED):
                            await send_error(f"Product is already closed (status: {product.status.value})")
                            continue
                        if product.status == ProductStatus.QUEUED:
                            product.status = ProductStatus.LIVE
                            db.commit()
                            db.refresh(product)
                        # (Re)start countdown: replace any previous timer.
                        old = _auctions.get(stream_id)
                        if old is not None and old.task is not None:
                            old.task.cancel()
                        new_state = AuctionState(
                            product_id=product_id,
                            ends_at_monotonic=time.monotonic() + duration,
                        )
                        new_state.task = asyncio.create_task(
                            _countdown(stream_id, product_id, session_factory)
                        )
                        _auctions[stream_id] = new_state
                        payload = {"type": "auction_started", **_auction_payload(new_state, product)}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "product_updated", "product": product_payload(product)})

            # ------------------------------------------------------ bids
            elif mtype in ("place_bid", "bid"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                    amount = Decimal(str(msg.get("amount")))
                except (TypeError, ValueError, InvalidOperation):
                    await send_error("Bid requires integer product_id and numeric amount")
                    continue

                async with _stream_lock(stream_id):
                    state = _auctions.get(stream_id)
                    active = state is not None and state.product_id == product_id
                    remaining = state.remaining() if active else None
                    if active and remaining <= 0:
                        await send_error("Auction has ended")
                        continue
                    try:
                        result = place_bid_atomic(
                            session_factory,
                            product_id=product_id,
                            user_id=user.id,
                            amount=amount,
                        )
                    except BidRejected as exc:
                        await send_error(exc.detail)
                        continue
                    bid = result["bid"]
                    product = result["product"]
                    order = result["order"]
                    extended = False
                    if active and remaining is not None and remaining <= ANTI_SNIPING_WINDOW_SECONDS:
                        state.ends_at_monotonic += ANTI_SNIPING_EXTENSION_SECONDS
                        extended = True
                    ended_payload = None
                    if order is not None:
                        # Buy Now reached: auction settles inside the bid
                        # transaction; stop the countdown timer.
                        if active and state.task is not None:
                            state.task.cancel()
                        if active:
                            _auctions.pop(stream_id, None)
                        ended_payload = {
                            "type": "auction_ended",
                            "product_id": product.id,
                            "status": product.status.value,
                            "winner_id": order.buyer_id,
                            "winning_bid_id": order.bid_id,
                            "amount": str(order.amount),
                            "order_id": order.id,
                        }
                    bid_payload = {
                        "type": "bid_placed",
                        "product_id": product.id,
                        "bid_id": bid.id,
                        "user_id": user.id,
                        "username": user.username,
                        "amount": str(bid.amount),
                        "current_price": str(product.current_price),
                        "ends_at": state.ends_at_iso() if active else None,
                        "remaining_seconds": round(max(0.0, state.remaining()), 3) if active else None,
                        "extended": extended,
                    }
                await manager.broadcast(stream_id, bid_payload)
                if extended:
                    await manager.broadcast(stream_id, {
                        "type": "auction_extended",
                        "product_id": product_id,
                        "ends_at": state.ends_at_iso(),
                        "remaining_seconds": round(max(0.0, state.remaining()), 3),
                        "extension_seconds": ANTI_SNIPING_EXTENSION_SECONDS,
                    })
                if ended_payload:
                    await manager.broadcast(stream_id, ended_payload)
                feed_manager.publish({"type": "product_updated", "product": product_payload(product)})

            else:
                await send_error(f"Unknown message type: {mtype!r}")
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(stream_id, websocket)
