"""Database models.

Users (buyers and sellers), Streams (live rooms), Products (items queued
for auction in a stream), Bids (amount, timestamp, user, product) and
Orders (a won product awaiting / completing payment).

Types are intentionally portable (Enum / Numeric / DateTime / String) so
the same models run on PostgreSQL (production, see docker-compose.yml)
and on a temporary SQLite database in the test suite.
"""

import enum
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import (
    Boolean,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.ext.hybrid import hybrid_property
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Role(str, enum.Enum):
    BUYER = "buyer"
    SELLER = "seller"


class StreamStatus(str, enum.Enum):
    SCHEDULED = "scheduled"
    LIVE = "live"
    ENDED = "ended"


class ProductStatus(str, enum.Enum):
    QUEUED = "queued"      # in the stream's auction queue, not yet called
    PINNED = "pinned"      # showcased on screen by the seller, no timer running
    LIVE = "live"          # currently being auctioned, bids accepted
    SOLD = "sold"          # auction closed with a winning bid -> has an Order
    UNSOLD = "unsold"      # auction closed with no bids
    CANCELLED = "cancelled"


class OrderStatus(str, enum.Enum):
    PENDING_PAYMENT = "pending_payment"
    PAID = "paid"
    SHIPPED = "shipped"
    DELIVERED = "delivered"
    CANCELLED = "cancelled"
    REFUNDED = "refunded"


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True, nullable=False)
    username: Mapped[str] = mapped_column(String(80), unique=True, index=True, nullable=False)
    full_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    hashed_password: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[Role] = mapped_column(
        Enum(Role), nullable=False, default=Role.BUYER
    )
    country: Mapped[str] = mapped_column(String(80), nullable=False, default="")
    stripe_customer_id: Mapped[str] = mapped_column(
        String(255), nullable=False, default="", index=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    is_admin: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # Google Sign-In subject id ("sub" claim); null for password accounts.
    # Linked on first Google login with a matching verified email.
    google_sub: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    # Seller KYC review state: 'pending' until an admin approves it
    # (POST /admin/users/{id}/kyc). Column added by migration c3d4e5f6a7b8;
    # mapped here so the admin endpoints/UI can read and update it.
    kyc_status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="pending", server_default="pending"
    )
    # Optional contact phone (set at sign-up or in Account Controls);
    # shown to admins in the user detail sheet. Empty when not provided.
    phone: Mapped[str] = mapped_column(
        String(30), nullable=False, default="", server_default=""
    )
    # Firebase Auth user id ("sub" of Firebase ID tokens); null for
    # password/GIS-only accounts. Set on first Firebase sign-in (linked
    # by verified email when the account already exists here).
    firebase_uid: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    # Saved delivery address as a JSON string (see app/address.py);
    # required before bidding so won orders can actually ship.
    shipping_address: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Referral invite code (generated lazily) + who referred this user.
    referral_code: Mapped[str | None] = mapped_column(
        String(80), nullable=True, unique=True, index=True
    )
    referred_by_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )

    streams: Mapped[list["Stream"]] = relationship(
        back_populates="seller", cascade="all, delete-orphan"
    )
    products: Mapped[list["Product"]] = relationship(
        back_populates="seller",
        cascade="all, delete-orphan",
        # Explicit FK: Product also links users via giveaway_winner_user_id.
        foreign_keys="Product.seller_id",
    )
    bids: Mapped[list["Bid"]] = relationship(
        back_populates="bidder", cascade="all, delete-orphan"
    )
    purchases: Mapped[list["Order"]] = relationship(
        "Order", foreign_keys="Order.buyer_id", back_populates="buyer"
    )
    sales: Mapped[list["Order"]] = relationship(
        "Order", foreign_keys="Order.seller_id", back_populates="seller"
    )
    payment_methods: Mapped[list["PaymentMethod"]] = relationship(
        back_populates="user", cascade="all, delete-orphan",
        order_by="PaymentMethod.created_at.desc()",
    )
    messages_sent: Mapped[list["DirectMessage"]] = relationship(
        "DirectMessage", foreign_keys="DirectMessage.sender_id",
        back_populates="sender", cascade="all, delete-orphan",
    )
    messages_received: Mapped[list["DirectMessage"]] = relationship(
        "DirectMessage", foreign_keys="DirectMessage.recipient_id",
        back_populates="recipient", cascade="all, delete-orphan",
    )


