"""Real-time stream rooms over WebSockets: /ws/stream/{stream_id}

Protocol (JSON messages, JWT via ?token=<access_token>):

Client -> server
  {"type": "chat", "text": "..."}                          broadcast to room
  {"type": "pin_item", "product_id": 1}                    seller only: pin to
                                                             screen (showcase,
                                                             no timer)
  {"type": "start_auction", "product_id": 1,
   "duration_seconds": 10, "sudden_death": false}          seller only: start
                                                             the countdown
  {"type": "pin_product", "product_id": 1,
   "duration_seconds": 10}                                 legacy: pin + start
  {"type": "place_bid", "product_id": 1, "amount": "120"}  atomic bid (below)
  {"type": "buy_now", "product_id": 1}                     fixed-price purchase
  {"type": "ping"}

Server -> client (auction events carry server_time (epoch ms) + ends_at so
viewers can sync their countdown clock, even when joining mid-auction)
  {"type": "connected", "stream_id": ..., "user_id": ...,
   "auction": {...} | null, "pinned_product_id": ..., "server_time": ...}
  {"type": "chat", "user_id": ..., "username": ..., "text": ..., "created_at": ...}
  {"type": "item:pinned", "product_id": ..., "product": {...}, "server_time": ...}
  {"type": "auction:started", "product_id": ..., "current_price": ...,
   "ends_at": ..., "remaining_seconds": ..., "sudden_death": bool, ...}
  {"type": "bid:placed", "product_id": ..., "bid_id": ..., "user_id": ...,
   "amount": ..., "current_price": ..., "ends_at": ..., "extended": bool,
   "bid_count": ..., "server_time": ...}
  {"type": "auction:extended", "product_id": ..., "ends_at": ...,
   "remaining_seconds": ..., "extension_seconds": 5}
  {"type": "auction:ended", "product_id": ..., "status": "sold"|"unsold",
   "winner_id": ..., "winner_username": ..., "amount": ..., "order_id": ...}
  {"type": "buy_now:claimed", "product_id": ..., "username": ...,
   "stock_remaining": ..., "price": ...}
  {"type": "store:updated", "product": {...}}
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
Anti-sniping (Standard mode): a bid accepted while the countdown has
<= 10s left pushes the deadline out by 5 seconds; Sudden Death never
extends. The deadline lives in `products.auction_ends_at` (DB) mirrored by
the in-memory AuctionState, under a per-stream asyncio lock.
"""

import asyncio
import logging
import random
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy import select, update

from app.address import has_valid_shipping_address
from app.config import settings
from app.notifications import add_notification
from app.database import get_session_factory
from app.events import feed_manager, product_payload
from app.models import Bid, GiveawayEntry, Offer, Order, OrderStatus, PaymentMethod, Product, ProductStatus, Role, Stream, StreamStatus, User
from app.payments import charge_winner
from app.product_qa import PRODUCT_QA_USERNAME, answer_product_question, is_product_question
from app.routers.auction import (
    ANTI_SNIPING_EXTENSION_SECONDS,
    ANTI_SNIPING_WINDOW_SECONDS,
    _close_product,
    active_flash_price,
    cancel_giveaway,
    draw_giveaway,
    effective_increment,
    enter_giveaway,
    giveaway_duration_seconds,
    giveaway_entrants_count,
    product_duration_seconds,
    queue_exhausted,
    ready_next_auction_product,
    start_giveaway,
)
from app.security import user_from_token

# Standard mode anti-sniping: a bid landing with <= this many seconds left
# pushes the deadline out by the extension. Sudden Death never extends.
# (Constants live in app.routers.auction so REST bids share the same rule;
# with no explicit per-start override the defaults are window=10s, +5s.)
DEFAULT_AUCTION_DURATION_SECONDS = 10.0

logger = logging.getLogger(__name__)

router = APIRouter(tags=["websockets"])


class BidRejected(Exception):
    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


# --------------------------------------------------------------------------
# Connection manager + per-stream auction state (in-process)
# --------------------------------------------------------------------------

def _server_time_ms() -> int:
    """Epoch milliseconds — broadcast with every timer event so viewers can
    offset their local clock and stay in sync with the server deadline."""
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def _aware(dt: datetime) -> datetime:
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


@dataclass
class AuctionState:
    """Server-authoritative running auction. `ends_at` (UTC) is also stored
    on the product row, so late joiners / refreshes resync from the DB."""
    product_id: int
    ends_at: datetime
    sudden_death: bool = False
    window_sec: float = 10.0   # anti-sniping window (seconds remaining)
    ext_sec: float = 5.0       # extension added per qualifying bid
    task: asyncio.Task | None = None

    def remaining(self) -> float:
        return (_aware(self.ends_at) - datetime.now(timezone.utc)).total_seconds()

    def ends_at_iso(self) -> str:
        return _aware(self.ends_at).isoformat()


class ConnectionManager:
    def __init__(self) -> None:
        self._rooms: dict[int, set[WebSocket]] = {}
        self._users: dict[WebSocket, int] = {}
        # Recent chat per room (in-memory, like the auction timers): a
        # late joiner is replayed the last CHAT_HISTORY_LIMIT messages so
        # they can see what was said before they arrived.
        self._chat_history: dict[int, list[dict]] = {}

    def viewer_count(self, stream_id: int, exclude_user_id: int | None = None) -> int:
        room = self._rooms.get(stream_id, set())
        return len(
            {
                self._users[w]
                for w in room
                if w in self._users and self._users[w] != exclude_user_id
            }
        )

    def append_chat(self, stream_id: int, payload: dict) -> None:
        history = self._chat_history.setdefault(stream_id, [])
        history.append(payload)
        if len(history) > 100:
            self._chat_history[stream_id] = history[-100:]

    def chat_history(self, stream_id: int) -> list[dict]:
        return list(self._chat_history.get(stream_id, []))

    async def connect(self, stream_id: int, ws: WebSocket, user_id: int | None = None) -> None:
        global _event_loop
        try:
            _event_loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        await ws.accept()
        self._rooms.setdefault(stream_id, set()).add(ws)
        if user_id is not None:
            self._users[ws] = user_id

    def disconnect(self, stream_id: int, ws: WebSocket) -> None:
        self._users.pop(ws, None)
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

    def publish(self, stream_id: int, payload: dict) -> None:
        """Sync-safe room broadcast from threadpool REST endpoints."""
        loop = _event_loop or feed_manager.loop
        if loop is None:
            return
        try:
            asyncio.run_coroutine_threadsafe(self.broadcast(stream_id, payload), loop)
        except RuntimeError:
            pass


