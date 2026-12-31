"""Products (auction queue), Bids and Orders."""

import logging
import random
import threading
import time
from datetime import timedelta as _timedelta
from datetime import timezone as _timezone
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import get_db, get_session_factory
from app.models import (
    Bid,
    GiveawayEntry,
    Offer,
    Order,
    OrderStatus,
    Product,
    ProductStatus,
    Role,
    Stream,
    StreamStatus,
    User,
    utcnow,
)
from app.routers.streams import get_stream_or_404
from app.schemas import (
    BidCreate,
    BidOut,
    GiveawayDrawOut,
    GiveawayEnterOut,
    GiveawayEntriesOut,
    GiveawayEntryOut,
    GiveawayStateOut,
    OfferOut,
    OrderOut,
    OrderStatusUpdate,
    ProductCreate,
    ProductMediaUpdate,
    ProductOut,
    ProductPatch,
    ProductStatusUpdate,
)
from app.config import settings
from app.events import feed_manager, product_payload
from app.imagegen import (
    fetch_generated_image,
    find_real_card_image,
    find_sample_image,
    product_image_url,
)
from app.address import has_valid_shipping_address
from app.notifications import add_notification
from app.payments import charge_winner, has_payment_method
from app.routers.media import UPLOAD_DIR
from app.security import get_current_user, require_role

router = APIRouter(tags=["auction"])
logger = logging.getLogger(__name__)


class CloseOut(BaseModel):
    product: ProductOut
    order: OrderOut | None
    # Set when sequential roll immediately started the next queued item.
    next_product: ProductOut | None = None


class GenerateLots(BaseModel):
    """Create generic numbered lots (Lot 1..N) without per-lot product
    entry. Optional common title/start bid/duration apply to every lot."""

    count: int = Field(ge=1, le=100)
    title: str | None = Field(default=None, max_length=300)
    starting_price: Decimal | None = Field(default=None, gt=0)
    duration_seconds: int | None = Field(default=None, ge=1, le=3600)
    sudden_death: bool = False
    append: bool = False


# Anti-sniping (Standard mode): a bid landing with <= this many seconds
# left pushes the deadline out by the extension. Sudden Death never
# extends. Mirrored by app.ws (imported there) — keep in sync.
ANTI_SNIPING_WINDOW_SECONDS = 10.0
ANTI_SNIPING_EXTENSION_SECONDS = 5.0
DEFAULT_DURATION_SECONDS = 10


def get_product_or_404(db: Session, product_id: int) -> Product:
    product = db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=404, detail="Product not found")
    return product


def _close_product(db: Session, product: Product) -> Order | None:
    """Close an auction: sold to the highest bidder (Order created) or unsold."""
    winning_bid = db.scalars(
        select(Bid).where(Bid.product_id == product.id).order_by(Bid.amount.desc()).limit(1)
    ).first()
    product.closed_at = utcnow()
    product.auction_ends_at = None  # timer is over, however the item closes
    if winning_bid is None:
        product.status = ProductStatus.UNSOLD
        return None
    product.status = ProductStatus.SOLD
    amount = winning_bid.amount
    if product.buy_now_price is not None and amount > product.buy_now_price:
        amount = product.buy_now_price  # Buy Now caps the winning price
    _buyer = db.get(User, winning_bid.user_id)
    order = Order(
        product_id=product.id,
        stream_id=product.stream_id,
        buyer_id=winning_bid.user_id,
        seller_id=product.seller_id,
        bid_id=winning_bid.id,
        amount=amount,
        status=OrderStatus.PENDING_PAYMENT,
        shipping_address=_buyer.shipping_address if _buyer is not None else None,
    )
    db.add(order)
    db.flush()
    add_notification(
        db,
        user_id=winning_bid.user_id,
        type="auction_won",
        title="🎉 You won the auction!",
        body=f"You won {product.title} for {amount}",
        data={"stream_id": product.stream_id, "product_id": product.id, "order_id": order.id},
    )
    add_notification(
        db,
        user_id=product.seller_id,
        type="item_sold",
        title="Your item sold 🎉",
        body=f"{(_buyer.username if _buyer is not None else 'A buyer')} won {product.title} for {amount}",
        data={"stream_id": product.stream_id, "product_id": product.id, "order_id": order.id},
    )
    return order


def _aware_utc(dt):
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=_timezone.utc)


def product_duration_seconds(product: Product) -> int:
    """The item's saved auction length (default 30s for legacy rows)."""
    try:
        secs = int(getattr(product, "duration_seconds", None) or DEFAULT_DURATION_SECONDS)
    except (TypeError, ValueError):
        secs = DEFAULT_DURATION_SECONDS
    return min(max(secs, 1), 3600)


def start_product_auction(db: Session, product: Product, now=None) -> Product:
    """Go live with a server deadline: auction_ends_at = now + the item's
    own duration_seconds. Also stamps streams.current_lot for numbered
    lots. Flush only — caller commits."""
    now = now or utcnow()
    product.status = ProductStatus.LIVE
    product.auction_ends_at = now + _timedelta(seconds=product_duration_seconds(product))
    if product.lot_number is not None:
        _stream = db.get(Stream, product.stream_id)
        if _stream is not None:
            _stream.current_lot = product.lot_number
    db.flush()
    return product


# ------------------------------------------------------------------ giveaways
# Server-authoritative giveaway flow shared by REST and the room socket:
# start (persisted window) -> enter (one per buyer, seller excluded,
# blocked after close) -> draw (exactly once, random entrant, $0 order).
# The draw is claimed with an atomic state UPDATE so concurrent manual /
# auto draws can never pick two winners.

def giveaway_duration_seconds(product: Product) -> int:
    try:
        secs = int(getattr(product, "giveaway_duration_seconds", None) or 60)
    except (TypeError, ValueError):
        secs = 60
    return min(max(secs, 5), 3600)


def giveaway_entrants_count(db: Session, product_id: int) -> int:
    return db.scalar(
        select(func.count(GiveawayEntry.id)).where(GiveawayEntry.product_id == product_id)
    ) or 0


def _require_giveaway(product: Product) -> None:
    if (product.listing_type or "auction") != "giveaway":
        raise HTTPException(status_code=409, detail="This is not a giveaway item")


def enter_giveaway(db: Session, product: Product, user: User) -> GiveawayEntry:
    """Enter one buyer into a running giveaway. Flush only — caller commits."""
    _require_giveaway(product)
    stream = db.get(Stream, product.stream_id)
    if stream is None or stream.status != StreamStatus.LIVE:
        raise HTTPException(status_code=409, detail="Giveaway is not open — the show is not live")
    if product.seller_id == user.id:
        raise HTTPException(status_code=403, detail="Sellers cannot enter their own giveaway")
    state = getattr(product, "giveaway_state", "idle") or "idle"
    if state == "drawn":
        raise HTTPException(status_code=409, detail="Giveaway has ended — the winner has been drawn")
    if state != "running":
        raise HTTPException(status_code=409, detail="Giveaway is not running")
    ends_at = getattr(product, "giveaway_ends_at", None)
    if ends_at is not None and _aware_utc(ends_at) <= utcnow():
        raise HTTPException(status_code=409, detail="Giveaway entry has closed")
    existing = db.scalar(
        select(GiveawayEntry).where(
            GiveawayEntry.product_id == product.id, GiveawayEntry.user_id == user.id
        )
    )
    if existing is not None:
        raise HTTPException(status_code=409, detail="Already entered")
    entry = GiveawayEntry(product_id=product.id, stream_id=product.stream_id, user_id=user.id)
    db.add(entry)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Already entered")
    return entry