class Stream(Base):
    """A live room, owned by exactly one seller."""

    __tablename__ = "streams"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    seller_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    category: Mapped[str] = mapped_column(String(80), nullable=False, default="", index=True)
    # Optional show cover art (uploaded image URL); the app falls back to a
    # bundled category cover when empty.
    cover_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    status: Mapped[StreamStatus] = mapped_column(
        Enum(StreamStatus), nullable=False, default=StreamStatus.SCHEDULED, index=True
    )
    viewer_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Sequential roll: when ON, closing an auction (expiry, manual close,
    # Buy Now, skip) automatically starts the next queued auction item.
    # OFF (default) keeps the next item queued until the seller starts it.
    sequential: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # Last seller heartbeat while live (mobile pings every ~25s). Null for
    # shows created before this column existed / never went live.
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Planned start (UTC) for scheduled shows. Null for instant shows and
    # legacy rows. Displayed in each viewer's own timezone by clients.
    scheduled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    planned_lot_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # How the show is presented live: "camera" (seller camera) or
    # "recorded" (uploaded video plays for buyers, camera stays off).
    video_mode: Mapped[str] = mapped_column(String(20), nullable=False, default="camera")
    recorded_video_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    video_duration_seconds: Mapped[int | None] = mapped_column(Integer, nullable=True)
    video_thumbnail_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    # Recorded playback sync: pause accumulation so late joiners land at
    # (now - started_at - total_paused - current_pause) % duration.
    video_paused: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    video_pause_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    video_total_paused_seconds: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    share_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Sequential-lots lineup size (1-100) when sequential is ON. Kept in
    # sync with planned_lot_count (legacy alias column).
    lot_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Lot number currently running (set when a lot starts); null in manual mode.
    current_lot: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    seller: Mapped[User] = relationship(back_populates="streams")

    @hybrid_property
    def seller_username(self) -> str:
        return self.seller.username if self.seller is not None else ""

    @hybrid_property
    def seller_name(self) -> str:
        if self.seller is None:
            return ""
        return self.seller.full_name or self.seller.username

    products: Mapped[list["Product"]] = relationship(
        back_populates="stream", cascade="all, delete-orphan",
        order_by="Product.queue_position",
    )
    bids: Mapped[list["Bid"]] = relationship(back_populates="stream")
    orders: Mapped[list["Order"]] = relationship(back_populates="stream")


class Product(Base):
    """An item queued for auction inside a stream.

    `current_price` is a denormalized cache of the highest bid amount
    (kept in sync transactionally by POST /products/{id}/bids); the Bid
    rows themselves remain the source of truth for history.
    """

    __tablename__ = "products"
    __table_args__ = (
        UniqueConstraint("stream_id", "queue_position", name="uq_product_stream_position"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seller_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    description: Mapped[str] = mapped_column(String(1000), nullable=False, default="")
    category: Mapped[str] = mapped_column(String(80), nullable=False, default="", index=True)
    condition: Mapped[str] = mapped_column(String(80), nullable=False, default="")
    image_url: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    # Optional product video (direct MP4/WebM link, or an uploaded file served
    # from /media/...). Played in the live room while the lot is being bid on.
    video_url: Mapped[str] = mapped_column(String(1000), nullable=False, default="")

    starting_price: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    buy_now_price: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    current_price: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)

    status: Mapped[ProductStatus] = mapped_column(
        Enum(ProductStatus), nullable=False, default=ProductStatus.QUEUED, index=True
    )
    queue_position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    share_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Sequential live-auction workflow: "auction" items run timed auctions
    # (pin -> showcase -> start timer -> bids -> sold -> next item);
    # "buy_now" items are fixed-price purchases against `stock`, no timer.
    listing_type: Mapped[str] = mapped_column(
        String(20), nullable=False, default="auction", index=True
    )
    stock: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    # Batch / multi-quantity sequential lots: position of this unit
    # within its batch ("Lot #3 of 10"), null for ordinary single lots.
    lot_number: Mapped[int | None] = mapped_column(Integer, nullable=True)
    lot_total: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Optional seller-set minimum bid increment; null = derive from price.
    min_increment: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    # Server-authoritative countdown: when the running auction ends (UTC).
    # Null unless an auction timer is actively running.
    auction_ends_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # This item's auction length in seconds, saved at listing time. When an
    # auction starts the backend sets auction_ends_at = now + this value
    # (a per-start override from the room is persisted back here). Default
    # 30s matches the apps' previous fixed timer; old rows backfilled by
    # migration also get 30.
    duration_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=10)
    sudden_death: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )
    # Phase 3 live-sale extras (seller-set at listing time / while live).
    allow_pre_bids: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )
    accept_offers: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )
    flash_sale: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )
    flash_price: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    flash_ends_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # Giveaway (listing_type == "giveaway"): entry window saved at listing
    # time, plus the persisted draw state machine
    # idle -> running -> drawn | cancelled. The winner/draw time are
    # recorded here so a draw can never happen twice and the result
    # survives restarts/reconnects (the $0 Order is the fulfilment record).
    giveaway_duration_seconds: Mapped[int] = mapped_column(
        Integer, nullable=False, default=60, server_default="60"
    )
    giveaway_state: Mapped[str] = mapped_column(
        String(20), nullable=False, default="idle", server_default="idle", index=True
    )
    giveaway_ends_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    giveaway_winner_user_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    giveaway_drawn_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    stream: Mapped[Stream] = relationship(back_populates="products")
    seller: Mapped[User] = relationship(
        back_populates="products", foreign_keys=[seller_id]
    )
    bids: Mapped[list["Bid"]] = relationship(
        back_populates="product", cascade="all, delete-orphan",
        order_by="Bid.amount.desc()",
    )
    # Auctions create exactly one order (at close); Buy It Now items create
    # one order per purchase against their stock, so this is a list.
    orders: Mapped[list["Order"]] = relationship(
        back_populates="product",
        order_by="Order.created_at",
    )
    offers: Mapped[list["Offer"]] = relationship(
        back_populates="product",
        cascade="all, delete-orphan",
        order_by="Offer.created_at.desc()",
    )
    giveaway_entries: Mapped[list["GiveawayEntry"]] = relationship(
        back_populates="product",
        cascade="all, delete-orphan",
    )
    offers: Mapped[list["Offer"]] = relationship(
        back_populates="product",
        cascade="all, delete-orphan",
        order_by="Offer.created_at.desc()",
    )
    giveaway_entries: Mapped[list["GiveawayEntry"]] = relationship(
        back_populates="product",
        cascade="all, delete-orphan",
    )
    giveaway_winner: Mapped["User | None"] = relationship(
        "User", foreign_keys=[giveaway_winner_user_id]
    )

    @hybrid_property
    def giveaway_entrants_count(self) -> int:
        try:
            return len(self.giveaway_entries or [])
        except Exception:
            return 0

    @hybrid_property
    def giveaway_winner_username(self) -> str | None:
        try:
            winner = self.giveaway_winner
        except Exception:
            return None
        return winner.username if winner is not None else None


