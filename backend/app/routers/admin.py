"""Admin-only endpoints: platform stats and buyer/seller directory.

Every route requires a user with ``is_admin=True`` (see
``require_admin``); regular buyer/seller tokens get 403.
"""

from datetime import datetime, timezone
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Bid, Follow, Order, OrderStatus, Product, PushToken, Role, Stream, StreamStatus, User
from app.schemas import AdminKycRequest, AdminSuspendRequest
from app.security import get_current_user

router = APIRouter(prefix="/admin", tags=["admin"])


def require_admin(current_user: User = Depends(get_current_user)) -> User:
    if not current_user.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin access only",
        )
    return current_user


def _user_summary(db: Session, user: User) -> dict:
    spent = db.scalar(
        select(func.coalesce(func.sum(Order.amount), Decimal("0"))).where(
            Order.buyer_id == user.id
        )
    )
    earned = db.scalar(
        select(func.coalesce(func.sum(Order.amount), Decimal("0"))).where(
            Order.seller_id == user.id
        )
    )
    return {
        "id": user.id,
        "email": user.email,
        "username": user.username,
        "full_name": user.full_name,
        "role": user.role.value,
        "is_admin": bool(user.is_admin),
        "country": user.country,
        "is_active": bool(user.is_active),
        "kyc_status": user.kyc_status or "pending",
        "has_card": bool(user.payment_methods),
        "google_linked": bool(user.google_sub),
        "phone": user.phone or "",
        "created_at": user.created_at.isoformat() if user.created_at else None,
        "streams_count": db.scalar(
            select(func.count(Stream.id)).where(Stream.seller_id == user.id)
        ) or 0,
        "products_count": db.scalar(
            select(func.count(Product.id)).where(Product.seller_id == user.id)
        ) or 0,
        "purchases_count": db.scalar(
            select(func.count(Order.id)).where(Order.buyer_id == user.id)
        ) or 0,
        "sales_count": db.scalar(
            select(func.count(Order.id)).where(Order.seller_id == user.id)
        ) or 0,
        "bids_count": db.scalar(
            select(func.count(Bid.id)).where(Bid.user_id == user.id)
        ) or 0,
        "total_spent": str(spent),
        "total_earned": str(earned),
    }


