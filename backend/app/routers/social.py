"""Follows + Web Push device tokens (FCM) for go-live notifications.

POST   /follows/{seller_id}   follow a seller (auth, idempotent)
DELETE /follows/{seller_id}   unfollow a seller (auth)
GET    /follows               sellers I follow (auth)
POST   /push/tokens           register this device's FCM token (auth)
DELETE /push/tokens           unregister a device token (auth)
GET    /push/status           {configured, registered_devices} (auth)
"""

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.models import Follow, PushToken, Role, User, utcnow
from app.schemas import FollowOut, PushTokenRegister, PushTokenRemove
from app.security import get_current_user

router = APIRouter(tags=["social"])


@router.post("/follows/{seller_id}", status_code=201)
def follow_seller(
    seller_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if seller_id == current_user.id:
        raise HTTPException(status_code=400, detail="You cannot follow yourself")
    seller = db.get(User, seller_id)
    if seller is None:
        raise HTTPException(status_code=404, detail="Seller not found")
    if seller.role != Role.SELLER:
        raise HTTPException(status_code=400, detail="Only seller accounts can be followed")
    existing = db.scalar(
        select(Follow).where(Follow.follower_id == current_user.id, Follow.seller_id == seller_id)
    )
    if existing is None:
        db.add(Follow(follower_id=current_user.id, seller_id=seller_id))
        db.commit()
    return {"following": True, "seller_id": seller_id}


@router.delete("/follows/{seller_id}")
def unfollow_seller(
    seller_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    db.execute(
        delete(Follow).where(
            Follow.follower_id == current_user.id,
            Follow.seller_id == seller_id,
        )
    )
    db.commit()
    return {"following": False, "seller_id": seller_id}


@router.get("/follows", response_model=list[FollowOut])
def my_follows(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    rows = db.execute(
        select(User)
        .join(Follow, Follow.seller_id == User.id)
        .where(Follow.follower_id == current_user.id)
        .order_by(Follow.created_at.desc())
    ).scalars().all()
    return [
        FollowOut(seller_id=u.id, username=u.username, full_name=u.full_name)
        for u in rows
    ]


@router.post("/push/tokens", status_code=201)
def register_push_token(
    payload: PushTokenRegister,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    token = payload.token.strip()
    if not token:
        raise HTTPException(status_code=400, detail="Token is empty")
    existing = db.scalar(select(PushToken).where(PushToken.token == token))
    if existing is None:
        db.add(PushToken(user_id=current_user.id, token=token, platform=payload.platform or "web"))
    else:
        existing.user_id = current_user.id
        existing.platform = payload.platform or "web"
        existing.updated_at = utcnow()
    db.commit()
    return {"registered": True, "push_configured": settings.firebase_push_configured}


@router.delete("/push/tokens")
def remove_push_token(
    payload: PushTokenRemove,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    db.execute(
        delete(PushToken).where(
            PushToken.token == payload.token.strip(),
            PushToken.user_id == current_user.id,
        )
    )
    db.commit()
    return {"removed": True}


@router.get("/push/status")
def push_status(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    count = db.scalar(
        select(func.count(PushToken.id)).where(PushToken.user_id == current_user.id)
    ) or 0
    return {"configured": settings.firebase_push_configured, "registered_devices": count}
