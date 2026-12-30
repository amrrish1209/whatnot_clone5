"""Follows + Expo push device tokens for go-live notifications.

POST   /follows/{seller_id}   follow a seller (auth, idempotent)
DELETE /follows/{seller_id}   unfollow a seller (auth)
GET    /follows               sellers I follow (auth)
POST   /push/tokens           register this device's token (auth, dedupes
                              the account to this one current device)
DELETE /push/tokens           unregister a device token (auth; logout)
POST   /push/test             send a test push to my devices only (auth)
GET    /push/status           {configured, registered_devices} (auth)
"""

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app import push as pushmod
from app.config import settings
from app.database import get_db
from app.models import Follow, PushToken, Role, ShowReminder, Stream, StreamStatus, User, utcnow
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


# ------------------------------------------------------------- show reminders

def _reminder_count(db: Session, stream_id: int) -> int:
    return db.scalar(
        select(func.count(ShowReminder.id)).where(ShowReminder.stream_id == stream_id)
    ) or 0


@router.post("/streams/{stream_id}/remind")
def remind_me(
    stream_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Remind me when this upcoming show goes live (push + in-app)."""
    stream = db.get(Stream, stream_id)
    if stream is None:
        raise HTTPException(status_code=404, detail="Show not found")
    if stream.status != StreamStatus.SCHEDULED:
        raise HTTPException(status_code=409, detail="Reminders are for upcoming shows")
    existing = db.scalar(
        select(ShowReminder).where(
            ShowReminder.user_id == current_user.id, ShowReminder.stream_id == stream_id
        )
    )
    if existing is None:
        db.add(ShowReminder(user_id=current_user.id, stream_id=stream_id))
        db.commit()
    return {"remind": True, "count": _reminder_count(db, stream_id)}


@router.delete("/streams/{stream_id}/remind")
def unremind_me(
    stream_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    db.execute(
        delete(ShowReminder).where(
            ShowReminder.user_id == current_user.id, ShowReminder.stream_id == stream_id
        )
    )
    db.commit()
    return {"remind": False, "count": _reminder_count(db, stream_id)}


@router.get("/streams/{stream_id}/remind")
def reminder_state(
    stream_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    has = db.scalar(
        select(ShowReminder.id).where(
            ShowReminder.user_id == current_user.id, ShowReminder.stream_id == stream_id
        )
    )
    return {"remind": has is not None, "count": _reminder_count(db, stream_id)}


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
    # One current device per account: a fresh registration replaces every
    # older token left behind by previous installs on this account, so the
    # Account screen shows a single registered device (never the phone's
    # current token — that one is `keep_token`).
    pushmod.dedupe_user_push_tokens(db, current_user.id, token)
    db.commit()
    count = db.scalar(
        select(func.count(PushToken.id)).where(PushToken.user_id == current_user.id)
    ) or 0
    return {
        "registered": True,
        "push_configured": settings.firebase_push_configured,
        "registered_devices": count,
    }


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


@router.post("/push/test")
def test_push(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Send a test 'seller is LIVE'-style push to THIS account's devices
    only (Account > Live notifications > Send test notification). Returns a
    token-free summary {sent, devices, configured}; dead tokens are pruned.
    """
    tokens = list(dict.fromkeys(db.scalars(
        select(PushToken.token).where(PushToken.user_id == current_user.id)
    ).all()))
    if not tokens:
        return {
            "sent": 0,
            "devices": 0,
            "configured": settings.firebase_push_configured,
            "message": "No device is registered for push on this account yet.",
        }
    result = pushmod.send_push_to_tokens(
        tokens,
        "ShopOn test notification 🔴",
        "Push is working — alerts for sellers you follow going live will arrive like this.",
        data={"type": "test"},
        wait_receipts=True,
    )
    if result["dead"]:
        db.execute(delete(PushToken).where(PushToken.token.in_(result["dead"])))
        db.commit()
    expo = result.get("expo") or {}
    ticket = (expo.get("tickets") or [{}])[0]
    receipt = (expo.get("receipts") or [{}])[0]
    return {
        "sent": result["sent"],
        "devices": len(tokens),
        "configured": result["configured"],
        "ticket_id": ticket.get("ticket_id") or None,
        "ticket_status": ticket.get("status") or None,
        "ticket_error": ticket.get("error") or None,
        "receipt_status": receipt.get("status") or None,
        "receipt_error": receipt.get("error") or None,
    }


@router.get("/push/status")
def push_status(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    count = db.scalar(
        select(func.count(PushToken.id)).where(PushToken.user_id == current_user.id)
    ) or 0
    return {"configured": settings.firebase_push_configured, "registered_devices": count}