def start_giveaway(db: Session, product: Product, duration_seconds: int | None = None) -> Product:
    """Open the entry window: state running with a persisted deadline."""
    _require_giveaway(product)
    stream = db.get(Stream, product.stream_id)
    if stream is None or stream.status != StreamStatus.LIVE:
        raise HTTPException(status_code=409, detail="Go live before starting a giveaway")
    state = getattr(product, "giveaway_state", "idle") or "idle"
    if state == "drawn":
        raise HTTPException(status_code=409, detail="Winner already drawn for this giveaway")
    if product.status in (ProductStatus.SOLD, ProductStatus.CANCELLED):
        raise HTTPException(status_code=409, detail="This item is already closed")
    if product.stock <= 0:
        raise HTTPException(status_code=409, detail="This item is out of stock")
    try:
        dur = int(duration_seconds) if duration_seconds else giveaway_duration_seconds(product)
    except (TypeError, ValueError):
        dur = giveaway_duration_seconds(product)
    dur = min(max(dur, 5), 3600)
    now = utcnow()
    product.status = ProductStatus.PINNED
    product.auction_ends_at = None
    product.giveaway_state = "running"
    product.giveaway_ends_at = now + _timedelta(seconds=dur)
    product.giveaway_winner_user_id = None
    product.giveaway_drawn_at = None
    db.flush()
    return product


def cancel_giveaway(db: Session, product: Product) -> Product:
    """Cancel a running giveaway (no draw, no order). Flush only."""
    _require_giveaway(product)
    state = getattr(product, "giveaway_state", "idle") or "idle"
    if state == "drawn":
        raise HTTPException(status_code=409, detail="Winner already drawn for this giveaway")
    if state == "running":
        product.giveaway_state = "cancelled"
        if product.status == ProductStatus.PINNED:
            product.status = ProductStatus.QUEUED
    db.flush()
    return product


def draw_giveaway(db: Session, product: Product) -> tuple[Order | None, User | None, int]:
    """Draw the winner exactly once from entered buyers only.

    Claims the draw with an atomic running->drawn UPDATE (concurrent
    manual/auto draws lose the race and get 409), picks uniformly at
    random, creates the free $0 order (PAID — nothing to charge, so the
    seller can ship straight away) and records in-app notifications for
    winner + seller. Flush only — caller commits, then broadcasts/pushes.
    """
    _require_giveaway(product)
    state = getattr(product, "giveaway_state", "idle") or "idle"
    if state == "drawn":
        raise HTTPException(status_code=409, detail="Winner already drawn")
    if state != "running":
        raise HTTPException(status_code=409, detail="Giveaway is not running")
    entries = db.scalars(
        select(GiveawayEntry)
        .where(GiveawayEntry.product_id == product.id)
        .order_by(GiveawayEntry.created_at, GiveawayEntry.id)
    ).all()
    if not entries:
        raise HTTPException(status_code=400, detail="No entries yet — a winner cannot be drawn")
    claimed = db.execute(
        update(Product)
        .where(Product.id == product.id, Product.giveaway_state == "running")
        .values(giveaway_state="drawn")
    )
    if claimed.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=409, detail="Winner already drawn")
    product.giveaway_state = "drawn"
    winner_entry = random.choice(entries)
    winner = db.get(User, winner_entry.user_id)
    now = utcnow()
    product.giveaway_winner_user_id = winner_entry.user_id
    product.giveaway_drawn_at = now
    order = Order(
        product_id=product.id,
        stream_id=product.stream_id,
        buyer_id=winner_entry.user_id,
        seller_id=product.seller_id,
        bid_id=None,
        amount=Decimal("0"),
        status=OrderStatus.PAID,
        payment_status="free_giveaway",
        payment_error="",
        paid_at=now,
        shipping_address=winner.shipping_address if winner is not None else None,
    )
    db.add(order)
    db.flush()
    product.stock = max(0, (product.stock or 0) - 1)
    if product.stock == 0:
        product.status = ProductStatus.SOLD
        product.closed_at = now
    add_notification(
        db,
        user_id=winner_entry.user_id,
        type="giveaway_won",
        title="🎁 You won the giveaway!",
        body=f"You won {product.title} — free! Confirm your delivery address in Orders.",
        data={"stream_id": product.stream_id, "product_id": product.id, "order_id": order.id},
    )
    add_notification(
        db,
        user_id=product.seller_id,
        type="giveaway_drawn",
        title="Giveaway winner drawn 🎁",
        body=f"{(winner.username if winner is not None else 'A buyer')} won {product.title}",
        data={"stream_id": product.stream_id, "product_id": product.id, "order_id": order.id},
    )
    db.flush()
    return order, winner, len(entries)


def _publish_giveaway(stream_id: int, payload: dict, product: Product) -> None:
    """Broadcast a giveaway event to the room (thread-safe) + home feed.
    Best-effort: rooms poll products every few seconds as a fallback."""
    try:
        from app import ws as ws_mod

        ws_mod.manager.publish(stream_id, payload)
        ws_mod.manager.publish(stream_id, {
            "type": "store:updated",
            "product_id": product.id,
            "product": product_payload(product),
            "server_time": int(time.time() * 1000),
        })
    except Exception:
        pass
    feed_manager.publish({"type": "store:updated", "product": product_payload(product)})


def _stop_giveaway_task(stream_id: int) -> None:
    try:
        from app import ws as ws_mod

        gw = ws_mod._giveaways.pop(stream_id, None)
        if gw is not None and gw.get("task") is not None:
            gw["task"].cancel()
    except Exception:
        pass


def next_queued_auction_product(
    db: Session, stream_id: int, after_position: int | None = None
) -> Product | None:
    """First queued/pinned auction item in queue_position order (after the
    given position when provided). Buy-now/giveaway items never auto-start."""
    stmt = (
        select(Product)
        .where(
            Product.stream_id == stream_id,
            Product.status.in_([ProductStatus.QUEUED, ProductStatus.PINNED]),
            Product.listing_type == "auction",
        )
        .order_by(Product.queue_position)
    )
    if after_position is not None:
        stmt = stmt.where(Product.queue_position > after_position)
    return db.scalars(stmt).first()


def ready_next_auction_product(
    db: Session, stream: Stream | None, after_position: int | None
) -> Product | None:
    """Sequential roll: make the next queued item READY when the show's
    sequential flag is ON and the show is live: it becomes PINNED (on
    screen, waiting for the seller) with NO countdown running — the
    seller taps Start to begin its timer. Flush only; caller commits.
    Never loops: closed items are no longer QUEUED/PINNED, and the search
    is strictly after the just-closed item's position."""
    if stream is None or not getattr(stream, "sequential", False):
        return None
    if stream.status != StreamStatus.LIVE:
        return None
    nxt = next_queued_auction_product(db, stream.id, after_position)
    if nxt is None:
        return None
    nxt.status = ProductStatus.PINNED
    nxt.auction_ends_at = None
    if nxt.lot_number is not None:
        stream.current_lot = nxt.lot_number
    db.flush()
    return nxt


