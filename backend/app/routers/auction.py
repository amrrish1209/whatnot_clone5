"""Products (auction queue), Bids and Orders."""

import logging
from datetime import timezone as _timezone
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import (
    Bid,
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
    OfferOut,
    OrderOut,
    OrderStatusUpdate,
    ProductCreate,
    ProductMediaUpdate,
    ProductOut,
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
        starting_price=payload.starting_price,
        buy_now_price=payload.buy_now_price,
        current_price=payload.starting_price,
        queue_position=position,
        listing_type=listing_type,
        stock=payload.stock if listing_type in ("buy_now", "giveaway") else 1,
        lot_number=payload.lot_number,
        lot_total=payload.lot_total,
        min_increment=payload.min_increment,
        allow_pre_bids=payload.allow_pre_bids,
        accept_offers=payload.accept_offers,
        flash_sale=payload.flash_sale,
    )
    db.add(product)
    try:
        db.flush()  # assign the product id (used in the saved image filename)
        if not (payload.image_url or "").strip():
            _apply_product_image(product)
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
    return product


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
    return db.scalars(
        select(Product)
        .where(Product.stream_id == stream_id)
        .order_by(Product.queue_position)
    ).all()


@router.get("/products/{product_id}", response_model=ProductOut)
def get_product(product_id: int, db: Session = Depends(get_db)):
    return get_product_or_404(db, product_id)


@router.patch("/products/{product_id}/status", response_model=ProductOut)
def update_product_status(
    product_id: int,
    payload: ProductStatusUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Call a product live (queued -> live) or pull it (queued -> cancelled)."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status in (ProductStatus.SOLD, ProductStatus.UNSOLD):
        raise HTTPException(status_code=409, detail="This product is already closed")
    if payload.status == ProductStatus.SOLD:
        raise HTTPException(
            status_code=422,
            detail="Use POST /products/{id}/close to sell a product (creates the order)",
        )
    if payload.status == ProductStatus.UNSOLD and product.status != ProductStatus.LIVE:
        raise HTTPException(status_code=409, detail="Only a live product can be closed unsold")
    product.status = payload.status
    if payload.status == ProductStatus.UNSOLD:
        product.closed_at = utcnow()
    if payload.status == ProductStatus.PINNED:
        # Showcasing only: no timer runs until the seller starts the auction.
        product.auction_ends_at = None
        product.sudden_death = False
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
    if product.seller_id == bidder.id:
        raise HTTPException(status_code=403, detail="Sellers cannot bid on their own products")
    if not has_payment_method(db, bidder.id):
        raise HTTPException(
            status_code=402,
            detail="Save a payment method before bidding (POST /payments/method)",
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
            raise HTTPException(status_code=409, detail="Auction has ended")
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
    if product.buy_now_price is not None and payload.amount >= product.buy_now_price:
        order = _close_product(db, product)  # winning bid is this bid (highest amount)
    db.commit()
    db.refresh(bid)
    if order is not None:
        charge_winner(db, order)  # automatic charge off the saved card
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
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


@router.post("/products/{product_id}/close", response_model=CloseOut)
def close_auction(
    product_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """End the auction: highest bidder wins (Order created, then charged
    automatically against their saved card) or it goes unsold."""
    product = get_product_or_404(db, product_id)
    if product.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this product")
    if product.status not in (ProductStatus.QUEUED, ProductStatus.PINNED, ProductStatus.LIVE):
        raise HTTPException(status_code=409, detail="This product is already closed")
    order = _close_product(db, product)
    db.commit()
    db.refresh(product)
    if order is not None:
        order = charge_winner(db, order)
    db.refresh(product)
    feed_manager.publish({"type": "product_updated", "product": product_payload(product)})
    return CloseOut(product=ProductOut.model_validate(product),
                    order=OrderOut.model_validate(order) if order else None)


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
            detail="Save a payment method before buying (POST /payments/method)",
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
