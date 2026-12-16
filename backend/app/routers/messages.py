"""Direct messages (1:1) — e.g. buyer -> seller from the profile sheet.

POST /messages                      send (auth)
GET  /messages/thread/{user_id}     conversation with a user (auth, asc)
Bodies are text, or a "/media/..." path for photo messages.
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import DirectMessage, User
from app.schemas import ConversationOut, DirectMessageCreate, DirectMessageOut
from app.security import get_current_user

router = APIRouter(prefix="/messages", tags=["messages"])


def _out(msg: DirectMessage) -> DirectMessageOut:
    return DirectMessageOut(
        id=msg.id,
        sender_id=msg.sender_id,
        recipient_id=msg.recipient_id,
        sender_username=msg.sender.username if msg.sender else "",
        body=msg.body,
        created_at=msg.created_at,
    )


@router.post("", response_model=DirectMessageOut, status_code=status.HTTP_201_CREATED)
def send_message(
    payload: DirectMessageCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if payload.recipient_id == current_user.id:
        raise HTTPException(status_code=400, detail="You cannot message yourself")
    recipient = db.get(User, payload.recipient_id)
    if recipient is None:
        raise HTTPException(status_code=404, detail="Recipient not found")
    if not recipient.is_active:
        raise HTTPException(status_code=400, detail="This user cannot receive messages")
    body = payload.body.strip()
    if not body:
        raise HTTPException(status_code=400, detail="Message body is empty")
    msg = DirectMessage(sender_id=current_user.id, recipient_id=recipient.id, body=body)
    db.add(msg)
    db.commit()
    db.refresh(msg)
    return _out(msg)


@router.get("/conversations", response_model=list[ConversationOut])
def conversations(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Inbox summary: latest message per conversation partner, newest first."""
    msgs = db.scalars(
        select(DirectMessage)
        .where(
            or_(
                DirectMessage.sender_id == current_user.id,
                DirectMessage.recipient_id == current_user.id,
            )
        )
        .order_by(DirectMessage.created_at.desc(), DirectMessage.id.desc())
        .limit(500)
    ).all()
    by_other: dict[int, ConversationOut] = {}
    for m in msgs:
        other_id = m.recipient_id if m.sender_id == current_user.id else m.sender_id
        if other_id in by_other:
            continue
        other = db.get(User, other_id)
        by_other[other_id] = ConversationOut(
            user_id=other_id,
            username=other.username if other else "",
            full_name=other.full_name if other else "",
            last_body=m.body,
            last_at=m.created_at,
        )
    return sorted(by_other.values(), key=lambda c: c.last_at, reverse=True)


@router.get("/thread/{user_id}", response_model=list[DirectMessageOut])
def message_thread(
    user_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if user_id == current_user.id:
        return []
    other = db.get(User, user_id)
    if other is None:
        raise HTTPException(status_code=404, detail="User not found")
    stmt = (
        select(DirectMessage)
        .where(
            or_(
                and_(DirectMessage.sender_id == current_user.id, DirectMessage.recipient_id == user_id),
                and_(DirectMessage.sender_id == user_id, DirectMessage.recipient_id == current_user.id),
            )
        )
        .order_by(DirectMessage.created_at.asc(), DirectMessage.id.asc())
        .limit(200)
    )
    return [_out(m) for m in db.scalars(stmt).all()]
