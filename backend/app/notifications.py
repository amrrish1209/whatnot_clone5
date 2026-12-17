"""In-app notification creation (single place used by push/orders/bids).

Rows are created inside the caller's DB transaction (caller commits).
"""

import json

from app.models import Notification


def add_notification(db, *, user_id: int, type: str, title: str, body: str = "", data: dict | None = None):
    n = Notification(
        user_id=user_id,
        type=type,
        title=title[:200],
        body=body[:500],
        data=json.dumps(data) if data else None,
        is_read=False,
    )
    db.add(n)
    return n
