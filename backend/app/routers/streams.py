from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from sqlalchemy import case, select, update
from sqlalchemy.orm import Session as _Session
from sqlalchemy.orm import Session

from app.database import get_db
from app.events import feed_manager, stream_payload
from app.models import Bid, Order, Product, ProductStatus, Role, Stream, StreamStatus, User, utcnow
from app.push import notify_followers_live
from app.schemas import StreamCreate, StreamOut, StreamSequentialUpdate, StreamStatusUpdate, StreamUpdate, VideoPauseUpdate
from app.security import get_current_user, require_role

router = APIRouter(prefix="/streams", tags=["streams"])

# A live show whose seller heartbeat is older than this is considered
# abandoned (app killed / network lost) and is auto-ended on read.
HEARTBEAT_STALE_SECONDS = 180
# Legacy shows (started before heartbeats existed, last_seen_at null) are
# expired once they have been "live" for more than this long.
LEGACY_STALE_HOURS = 6


def _aware(dt):
    from datetime import timezone

    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _validated_scheduled_at(value):
    """scheduled_at must be in the future (stored UTC; naive = UTC)."""
    if value is None:
        return None
    dt = _aware(value)
    if dt <= utcnow():
        raise HTTPException(status_code=422, detail="Choose a future time")
    return dt


def _settle_running_products(db: Session, stream_id: int) -> list[dict]:
    """Settle any running auction in this stream with the existing expiry
    logic (sold to the high bidder with an order, or unsold), and cancel its
    countdown/giveaway tasks. Returns settlement payloads for publishing."""
    try:
        from app import ws as ws_mod
    except Exception:
        return []
    state = ws_mod._auctions.pop(stream_id, None)
    if state is not None and state.task is not None:
        state.task.cancel()
    gw = ws_mod._giveaways.pop(stream_id, None)
    if gw is not None and gw.get("task") is not None:
        gw["task"].cancel()
    # Ending the show before a draw cancels the giveaway (persisted
    # state, so reconnects/restarts can't resurrect it): no winner,
    # no order. The caller's commit persists this.
    cancelled_payloads: list[dict] = []
    for gp in db.scalars(
        select(Product).where(
            Product.stream_id == stream_id, Product.giveaway_state == "running"
        )
    ).all():
        gp.giveaway_state = "cancelled"
        cancelled_payloads.append(
            {"product_id": gp.id, "status": gp.status.value if hasattr(gp.status, "value") else str(gp.status)}
        )
    if cancelled_payloads:
        db.flush()  # survive the caller's expire_all before commit

    def factory():
        return _Session(bind=db.get_bind(), expire_on_commit=False)

    live_ids = db.scalars(
        select(Product.id).where(
            Product.stream_id == stream_id, Product.status == ProductStatus.LIVE
        )
    ).all()
    payloads: list[dict] = []
    for pid in live_ids:
        try:
            # allow_roll=False: End Show / stale expiry settles the running
            # item but must NEVER auto-start the next queued item.
            payload = ws_mod._settle_product(factory, pid, allow_roll=False)
        except Exception:
            payload = None
        if payload:
            payloads.append(payload)
    return payloads + cancelled_payloads


def _publish_settled(payloads: list[dict]) -> None:
    for payload in payloads:
        minimal = {"id": payload["product_id"], "status": payload["status"]}
        feed_manager.publish({"type": "product_updated", "product": minimal})
        feed_manager.publish({"type": "store:updated", "product": minimal})


def _end_stream_now(db: Session, stream: Stream, now=None) -> Stream:
    """End a stream for real: settle the running auction, stamp ended_at,
    zero the viewer count. Idempotent for already-ended streams."""
    now = now or utcnow()
    settled = _settle_running_products(db, stream.id)
    db.expire_all()
    fresh = db.get(Stream, stream.id)
    if fresh is None:
        return stream
    if fresh.status != StreamStatus.ENDED:
        fresh.status = StreamStatus.ENDED
        fresh.ended_at = fresh.ended_at or now
        fresh.viewer_count = 0
    db.commit()
    db.refresh(fresh)
    _publish_settled(settled)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(fresh)})
    return fresh