def queue_exhausted(db: Session, stream_id: int) -> bool:
    """True when no queued/pinned auction item remains in the show."""
    return (
        next_queued_auction_product(db, stream_id) is None
    )


def expire_product_if_due(
    db: Session, product: Product, now=None
) -> tuple[bool, Order | None, Product | None]:
    """Lazy expiry for one product: if its auction deadline has passed,
    close it exactly like a manual close (sold+order or unsold) and roll
    sequentially if enabled. Flush only — caller commits.
    Returns (expired, order, next_product)."""
    now = now or utcnow()
    if product.status != ProductStatus.LIVE or product.auction_ends_at is None:
        return False, None, None
    if _aware_utc(product.auction_ends_at) > now:
        return False, None, None
    order = _close_product(db, product)
    stream = db.get(Stream, product.stream_id)
    nxt = ready_next_auction_product(db, stream, product.queue_position) if stream else None
    return True, order, nxt


def _pop_ws_auction_state(stream_id: int, product_id: int) -> None:
    """Drop the in-memory countdown for a settled product (sync context;
    same pattern as streams._settle_running_products)."""
    try:
        from app import ws as ws_mod

        state = ws_mod._auctions.get(stream_id)
        if state is not None and state.product_id == product_id:
            ws_mod._auctions.pop(stream_id, None)
            if state.task is not None:
                state.task.cancel()
    except Exception:
        pass


def _schedule_ws_countdown(product: Product) -> None:
    """Ask the WS layer to (re)arm the countdown task for a started item."""
    try:
        from app import ws as ws_mod

        if product.auction_ends_at is not None:
            ws_mod.schedule_auction_countdown(
                product.stream_id,
                product.id,
                _aware_utc(product.auction_ends_at),
                bool(product.sudden_death),
            )
    except Exception:
        pass


def _publish_product_pair(closed: Product, nxt: Product | None) -> None:
    feed_manager.publish({"type": "product_updated", "product": product_payload(closed)})
    feed_manager.publish({"type": "store:updated", "product": product_payload(closed)})
    if nxt is not None:
        feed_manager.publish({"type": "product_updated", "product": product_payload(nxt)})
        feed_manager.publish({"type": "store:updated", "product": product_payload(nxt)})


def _publish_queue_finished(stream_id: int) -> None:
    feed_manager.publish(
        {
            "type": "queue:finished",
            "stream_id": stream_id,
            "server_time": int(time.time() * 1000),
        }
    )


def _expire_due_products(db: Session, stream_id: int, now=None) -> list[dict]:
    """Lazy expiry on the read/bid path: settle every due LIVE auction in
    this stream (sold/unsold + order + sequential roll), commit, charge
    winners, publish updates and (re)arm countdown tasks. This guarantees
    auto-close/roll even when no countdown task is alive (app backgrounded,
    restart, REST-started auctions) — the next product read, bid attempt
    or room join settles it. Returns settlement outcomes."""
    now = now or utcnow()
    live = db.scalars(
        select(Product).where(
            Product.stream_id == stream_id, Product.status == ProductStatus.LIVE
        )
    ).all()
    outcomes: list[dict] = []
    for product in live:
        expired, order, nxt = expire_product_if_due(db, product, now)
        if expired:
            outcomes.append({"closed": product, "order": order, "next": nxt})
    if not outcomes:
        return outcomes
    db.commit()
    stream = db.get(Stream, stream_id)
    sequential_on = bool(stream and getattr(stream, "sequential", False))
    for outcome in outcomes:
        closed = outcome["closed"]
        db.refresh(closed)
        _pop_ws_auction_state(stream_id, closed.id)
        if outcome["order"] is not None:
            outcome["order"] = charge_winner(db, outcome["order"])
            db.refresh(closed)
        nxt = outcome["next"]
        if nxt is not None:
            db.refresh(nxt)
        _publish_product_pair(closed, nxt)
        if nxt is None and sequential_on and queue_exhausted(db, stream_id):
            _publish_queue_finished(stream_id)
    return outcomes


def effective_increment(product: Product) -> Decimal:
    """Minimum bid increment: seller-set `min_increment`, else the standard
    table (same steps the web/Android clients display):
    under £10 -> £1, £10–£49 -> £2, £50–£99 -> £5, £100+ -> £10."""
    if product.min_increment is not None:
        return product.min_increment
    price = product.current_price
    if price < 10:
        return Decimal("1")
    if price < 50:
        return Decimal("2")
    if price < 100:
        return Decimal("5")
    return Decimal("10")


def active_flash_price(product: Product) -> Decimal | None:
    """The flash-sale price if one is currently running on this product."""
    if product.flash_price is None or product.flash_ends_at is None:
        return None
    ends = product.flash_ends_at
    if ends.tzinfo is None:
        ends = ends.replace(tzinfo=_timezone.utc)
    return product.flash_price if utcnow() < ends else None


def _apply_product_image(product: Product) -> None:
    """Fill a blank product image, in order: stored sample (instant) ->
    real Pokemon TCG scan for Pokemon listings -> AI generation fetched
    and self-hosted. Leaves image_url blank if AI generation stays busy
    (the UI then shows an emoji tile, never the busy placeholder).

    The product id must already be assigned (flush first / existing row).
    """
    if not settings.AI_PRODUCT_IMAGES:
        return
    sample = find_sample_image(product.title, product.category, product.description)
    if sample is not None:
        # Stored sample for these typed words: reuse it instantly instead
        # of waiting for a fresh generation.
        try:
            ai_dir = UPLOAD_DIR / "ai"
            ai_dir.mkdir(parents=True, exist_ok=True)
            (ai_dir / f"product-{product.id}.jpg").write_bytes(sample.read_bytes())
            product.image_url = f"/media/ai/product-{product.id}.jpg"
            return
        except OSError:
            logger.warning("Could not reuse sample image for product %s", product.id)
    real = find_real_card_image(product.title, product.category, product.description)
    if real:
        # Official card scan (Pokemon TCG) — real product picture, no
        # generation wait and no self-hosting needed.
        product.image_url = real
        return
    # Stable prompt-based seed: the same typed words reuse the
    # already-generated (cached) Pollinations image on repeats.
    generated_url = product_image_url(
        product.title,
        product.category,
        product.description,
        product.condition,
        seed=None,
        base_url=settings.POLLINATIONS_BASE_URL,
        width=settings.AI_IMAGE_WIDTH,
        height=settings.AI_IMAGE_HEIGHT,
    )
    product.image_url = generated_url
    if not settings.AI_IMAGE_PREFETCH:
        return
    # Fetch + self-host once, so viewers never see Pollinations' "busy"
    # placeholder. Still busy after retries -> blank rather than placeholder.
    data = fetch_generated_image(
        generated_url,
        attempts=settings.AI_IMAGE_FETCH_ATTEMPTS,
        timeout=settings.AI_IMAGE_FETCH_TIMEOUT_SECONDS,
        delay=settings.AI_IMAGE_RETRY_DELAY_SECONDS,
    )
    if data:
        try:
            ai_dir = UPLOAD_DIR / "ai"
            ai_dir.mkdir(parents=True, exist_ok=True)
            (ai_dir / f"product-{product.id}.jpg").write_bytes(data)
            product.image_url = f"/media/ai/product-{product.id}.jpg"
        except OSError:
            logger.warning(
                "Could not save AI image for product %s; keeping generated URL",
                product.id,
            )
    else:
        logger.warning(
            "AI image generation busy/failed for product %s; leaving image blank",
            product.id,
        )
        product.image_url = ""