manager = ConnectionManager()
_auctions: dict[int, AuctionState] = {}
_stream_locks: dict[int, asyncio.Lock] = {}
_product_qa_last: dict[tuple[int, int], float] = {}  # (stream_id, user_id) -> monotonic time
_chat_disabled: set[int] = set()
_slow_mode: set[int] = set()
_stage_modes: dict[int, str] = {}
_last_user_chat: dict[tuple[int, int], float] = {}
_giveaways: dict[int, dict] = {}  # stream_id -> {product_id, ends_at, task}
_last_chat_at: dict[tuple[int, int], float] = _last_user_chat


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
                or next((p for p in products if p.status == ProductStatus.PINNED), None)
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
        # Sequential ready lot: no bids until the seller starts that lot.
        if product.status in (ProductStatus.QUEUED, ProductStatus.PINNED):
            _seq_stream = db.get(Stream, product.stream_id)
            if _seq_stream is not None and _seq_stream.sequential:
                raise BidRejected("Seller will start this lot soon")
        pre_bid_ok = bool(getattr(product, "allow_pre_bids", False)) and product.status in (
            ProductStatus.QUEUED,
            ProductStatus.PINNED,
        )
        if product.status != ProductStatus.LIVE and not pre_bid_ok:
            raise BidRejected(
                f"Product is not open for bidding (status: {product.status.value})"
            )
        if product.status == ProductStatus.LIVE and product.auction_ends_at is not None:
            if _aware(product.auction_ends_at) <= datetime.now(timezone.utc):
                raise BidRejected("Auction ended")
        has_pm = db.scalar(
            select(PaymentMethod.id).where(PaymentMethod.user_id == user_id).limit(1)
        )
        if has_pm is None:
            raise BidRejected(
                "Add a payment method before bidding"
            )
        bidder = db.get(User, user_id)
        if not has_valid_shipping_address(bidder):
            raise BidRejected("Add a valid delivery address before bidding")
        inc = effective_increment(product)
        if amount < product.current_price + inc:
            raise BidRejected(
                f"Bid must exceed the current price of {product.current_price} "
                f"by at least {inc} (minimum bid {product.current_price + inc})"
            )
        _prev_top = db.scalar(
            select(Bid).where(Bid.product_id == product_id).order_by(Bid.amount.desc()).limit(1)
        )
        # Atomic compare-and-swap: only moves the price UP.
        result = db.execute(
            update(Product)
            .where(
                Product.id == product_id,
                Product.status.in_([ProductStatus.LIVE, ProductStatus.QUEUED, ProductStatus.PINNED]),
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
        if _prev_top is not None and _prev_top.user_id != user_id:
            add_notification(
                db,
                user_id=_prev_top.user_id,
                type="outbid",
                title="You've been outbid",
                body=f"Bid again to win it back — now at {amount}",
                data={"stream_id": product.stream_id, "product_id": product_id},
            )
        db.expire(product)
        order = None
        next_product = None
        if product.buy_now_price is not None and amount >= product.buy_now_price:
            order = _close_product(db, product)  # same transaction
            # Sequential roll in the same transaction as the Buy Now close.
            _stream_row = db.get(Stream, product.stream_id)
            next_product = ready_next_auction_product(
                db, _stream_row, product.queue_position
            )
        db.commit()
        if order is not None:
            order = charge_winner(db, order)  # automatic charge on Buy Now win
        db.refresh(bid)
        db.refresh(product)
        if order is not None:
            db.refresh(order)
        if next_product is not None:
            db.refresh(next_product)
        return {"bid": bid, "product": product, "order": order, "next_product": next_product}
    except BidRejected:
        raise
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def _settle_product(session_factory, product_id: int, allow_roll: bool = True) -> dict | None:
    """Close a live product at countdown expiry (sold to high bid or unsold).

    With allow_roll (countdown expiry / lazy expiry), sequential mode then
    starts the next queued item in the same flow. End Show / stale-show
    settling passes allow_roll=False so nothing auto-starts. The returned
    payload carries full product dicts plus next-item info for broadcast."""
    db = session_factory()
    try:
        product = db.get(Product, product_id)
        if product is None or product.status != ProductStatus.LIVE:
            return None
        stream_id = product.stream_id
        position = product.queue_position
        order = _close_product(db, product)
        db.commit()
        db.refresh(product)
        if order is not None:
            order = charge_winner(db, order)  # automatic charge at countdown expiry
        winner_username = None
        if order is not None:
            winner = db.get(User, order.buyer_id)
            winner_username = winner.username if winner else None
            db.refresh(product)
        stream = db.get(Stream, stream_id)
        sequential_on = bool(stream and getattr(stream, "sequential", False))
        next_product = None
        if allow_roll and sequential_on and stream is not None and stream.status == StreamStatus.LIVE:
            next_product = ready_next_auction_product(db, stream, position)
            if next_product is not None:
                db.commit()
                db.refresh(next_product)
        queue_finished = bool(
            allow_roll and sequential_on and next_product is None and queue_exhausted(db, stream_id)
        )
        # Next lot is READY/waiting (pinned, no countdown) — never auto-started.
        next_auction = None
        return {
            "product_id": product.id,
            "status": product.status.value,
            "winner_id": order.buyer_id if order else None,
            "winner_username": winner_username,
            "winning_bid_id": order.bid_id if order else None,
            "amount": str(order.amount) if order else None,
            "order_id": order.id if order else None,
            "product": product_payload(product),
            "next_product_id": next_product.id if next_product else None,
            "next_product": product_payload(next_product) if next_product else None,
            "next_auction": next_auction,
            "queue_finished": queue_finished,
            "server_time": _server_time_ms(),
        }
    finally:
        db.close()


async def _broadcast_settlement(stream_id: int, payload: dict | None, session_factory) -> None:
    """Broadcast an auction settlement: ended (with next-item info — the
    next lot is READY/waiting, never auto-started), full store updates,
    and queue:finished when the queue is exhausted. Shared by countdown
    expiry and the connect-time lazy expiry."""
    if not payload:
        return
    await manager.broadcast(stream_id, {"type": "auction:ended", **payload})
    closed_payload = payload.get("product") or {
        "id": payload["product_id"],
        "status": payload["status"],
    }
    await manager.broadcast(stream_id, {
        "type": "store:updated",
        "product_id": payload["product_id"],
        "product": closed_payload,
        "server_time": _server_time_ms(),
    })
    feed_manager.publish({"type": "product_updated", "product": closed_payload})
    feed_manager.publish({"type": "store:updated", "product": closed_payload})
    if payload.get("next_product"):
        await manager.broadcast(stream_id, {
            "type": "store:updated",
            "product_id": payload["next_product_id"],
            "product": payload["next_product"],
            "server_time": _server_time_ms(),
        })
        feed_manager.publish({"type": "product_updated", "product": payload["next_product"]})
        feed_manager.publish({"type": "store:updated", "product": payload["next_product"]})
    if payload.get("queue_finished"):
        await manager.broadcast(stream_id, {
            "type": "queue:finished",
            "stream_id": stream_id,
            "server_time": _server_time_ms(),
        })
        feed_manager.publish({
            "type": "queue:finished",
            "stream_id": stream_id,
            "server_time": _server_time_ms(),
        })


_event_loop: asyncio.AbstractEventLoop | None = None


def schedule_auction_countdown(stream_id: int, product_id: int, ends_at, sudden_death: bool) -> bool:
    """Arm/replace the in-memory countdown for a started auction from sync
    contexts (REST starts/rolls/lazy expiry). Schedules onto the room
    event loop captured at connect/feed time; returns False when no loop
    is known yet (lazy expiry on the next read/join still settles it)."""
    loop = _event_loop or feed_manager.loop
    if loop is None:
        return False

    def _create() -> None:
        old = _auctions.get(stream_id)
        if old is not None and old.product_id == product_id:
            old.ends_at = _aware(ends_at)
            old.sudden_death = bool(sudden_death)
            return
        if old is not None and old.task is not None:
            old.task.cancel()
        state = AuctionState(
            product_id=product_id,
            ends_at=_aware(ends_at),
            sudden_death=bool(sudden_death),
        )
        state.task = asyncio.create_task(
            _countdown(stream_id, product_id, get_session_factory())
        )
        _auctions[stream_id] = state

    try:
        loop.call_soon_threadsafe(_create)
        return True
    except RuntimeError:
        return False


_sweeper_task: asyncio.Task | None = None


async def _expiry_sweeper(session_factory) -> None:
    """Safety net behind the per-auction countdown tasks: every 2s, settle
    any LIVE auction past its deadline (sold/unsold + sequential roll) and
    broadcast. Guarantees auto-close + roll even when no countdown task
    exists (REST-started auctions, relay-started auctions, seller app
    backgrounded, process state lost). Idempotent with _countdown: both
    settle under the per-stream lock and the loser sees a closed product."""
    while True:
        try:
            await asyncio.sleep(2)
            db = session_factory()
            try:
                now = datetime.now(timezone.utc)
                rows = db.scalars(
                    select(Product)
                    .where(
                        Product.status == ProductStatus.LIVE,
                        Product.auction_ends_at.is_not(None),
                        Product.auction_ends_at <= now,
                    )
                    .order_by(Product.auction_ends_at)
                    .limit(50)
                ).all()
                due = [(p.stream_id, p.id) for p in rows]
                # Giveaways are DB-persisted: auto-draw any running
                # giveaway past its entry deadline (covers REST starts
                # and lost in-memory countdown tasks).
                gw_rows = db.scalars(
                    select(Product)
                    .where(
                        Product.giveaway_state == "running",
                        Product.giveaway_ends_at.is_not(None),
                        Product.giveaway_ends_at <= now,
                    )
                    .order_by(Product.giveaway_ends_at)
                    .limit(50)
                ).all()
                gw_due = [(p.stream_id, p.id) for p in gw_rows]
            finally:
                db.close()
            for stream_id, pid in due:
                async with _stream_lock(stream_id):
                    payload = _settle_product(session_factory, pid)
                await _broadcast_settlement(stream_id, payload, session_factory)
            for stream_id, pid in gw_due:
                await _draw_and_broadcast_giveaway(stream_id, pid, session_factory)
        except asyncio.CancelledError:
            return
        except Exception:
            logger.warning("expiry sweeper error", exc_info=True)
            try:
                await asyncio.sleep(1)
            except asyncio.CancelledError:
                return


def _ensure_sweeper(session_factory) -> None:
    global _sweeper_task
    if _sweeper_task is None and settings.EXPIRY_SWEEPER_ENABLED:
        _sweeper_task = asyncio.create_task(_expiry_sweeper(session_factory))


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
        await _broadcast_settlement(stream_id, payload, session_factory)
    except asyncio.CancelledError:
        return


# --------------------------------------------------------------------------
# WebSocket endpoint
# --------------------------------------------------------------------------

def _perform_giveaway_draw(session_factory, stream_id: int, product_id: int, *, manual: bool = False):
    """Draw (or, for the auto path, end with no winner) — caller holds the
    per-stream lock. Zero entries: manual raises 400 (seller sees why),
    auto marks the giveaway cancelled and broadcasts giveaway:ended.
    Returns a plain result dict (safe after the session closes)."""
    db = session_factory()
    try:
        product = db.get(Product, product_id)
        if product is None or product.stream_id != stream_id:
            return None
        if (getattr(product, "giveaway_state", "idle") or "idle") != "running":
            return None
        count = giveaway_entrants_count(db, product_id)
        if count == 0:
            if manual:
                raise HTTPException(
                    status_code=400, detail="No entries yet — a winner cannot be drawn"
                )
            product.giveaway_state = "cancelled"
            if product.status == ProductStatus.PINNED:
                product.status = ProductStatus.QUEUED
            db.commit()
            db.refresh(product)
            return {
                "kind": "ended",
                "product_id": product.id,
                "product_payload": product_payload(product),
                "winner_id": None,
                "winner_username": None,
                "order_id": None,
                "count": 0,
                "stock": product.stock,
                "title": product.title,
            }
        order, winner, count = draw_giveaway(db, product)
        db.commit()
        db.refresh(product)
        if order is not None:
            db.refresh(order)
        return {
            "kind": "winner",
            "product_id": product.id,
            "product_payload": product_payload(product),
            "winner_id": product.giveaway_winner_user_id,
            "winner_username": winner.username if winner else None,
            "order_id": order.id if order else None,
            "count": count,
            "stock": product.stock,
            "title": product.title,
        }
    finally:
        db.close()


async def _broadcast_giveaway_result(stream_id: int, result: dict | None) -> None:
    if not result:
        return
    if result["kind"] == "winner":
        first = {
            "type": "giveaway:winner",
            "product_id": result["product_id"],
            "winner_id": result["winner_id"],
            "winner_username": result["winner_username"],
            "order_id": result["order_id"],
            "entrants_count": result["count"],
            "stock_remaining": result["stock"],
            "server_time": _server_time_ms(),
        }
    else:
        first = {
            "type": "giveaway:ended",
            "product_id": result["product_id"],
            "winner_id": None,
            "winner_username": None,
            "entrants_count": 0,
            "server_time": _server_time_ms(),
        }
    store_payload = {
        "type": "store:updated",
        "product_id": result["product_id"],
        "product": result["product_payload"],
        "server_time": _server_time_ms(),
    }
    await manager.broadcast(stream_id, first)
    await manager.broadcast(stream_id, store_payload)
    feed_manager.publish(first)
    feed_manager.publish(store_payload)
    if result["kind"] == "winner" and result["winner_id"]:
        try:
            from app.push import notify_giveaway_winner

            await asyncio.to_thread(
                notify_giveaway_winner,
                result["winner_id"],
                result["title"],
                stream_id,
                result["product_id"],
                result["order_id"],
            )
        except Exception:
            logger.warning("giveaway winner push failed", exc_info=True)


async def _draw_and_broadcast_giveaway(stream_id: int, product_id: int, session_factory, *, manual: bool = False):
    """Exactly-once draw under the per-stream lock + room broadcast.
    Manual draws raise HTTPException (400 zero entries / 409 already
    drawn) for the caller to surface; auto draws no-op if not running."""
    async with _stream_lock(stream_id):
        _giveaways.pop(stream_id, None)
        result = _perform_giveaway_draw(session_factory, stream_id, product_id, manual=manual)
    await _broadcast_giveaway_result(stream_id, result)
    return result


def _ensure_giveaway_task(stream_id: int, product_id: int, ends_at, session_factory=None) -> None:
    """Make sure the in-memory countdown mirrors a running DB giveaway
    (called on connect resync — recovers tasks lost to a restart). The
    factory must be the caller's (dependency-resolved) one so the task
    reads/writes the same database as the request that armed it."""
    gw = _giveaways.get(stream_id)
    if gw is not None and gw.get("product_id") == product_id:
        gw["ends_at"] = _aware(ends_at)
        return
    if gw is not None and gw.get("task") is not None:
        gw["task"].cancel()
    factory = session_factory or get_session_factory()
    task = asyncio.create_task(_giveaway_countdown(stream_id, product_id, factory))
    _giveaways[stream_id] = {"product_id": product_id, "ends_at": _aware(ends_at), "task": task}


def schedule_giveaway_countdown(stream_id: int, product_id: int, ends_at, session_factory=None) -> bool:
    """Arm/replace the in-memory giveaway countdown from sync contexts
    (REST start). Schedules onto the room event loop; returns False when
    no loop is known yet (the sweeper/resync still auto-draws from DB)."""
    loop = _event_loop or feed_manager.loop
    if loop is None:
        return False

    def _create() -> None:
        _ensure_giveaway_task(stream_id, product_id, ends_at, session_factory)

    try:
        loop.call_soon_threadsafe(_create)
        return True
    except RuntimeError:
        return False


async def _giveaway_countdown(stream_id: int, product_id: int, session_factory) -> None:
    """Wait for the persisted entry deadline, then draw + broadcast.
    The deadline/source of truth is products.giveaway_ends_at (DB); the
    in-memory entry only wakes this task and tracks cancellation."""
    try:
        while True:
            gw = _giveaways.get(stream_id)
            if gw is None or gw["product_id"] != product_id:
                return
            remaining = (_aware(gw["ends_at"]) - datetime.now(timezone.utc)).total_seconds()
            if remaining <= 0:
                break
            await asyncio.sleep(min(remaining, 0.25))
        await _draw_and_broadcast_giveaway(stream_id, product_id, session_factory)
    except asyncio.CancelledError:
        return


@router.websocket("/ws/feed")
async def feed_socket(websocket: WebSocket):
    """Public home-feed channel: stream/product changes are pushed here
    so open home pages refresh without a manual reload."""
    _ensure_sweeper(get_session_factory())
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
        "starting_price": str(product.starting_price),
        "ends_at": state.ends_at_iso(),
        "remaining_seconds": round(max(0.0, state.remaining()), 3),
        "sudden_death": state.sudden_death,
        "is_sudden_death": state.sudden_death,
        "mode": "sudden_death" if state.sudden_death else "standard",
        "window_seconds": state.window_sec,
        "extension_seconds": state.ext_sec,
        "server_time": _server_time_ms(),
    }


async def _broadcast_viewer_count(stream_id: int, session_factory) -> None:
    """Real presence: unique connected viewers per room (the seller's own
    connection is not a viewer), persisted onto the stream row so the home
    feed shows live viewer counts too. Published via feed_manager as well
    so Phoenix-relay clients receive it."""
    seller_id = None
    count = 0
    try:
        db = session_factory()
        try:
            stream = db.get(Stream, stream_id)
            if stream is not None:
                seller_id = stream.seller_id
                count = manager.viewer_count(stream_id, exclude_user_id=seller_id)
                if stream.viewer_count != count:
                    stream.viewer_count = count
                    db.commit()
            else:
                count = manager.viewer_count(stream_id)
        finally:
            db.close()
    except Exception:
        count = manager.viewer_count(stream_id, exclude_user_id=seller_id)
    payload = {
        "type": "viewer:count",
        "viewer_count": count,
        "server_time": _server_time_ms(),
    }
    feed_manager.publish(payload)
    await manager.broadcast(stream_id, payload)


def _offer_payload(offer, buyer_username: str | None = None) -> dict:
    return {
        "id": offer.id,
        "product_id": offer.product_id,
        "stream_id": offer.stream_id,
        "buyer_id": offer.buyer_id,
        "buyer_username": buyer_username,
        "username": buyer_username,
        "seller_id": offer.seller_id,
        "amount": str(offer.amount),
        "status": offer.status,
        "created_at": offer.created_at.isoformat() if offer.created_at else None,
    }


@router.websocket("/ws/stream/{stream_id}")
async def stream_socket(
    websocket: WebSocket,
    stream_id: int,
    session_factory=Depends(get_session_factory),
):
    # --- authenticate (browsers cannot set WS headers -> ?token=) ---
    token = websocket.query_params.get("token") or websocket.headers.get("authorization", "").removeprefix("Bearer ").strip()
    stream_seller_id = None
    db = session_factory()
    try:
        user: User | None = user_from_token(db, token) if token else None
        _stream_row = db.get(Stream, stream_id)
        stream_exists = _stream_row is not None
        stream_seller_id = _stream_row.seller_id if _stream_row is not None else None
    finally:
        db.close()
    if user is None:
        await websocket.close(code=4401)  # unauthenticated
        return
    if not stream_exists:
        await websocket.close(code=4404)  # no such stream
        return

    await manager.connect(stream_id, websocket, user.id)
    _ensure_sweeper(session_factory)
    # Lazy expiry on join: settle anything past its deadline while the room
    # was empty (rolling sequentially), then resync from DB state below.
    try:
        _db = session_factory()
        try:
            _now = datetime.now(timezone.utc)
            _due_ids = [
                p.id
                for p in _db.scalars(
                    select(Product).where(
                        Product.stream_id == stream_id, Product.status == ProductStatus.LIVE
                    )
                ).all()
                if p.auction_ends_at is not None and _aware(p.auction_ends_at) <= _now
            ]
        finally:
            _db.close()
        for _pid in _due_ids:
            async with _stream_lock(stream_id):
                _payload = _settle_product(session_factory, _pid)
            await _broadcast_settlement(stream_id, _payload, session_factory)
    except Exception:
        logger.warning("connect-time lazy expiry failed for stream %s", stream_id, exc_info=True)
    # Resync from DB-stored state: a mid-auction joiner (or everyone after a
    # server restart) gets the pinned item + the running countdown deadline.
    state = _auctions.get(stream_id)
    pinned_product_id = None
    auction_payload = None
    giveaway_payload = None
    db = session_factory()
    try:
        if state is not None and state.remaining() <= 0:
            _auctions.pop(stream_id, None)
            state = None
        if state is None:
            live_products = db.scalars(
                select(Product)
                .where(Product.stream_id == stream_id, Product.status == ProductStatus.LIVE)
                .order_by(Product.queue_position)
            ).all()
            for live_product in live_products:
                if live_product.auction_ends_at is not None:
                    ends_at = _aware(live_product.auction_ends_at)
                    if ends_at > datetime.now(timezone.utc):
                        state = AuctionState(
                            product_id=live_product.id,
                            ends_at=ends_at,
                            sudden_death=bool(live_product.sudden_death),
                        )
                        state.task = asyncio.create_task(
                            _countdown(stream_id, live_product.id, session_factory)
                        )
                        _auctions[stream_id] = state
                        break
        pinned = db.scalars(
            select(Product)
            .where(Product.stream_id == stream_id, Product.status == ProductStatus.PINNED)
            .order_by(Product.queue_position)
        ).first()
        if pinned is not None:
            pinned_product_id = pinned.id
        if state is not None:
            current = db.get(Product, state.product_id)
            if current is not None:
                auction_payload = _auction_payload(state, current)
        # Running giveaway resyncs from DB (survives restarts): payload
        # for late joiners + restart the countdown task if it was lost.
        running_gw = db.scalars(
            select(Product)
            .where(
                Product.stream_id == stream_id,
                Product.giveaway_state == "running",
                Product.listing_type == "giveaway",
            )
            .order_by(Product.queue_position)
        ).first()
        if running_gw is not None and running_gw.giveaway_ends_at is not None:
            _ensure_giveaway_task(stream_id, running_gw.id, running_gw.giveaway_ends_at, session_factory)
            entered_me = db.scalar(
                select(GiveawayEntry).where(
                    GiveawayEntry.product_id == running_gw.id,
                    GiveawayEntry.user_id == user.id,
                )
            )
            giveaway_payload = {
                "product_id": running_gw.id,
                "ends_at": _aware(running_gw.giveaway_ends_at).isoformat(),
                "entrants_count": giveaway_entrants_count(db, running_gw.id),
                "entered_by_me": entered_me is not None,
                "state": "running",
            }
    finally:
        db.close()
    await websocket.send_json({
        "type": "connected",
        "stream_id": stream_id,
        "user_id": user.id,
        "username": user.username,
        "role": user.role.value,
        "server_time": _server_time_ms(),
        "pinned_product_id": pinned_product_id,
        "auction": auction_payload,
        "giveaway": giveaway_payload,
        "viewer_count": manager.viewer_count(stream_id, exclude_user_id=stream_seller_id),
        "chat_enabled": stream_id not in _chat_disabled,
        "slow_mode": stream_id in _slow_mode,
        "stage_mode": _stage_modes.get(stream_id),
    })
    await _broadcast_viewer_count(stream_id, session_factory)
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
                is_seller_role = user.role == Role.SELLER
                if stream_id in _chat_disabled and not is_seller_role:
                    await send_error("Chat is turned off by the seller right now")
                    continue
                if stream_id in _slow_mode and not is_seller_role:
                    now_mono = time.monotonic()
                    if now_mono - _last_chat_at.get((stream_id, user.id), 0.0) < 5.0:
                        await send_error("Slow mode — please wait a few seconds between messages")
                        continue
                    _last_chat_at[(stream_id, user.id)] = now_mono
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

            # ------------------------------------------------------ pin to screen (showcase, no timer)
            elif mtype in ("pin_item", "pin_to_screen", "showcase"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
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
                        running = _auctions.get(stream_id)
                        if running is not None and running.product_id != product_id and running.remaining() > 0:
                            await send_error("Another auction is running — wait for it to end before pinning the next item")
                            continue
                        # Showcase only: clear any timer, mark pinned. The
                        # item's saved duration/sudden-death are preserved.
                        product.status = ProductStatus.PINNED
                        product.auction_ends_at = None
                        db.commit()
                        db.refresh(product)
                        payload = {
                            "type": "item:pinned",
                            "product_id": product.id,
                            "stream_id": stream_id,
                            "product": product_payload(product),
                            "server_time": _server_time_ms(),
                        }
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "product_updated", "product": payload["product"]})
                feed_manager.publish({"type": "store:updated", "product": payload["product"]})

            # ------------------------------------------------------ start auction / legacy pin+start
            elif mtype in ("pin_product", "pin", "start_auction"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                # Server-authoritative defaults: no explicit duration in the
                # message -> the item's saved duration_seconds; no explicit
                # sudden_death -> the item's saved flag. Explicit values are
                # honoured and persisted back onto the product.
                _dur_raw = msg.get("duration_seconds")
                if _dur_raw is None:
                    _dur_raw = msg.get("duration")
                duration_explicit = None
                if _dur_raw is not None:
                    try:
                        duration_explicit = min(max(float(_dur_raw), 1.0), 3600.0)
                    except (TypeError, ValueError):
                        await send_error("duration_seconds must be a number")
                        continue
                sudden_explicit = None
                if any(k in msg for k in ("sudden_death", "is_sudden_death", "mode")):
                    sudden_explicit = bool(
                        msg.get("sudden_death")
                        or msg.get("is_sudden_death")
                        or str(msg.get("mode") or "").lower() == "sudden_death"
                    )
                _ext_raw = None
                for _k in ("extension_seconds", "ext_sec", "counter_bid_seconds"):
                    if msg.get(_k) is not None:
                        _ext_raw = msg.get(_k)
                        break
                try:
                    ext_sec = (
                        float(_ext_raw)
                        if _ext_raw is not None
                        else ANTI_SNIPING_EXTENSION_SECONDS
                    )
                except (TypeError, ValueError):
                    ext_sec = ANTI_SNIPING_EXTENSION_SECONDS
                try:
                    window_sec = float(msg.get("window_seconds") or msg.get("anti_snipe_window") or ANTI_SNIPING_WINDOW_SECONDS)
                except (TypeError, ValueError):
                    window_sec = ANTI_SNIPING_WINDOW_SECONDS
                ext_sec = min(max(ext_sec, 0.0), 60.0)
                window_sec = min(max(window_sec, 1.0), 120.0)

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
                        if (product.listing_type or "auction") == "buy_now":
                            await send_error("Buy It Now items cannot be auctioned")
                            continue
                        duration = (
                            duration_explicit
                            if duration_explicit is not None
                            else float(product_duration_seconds(product))
                        )
                        sudden_death = (
                            sudden_explicit
                            if sudden_explicit is not None
                            else bool(product.sudden_death)
                        )
                        ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration)
                        product.status = ProductStatus.LIVE
                        product.auction_ends_at = ends_at
                        product.duration_seconds = int(round(duration))
                        product.sudden_death = sudden_death
                        if product.lot_number is not None:
                            stream.current_lot = product.lot_number
                        db.commit()
                        db.refresh(product)
                        # (Re)start countdown: replace any previous timer.
                        old = _auctions.get(stream_id)
                        if old is not None and old.task is not None:
                            old.task.cancel()
                        new_state = AuctionState(
                            product_id=product_id,
                            ends_at=ends_at,
                            sudden_death=sudden_death,
                            window_sec=window_sec,
                            ext_sec=ext_sec,
                        )
                        new_state.task = asyncio.create_task(
                            _countdown(stream_id, product_id, session_factory)
                        )
                        _auctions[stream_id] = new_state
                        payload = {"type": "auction:started", **_auction_payload(new_state, product)}
                        store_payload = {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "product_updated", "product": store_payload["product"]})
                feed_manager.publish(store_payload)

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
                    next_product = result.get("next_product")
                    extended = False
                    if (
                        active
                        and remaining is not None
                        and state.ext_sec > 0
                        and not state.sudden_death
                        and remaining <= state.window_sec
                    ):
                        state.ends_at = _aware(state.ends_at) + timedelta(seconds=state.ext_sec)
                        extended = True
                        # Persist the new deadline (server-authoritative).
                        db_ext = session_factory()
                        try:
                            p_ext = db_ext.get(Product, product_id)
                            if p_ext is not None:
                                p_ext.auction_ends_at = state.ends_at
                                db_ext.commit()
                        finally:
                            db_ext.close()
                    from sqlalchemy import func as _func
                    db_count = session_factory()
                    try:
                        bid_count = db_count.scalar(
                            select(_func.count(Bid.id)).where(Bid.product_id == product_id)
                        ) or 0
                    finally:
                        db_count.close()
                    ended_payload = None
                    if order is not None:
                        # Buy Now reached: auction settles inside the bid
                        # transaction; stop the countdown timer.
                        if active and state.task is not None:
                            state.task.cancel()
                        if active:
                            _auctions.pop(stream_id, None)
                        ended_payload = {
                            "type": "auction:ended",
                            "product_id": product.id,
                            "status": product.status.value,
                            "winner_id": order.buyer_id,
                            "winner_username": user.username,
                            "winning_bid_id": order.bid_id,
                            "amount": str(order.amount),
                            "order_id": order.id,
                            "next_product_id": next_product.id if next_product else None,
                            "server_time": _server_time_ms(),
                        }
                    bid_payload = {
                        "type": "bid:placed",
                        "product_id": product.id,
                        "bid_id": bid.id,
                        "user_id": user.id,
                        "username": user.username,
                        "amount": str(bid.amount),
                        "current_price": str(product.current_price),
                        "ends_at": state.ends_at_iso() if active else None,
                        "remaining_seconds": round(max(0.0, state.remaining()), 3) if active else None,
                        "extended": extended,
                        "bid_count": bid_count,
                        "sudden_death": bool(state.sudden_death) if active else False,
                        "is_sudden_death": bool(state.sudden_death) if active else False,
                        "mode": "sudden_death" if (active and state.sudden_death) else "standard",
                        "server_time": _server_time_ms(),
                    }
                await manager.broadcast(stream_id, bid_payload)
                if extended:
                    await manager.broadcast(stream_id, {
                        "type": "auction:extended",
                        "product_id": product_id,
                        "ends_at": state.ends_at_iso(),
                        "remaining_seconds": round(max(0.0, state.remaining()), 3),
                        "extension_seconds": state.ext_sec,
                        "window_seconds": state.window_sec,
                        "server_time": _server_time_ms(),
                    })
                if ended_payload:
                    await manager.broadcast(stream_id, ended_payload)
                feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
                feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
                if next_product is not None:
                    feed_manager.publish({"type": "product_updated", "product": product_payload(next_product)})
                    feed_manager.publish({"type": "store:updated", "product": product_payload(next_product)})

            # ------------------------------------------------------ cancel auction (seller, no winner/order)
            elif mtype in ("cancel_auction", "cancel"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can cancel an auction")
                            continue
                        if product.status != ProductStatus.LIVE:
                            await send_error("No auction is running on this item")
                            continue
                        from sqlalchemy import delete as _delete
                        db.execute(_delete(Bid).where(Bid.product_id == product_id))
                        product.status = ProductStatus.QUEUED
                        product.current_price = product.starting_price
                        product.auction_ends_at = None
                        product.sudden_death = False
                        db.commit()
                        db.refresh(product)
                        state = _auctions.pop(stream_id, None)
                        if state is not None and state.task is not None:
                            state.task.cancel()
                        payload = {"type": "auction:cancelled", "product_id": product_id, "server_time": _server_time_ms()}
                        store_payload = {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                await manager.broadcast(stream_id, store_payload)
                feed_manager.publish({"type": "product_updated", "product": store_payload["product"]})
                feed_manager.publish(store_payload)

            # ------------------------------------------------------ flash sale start/stop
            elif mtype in ("flash_sale", "flash_start"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                    duration = float(msg.get("duration_seconds") or 300)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                duration = min(max(duration, 10.0), 3600.0)
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can start a flash sale")
                            continue
                        if product.buy_now_price is None:
                            await send_error("This item has no Buy It Now price to discount")
                            continue
                        price_raw = msg.get("price") or msg.get("flash_price")
                        if price_raw is not None:
                            try:
                                flash_price = Decimal(str(price_raw))
                            except (InvalidOperation, ValueError):
                                await send_error("flash price must be a number")
                                continue
                        elif msg.get("percent") is not None:
                            try:
                                pct = Decimal(str(msg.get("percent")))
                            except (InvalidOperation, ValueError):
                                await send_error("percent must be a number")
                                continue
                            flash_price = (product.buy_now_price * (Decimal("100") - pct) / Decimal("100")).quantize(Decimal("0.01"))
                        else:
                            await send_error("Send a flash price or a discount percent")
                            continue
                        if flash_price <= 0 or flash_price >= product.buy_now_price:
                            await send_error("Flash price must be below the regular price")
                            continue
                        product.flash_sale = True
                        product.flash_price = flash_price
                        product.flash_ends_at = datetime.now(timezone.utc) + timedelta(seconds=duration)
                        db.commit()
                        db.refresh(product)
                        payload = {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "product_updated", "product": payload["product"]})
                feed_manager.publish(payload)

            elif mtype in ("flash_sale_stop", "flash_stop"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can stop a flash sale")
                            continue
                        product.flash_price = None
                        product.flash_ends_at = None
                        db.commit()
                        db.refresh(product)
                        payload = {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "product_updated", "product": payload["product"]})
                feed_manager.publish(payload)

            # ------------------------------------------------------ offers
            elif mtype == "make_offer":
                try:
                    product_id = int(msg.get("product_id") or 0)
                    amount = Decimal(str(msg.get("amount")))
                except (TypeError, ValueError, InvalidOperation):
                    await send_error("Make offer requires integer product_id and numeric amount")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        product = db.scalar(
                            select(Product).where(Product.id == product_id).with_for_update()
                        )
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if product.seller_id == user.id:
                            await send_error("Sellers cannot make offers on their own products")
                            continue
                        if (product.listing_type or "auction") != "buy_now" or not product.accept_offers:
                            await send_error("This item does not accept offers")
                            continue
                        if product.stock <= 0 or product.status == ProductStatus.SOLD:
                            await send_error("This item is out of stock")
                            continue
                        current_price = active_flash_price(product) or product.buy_now_price
                        if amount <= 0 or (current_price is not None and amount >= current_price):
                            await send_error("Offer must be below the Buy It Now price — use Buy Now instead")
                            continue
                        has_pm = db.scalar(
                            select(PaymentMethod.id).where(PaymentMethod.user_id == user.id).limit(1)
                        )
                        if has_pm is None:
                            await send_error("Add a payment method before making an offer")
                            continue
                        offer = Offer(
                            product_id=product.id,
                            stream_id=product.stream_id,
                            buyer_id=user.id,
                            seller_id=product.seller_id,
                            amount=amount,
                            status="pending",
                        )
                        db.add(offer)
                        db.commit()
                        db.refresh(offer)
                        payload = {
                            "type": "offer:created",
                            "product_id": product_id,
                            "offer": _offer_payload(offer, user.username),
                            "server_time": _server_time_ms(),
                        }
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)

            elif mtype in ("accept_offer", "decline_offer"):
                try:
                    offer_id = int(msg.get("offer_id") or 0)
                except (TypeError, ValueError):
                    await send_error("offer_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        offer = db.get(Offer, offer_id)
                        if offer is None or offer.stream_id != stream_id:
                            await send_error("Offer not found in this stream")
                            continue
                        if offer.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the seller can accept or decline offers")
                            continue
                        if offer.status != "pending":
                            await send_error("This offer is already decided")
                            continue
                        product = db.scalar(
                            select(Product).where(Product.id == offer.product_id).with_for_update()
                        )
                        if mtype == "decline_offer":
                            offer.status = "declined"
                            db.commit()
                            db.refresh(offer)
                            payload = {"type": "offer:updated", "product_id": offer.product_id, "offer": _offer_payload(offer), "server_time": _server_time_ms()}
                            extra = []
                        else:
                            if product is None or product.stock <= 0 or product.status == ProductStatus.SOLD:
                                await send_error("This item is out of stock")
                                continue
                            product.stock -= 1
                            if product.stock == 0:
                                product.status = ProductStatus.SOLD
                                product.closed_at = datetime.now(timezone.utc)
                            order = Order(
                                product_id=product.id,
                                stream_id=product.stream_id,
                                buyer_id=offer.buyer_id,
                                seller_id=product.seller_id,
                                bid_id=None,
                                amount=offer.amount,
                                status=OrderStatus.PENDING_PAYMENT,
                            )
                            db.add(order)
                            offer.status = "accepted"
                            db.commit()
                            db.refresh(product)
                            order = charge_winner(db, order)
                            buyer_user = db.get(User, offer.buyer_id)
                            payload = {"type": "offer:updated", "product_id": offer.product_id, "offer": _offer_payload(offer, buyer_user.username if buyer_user else None), "server_time": _server_time_ms()}
                            extra = [
                                {"type": "buy_now:claimed", "product_id": product.id, "buyer_id": offer.buyer_id, "username": buyer_user.username if buyer_user else None, "price": str(order.amount), "stock_remaining": product.stock, "order_id": order.id, "server_time": _server_time_ms()},
                                {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()},
                            ]
                            feed_product = product_payload(product)
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                for extra_payload in extra:
                    await manager.broadcast(stream_id, extra_payload)
                if mtype == "accept_offer":
                    feed_manager.publish({"type": "product_updated", "product": feed_product})
                    feed_manager.publish({"type": "store:updated", "product": feed_product})

            # ------------------------------------------------------ giveaway
            elif mtype == "giveaway_start":
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can start a giveaway")
                            continue
                        try:
                            _dur = msg.get("duration_seconds")
                            start_giveaway(
                                db, product,
                                duration_seconds=int(_dur) if _dur else None,
                            )
                        except HTTPException as e:
                            await send_error(str(e.detail))
                            continue
                        db.commit()
                        db.refresh(product)
                        _ensure_giveaway_task(stream_id, product_id, product.giveaway_ends_at, session_factory)
                        payload = {
                            "type": "giveaway:started",
                            "product_id": product_id,
                            "ends_at": product.giveaway_ends_at.isoformat() if product.giveaway_ends_at else None,
                            "duration_seconds": giveaway_duration_seconds(product),
                            "entrants_count": giveaway_entrants_count(db, product_id),
                            "server_time": _server_time_ms(),
                        }
                        store_payload = {
                            "type": "store:updated",
                            "product_id": product_id,
                            "product": product_payload(product),
                            "server_time": _server_time_ms(),
                        }
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                await manager.broadcast(stream_id, store_payload)

            elif mtype == "giveaway_enter":
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                db = session_factory()
                try:
                    product = db.get(Product, product_id)
                    if product is None or product.stream_id != stream_id:
                        await send_error("Product not found in this stream")
                        continue
                    try:
                        enter_giveaway(db, product, user)
                    except HTTPException as e:
                        await send_error(str(e.detail))
                        continue
                    db.commit()
                    count = giveaway_entrants_count(db, product_id)
                finally:
                    db.close()
                await manager.broadcast(stream_id, {
                    "type": "giveaway:entered",
                    "product_id": product_id,
                    "user_id": user.id,
                    "username": user.username,
                    "entrants_count": count,
                    "server_time": _server_time_ms(),
                })

            elif mtype == "giveaway_draw":
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                db = session_factory()
                try:
                    stream = db.get(Stream, stream_id)
                    product = db.get(Product, product_id)
                    if product is None or product.stream_id != stream_id:
                        await send_error("Product not found in this stream")
                        continue
                    if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                        await send_error("Only the stream's seller can draw a giveaway winner")
                        continue
                finally:
                    db.close()
                try:
                    await _draw_and_broadcast_giveaway(
                        stream_id, product_id, session_factory, manual=True
                    )
                except HTTPException as e:
                    await send_error(str(e.detail))
                    continue

            elif mtype == "giveaway_cancel":
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        product = db.get(Product, product_id)
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can cancel a giveaway")
                            continue
                        try:
                            cancel_giveaway(db, product)
                        except HTTPException as e:
                            await send_error(str(e.detail))
                            continue
                        db.commit()
                        db.refresh(product)
                        gw = _giveaways.pop(stream_id, None)
                        if gw is not None and gw.get("task") is not None:
                            gw["task"].cancel()
                        payload = {"type": "giveaway:cancelled", "product_id": product_id, "server_time": _server_time_ms()}
                        store_payload = {
                            "type": "store:updated",
                            "product_id": product_id,
                            "product": product_payload(product),
                            "server_time": _server_time_ms(),
                        }
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                await manager.broadcast(stream_id, store_payload)

            # ------------------------------------------------------ chat settings (seller)
            elif mtype in ("chat_toggle", "slow_mode"):
                enabled = bool(msg.get("enabled", True))
                db = session_factory()
                try:
                    stream = db.get(Stream, stream_id)
                    if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                        await send_error("Only the stream's seller can change chat settings")
                        continue
                finally:
                    db.close()
                if mtype == "chat_toggle":
                    if enabled:
                        _chat_disabled.discard(stream_id)
                    else:
                        _chat_disabled.add(stream_id)
                else:
                    if enabled:
                        _slow_mode.add(stream_id)
                    else:
                        _slow_mode.discard(stream_id)
                await manager.broadcast(stream_id, {
                    "type": "chat:settings",
                    "chat_enabled": stream_id not in _chat_disabled,
                    "slow_mode": stream_id in _slow_mode,
                    "server_time": _server_time_ms(),
                })

            # ------------------------------------------------------ stage mode (seller camera vs product)
            elif mtype == "stage_mode":
                mode = str(msg.get("mode") or "").lower()
                if mode not in ("camera", "image"):
                    await send_error("stage mode must be 'camera' or 'image'")
                    continue
                db = session_factory()
                try:
                    stream = db.get(Stream, stream_id)
                    if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                        await send_error("Only the stream's seller can change the stage mode")
                        continue
                finally:
                    db.close()
                _stage_modes[stream_id] = mode
                await manager.broadcast(stream_id, {
                    "type": "stage:mode",
                    "mode": mode,
                    "server_time": _server_time_ms(),
                })

            # ------------------------------------------------------ end show (seller)
            elif mtype == "end_show":
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        stream = db.get(Stream, stream_id)
                        if stream is None or stream.seller_id != user.id or user.role != Role.SELLER:
                            await send_error("Only the stream's seller can end the show")
                            continue
                        state = _auctions.pop(stream_id, None)
                        if state is not None:
                            if state.task is not None:
                                state.task.cancel()
                            running = db.get(Product, state.product_id)
                            if running is not None and running.status == ProductStatus.LIVE:
                                from sqlalchemy import delete as _del2
                                db.execute(_del2(Bid).where(Bid.product_id == running.id))
                                running.status = ProductStatus.QUEUED
                                running.current_price = running.starting_price
                                running.auction_ends_at = None
                                running.sudden_death = False
                        gw = _giveaways.pop(stream_id, None)
                        if gw is not None and gw.get("task") is not None:
                            gw["task"].cancel()
                            gw_product = db.get(Product, gw["product_id"])
                            if gw_product is not None and gw_product.status == ProductStatus.PINNED:
                                gw_product.status = ProductStatus.QUEUED
                        stream_products = db.scalars(select(Product).where(Product.stream_id == stream_id)).all()
                        for sp in stream_products:
                            sp.flash_price = None
                            sp.flash_ends_at = None
                        stream.status = StreamStatus.ENDED
                        stream.ended_at = datetime.now(timezone.utc)
                        stream.viewer_count = 0
                        db.commit()
                        payload = {"type": "show:ended", "stream_id": stream_id, "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, payload)
                feed_manager.publish({"type": "stream_updated", "stream": {"id": stream_id, "status": "ended"}})


            # ------------------------------------------------------ buy it now (fixed price)
            elif mtype in ("buy_now", "buy_it_now", "purchase"):
                try:
                    product_id = int(msg.get("product_id") or 0)
                except (TypeError, ValueError):
                    await send_error("product_id must be an integer")
                    continue
                async with _stream_lock(stream_id):
                    db = session_factory()
                    try:
                        product = db.scalar(
                            select(Product).where(Product.id == product_id).with_for_update()
                        )
                        if product is None or product.stream_id != stream_id:
                            await send_error("Product not found in this stream")
                            continue
                        if product.seller_id == user.id:
                            await send_error("Sellers cannot buy their own products")
                            continue
                        if (product.listing_type or "auction") != "buy_now" or product.buy_now_price is None:
                            await send_error("This is not a Buy It Now item")
                            continue
                        if product.stock <= 0 or product.status == ProductStatus.SOLD:
                            await send_error("This item is out of stock")
                            continue
                        has_pm = db.scalar(
                            select(PaymentMethod.id).where(PaymentMethod.user_id == user.id).limit(1)
                        )
                        if has_pm is None:
                            await send_error("Add a payment method before buying")
                            continue
                        product.stock -= 1
                        if product.stock == 0:
                            product.status = ProductStatus.SOLD
                            product.closed_at = datetime.now(timezone.utc)
                        order = Order(
                            product_id=product.id,
                            stream_id=product.stream_id,
                            buyer_id=user.id,
                            seller_id=product.seller_id,
                            bid_id=None,
                            amount=active_flash_price(product) or product.buy_now_price,
                            status=OrderStatus.PENDING_PAYMENT,
                        )
                        db.add(order)
                        db.commit()
                        db.refresh(product)
                        order = charge_winner(db, order)
                        claimed_payload = {
                            "type": "buy_now:claimed",
                            "product_id": product.id,
                            "buyer_id": user.id,
                            "username": user.username,
                            "price": str(order.amount),
                            "stock_remaining": product.stock,
                            "order_id": order.id,
                            "server_time": _server_time_ms(),
                        }
                        store_payload = {"type": "store:updated", "product": product_payload(product), "server_time": _server_time_ms()}
                    finally:
                        db.close()
                await manager.broadcast(stream_id, claimed_payload)
                await manager.broadcast(stream_id, store_payload)
                feed_manager.publish({"type": "product_updated", "product": store_payload["product"]})
                feed_manager.publish(store_payload)

            else:
                await send_error(f"Unknown message type: {mtype!r}")
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(stream_id, websocket)
        await _broadcast_viewer_count(stream_id, session_factory)