def expire_stale_streams(db: Session, now=None, force_legacy: bool = False) -> int:
    """Auto-end live shows whose seller stopped heartbeating (or legacy
    shows live for over LEGACY_STALE_HOURS). Returns how many were ended.
    Called on every GET /streams so Home never shows phantom live shows."""
    now = now or utcnow()
    rows = db.scalars(select(Stream).where(Stream.status == StreamStatus.LIVE)).all()
    stale_ids: list[int] = []
    for s in rows:
        if s.last_seen_at is not None:
            if _aware(s.last_seen_at) < now - timedelta(seconds=HEARTBEAT_STALE_SECONDS):
                stale_ids.append(s.id)
        elif force_legacy:
            stale_ids.append(s.id)
        else:
            base = s.started_at or s.created_at
            if base is not None and _aware(base) < now - timedelta(hours=LEGACY_STALE_HOURS):
                stale_ids.append(s.id)
    db.commit()
    ended = 0
    for sid in stale_ids:
        stream = db.get(Stream, sid)
        if stream is not None and stream.status == StreamStatus.LIVE:
            _end_stream_now(db, stream, now)
            ended += 1
    return ended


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
    _count = payload.lot_count if payload.lot_count is not None else payload.planned_lot_count
    if payload.sequential and not _count:
        raise HTTPException(status_code=422, detail="Enter 1 to 100 lots")
    if payload.video_mode == "recorded" and not (payload.recorded_video_url or "").strip():
        raise HTTPException(status_code=422, detail="Add a recorded video first")
    stream = Stream(
        seller_id=seller.id,
        title=payload.title,
        category=payload.category,
        cover_url=payload.cover_url,
        sequential=bool(payload.sequential),
        scheduled_at=_validated_scheduled_at(payload.scheduled_at),
        planned_lot_count=_count,
        lot_count=_count,
        video_mode=payload.video_mode or "camera",
        recorded_video_url=payload.recorded_video_url or "",
        video_duration_seconds=payload.video_duration_seconds,
        video_thumbnail_url=payload.video_thumbnail_url or "",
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
    # Expire abandoned live shows first so the feed never lists phantom
    # "live" rooms whose seller disappeared without ending the show.
    expire_stale_streams(db)
    # Buyer browsing order: Live now first, then Coming up soonest first
    # (scheduled_at ascending, undated last), then everything else newest.
    priority = case(
        (Stream.status == StreamStatus.LIVE, 0),
        (Stream.status == StreamStatus.SCHEDULED, 1),
        else_=2,
    )
    stmt = select(Stream).order_by(
        priority, Stream.scheduled_at.asc().nulls_last(), Stream.created_at.desc()
    )
    if status_filter is not None:
        stmt = stmt.where(Stream.status == status_filter)
    if category:
        stmt = stmt.where(Stream.category == category)
    return db.scalars(stmt).all()


@router.get("/{stream_id}", response_model=StreamOut)
def get_stream(stream_id: int, db: Session = Depends(get_db)):
    expire_stale_streams(db)
    return get_stream_or_404(db, stream_id)


@router.post("/{stream_id}/heartbeat", response_model=StreamOut)
def stream_heartbeat(
    stream_id: int,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Seller liveness ping (mobile sends one every ~25s while live)."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    if stream.status == StreamStatus.LIVE:
        stream.last_seen_at = utcnow()
        db.commit()
        db.refresh(stream)
    return stream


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
    now = utcnow()
    was_live = stream.status == StreamStatus.LIVE
    settled: list[dict] = []
    if payload.status == StreamStatus.LIVE and not was_live:
        # One live show per seller: auto-end any older live shows first
        # (settling their running auctions) so duplicates never pile up.
        others = db.scalars(
            select(Stream).where(
                Stream.seller_id == seller.id,
                Stream.status == StreamStatus.LIVE,
                Stream.id != stream.id,
            )
        ).all()
        db.commit()
        for other in others:
            _end_stream_now(db, other, now)
        db.expire_all()
        stream = get_stream_or_404(db, stream_id)
    if payload.status == StreamStatus.ENDED and stream.status != StreamStatus.ENDED:
        # Really end it: settle the running auction (sold/unsold + order),
        # cancel its timer, then stamp the stream ended below.
        db.commit()
        settled = _settle_running_products(db, stream.id)
        db.expire_all()
        stream = get_stream_or_404(db, stream_id)
    stream.status = payload.status
    if payload.status == StreamStatus.LIVE:
        if stream.started_at is None:
            stream.started_at = now
        stream.ended_at = None
        stream.last_seen_at = now
    if payload.status == StreamStatus.ENDED:
        stream.ended_at = stream.ended_at or now
        stream.viewer_count = 0
    # Sequential go-live makes Lot 1 READY (pinned, waiting for the seller
    # to tap Start Lot 1 auction) — no countdown runs until that tap.
    ready_next = None
    if payload.status == StreamStatus.LIVE and not was_live and getattr(stream, "sequential", False):
        from app.routers.auction import ready_next_auction_product

        ready_next = ready_next_auction_product(db, stream, -1)
    db.commit()
    db.refresh(stream)
    if ready_next is not None:
        db.refresh(ready_next)
        from app.routers.auction import _publish_product_pair

        _publish_product_pair(ready_next, None)
    _publish_settled(settled)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(stream)})
    if payload.status == StreamStatus.LIVE and not was_live:
        # Push "seller is LIVE" to followers' devices (background, so the
        # go-live response is never delayed by push delivery).
        background_tasks.add_task(notify_followers_live, stream.id)
    return stream


