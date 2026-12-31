import json
from datetime import datetime
from decimal import Decimal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator

from app.models import OrderStatus, ProductStatus, Role, StreamStatus

# ---------------------------------------------------------------- users


class UserRegister(BaseModel):
    email: EmailStr
    username: str = Field(min_length=3, max_length=80)
    full_name: str = Field(default="", max_length=120)
    password: str = Field(min_length=8, max_length=128)
    role: Role = Role.BUYER
    country: str = Field(default="", max_length=80)
    phone: str = Field(default="", max_length=30)
    referral_code: str = Field(default="", max_length=80)


class UserLogin(BaseModel):
    email: EmailStr
    password: str


class GoogleLogin(BaseModel):
    credential: str  # Google ID token (JWT) from Identity Services
    role: Role = Role.BUYER  # only used when creating a new account
    referral_code: str = Field(default="", max_length=80)
    create_only: bool = False  # sign-up intent: 409 if the account already exists


class EmailCheckIn(BaseModel):
    email: EmailStr


class ShippingAddressIn(BaseModel):
    full_name: str = Field(default="", max_length=120)
    line: str = Field(max_length=300)
    line2: str = Field(default="", max_length=300)
    city: str = Field(max_length=120)
    state: str = Field(max_length=120)
    postcode: str = Field(max_length=20)
    country: str = Field(default="India", max_length=80)
    phone: str = Field(default="", max_length=30)


class AddressBookIn(ShippingAddressIn):
    is_default_shipping: bool = False
    is_return_address: bool = False


class FirebaseLogin(BaseModel):
    id_token: str  # Firebase Auth ID token (verified server-side)
    role: Role = Role.BUYER  # only used when creating a new account
    # Profile fields from the sign-up form; only used on first creation.
    full_name: str = Field(default="", max_length=120)
    country: str = Field(default="", max_length=80)
    phone: str = Field(default="", max_length=30)
    referral_code: str = Field(default="", max_length=80)
    create_only: bool = False  # sign-up intent: 409 if the account already exists


class UserUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=120)
    country: str | None = Field(default=None, max_length=80)
    phone: str | None = Field(default=None, max_length=30)
    email: EmailStr | None = None
    current_password: str | None = None


class PasswordChange(BaseModel):
    current_password: str
    new_password: str = Field(min_length=8, max_length=128)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    email: str
    username: str
    full_name: str
    role: Role
    country: str
    phone: str = ""
    is_admin: bool = False
    created_at: datetime


