"""Admin-only endpoints: platform stats and buyer/seller directory.

Every route requires a user with ``is_admin=True`` (see
``require_admin``); regular buyer/seller tokens get 403.
"""

from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import Bid, Order, Product, Role, Stream, StreamStatus, User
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
    return {
        "users": db.scalar(select(func.count(User.id))) or 0,
        "buyers": db.scalar(select(func.count(User.id)).where(User.role == Role.BUYER, User.is_admin.is_(False))) or 0,
        "sellers": db.scalar(select(func.count(User.id)).where(User.role == Role.SELLER, User.is_admin.is_(False))) or 0,
        "admins": db.scalar(select(func.count(User.id)).where(User.is_admin.is_(True))) or 0,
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
    users = list(db.scalars(stmt.limit(limit)).all())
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
    return summary