@router.post("/{stream_id}/video-pause", response_model=StreamOut)
def set_video_paused(
    stream_id: int,
    payload: VideoPauseUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Pause/resume recorded playback (owner only, recorded shows only).
    Paused time accumulates so late joiners sync to the same position."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    if (stream.video_mode or "camera") != "recorded":
        raise HTTPException(status_code=409, detail="Video pause is for recorded shows")
    now = utcnow()
    if payload.paused and not stream.video_paused:
        stream.video_paused = True
        stream.video_pause_started_at = now
    elif not payload.paused and stream.video_paused:
        if stream.video_pause_started_at is not None:
            delta = (now - _aware(stream.video_pause_started_at)).total_seconds()
            stream.video_total_paused_seconds = float(stream.video_total_paused_seconds or 0.0) + max(0.0, delta)
        stream.video_paused = False
        stream.video_pause_started_at = None
    db.commit()
    db.refresh(stream)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(stream)})
    return stream


@router.post("/{stream_id}/share")
def share_stream(
    stream_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Count a show share/link-copy (best-effort tracking; never blocks sharing)."""
    stream = get_stream_or_404(db, stream_id)
    db.execute(
        update(Stream).where(Stream.id == stream.id).values(share_count=Stream.share_count + 1)
    )
    db.commit()
    db.refresh(stream)
    return {"share_count": stream.share_count}


@router.post("/{stream_id}/sequential", response_model=StreamOut)
def set_stream_sequential(
    stream_id: int,
    payload: StreamSequentialUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Turn sequential roll on/off for this show (owner seller only).
    Turning it off pauses rolling: the running item finishes, the next
    stays queued. Turning it on applies from the next close onward."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    stream.sequential = bool(payload.sequential)
    db.commit()
    db.refresh(stream)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(stream)})
    return stream


@router.patch("/{stream_id}", response_model=StreamOut)
def update_stream(
    stream_id: int,
    payload: StreamUpdate,
    db: Session = Depends(get_db),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Edit a show's title/category/cover/scheduled time (owner only).
    scheduled_at must stay in the future (explicit null clears it)."""
    stream = get_stream_or_404(db, stream_id)
    if stream.seller_id != seller.id:
        raise HTTPException(status_code=403, detail="You do not own this stream")
    data = payload.model_dump(exclude_unset=True)
    if "scheduled_at" in data:
        if stream.status == StreamStatus.ENDED:
            raise HTTPException(status_code=409, detail="This show has ended")
        stream.scheduled_at = _validated_scheduled_at(data["scheduled_at"])
    if data.get("title") is not None:
        stream.title = data["title"]
    if data.get("category") is not None:
        stream.category = data["category"]
    if data.get("cover_url") is not None:
        stream.cover_url = data["cover_url"]
    if "planned_lot_count" in data or "lot_count" in data:
        resolved = data.get("lot_count") if data.get("lot_count") is not None else data.get("planned_lot_count")
        stream.lot_count = resolved
        stream.planned_lot_count = resolved
    if data.get("sequential") is not None:
        stream.sequential = bool(data["sequential"])
    if stream.sequential and not stream.lot_count:
        raise HTTPException(status_code=422, detail="Enter 1 to 100 lots")
    if data.get("video_mode") is not None:
        stream.video_mode = data["video_mode"]
    if data.get("recorded_video_url") is not None:
        stream.recorded_video_url = data["recorded_video_url"]
    if "video_duration_seconds" in data:
        stream.video_duration_seconds = data["video_duration_seconds"]
    if data.get("video_thumbnail_url") is not None:
        stream.video_thumbnail_url = data["video_thumbnail_url"]
    if stream.video_mode == "recorded" and not (stream.recorded_video_url or "").strip():
        raise HTTPException(status_code=422, detail="Add a recorded video first")
    db.commit()
    db.refresh(stream)
    feed_manager.publish({"type": "stream_updated", "stream": stream_payload(stream)})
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