class TokenOut(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserOut


# ---------------------------------------------------------------- direct messages

class DirectMessageCreate(BaseModel):
    recipient_id: int = Field(gt=0)
    body: str = Field(min_length=1, max_length=2000)


class DirectMessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    sender_id: int
    recipient_id: int
    sender_username: str = ""
    body: str
    created_at: datetime
    read_at: datetime | None = None


class ConversationOut(BaseModel):
    user_id: int
    username: str = ""
    full_name: str = ""
    role: str = ""
    last_body: str = ""
    last_at: datetime
    unread_count: int = 0


class UserSearchOut(BaseModel):
    id: int
    username: str = ""
    full_name: str = ""
    role: str = ""


# ---------------------------------------------------------------- follows + push

class FollowOut(BaseModel):
    seller_id: int
    username: str = ""
    full_name: str = ""


class PushTokenRegister(BaseModel):
    token: str = Field(min_length=1, max_length=512)
    platform: str = "web"


class PushTokenRemove(BaseModel):
    token: str = Field(min_length=1, max_length=512)


# ---------------------------------------------------------------- admin

class AdminSuspendRequest(BaseModel):
    suspended: bool


class AdminKycRequest(BaseModel):
    status_value: str = Field(min_length=1, max_length=20)


# ---------------------------------------------------------------- streams


class StreamCreate(BaseModel):
    title: str = Field(min_length=1, max_length=300)
    category: str = Field(default="", max_length=80)
    cover_url: str = Field(default="", max_length=500)
    # Sequential roll for the show (seller can pause/resume it in the room).
    sequential: bool = False
    # Planned start (UTC ISO). Must be in the future when provided.
    scheduled_at: datetime | None = None
    # Planned lots in the lineup (1-100). lot_count is the current name;
    # planned_lot_count is the legacy alias (kept in sync server-side).
    planned_lot_count: int | None = Field(default=None, ge=1, le=100)
    lot_count: int | None = Field(default=None, ge=1, le=100)
    video_mode: str = Field(default="camera", pattern="^(camera|recorded)$")
    recorded_video_url: str | None = Field(default=None, max_length=500)
    video_duration_seconds: int | None = Field(default=None, ge=1, le=1800)
    video_thumbnail_url: str | None = Field(default=None, max_length=500)


class StreamUpdate(BaseModel):
    """Edit a show (owner seller only). Only fields sent are changed."""

    title: str | None = Field(default=None, min_length=1, max_length=300)
    category: str | None = Field(default=None, max_length=80)
    cover_url: str | None = Field(default=None, max_length=500)
    scheduled_at: datetime | None = None
    planned_lot_count: int | None = Field(default=None, ge=1, le=100)
    lot_count: int | None = Field(default=None, ge=1, le=100)
    sequential: bool | None = None
    video_mode: str | None = Field(default=None, pattern="^(camera|recorded)$")
    recorded_video_url: str | None = Field(default=None, max_length=500)
    video_duration_seconds: int | None = Field(default=None, ge=1, le=1800)
    video_thumbnail_url: str | None = Field(default=None, max_length=500)


class VideoPauseUpdate(BaseModel):
    paused: bool


class StreamSequentialUpdate(BaseModel):
    sequential: bool


class StreamStatusUpdate(BaseModel):
    status: StreamStatus


class LiveKitTokenOut(BaseModel):
    """Short-lived LiveKit join token + the WebSocket URL to connect to."""

    token: str
    ws_url: str
    room_name: str
    identity: str
    participant_role: str  # "publisher" (owning seller) | "viewer" (buyer)
    can_publish: bool
    can_subscribe: bool


class StreamOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    seller_id: int
    seller_username: str = ""
    seller_name: str = ""
    title: str
    category: str
    cover_url: str = ""
    status: StreamStatus
    viewer_count: int
    sequential: bool = False
    started_at: datetime | None
    ended_at: datetime | None
    scheduled_at: datetime | None = None
    planned_lot_count: int | None = None
    lot_count: int | None = None
    current_lot: int | None = None
    share_count: int = 0
    video_mode: str = "camera"
    recorded_video_url: str = ""
    video_duration_seconds: int | None = None
    video_thumbnail_url: str = ""
    video_paused: bool = False
    video_pause_started_at: datetime | None = None
    video_total_paused_seconds: float = 0.0
    last_seen_at: datetime | None = None
    created_at: datetime


# ---------------------------------------------------------------- products


class ProductCreate(BaseModel):
    title: str = Field(min_length=1, max_length=300)
    description: str = Field(default="", max_length=1000)
    category: str = Field(default="", max_length=80)
    condition: str = Field(default="", max_length=80)
    image_url: str = Field(default="", max_length=500)
    video_url: str = Field(default="", max_length=1000)
    # ge=0 (not gt) so giveaways can be created at exactly £0; the router
    # rejects a £0 starting price for auction/buy_now listings.
    starting_price: Decimal = Field(ge=0)
    buy_now_price: Decimal | None = Field(default=None, gt=0)
    queue_position: int | None = Field(default=None, ge=0)
    # "auction" = timed auction item; "buy_now" = fixed-price item bought
    # instantly at buy_now_price against `stock` while the stream is live.
    listing_type: str = Field(default="auction", max_length=20)
    stock: int = Field(default=1, ge=0)
    lot_number: int | None = Field(default=None, ge=1)
    lot_total: int | None = Field(default=None, ge=1)
    min_increment: Decimal | None = Field(default=None, gt=0)
    # Per-item auction length (seconds). Null/absent = default 30. When the
    # item goes live the backend sets auction_ends_at = now + this value.
    duration_seconds: int | None = Field(default=None, ge=1, le=3600)
    # Giveaway entry window (seconds) saved at listing time; null = 60.
    giveaway_duration_seconds: int | None = Field(default=None, ge=5, le=3600)
    sudden_death: bool = False
    allow_pre_bids: bool = False
    accept_offers: bool = False
    flash_sale: bool = False


class ProductStatusUpdate(BaseModel):
    status: ProductStatus


class ProductPatch(BaseModel):
    """Edit a queued/pinned/live item (owner seller only). Only fields sent
    are changed. Changing duration_seconds while live applies at the next
    start — the running countdown keeps its auction_ends_at."""

    title: str | None = Field(default=None, min_length=1, max_length=300)
    starting_price: Decimal | None = Field(default=None, gt=0)
    duration_seconds: int | None = Field(default=None, ge=1, le=3600)
    giveaway_duration_seconds: int | None = Field(default=None, ge=5, le=3600)
    sudden_death: bool | None = None


class ProductMediaUpdate(BaseModel):
    """Attach/replace a product's image and/or video (owner seller only)."""

    image_url: str | None = Field(default=None, max_length=500)
    video_url: str | None = Field(default=None, max_length=1000)


class ProductOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    stream_id: int
    seller_id: int
    title: str
    description: str
    category: str
    condition: str
    image_url: str
    video_url: str
    starting_price: Decimal
    buy_now_price: Decimal | None
    current_price: Decimal
    status: ProductStatus
    queue_position: int
    listing_type: str = "auction"
    stock: int = 1
    lot_number: int | None = None
    lot_total: int | None = None
    min_increment: Decimal | None = None
    auction_ends_at: datetime | None = None
    duration_seconds: int = 10
    share_count: int = 0
    sudden_death: bool = False
    allow_pre_bids: bool = False
    accept_offers: bool = False
    flash_sale: bool = False
    flash_price: Decimal | None = None
    flash_ends_at: datetime | None = None
    giveaway_duration_seconds: int = 60
    giveaway_state: str = "idle"
    giveaway_ends_at: datetime | None = None
    giveaway_winner_user_id: int | None = None
    giveaway_winner_username: str | None = None
    giveaway_drawn_at: datetime | None = None
    giveaway_entrants_count: int = 0
    created_at: datetime


class GiveawayEnterOut(BaseModel):
    entered: bool = True
    product_id: int
    entrants_count: int
    state: str
    ends_at: datetime | None = None


class GiveawayStateOut(BaseModel):
    product_id: int
    state: str
    entrants_count: int
    entered_by_me: bool
    ends_at: datetime | None = None
    duration_seconds: int = 60
    winner_user_id: int | None = None
    winner_username: str | None = None
    drawn_at: datetime | None = None


class GiveawayEntryOut(BaseModel):
    user_id: int
    username: str | None = None
    created_at: datetime


class GiveawayEntriesOut(BaseModel):
    product_id: int
    count: int
    entries: list[GiveawayEntryOut]


class OfferOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    product_id: int
    stream_id: int
    buyer_id: int
    seller_id: int
    amount: Decimal
    status: str
    created_at: datetime


# ---------------------------------------------------------------- bids / orders


class BidCreate(BaseModel):
    amount: Decimal = Field(gt=0)


class BidOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    product_id: int
    stream_id: int
    user_id: int
    username: str | None = None
    amount: Decimal
    created_at: datetime


class OrderStatusUpdate(BaseModel):
    status: OrderStatus


class OrderOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    product_id: int
    stream_id: int
    buyer_id: int
    seller_id: int
    seller_username: str = ""
    seller_name: str = ""
    bid_id: int | None
    product_title: str = ""
    lot_number: int | None = None
    amount: Decimal
    status: OrderStatus
    payment_provider: str = ""
    payment_intent_id: str | None = None
    payment_status: str = ""
    payment_error: str = ""
    payment_method_id: int | None = None
    paid_at: datetime | None
    shipping_address: dict | None = None
    created_at: datetime

    @field_validator("shipping_address", mode="before")
    @classmethod
    def _parse_shipping_address(cls, v):
        if isinstance(v, str):
            try:
                parsed = json.loads(v)
            except ValueError:
                return None
            return parsed if isinstance(parsed, dict) else None
        return v


class GiveawayDrawOut(BaseModel):
    product: ProductOut
    order: OrderOut | None = None
    winner_user_id: int | None = None
    winner_username: str | None = None
    entrants_count: int = 0
    drawn_at: datetime | None = None


class NotificationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    type: str
    title: str
    body: str
    data: dict | None = None
    is_read: bool
    created_at: datetime

    @field_validator("data", mode="before")
    @classmethod
    def _parse_data(cls, v):
        if isinstance(v, str):
            try:
                parsed = json.loads(v)
            except ValueError:
                return None
            return parsed if isinstance(parsed, dict) else None
        return v


# ---------------------------------------------------------------- payments


class PaymentMethodCreate(BaseModel):
    """Attach a Stripe PaymentMethod to the signed-in buyer.

    `payment_method_id` is the `pm_...` id from Stripe.js/Elements
    (test ids like pm_card_visa work in test mode)."""

    payment_method_id: str = Field(min_length=3, max_length=255)
    set_as_default: bool = True


class PaymentMethodOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    provider: str
    provider_payment_method_id: str
    provider_customer_id: str
    brand: str
    last4: str
    exp_month: int | None
    exp_year: int | None
    is_default: bool
    created_at: datetime