class Bid(Base):
    """One placed bid: amount, timestamp, bidder and product."""

    __tablename__ = "bids"
    __table_args__ = (
        Index("ix_bids_product_amount", "product_id", "amount"),
        Index("ix_bids_product_created", "product_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    product_id: Mapped[int] = mapped_column(
        ForeignKey("products.id", ondelete="CASCADE"), nullable=False, index=True
    )
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False, index=True
    )

    product: Mapped[Product] = relationship(back_populates="bids")
    stream: Mapped[Stream] = relationship(back_populates="bids")
    bidder: Mapped[User] = relationship(back_populates="bids")
    order: Mapped["Order | None"] = relationship(back_populates="bid", uselist=False)


class Order(Base):
    """Created when an auction closes with a winner (one per product), or
    per Buy It Now purchase against a fixed-price item's stock."""

    __tablename__ = "orders"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    product_id: Mapped[int] = mapped_column(
        ForeignKey("products.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    buyer_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seller_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    bid_id: Mapped[int | None] = mapped_column(
        ForeignKey("bids.id", ondelete="SET NULL"), nullable=True
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    status: Mapped[OrderStatus] = mapped_column(
        Enum(OrderStatus), nullable=False,
        default=OrderStatus.PENDING_PAYMENT, index=True,
    )
    # Automatic-charge outcome (populated when the auction settles and a
    # PaymentIntent is created/confirmed for the winner's saved card).
    payment_provider: Mapped[str] = mapped_column(String(30), nullable=False, default="")
    payment_intent_id: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    payment_status: Mapped[str] = mapped_column(String(40), nullable=False, default="")
    payment_error: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    payment_method_id: Mapped[int | None] = mapped_column(
        ForeignKey("payment_methods.id", ondelete="SET NULL"), nullable=True
    )
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Delivery-address snapshot (JSON string) copied from the buyer at win
    # time so the seller can ship even if the buyer later edits their profile.
    shipping_address: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )

    product: Mapped[Product] = relationship(back_populates="orders")
    stream: Mapped[Stream] = relationship(back_populates="orders")

    @hybrid_property
    def seller_username(self) -> str:
        return self.seller.username if self.seller is not None else ""

    @hybrid_property
    def seller_name(self) -> str:
        if self.seller is None:
            return ""
        return self.seller.full_name or self.seller.username

    @hybrid_property
    def product_title(self) -> str:
        return self.product.title if self.product is not None else ""

    @hybrid_property
    def lot_number(self):
        return self.product.lot_number if self.product is not None else None

    buyer: Mapped[User] = relationship("User", foreign_keys=[buyer_id], back_populates="purchases")
    seller: Mapped[User] = relationship("User", foreign_keys=[seller_id], back_populates="sales")
    bid: Mapped[Bid | None] = relationship(back_populates="order")
    payment_method: Mapped["PaymentMethod | None"] = relationship(back_populates="orders")


class Notification(Base):
    """In-app inbox entry (seller-live, won/outbid, order updates). Created
    server-side at the event; mirrors the push sent to the user's devices."""

    __tablename__ = "notifications"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    type: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    body: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    data: Mapped[str | None] = mapped_column(Text, nullable=True)  # JSON string
    is_read: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, index=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    user: Mapped["User"] = relationship("User", foreign_keys=[user_id])


class PaymentMethod(Base):
    """A buyer's saved card (Stripe PaymentMethod), usable for automatic
    off-session charges when the buyer wins an auction. Only the Stripe
    ids + display card info (brand/last4/expiry) are stored — never PAN."""

    __tablename__ = "payment_methods"
    __table_args__ = (
        UniqueConstraint(
            "user_id", "provider_payment_method_id",
            name="uq_pm_user_provider_id",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    provider: Mapped[str] = mapped_column(String(30), nullable=False, default="stripe")
    provider_payment_method_id: Mapped[str] = mapped_column(
        String(255), nullable=False, index=True
    )
    provider_customer_id: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    brand: Mapped[str] = mapped_column(String(40), nullable=False, default="")
    last4: Mapped[str] = mapped_column(String(4), nullable=False, default="")
    exp_month: Mapped[int | None] = mapped_column(Integer, nullable=True)
    exp_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    user: Mapped[User] = relationship(back_populates="payment_methods")
    orders: Mapped[list["Order"]] = relationship(back_populates="payment_method")


class Offer(Base):
    """A buyer's offer on a Buy It Now item during a live show.
    pending -> accepted (creates an Order at the offer price, decrements
    stock) or declined. Seller decides from the Offers tab."""

    __tablename__ = "offers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    product_id: Mapped[int] = mapped_column(
        ForeignKey("products.id", ondelete="CASCADE"), nullable=False, index=True
    )
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    buyer_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seller_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="pending", index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )

    product: Mapped[Product] = relationship(back_populates="offers")
    buyer: Mapped[User] = relationship("User", foreign_keys=[buyer_id])
    seller: Mapped[User] = relationship("User", foreign_keys=[seller_id])


class GiveawayEntry(Base):
    """One viewer's entry into a running giveaway for a product."""

    __tablename__ = "giveaway_entries"
    __table_args__ = (
        UniqueConstraint("product_id", "user_id", name="uq_giveaway_entry_user"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    product_id: Mapped[int] = mapped_column(
        ForeignKey("products.id", ondelete="CASCADE"), nullable=False, index=True
    )
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )

    product: Mapped[Product] = relationship(back_populates="giveaway_entries")
    user: Mapped[User] = relationship("User", foreign_keys=[user_id])


class DirectMessage(Base):
    """One direct (1:1) message between two users (e.g. buyer -> seller
    from the seller profile sheet). Body is text, or a "/media/..." path
    for photo messages sent via the DM camera button."""

    __tablename__ = "direct_messages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    sender_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    recipient_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    body: Mapped[str] = mapped_column(String(2000), nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False, index=True
    )
    read_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )

    sender: Mapped[User] = relationship("User", foreign_keys=[sender_id], back_populates="messages_sent")
    recipient: Mapped[User] = relationship("User", foreign_keys=[recipient_id], back_populates="messages_received")