def repair_sample_images(session_factory) -> int:
    """Recreate missing self-hosted sample copies (e.g. after a redeploy
    wiped the ephemeral uploads folder). Sample files ship with the repo,
    so this is instant and needs no network. Returns the repaired count."""
    db = session_factory()
    try:
        repaired = 0
        products = db.scalars(
            select(Product).where(Product.image_url.startswith("/media/ai/"))
        ).all()
        for product in products:
            local = UPLOAD_DIR / product.image_url.removeprefix("/media/")
            if local.is_file():
                continue
            sample = find_sample_image(product.title, product.category, product.description)
            if sample is None:
                continue
            try:
                local.parent.mkdir(parents=True, exist_ok=True)
                local.write_bytes(sample.read_bytes())
                repaired += 1
            except OSError:
                logger.warning("Could not restore sample image for product %s", product.id)
        return repaired
    finally:
        db.close()


def _background_session():
    """Fresh session for the image backfill thread, respecting test
    dependency overrides the same way app.push does (get_db override
    first — test fixtures override that one — then session factory)."""
    try:
        from app.main import app as _app

        override_db = _app.dependency_overrides.get(get_db)
        if override_db is not None:
            produced = override_db()
            return next(produced) if hasattr(produced, "__next__") else produced
        factory_fn = _app.dependency_overrides.get(get_session_factory, get_session_factory)
        made = factory_fn()
        return made() if callable(made) else made
    except Exception:
        from app.database import SessionLocal

        return SessionLocal()


_image_backfill_lock = threading.Lock()


def _backfill_product_image(product_id: int) -> None:
    """Fill a blank product image off the request path (sample copy,
    real-card lookup, AI fetch+self-host can take seconds). Runs in a
    daemon thread with its own session (serialized: caps concurrent
    AI fetches and avoids DB connection contention); publishes store
    updates so open rooms/cards swap the placeholder for the real image."""
    with _image_backfill_lock:
        _backfill_product_image_locked(product_id)


def _backfill_product_image_locked(product_id: int) -> None:
    try:
        # Short read session, then generate WITHOUT holding a DB session
        # open during the slow fetch, then a short write session.
        from types import SimpleNamespace

        db = _background_session()
        try:
            product = db.get(Product, product_id)
            if product is None or (product.image_url or "").strip():
                return
            probe = SimpleNamespace(
                id=product.id,
                title=product.title,
                category=product.category,
                description=product.description,
                condition=product.condition,
                image_url="",
            )
        finally:
            db.close()
        _apply_product_image(probe)  # type: ignore[arg-type]
        db = _background_session()
        try:
            product = db.get(Product, product_id)
            if product is None or (product.image_url or "").strip():
                return
            product.image_url = probe.image_url
            db.commit()
            db.refresh(product)
            feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
            feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
        finally:
            db.close()
    except Exception:
        logger.warning("product image backfill failed for product %s", product_id, exc_info=True)


def schedule_product_image_backfill(product_id: int) -> None:
    threading.Thread(
        target=_backfill_product_image, args=(product_id,), daemon=True, name=f"img-{product_id}"
    ).start()


# ------------------------------------------------------------------ products


@router.post(
    "/streams/{stream_id}/products",
    response_model=ProductOut,
    status_code=status.HTTP_201_CREATED,
)
def create_product(
    stream_id: int,
    payload: ProductCreate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Queue a product for auction in one of the seller's streams."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    listing_type = (payload.listing_type or "auction").lower()
    if listing_type not in ("auction", "buy_now", "giveaway"):
        raise HTTPException(
            status_code=422, detail="listing_type must be 'auction', 'buy_now', or 'giveaway'"
        )
    if listing_type == "buy_now" and payload.buy_now_price is None:
        raise HTTPException(
            status_code=422, detail="buy_now items require a buy_now_price (the fixed price)"
        )
    if listing_type != "giveaway" and payload.starting_price <= 0:
        raise HTTPException(
            status_code=422, detail="starting_price must be greater than 0"
        )
    if (
        listing_type == "auction"
        and payload.buy_now_price is not None
        and payload.buy_now_price <= payload.starting_price
    ):
        raise HTTPException(
            status_code=422, detail="buy_now_price must be greater than starting_price"
        )
    if stream.status == StreamStatus.ENDED:
        raise HTTPException(status_code=409, detail="Cannot add products to an ended stream")
    position = payload.queue_position
    if position is None:
        position = (
            db.scalar(
                select(func.coalesce(func.max(Product.queue_position), -1)).where(
                    Product.stream_id == stream_id
                )
            )
            + 1
        )
    product = Product(
        stream_id=stream_id,
        seller_id=seller.id,
        title=payload.title,
        description=payload.description,
        category=payload.category or stream.category,
        condition=payload.condition,
        image_url=payload.image_url,
        video_url=payload.video_url,
        # Giveaways are free: price is always £0 however the client sent it.
        starting_price=Decimal("0") if listing_type == "giveaway" else payload.starting_price,
        buy_now_price=payload.buy_now_price,
        current_price=Decimal("0") if listing_type == "giveaway" else payload.starting_price,
        queue_position=position,
        listing_type=listing_type,
        stock=payload.stock if listing_type in ("buy_now", "giveaway") else 1,
        lot_number=payload.lot_number,
        lot_total=payload.lot_total,
        min_increment=payload.min_increment,
        duration_seconds=(
            min(max(int(payload.duration_seconds), 1), 3600)
            if payload.duration_seconds
            else DEFAULT_DURATION_SECONDS
        ),
        sudden_death=bool(payload.sudden_death) if listing_type == "auction" else False,
        giveaway_duration_seconds=(
            min(max(int(payload.giveaway_duration_seconds or 60), 5), 3600)
            if listing_type == "giveaway"
            else 60
        ),
        allow_pre_bids=payload.allow_pre_bids,
        accept_offers=payload.accept_offers,
        flash_sale=payload.flash_sale,
    )
    db.add(product)
    needs_image = not (payload.image_url or "").strip()
    try:
        db.flush()  # assign the product id (used in the saved image filename)
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail=f"Queue position {position} is already taken in this stream",
        )
    db.refresh(product)
    feed_manager.publish({"type": "product_created", "product": product_payload(product)})
    feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
    if needs_image:
        # Never block create/Go Live on image generation: the product
        # returns immediately with a blank image (UI placeholder) and
        # the backfill thread fills it in + publishes the update.
        schedule_product_image_backfill(product.id)
    return product


