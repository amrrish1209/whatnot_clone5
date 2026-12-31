"""Live feed pub/sub for the home feed.

Stream/product changes made over HTTP (sync endpoints in the threadpool)
and over the room WebSocket are published here; browsers connected to
/ws/feed refresh their home feed automatically — no page reload needed
when a seller creates a new show or lot.

`publish()` is thread-safe: it schedules the async broadcast onto the
event loop captured when the first feed client connects.
"""

import asyncio

from fastapi import WebSocket


def stream_payload(stream) -> dict:
    return {
        "id": stream.id,
        "seller_id": stream.seller_id,
        "seller_username": getattr(stream, "seller_username", "") or "",
        "seller_name": getattr(stream, "seller_name", "") or "",
        "title": stream.title,
        "category": stream.category,
        "cover_url": getattr(stream, "cover_url", "") or "",
        "last_seen_at": (
            stream.last_seen_at.isoformat()
            if getattr(stream, "last_seen_at", None) is not None
            else None
        ),
        "status": stream.status.value if hasattr(stream.status, "value") else str(stream.status),
        "viewer_count": stream.viewer_count,
        "share_count": int(getattr(stream, "share_count", 0) or 0),
        "sequential": bool(getattr(stream, "sequential", False)),
        "scheduled_at": (
            stream.scheduled_at.isoformat() if getattr(stream, "scheduled_at", None) else None
        ),
        "planned_lot_count": getattr(stream, "planned_lot_count", None),
        "lot_count": getattr(stream, "lot_count", None),
        "current_lot": getattr(stream, "current_lot", None),
        "video_mode": getattr(stream, "video_mode", "camera") or "camera",
        "recorded_video_url": getattr(stream, "recorded_video_url", "") or "",
        "video_duration_seconds": getattr(stream, "video_duration_seconds", None),
        "video_thumbnail_url": getattr(stream, "video_thumbnail_url", "") or "",
        "video_paused": bool(getattr(stream, "video_paused", False)),
        "video_pause_started_at": (
            stream.video_pause_started_at.isoformat()
            if getattr(stream, "video_pause_started_at", None)
            else None
        ),
        "video_total_paused_seconds": float(getattr(stream, "video_total_paused_seconds", 0.0) or 0.0),
    }


def product_payload(product) -> dict:
    return {
        "id": product.id,
        "stream_id": product.stream_id,
        "seller_id": product.seller_id,
        "title": product.title,
        "description": product.description,
        "category": product.category,
        "condition": product.condition,
        "image_url": product.image_url,
        "video_url": product.video_url,
        "starting_price": str(product.starting_price),
        "buy_now_price": str(product.buy_now_price) if product.buy_now_price is not None else None,
        "current_price": str(product.current_price),
        "status": product.status.value if hasattr(product.status, "value") else str(product.status),
        "queue_position": product.queue_position,
        "share_count": int(getattr(product, "share_count", 0) or 0),
        "listing_type": getattr(product, "listing_type", "auction") or "auction",
        "stock": getattr(product, "stock", 1),
        "lot_number": getattr(product, "lot_number", None),
        "lot_total": getattr(product, "lot_total", None),
        "min_increment": str(product.min_increment) if getattr(product, "min_increment", None) is not None else None,
        "auction_ends_at": product.auction_ends_at.isoformat() if getattr(product, "auction_ends_at", None) else None,
        "duration_seconds": int(getattr(product, "duration_seconds", 10) or 10),
        "sudden_death": bool(getattr(product, "sudden_death", False)),
        "allow_pre_bids": bool(getattr(product, "allow_pre_bids", False)),
        "accept_offers": bool(getattr(product, "accept_offers", False)),
        "flash_sale": bool(getattr(product, "flash_sale", False)),
        "flash_price": str(product.flash_price) if getattr(product, "flash_price", None) is not None else None,
        "flash_ends_at": product.flash_ends_at.isoformat() if getattr(product, "flash_ends_at", None) else None,
        "giveaway_duration_seconds": int(getattr(product, "giveaway_duration_seconds", 60) or 60),
        "giveaway_state": getattr(product, "giveaway_state", "idle") or "idle",
        "giveaway_ends_at": product.giveaway_ends_at.isoformat() if getattr(product, "giveaway_ends_at", None) else None,
        "giveaway_winner_user_id": getattr(product, "giveaway_winner_user_id", None),
        "giveaway_winner_username": getattr(product, "giveaway_winner_username", None),
        "giveaway_drawn_at": product.giveaway_drawn_at.isoformat() if getattr(product, "giveaway_drawn_at", None) else None,
        "giveaway_entrants_count": int(getattr(product, "giveaway_entrants_count", 0) or 0),
    }


class FeedManager:
    def __init__(self) -> None:
        self.sockets: set[WebSocket] = set()
        self.loop: asyncio.AbstractEventLoop | None = None

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.sockets.add(ws)
        self.loop = asyncio.get_running_loop()

    def disconnect(self, ws: WebSocket) -> None:
        self.sockets.discard(ws)

    async def broadcast(self, payload: dict) -> None:
        dead = []
        for ws in list(self.sockets):
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.sockets.discard(ws)

    def publish(self, payload: dict) -> None:
        """Sync-safe publish from threadpool endpoints / WS handlers."""
        if not self.sockets or self.loop is None:
            return
        try:
            asyncio.run_coroutine_threadsafe(self.broadcast(payload), self.loop)
        except RuntimeError:
            pass


feed_manager = FeedManager()