class Follow(Base):
    """Buyer -> seller follow (drives 'seller is LIVE' push alerts)."""

    __tablename__ = "follows"
    __table_args__ = (UniqueConstraint("follower_id", "seller_id", name="uq_follows_pair"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    follower_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seller_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False, index=True
    )


class ShowReminder(Base):
    """Buyer -> scheduled show reminder (push alert when the show goes live)."""

    __tablename__ = "show_reminders"
    __table_args__ = (UniqueConstraint("user_id", "stream_id", name="uq_show_reminders_pair"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    stream_id: Mapped[int] = mapped_column(
        ForeignKey("streams.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False, index=True
    )


class UserAddress(Base):
    """One saved address in a user's address book (delivery / return)."""

    __tablename__ = "user_addresses"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    full_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    line1: Mapped[str] = mapped_column(String(300), nullable=False, default="")
    line2: Mapped[str] = mapped_column(String(300), nullable=False, default="")
    city: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    state: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    postcode: Mapped[str] = mapped_column(String(20), nullable=False, default="")
    country: Mapped[str] = mapped_column(String(80), nullable=False, default="")
    phone: Mapped[str] = mapped_column(String(30), nullable=False, default="")
    is_default_shipping: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_return_address: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class PushToken(Base):
    """One FCM device token per (user, device/browser) for web push."""

    __tablename__ = "push_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    token: Mapped[str] = mapped_column(String(512), nullable=False, unique=True, index=True)
    platform: Mapped[str] = mapped_column(String(20), nullable=False, default="web")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )
