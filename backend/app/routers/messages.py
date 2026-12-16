"""Direct messages (1:1) — e.g. buyer -> seller from the profile sheet.

POST /messages                      send (auth)
GET  /messages/thread/{user_id}     conversation with a user (auth, asc)
Bodies are text, or a "/media/..." path for photo messages.
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import DirectMessage, User, utcnow
from app.schemas import ConversationOut, DirectMessageCreate, DirectMessageOut, UserSearchOut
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
        read_at=msg.read_at,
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
    unread_rows = db.execute(
        select(DirectMessage.sender_id, func.count(DirectMessage.id))
        .where(
            DirectMessage.recipient_id == current_user.id,
            DirectMessage.read_at.is_(None),
        )
        .group_by(DirectMessage.sender_id)
    ).all()
    unread = {uid: count for uid, count in unread_rows}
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
            role=other.role.value if other else "",
            last_body=m.body,
            last_at=m.created_at,
            unread_count=unread.get(other_id, 0),
        )
    return sorted(by_other.values(), key=lambda c: c.last_at, reverse=True)


@router.post("/read/{user_id}")
def mark_thread_read(
    user_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Mark every incoming message from this user as read (Inbox unread)."""
    if db.get(User, user_id) is None:
        raise HTTPException(status_code=404, detail="User not found")
    result = db.execute(
        update(DirectMessage)
        .where(
            and_(
                DirectMessage.sender_id == user_id,
                DirectMessage.recipient_id == current_user.id,
                DirectMessage.read_at.is_(None),
            )
        )
        .values(read_at=utcnow())
    )
    db.commit()
    return {"updated": result.rowcount or 0}


@router.get("/search-users", response_model=list[UserSearchOut])
def search_users(
    q: str = "",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Find someone to start a new DM with (Compose button in the Inbox)."""
    term = q.strip().lower()
    if not term:
        return []
    like = f"%{term}%"
    stmt = (
        select(User)
        .where(
            User.id != current_user.id,
            User.is_active == True,  # noqa: E712
            User.is_admin == False,  # noqa: E712
            or_(
                func.lower(User.username).like(like),
                func.lower(User.full_name).like(like),
            ),
        )
        .limit(50)
    )
    users = db.scalars(stmt).all()

    def rank(u: User) -> tuple[int, str]:
        name = (u.username or "").lower()
        if name == term:
            return (0, name)
        if name.startswith(term):
            return (1, name)
        return (2, name)

    users.sort(key=rank)
    return [
        UserSearchOut(id=u.id, username=u.username, full_name=u.full_name, role=u.role.value)
        for u in users[:20]
    ]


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
