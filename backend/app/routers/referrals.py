"""Referrals: personal invite code/link + invite history/reward status.

Rewards are internal credits (mock, like checkout): a referred friend
gets a signup credit and the referrer gets a matching credit when the
friend makes their first purchase (first order created).
"""

import re
import secrets

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.models import Order, User
from app.security import get_current_user

router = APIRouter(prefix="/referrals", tags=["referrals"])

CREDIT_PER_REWARDED_REFERRAL = 500  # ₹ mock credits per rewarded referral


def resolve_inviter_id(db: Session, code: str) -> int | None:
    code = (code or "").strip()
    if not code:
        return None
    inviter = db.scalar(select(User).where(User.referral_code == code))
    return inviter.id if inviter is not None else None


def ensure_referral_code(db: Session, user: User) -> str:
    if user.referral_code:
        return user.referral_code
    base = re.sub(r"[^a-z0-9_]", "_", (user.username or "user").lower()).strip("_")[:40] or "user"
    for _ in range(20):
        candidate = f"{base}-{secrets.token_hex(3)}"
        if db.scalar(select(User).where(User.referral_code == candidate)) is None:
            user.referral_code = candidate
            db.commit()
            db.refresh(user)
            return candidate
    candidate = f"{base}-{secrets.token_hex(6)}"
    user.referral_code = candidate
    db.commit()
    db.refresh(user)
    return candidate


@router.get("/me")
def my_referrals(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    code = ensure_referral_code(db, current_user)
    # ShopOn-branded invite (web link + app deep link). The https link
    # uses the real public host (landing pages + assetlinks live there);
    # keep the legacy FRONTEND_URL link for older clients/fallbacks.
    from app.routers.landing import public_base_url

    public_base = public_base_url()
    legacy_base = settings.FRONTEND_URL.rstrip("/")
    invite_url = f"{public_base}/invite/{code}"
    legacy_invite_url = f"{legacy_base}/invite/{code}" if legacy_base != public_base else None
    referees = db.scalars(
        select(User).where(User.referred_by_id == current_user.id).order_by(User.created_at.desc())
    ).all()
    rewarded_ids: set[int] = set()
    if referees:
        ids = [u.id for u in referees]
        rewarded_ids = set(
            db.scalars(select(Order.buyer_id).where(Order.buyer_id.in_(ids)).distinct()).all()
        )
    return {
        "code": code,
        "invite_url": invite_url,
        "legacy_invite_url": legacy_invite_url,
        "deep_link": f"shopon://invite/{code}",
        "legacy_deep_link": f"whatnotclone://invite/{code}",
        "invited_count": len(referees),
        "rewarded_count": len(rewarded_ids),
        "credits_earned": len(rewarded_ids) * CREDIT_PER_REWARDED_REFERRAL,
        "credit_per_referral": CREDIT_PER_REWARDED_REFERRAL,
        "referrals": [
            {
                "username": u.username,
                "full_name": u.full_name,
                "created_at": u.created_at.isoformat() if u.created_at else None,
                "rewarded": u.id in rewarded_ids,
            }
            for u in referees
        ],
    }