@router.post("/streams/{stream_id}/lots")
def generate_lots(
    stream_id: int,
    payload: GenerateLots,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Create generic numbered lots (Lot 1..N) for a sequential show —
    no per-lot product entry needed. Idempotent unless append=true:
    with existing products it returns them unchanged; append adds the
    next numbered lots after the current queue and updates lot_count."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    if stream.status == StreamStatus.ENDED:
        raise HTTPException(status_code=409, detail="This show has ended")
    if not getattr(stream, "sequential", False):
        raise HTTPException(status_code=409, detail="Turn Sequential on before generating lots")
    existing = db.scalars(
        select(Product).where(Product.stream_id == stream_id).order_by(Product.queue_position)
    ).all()
    if existing and not payload.append:
        return {
            "created": 0,
            "already": True,
            "lot_count": stream.lot_count or len(existing),
            "first_lot_number": existing[0].lot_number or 1,
            "first_product_id": existing[0].id,
        }
    total_after = (stream.lot_count or len(existing)) + payload.count if payload.append else payload.count
    if total_after > 100:
        raise HTTPException(status_code=422, detail="A show can have at most 100 lots")
    first_number = (max((p.lot_number or 0) for p in existing) + 1) if existing else 1
    next_position = (max((p.queue_position for p in existing), default=-1) + 1)
    common_title = (payload.title or "").strip()
    created = []
    for i in range(payload.count):
        n = first_number + i
        product = Product(
            stream_id=stream_id,
            seller_id=seller.id,
            title=common_title or f"Lot {n}",
            description="",
            category=stream.category or "",
            condition="",
            image_url="",
            video_url="",
            starting_price=payload.starting_price or Decimal("10"),
            buy_now_price=None,
            current_price=payload.starting_price or Decimal("10"),
            queue_position=next_position + i,
            listing_type="auction",
            stock=1,
            lot_number=n,
            lot_total=total_after,
            duration_seconds=payload.duration_seconds or DEFAULT_DURATION_SECONDS,
            sudden_death=bool(payload.sudden_death),
        )
        db.add(product)
        created.append(product)
    stream.lot_count = total_after
    stream.planned_lot_count = total_after
    db.commit()
    for product in created:
        db.refresh(product)
        if stream.lot_count and product.lot_total != stream.lot_count:
            product.lot_total = stream.lot_count
    db.commit()
    for product in created:
        feed_manager.publish({"type": "product_created", "product": product_payload(product)})
        feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
    return {
        "created": len(created),
        "already": False,
        "lot_count": total_after,
        "first_lot_number": first_number,
        "first_product_id": created[0].id if created else None,
    }


@router.post("/streams/{stream_id}/backfill-images")
def backfill_stream_images(
    stream_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Fill blank product images in this room (owner seller only).

    Listed products created before automatic images existed have an empty
    image_url (emoji tile in the UI). This applies the same matching-image
    logic as product creation: stored sample -> real Pokemon TCG scan ->
    AI generation (self-hosted). Returns the product ids that were filled.
    """
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    products = db.scalars(
        select(Product)
        .where(Product.stream_id == stream_id)
        .order_by(Product.queue_position)
    ).all()
    updated: list[int] = []
    for product in products:
        img = (product.image_url or "").strip()
        if img.startswith("/media/ai/") and (UPLOAD_DIR / img.removeprefix("/media/")).is_file():
            continue
        if img and not img.startswith("/media/ai/"):
            continue
        # Blank, or a self-hosted copy lost when a redeploy wiped the
        # ephemeral uploads folder: refill/repair it (sample copy, real
        # card scan, or regenerated AI image).
        _apply_product_image(product)
        if (product.image_url or "").strip():
            updated.append(product.id)
    db.commit()
    for pid in updated:
        refreshed = db.get(Product, pid)
        if refreshed is not None:
            feed_manager.publish(
                {"type": "product_updated", "product": product_payload(refreshed)}
            )
    return {"updated": updated, "count": len(updated)}


@router.get("/streams/{stream_id}/products", response_model=list[ProductOut])
def list_stream_products(stream_id: int, db: Session = Depends(get_db)):
    get_stream_or_404(db, stream_id)
    # Lazy expiry: settle (and sequentially roll) any auction past its
    # deadline before returning the queue, so reads always show truth.
    if _expire_due_products(db, stream_id):
        db.expire_all()
    return db.scalars(
        select(Product)
        .where(Product.stream_id == stream_id)
        .order_by(Product.queue_position)
    ).all()


@router.get("/products/{product_id}", response_model=ProductOut)
def get_product(product_id: int, db: Session = Depends(get_db)):
    product = get_product_or_404(db, product_id)
    if _expire_due_products(db, product.stream_id):
        db.expire_all()
        product = get_product_or_404(db, product_id)
    return product


@router.patch("/products/{product_id}/status", response_model=ProductOut)
def update_product_status(
    product_id: int,
    payload: ProductStatusUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Call a product live (queued -> live, server deadline set from its
    saved duration_seconds) or pull it (queued -> cancelled)."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    # Settle anything past its deadline first (may close this product).
    if _expire_due_products(db, product.stream_id):
        db.expire_all()
        product = get_product_or_404(db, product_id)
    if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD, ProductStatus.CANCELLED):
        raise HTTPException(status_code=409, detail="This product is already closed")
    if payload.status == ProductStatus.SOLD:
        raise HTTPException(
            status_code=422,
            detail="Use POST /products/{id}/close to sell a product (creates the order)",
        )
    if payload.status == ProductStatus.UNSOLD and product.status != ProductStatus.LIVE:
        raise HTTPException(status_code=409, detail="Only a live product can be closed unsold")
    if payload.status == ProductStatus.LIVE:
        # Server-authoritative start: deadline = now + saved duration.
        # Re-calling live on a running item restarts its countdown.
        start_product_auction(db, product)
    else:
        product.status = payload.status
    if payload.status == ProductStatus.UNSOLD:
        product.closed_at = utcnow()
        product.auction_ends_at = None
    if payload.status == ProductStatus.PINNED:
        # Showcasing only: no timer runs until the seller starts the
        # auction. The saved duration/sudden-death are preserved.
        product.auction_ends_at = None
    db.commit()
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
    feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
    if payload.status == ProductStatus.LIVE:
        _schedule_ws_countdown(product)
    return product


@router.patch("/products/{product_id}", response_model=ProductOut)
def update_product(
    product_id: int,
    payload: ProductPatch,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Edit an item's title/price/duration/sudden-death (owner only).
    Duration changes apply at the next start; a running countdown keeps
    its auction_ends_at."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD, ProductStatus.CANCELLED):
        raise HTTPException(status_code=409, detail="This product is already closed")
    if payload.title is not None:
        product.title = payload.title
    if payload.starting_price is not None:
        product.starting_price = payload.starting_price
    if payload.duration_seconds is not None:
        product.duration_seconds = min(max(int(payload.duration_seconds), 1), 3600)
    if payload.giveaway_duration_seconds is not None:
        product.giveaway_duration_seconds = min(
            max(int(payload.giveaway_duration_seconds), 5), 3600
        )
    if payload.sudden_death is not None:
        product.sudden_death = bool(payload.sudden_death)
    db.commit()
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
    feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
    return product


@router.patch("/products/{product_id}/media", response_model=ProductOut)
def update_product_media(
    product_id: int,
    payload: ProductMediaUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Attach or replace a product's image/video (e.g. add a product video
    after the lot was queued). Only fields sent are changed."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD):
        raise HTTPException(status_code=409, detail="This product is already closed")
    if payload.image_url is not None:
        product.image_url = payload.image_url
    if payload.video_url is not None:
        product.video_url = payload.video_url
    db.commit()
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
    return product


# ------------------------------------------------------------------ bids


@router.post(
    "/products/{product_id}/bids",
    response_model=BidOut,
    status_code=status.HTTP_201_CREATED,
)
def place_bid(
    product_id: int,
    payload: BidCreate,
    db: Session = Depends(get_db),
    bidder: User = Depends(get_current_user),
):
    """Place a bid. Must exceed the current price; sellers cannot bid on
    their own products; a saved payment method is required (so a win can
    be charged automatically). Reaching Buy Now closes the auction
    immediately and charges the winner."""
    product = get_product_or_404(db, product_id)
    # Lazy expiry first: a bid landing after auction_ends_at settles the
    # auction (and rolls sequentially) and is then rejected — never accepted.
    outcomes = _expire_due_products(db, product.stream_id)
    if any(o["closed"].id == product.id for o in outcomes):
        raise HTTPException(status_code=409, detail="Auction ended")
    if outcomes:
        db.expire_all()
        product = get_product_or_404(db, product_id)
    if product.seller_id == bidder.id:
        raise HTTPException(status_code=403, detail="Sellers cannot bid on their own products")
    # Sequential ready lot: no bids until the seller starts that lot.
    if product.status in (ProductStatus.QUEUED, ProductStatus.PINNED):
        _seq_stream = db.get(Stream, product.stream_id)
        if _seq_stream is not None and _seq_stream.sequential:
            raise HTTPException(status_code=409, detail="Seller will start this lot soon")
    if not has_payment_method(db, bidder.id):
        raise HTTPException(
            status_code=402,
            detail="Add a payment method before bidding",
        )
    if not has_valid_shipping_address(bidder):
        raise HTTPException(
            status_code=400,
            detail="Add a valid delivery address before bidding",
        )
    pre_bid_ok = bool(getattr(product, "allow_pre_bids", False)) and product.status in (
        ProductStatus.QUEUED,
        ProductStatus.PINNED,
    )
    if product.status != ProductStatus.LIVE and not pre_bid_ok:
        raise HTTPException(
            status_code=409, detail=f"Product is not open for bidding (status: {product.status.value})"
        )
    if payload.amount <= product.current_price:
        raise HTTPException(
            status_code=400,
            detail=f"Bid must exceed the current price of {product.current_price}",
        )
    inc = effective_increment(product)
    if payload.amount < product.current_price + inc:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Bid must exceed the current price of {product.current_price} "
                f"by at least {inc} (minimum bid {product.current_price + inc})"
            ),
        )
    if product.auction_ends_at is not None:
        ends = product.auction_ends_at
        if ends.tzinfo is None:
            ends = ends.replace(tzinfo=_timezone.utc)
        if utcnow() >= ends:
            raise HTTPException(status_code=409, detail="Auction ended")
    _prev_top = db.scalars(
        select(Bid).where(Bid.product_id == product.id).order_by(Bid.amount.desc()).limit(1)
    ).first()
    bid = Bid(
        product_id=product.id,
        stream_id=product.stream_id,
        user_id=bidder.id,
        amount=payload.amount,
    )
    db.add(bid)
    product.current_price = payload.amount
    db.flush()  # make the bid visible to the Buy Now close query below
    if _prev_top is not None and _prev_top.user_id != bidder.id:
        add_notification(
            db,
            user_id=_prev_top.user_id,
            type="outbid",
            title="You've been outbid",
            body=f"{product.title} is now at {payload.amount} — bid again to win it back",
            data={"stream_id": product.stream_id, "product_id": product.id},
        )
    order = None
    next_product = None
    extended_ends = None
    stream_row = db.get(Stream, product.stream_id)
    if product.buy_now_price is not None and payload.amount >= product.buy_now_price:
        order = _close_product(db, product)  # winning bid is this bid (highest amount)
        # Sequential roll in the same transaction as the close.
        next_product = ready_next_auction_product(db, stream_row, product.queue_position)
    elif (
        product.status == ProductStatus.LIVE
        and product.auction_ends_at is not None
        and not product.sudden_death
    ):
        # Anti-sniping (existing rule, applied to REST bids too): a bid
        # with <=10s left extends the deadline by 5s. Sudden Death never
        # extends. If the WS start set an explicit extension (e.g. the
        # web app sends extension_seconds=0 for "off"), honour that exact
        # window/amount here too so REST and WS bids agree; with no WS
        # state (REST-started auctions) the standard 10s/+5s rule applies.
        _window = ANTI_SNIPING_WINDOW_SECONDS
        _ext = ANTI_SNIPING_EXTENSION_SECONDS
        try:
            from app import ws as ws_mod

            _st = ws_mod._auctions.get(product.stream_id)
            if _st is not None and _st.product_id == product.id:
                _window = _st.window_sec
                _ext = _st.ext_sec
        except Exception:
            pass
        ends = _aware_utc(product.auction_ends_at)
        remaining = (ends - utcnow()).total_seconds()
        if _ext > 0 and 0 < remaining <= _window:
            extended_ends = ends + _timedelta(seconds=_ext)
            product.auction_ends_at = extended_ends
    db.commit()
    db.refresh(bid)
    if order is not None:
        charge_winner(db, order)  # automatic charge off the saved card
    db.refresh(product)
    if next_product is not None:
        db.refresh(next_product)
    _publish_product_pair(product, next_product)
    if order is not None:
        _pop_ws_auction_state(product.stream_id, product.id)
    if (
        next_product is None
        and order is not None
        and stream_row is not None
        and getattr(stream_row, "sequential", False)
        and queue_exhausted(db, product.stream_id)
    ):
        _publish_queue_finished(product.stream_id)
    if extended_ends is not None:
        # Keep the in-memory WS countdown on the extended deadline.
        try:
            from app import ws as ws_mod

            _state = ws_mod._auctions.get(product.stream_id)
            if _state is not None and _state.product_id == product.id:
                _state.ends_at = extended_ends
        except Exception:
            pass
    return bid


@router.get("/products/{product_id}/bids", response_model=list[BidOut])
def list_bids(product_id: int, db: Session = Depends(get_db)):
    get_product_or_404(db, product_id)
    rows = db.execute(
        select(Bid, User.username)
        .join(User, Bid.user_id == User.id)
        .where(Bid.product_id == product_id)
        .order_by(Bid.amount.desc(), Bid.created_at.desc())
    ).all()
    return [
        BidOut(
            id=b.id,
            product_id=b.product_id,
            stream_id=b.stream_id,
            user_id=b.user_id,
            username=uname,
            amount=b.amount,
            created_at=b.created_at,
        )
        for b, uname in rows
    ]


@router.post("/products/{product_id}/share")
def share_product(
    product_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Count a product share/link-copy (best-effort; never blocks sharing)."""
    product = get_product_or_404(db, product_id)
    db.execute(
        update(Product).where(Product.id == product.id).values(share_count=Product.share_count + 1)
    )
    db.commit()
    db.refresh(product)
    return {"share_count": product.share_count}


@router.post("/products/{product_id}/close", response_model=CloseOut)
def close_auction(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """End the auction: highest bidder wins (Order created, then charged
    automatically against their saved card) or it goes unsold. With
    sequential roll ON, the next queued item starts immediately."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status not in (ProductStatus.QUEUED, ProductStatus.PINNED, ProductStatus.LIVE):
        raise HTTPException(status_code=409, detail="This product is already closed")
    stream_row = db.get(Stream, product.stream_id)
    order = _close_product(db, product)
    next_product = ready_next_auction_product(db, stream_row, product.queue_position)
    db.commit()
    db.refresh(product)
    if order is not None:
        order = charge_winner(db, order)
    db.refresh(product)
    if next_product is not None:
        db.refresh(next_product)
    _pop_ws_auction_state(product.stream_id, product.id)
    _publish_product_pair(product, next_product)
    if (
        next_product is None
        and stream_row is not None
        and getattr(stream_row, "sequential", False)
        and queue_exhausted(db, product.stream_id)
    ):
        _publish_queue_finished(product.stream_id)
    return CloseOut(
        product=ProductOut.model_validate(product),
        order=OrderOut.model_validate(order) if order else None,
        next_product=ProductOut.model_validate(next_product) if next_product else None,
    )


@router.post("/products/{product_id}/skip", response_model=CloseOut)
def skip_product(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Skip the current item without selling it (cancelled, no order).
    With sequential roll ON and the item was live, the next queued item
    starts immediately. Skipping a queued item never starts anything."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD, ProductStatus.CANCELLED):
        raise HTTPException(status_code=409, detail="This product is already closed")
    was_live = product.status == ProductStatus.LIVE
    stream_row = db.get(Stream, product.stream_id)
    position = product.queue_position
    product.status = ProductStatus.CANCELLED
    product.closed_at = utcnow()
    product.auction_ends_at = None
    product.sudden_death = False
    next_product = (
        ready_next_auction_product(db, stream_row, position) if was_live else None
    )
    db.commit()
    db.refresh(product)
    if next_product is not None:
        db.refresh(next_product)
    if was_live:
        _pop_ws_auction_state(product.stream_id, product.id)
    _publish_product_pair(product, next_product)
    if (
        next_product is None
        and was_live
        and stream_row is not None
        and getattr(stream_row, "sequential", False)
        and queue_exhausted(db, product.stream_id)
    ):
        _publish_queue_finished(product.stream_id)
    return CloseOut(
        product=ProductOut.model_validate(product),
        order=None,
        next_product=ProductOut.model_validate(next_product) if next_product else None,
    )


@router.get("/streams/{stream_id}/offers", response_model=list[OfferOut])
def list_stream_offers(
    stream_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Offers on this stream's products visible to the caller: the seller
    sees all offers on their show; buyers see only their own."""
    stream = get_stream_or_404(db, stream_id)
    stmt = select(Offer).where(Offer.stream_id == stream_id).order_by(Offer.created_at.desc())
    if stream.seller_id != current_user.id:
        stmt = stmt.where(Offer.buyer_id == current_user.id)
    return db.scalars(stmt).all()


@router.post("/products/{product_id}/buy-now", response_model=OrderOut, status_code=status.HTTP_201_CREATED)
def buy_now_fixed_price(
    product_id: int,
    db: Session = Depends(get_db),
    buyer: User = Depends(get_current_user),
):
    """Buy a fixed-price (listing_type=buy_now) item instantly at its
    buy_now_price: decrements stock in real time, creates the order and
    auto-charges the buyer's saved card. The WebSocket room handler does
    the same flow for live viewers; this REST route is the fallback."""
    product = db.scalar(
        select(Product).where(Product.id == product_id).with_for_update()
    )
    if product is None:
        raise HTTPException(status_code=404, detail="Product not found")
    if product.seller_id == buyer.id:
        raise HTTPException(status_code=403, detail="Sellers cannot buy their own products")
    if (product.listing_type or "auction") != "buy_now" or product.buy_now_price is None:
        raise HTTPException(
            status_code=409,
            detail="This item is an auction item, not a Buy It Now item",
        )
    if not has_payment_method(db, buyer.id):
        raise HTTPException(
            status_code=402,
            detail="Add a payment method before buying",
        )
    if not has_valid_shipping_address(buyer):
        raise HTTPException(
            status_code=400,
            detail="Add a valid delivery address before buying",
        )
    if product.stock <= 0 or product.status == ProductStatus.SOLD:
        raise HTTPException(status_code=409, detail="This item is out of stock")
    stream = db.get(Stream, product.stream_id)
    if stream is not None and stream.status == StreamStatus.ENDED:
        raise HTTPException(status_code=409, detail="This show has ended")
    product.stock -= 1
    if product.stock == 0:
        product.status = ProductStatus.SOLD
        product.closed_at = utcnow()
    order = Order(
        product_id=product.id,
        stream_id=product.stream_id,
        buyer_id=buyer.id,
        seller_id=product.seller_id,
        bid_id=None,
        amount=active_flash_price(product) or product.buy_now_price,
        status=OrderStatus.PENDING_PAYMENT,
        shipping_address=buyer.shipping_address,
    )
    db.add(order)
    db.commit()
    db.refresh(product)
    order = charge_winner(db, order)
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
    feed_manager.publish({"type": "store:updated", "product": product_payload(product)})
    return order


# ------------------------------------------------------------------ giveaways (REST)
# The room socket mirrors these (giveaway_start/enter/cancel/draw) for
# in-room events; REST is the source of truth both share via the helpers
# above, so either path behaves identically.

@router.post("/products/{product_id}/giveaway/enter", response_model=GiveawayEnterOut)
def enter_giveaway_endpoint(
    product_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Free one-per-buyer entry. 409 'Already entered' on duplicate,
    409 after close/draw, 403 for the seller's own giveaway."""
    product = get_product_or_404(db, product_id)
    enter_giveaway(db, product, current_user)
    db.commit()
    db.refresh(product)
    return {
        "entered": True,
        "product_id": product.id,
        "entrants_count": giveaway_entrants_count(db, product.id),
        "state": product.giveaway_state,
        "ends_at": product.giveaway_ends_at,
    }


@router.get("/products/{product_id}/giveaway", response_model=GiveawayStateOut)
def get_giveaway_state(
    product_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    product = get_product_or_404(db, product_id)
    _require_giveaway(product)
    entered = db.scalar(
        select(GiveawayEntry).where(
            GiveawayEntry.product_id == product.id,
            GiveawayEntry.user_id == current_user.id,
        )
    )
    return {
        "product_id": product.id,
        "state": getattr(product, "giveaway_state", "idle") or "idle",
        "entrants_count": giveaway_entrants_count(db, product.id),
        "entered_by_me": entered is not None,
        "ends_at": product.giveaway_ends_at,
        "duration_seconds": giveaway_duration_seconds(product),
        "winner_user_id": product.giveaway_winner_user_id,
        "winner_username": product.giveaway_winner_username,
        "drawn_at": product.giveaway_drawn_at,
    }


@router.get("/products/{product_id}/giveaway/entries", response_model=GiveawayEntriesOut)
def list_giveaway_entries(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Seller-only entrant list (usernames + entry times) for the draw."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    _require_giveaway(product)
    rows = db.execute(
        select(GiveawayEntry, User.username)
        .join(User, User.id == GiveawayEntry.user_id)
        .where(GiveawayEntry.product_id == product.id)
        .order_by(GiveawayEntry.created_at, GiveawayEntry.id)
    ).all()
    return {
        "product_id": product.id,
        "count": len(rows),
        "entries": [
            {"user_id": e.user_id, "username": uname, "created_at": e.created_at}
            for e, uname in rows
        ],
    }


@router.post("/products/{product_id}/giveaway/start", response_model=ProductOut)
def start_giveaway_endpoint(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Seller starts the entry window (saved giveaway_duration_seconds)."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    start_giveaway(db, product)
    db.commit()
    db.refresh(product)
    try:
        from app import ws as ws_mod

        def _factory():
            return Session(bind=db.get_bind(), expire_on_commit=False)

        ws_mod.schedule_giveaway_countdown(
            product.stream_id, product.id, product.giveaway_ends_at,
            session_factory=_factory,
        )
    except Exception:
        pass
    _publish_giveaway(product.stream_id, {
        "type": "giveaway:started",
        "product_id": product.id,
        "ends_at": product.giveaway_ends_at.isoformat() if product.giveaway_ends_at else None,
        "duration_seconds": giveaway_duration_seconds(product),
        "entrants_count": giveaway_entrants_count(db, product.id),
        "server_time": int(time.time() * 1000),
    }, product)
    return product


@router.post("/products/{product_id}/giveaway/draw", response_model=GiveawayDrawOut)
def draw_giveaway_endpoint(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Seller draws the winner now (early). 400 with zero entries,
    409 once drawn. Creates the winner's free $0 order + notifications."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    order, winner, count = draw_giveaway(db, product)
    db.commit()
    db.refresh(product)
    if order is not None:
        db.refresh(order)
    _stop_giveaway_task(product.stream_id)
    _publish_giveaway(product.stream_id, {
        "type": "giveaway:winner",
        "product_id": product.id,
        "winner_id": product.giveaway_winner_user_id,
        "winner_username": winner.username if winner else None,
        "order_id": order.id if order else None,
        "entrants_count": count,
        "stock_remaining": product.stock,
        "server_time": int(time.time() * 1000),
    }, product)
    if winner is not None:
        from app.push import notify_giveaway_winner

        notify_giveaway_winner(
            winner.id, product.title, product.stream_id, product.id,
            order.id if order else None,
        )
    return {
        "product": product,
        "order": order,
        "winner_user_id": product.giveaway_winner_user_id,
        "winner_username": winner.username if winner else None,
        "entrants_count": count,
        "drawn_at": product.giveaway_drawn_at,
    }


@router.post("/products/{product_id}/giveaway/cancel", response_model=ProductOut)
def cancel_giveaway_endpoint(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    cancel_giveaway(db, product)
    db.commit()
    db.refresh(product)
    _stop_giveaway_task(product.stream_id)
    _publish_giveaway(product.stream_id, {
        "type": "giveaway:cancelled",
        "product_id": product.id,
        "server_time": int(time.time() * 1000),
    }, product)
    return product


# ------------------------------------------------------------------ orders

# target status -> (allowed from-statuses, actor)  actor: buyer | seller | either
_ORDER_TRANSITIONS: dict[OrderStatus, tuple[set[OrderStatus], str]] = {
    OrderStatus.PAID: ({OrderStatus.PENDING_PAYMENT}, "buyer"),
    OrderStatus.SHIPPED: ({OrderStatus.PAID}, "seller"),
    OrderStatus.DELIVERED: ({OrderStatus.SHIPPED}, "seller"),
    OrderStatus.CANCELLED: ({OrderStatus.PENDING_PAYMENT, OrderStatus.PAID}, "either"),
    OrderStatus.REFUNDED: ({OrderStatus.PAID}, "seller"),
}


@router.get("/orders", response_model=list[OrderOut])
def list_orders(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    status_filter: OrderStatus | None = Query(default=None, alias="status"),
):
    stmt = (
        select(Order)
        .where(or_(Order.buyer_id == current_user.id, Order.seller_id == current_user.id))
        .order_by(Order.created_at.desc())
    )
    if status_filter is not None:
        stmt = stmt.where(Order.status == status_filter)
    return db.scalars(stmt).all()


@router.get("/orders/{order_id}", response_model=OrderOut)
def get_order(order_id: int, db: Session = Depends(get_db),
              current_user: User = Depends(get_current_user)):
    order = db.get(Order, order_id)
    if order is None or current_user.id not in (order.buyer_id, order.seller_id):
        raise HTTPException(status_code=404, detail="Order not found")
    return order


@router.post("/orders/{order_id}/retry-payment", response_model=OrderOut)
def retry_payment(order_id: int, db: Session = Depends(get_db),
                  current_user: User = Depends(get_current_user)):
    """Re-attempt the automatic charge for a pending order (buyer only),
    e.g. after saving a working card following a decline."""
    order = db.get(Order, order_id)
    if order is None or order.buyer_id != current_user.id:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.status != OrderStatus.PENDING_PAYMENT:
        raise HTTPException(status_code=409, detail=f"Order is {order.status.value}, not pending payment")
    return charge_winner(db, order)


@router.patch("/orders/{order_id}/status", response_model=OrderOut)
def update_order_status(
    order_id: int,
    payload: OrderStatusUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    order = db.get(Order, order_id)
    if order is None or current_user.id not in (order.buyer_id, order.seller_id):
        raise HTTPException(status_code=404, detail="Order not found")
    rule = _ORDER_TRANSITIONS.get(payload.status)
    if rule is None or order.status not in rule[0]:
        raise HTTPException(
            status_code=409,
            detail=f"Cannot move order from {order.status.value} to {payload.status.value}",
        )
    actor = rule[1]
    is_buyer = current_user.id == order.buyer_id
    if actor == "buyer" and not is_buyer:
        raise HTTPException(status_code=403, detail="Only the buyer can do this (e.g. pay)")
    if actor == "seller" and is_buyer:
        raise HTTPException(status_code=403, detail="Only the seller can do this")
    order.status = payload.status
    if payload.status == OrderStatus.PAID:
        order.paid_at = utcnow()
    _order_notes = {
        OrderStatus.PAID: ("Payment received 💰", f"Buyer paid {order.amount} for product #{order.product_id}"),
        OrderStatus.SHIPPED: ("Your order shipped 📦", f"Product #{order.product_id} is on its way"),
        OrderStatus.DELIVERED: ("Order delivered ✅", f"Product #{order.product_id} was marked delivered"),
    }
    if payload.status in _order_notes:
        _t, _b = _order_notes[payload.status]
        add_notification(
            db,
            user_id=order.seller_id if is_buyer else order.buyer_id,
            type=f"order_{payload.status.value}",
            title=_t,
            body=_b,
            data={"order_id": order.id, "stream_id": order.stream_id, "product_id": order.product_id},
        )
    db.commit()
    db.refresh(order)
    return order