@router.get("/stats")
def admin_stats(
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    gross = db.scalar(select(func.coalesce(func.sum(Order.amount), Decimal("0"))))
    # Buyers who signed up today (UTC calendar day). Counted in Python so
    # naive (SQLite) and aware (Postgres) timestamps compare consistently.
    today_utc = datetime.now(timezone.utc).date()
    buyers_today = 0
    for created_at in db.scalars(
        select(User.created_at).where(User.role == Role.BUYER, User.is_admin.is_(False))
    ).all():
        if created_at is None:
            continue
        day = created_at.date() if created_at.tzinfo is None else created_at.astimezone(timezone.utc).date()
        if day == today_utc:
            buyers_today += 1
    return {
        "users": db.scalar(select(func.count(User.id))) or 0,
        "buyers": db.scalar(select(func.count(User.id)).where(User.role == Role.BUYER, User.is_admin.is_(False))) or 0,
        "sellers": db.scalar(select(func.count(User.id)).where(User.role == Role.SELLER, User.is_admin.is_(False))) or 0,
        "admins": db.scalar(select(func.count(User.id)).where(User.is_admin.is_(True))) or 0,
        # Distinct sellers who currently have a live stream.
        "sellers_live": db.scalar(
            select(func.count(func.distinct(Stream.seller_id))).where(Stream.status == StreamStatus.LIVE)
        ) or 0,
        "buyers_today": buyers_today,
        "pending_kyc": db.scalar(
            select(func.count(User.id)).where(
                User.role == Role.SELLER,
                User.is_admin.is_(False),
                User.kyc_status == "pending",
            )
        ) or 0,
        "streams": db.scalar(select(func.count(Stream.id))) or 0,
        "streams_live": db.scalar(
            select(func.count(Stream.id)).where(Stream.status == StreamStatus.LIVE)
        ) or 0,
        "products": db.scalar(select(func.count(Product.id))) or 0,
        "orders": db.scalar(select(func.count(Order.id))) or 0,
        "gross_sales": str(gross),
    }


@router.get("/users")
def admin_users(
    q: str = Query(default=""),
    role: str = Query(default=""),
    status_filter: str = Query(default="all", alias="status"),
    limit: int = Query(default=200, ge=1, le=500),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    stmt = select(User).order_by(User.created_at.desc())
    role = role.strip().lower()
    if role == "admin":
        stmt = stmt.where(User.is_admin.is_(True))
    elif role in ("buyer", "seller"):
        # Buyer/Seller tabs never include admin accounts.
        stmt = stmt.where(User.role == Role(role), User.is_admin.is_(False))
    else:
        stmt = stmt.where(User.is_admin.is_(False))
    status_filter = status_filter.strip().lower()
    pending_only = False
    if status_filter == "active":
        stmt = stmt.where(User.is_active.is_(True))
    elif status_filter == "suspended":
        stmt = stmt.where(User.is_active.is_(False))
    elif status_filter == "pending":
        # "Pending verification" (the amber badges in the admin UI):
        # sellers awaiting KYC approval; buyers with no saved card yet.
        # Applied Python-side below for SQLite/Postgres portability.
        pending_only = True
    users = list(db.scalars(stmt.limit(limit)).all())
    if pending_only:
        def _is_pending(u: User) -> bool:
            if u.role == Role.SELLER:
                return (u.kyc_status or "pending") == "pending"
            return not u.payment_methods

        users = [u for u in users if _is_pending(u)]
    needle = q.strip().lower()
    if needle:
        users = [
            u for u in users
            if needle in u.email.lower()
            or needle in u.username.lower()
            or needle in (u.full_name or "").lower()
        ]
    return [_user_summary(db, u) for u in users]


@router.get("/users/{user_id}")
def admin_user_detail(
    user_id: int,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    summary = _user_summary(db, user)
    summary["payment_methods"] = [
        {
            "id": pm.id,
            "brand": pm.brand,
            "last4": pm.last4,
            "exp_month": pm.exp_month,
            "exp_year": pm.exp_year,
            "is_default": bool(pm.is_default),
        }
        for pm in (user.payment_methods or [])
    ]
    recent_orders = db.scalars(
        select(Order)
        .where((Order.buyer_id == user.id) | (Order.seller_id == user.id))
        .order_by(Order.created_at.desc())
        .limit(10)
    ).all()
    summary["recent_orders"] = [
        {
            "id": o.id,
            "product_id": o.product_id,
            "product_title": o.product.title if o.product else None,
            "amount": str(o.amount),
            "status": o.status.value,
            "as_buyer": o.buyer_id == user.id,
            "created_at": o.created_at.isoformat() if o.created_at else None,
        }
        for o in recent_orders
    ]

    # --- Detail-sheet extras (Identity & KYC / Payout cards) ---
    # Primary category: seller -> their most recent streamed category,
    # falling back to their most-listed product category; buyer -> the
    # category of their most recent purchase. Empty when none.
    if user.role == Role.SELLER:
        latest_stream = db.scalar(
            select(Stream)
            .where(Stream.seller_id == user.id, Stream.category != "")
            .order_by(Stream.created_at.desc())
            .limit(1)
        )
        if latest_stream is not None:
            summary["primary_category"] = latest_stream.category
        else:
            counts: dict[str, int] = {}
            for cat in db.scalars(
                select(Product.category).where(Product.seller_id == user.id, Product.category != "")
            ).all():
                counts[cat] = counts.get(cat, 0) + 1
            summary["primary_category"] = max(counts, key=counts.get) if counts else ""
    else:
        latest_order = (
            db.scalars(
                select(Order)
                .where(Order.buyer_id == user.id)
                .order_by(Order.created_at.desc())
                .limit(1)
            )
            .first()
        )
        summary["primary_category"] = (
            latest_order.product.category if latest_order is not None and latest_order.product else ""
        )

    # Pending money: seller -> unpaid (pending_payment) sales awaiting
    # payout; buyer -> won orders still awaiting payment.
    pending_filter = (
        Order.seller_id == user.id if user.role == Role.SELLER else Order.buyer_id == user.id
    )
    pending_amount = db.scalar(
        select(func.coalesce(func.sum(Order.amount), Decimal("0"))).where(
            pending_filter, Order.status == OrderStatus.PENDING_PAYMENT
        )
    )
    summary["pending_payout"] = str(pending_amount)

    # Payout/saved-card label from the first saved payment method.
    first_pm = user.payment_methods[0] if user.payment_methods else None
    summary["payout_account"] = (
        f"{first_pm.brand or 'Card'} •••• {first_pm.last4}" if first_pm else ""
    )

    # Recent streams hosted (sellers), each with its gross sales total.
    if user.role == Role.SELLER:
        streams = db.scalars(
            select(Stream)
            .where(Stream.seller_id == user.id)
            .order_by(Stream.created_at.desc())
            .limit(5)
        ).all()
        summary["recent_streams"] = [
            {
                "id": s.id,
                "title": s.title,
                "status": s.status.value,
                "viewer_count": s.viewer_count,
                "date": (s.started_at or s.created_at).isoformat() if (s.started_at or s.created_at) else None,
                "gross_sales": str(
                    db.scalar(
                        select(func.coalesce(func.sum(Order.amount), Decimal("0"))).where(
                            Order.stream_id == s.id
                        )
                    )
                ),
            }
            for s in streams
        ]
    else:
        summary["recent_streams"] = []
    return summary


@router.post("/users/{user_id}/suspend")
def admin_suspend_user(
    user_id: int,
    payload: AdminSuspendRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """Suspend (deactivate) or reactivate a buyer/seller account.

    Suspended users can no longer log in (login 403, existing tokens are
    rejected by get_current_user). Admin accounts cannot be suspended.
    Returns the updated user summary (the shape the admin UI expects).
    """
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    if user.is_admin:
        raise HTTPException(status_code=400, detail="Admin accounts cannot be suspended")
    if user.id == admin.id:
        raise HTTPException(status_code=400, detail="You cannot suspend your own account")
    user.is_active = not payload.suspended
    db.commit()
    db.refresh(user)
    return _user_summary(db, user)


@router.post("/users/{user_id}/kyc")
def admin_update_kyc(
    user_id: int,
    payload: AdminKycRequest,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Set a seller's KYC status (approve = 'verified')."""
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    if user.role != Role.SELLER:
        raise HTTPException(status_code=400, detail="KYC applies to seller accounts only")
    new_status = payload.status_value.strip().lower()
    if new_status not in ("verified", "pending", "rejected"):
        raise HTTPException(
            status_code=400,
            detail="status_value must be one of: verified, pending, rejected",
        )
    user.kyc_status = new_status
    db.commit()
    db.refresh(user)
    return _user_summary(db, user)


@router.get("/push-diagnostics")
def admin_push_diagnostics(
    user_id: int,
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
):
    """Support view for 'buyer didn't get the LIVE push': the user's
    recorded follows and registered push devices (token prefixes only)."""
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    following = db.execute(
        select(User)
        .join(Follow, Follow.seller_id == User.id)
        .where(Follow.follower_id == user.id)
        .order_by(Follow.created_at.desc())
    ).scalars().all()
    devices = db.scalars(
        select(PushToken).where(PushToken.user_id == user.id).order_by(PushToken.created_at.desc())
    ).all()
    follower_count = db.scalar(
        select(func.count(Follow.id)).where(Follow.seller_id == user.id)
    ) or 0
    return {
        "user": {
            "id": user.id,
            "username": user.username,
            "email": user.email,
            "role": user.role.value,
        },
        "following": [
            {"seller_id": u.id, "username": u.username, "full_name": u.full_name}
            for u in following
        ],
        "follower_count": follower_count,
        "push_devices": [
            {
                "id": d.id,
                "platform": d.platform,
                "token_prefix": d.token[:12],
                "created_at": d.created_at.isoformat() if d.created_at else None,
                "updated_at": d.updated_at.isoformat() if d.updated_at else None,
            }
            for d in devices
        ],
    }
