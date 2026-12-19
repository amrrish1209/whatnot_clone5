from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import get_db
from app.events import feed_manager, stream_payload
from app.models import Bid, Order, Product, Role, Stream, StreamStatus, User, utcnow
from app.push import notify_followers_live
from app.schemas import StreamCreate, StreamOut, StreamStatusUpdate
from app.security import require_role

router = APIRouter(prefix="/streams", tags=["streams"])


def get_stream_or_404(db: Session, stream_id: int) -> Stream:
    stream = db.get(Stream, stream_id)
    if stream is None:
        raise HTTPException(status_code=404, detail="Stream not found")
    return stream


@router.post("", response_model=StreamOut, status_code=status.HTTP_201_CREATED)
def create_stream(
    payload: StreamCreate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Create a live room. Sellers only."""
    stream = Stream(
        seller_id=seller.id,
        title=payload.title,
        category=payload.category,
        cover_url=payload.cover_url,
    )
    db.add(stream)
    db.commit()
    db.refresh(stream)
    feed_manager.publish({"type": "stream_created", "stream": stream_payload(stream)})
    return stream


@router.get("", response_model=list[StreamOut])
def list_streams(
    db: Session = Depends(get_db),
    status_filter: StreamStatus | None = Query(default=None, alias="status"),
    category: str | None = None,
):
    stmt = select(Stream).order_by(Stream.created_at.desc())
    if status_filter is not None:
        stmt = stmt.where(Stream.status == status_filter)
    if category:
        stmt = stmt.where(Stream.category == category)
    return db.scalars(stmt).all()


@router.get("/{stream_id}", response_model=StreamOut)
def get_stream(stream_id: int, db: Session = Depends(get_db)):
    return get_stream_or_404(db, stream_id)


@router.patch("/{stream_id}/status", response_model=StreamOut)
def update_stream_status(
    stream_id: int,
    payload: StreamStatusUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Move a room scheduled -> live -> ended (room owner seller only)."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    was_live = stream.status == StreamStatus.LIVE
    stream.status = payload.status
    if payload.status == StreamStatus.LIVE and stream.started_at is None:
        stream.started_at = utcnow()
        stream.ended_at = None
    if payload.status == StreamStatus.ENDED:
        stream.ended_at = utcnow()
    db.commit()
    db.refresh(stream)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(stream)})
    if payload.status == StreamStatus.LIVE and not was_live:
        # Push "seller is LIVE" to followers' devices (background, so the
        # go-live response is never delayed by push delivery).
        background_tasks.add_task(notify_followers_live, stream.id)
    return stream


@router.delete("/{stream_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_stream(
    stream_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Delete a room and its lots/bids/orders (room owner seller only).

    Children are removed explicitly (orders, then bids, then products)
    so no FK ordering issues arise; the row is gone from the feed.
    """
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    payload = stream_payload(stream)
    for order in db.scalars(select(Order).where(Order.stream_id == stream.id)).all():
        db.delete(order)
    for bid in db.scalars(select(Bid).where(Bid.stream_id == stream.id)).all():
        db.delete(bid)
    for product in db.scalars(select(Product).where(Product.stream_id == stream.id)).all():
        db.delete(product)
    db.delete(stream)
    db.commit()
    feed_manager.publish({"type": "stream_updated", "stream": payload})
    return None
