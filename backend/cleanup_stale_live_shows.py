"""One-time cleanup of stuck "live" shows.

Run from the backend directory (locally with your DATABASE_URL, or in the
Render shell):

    python cleanup_stale_live_shows.py

Force-expires EVERY stream still marked live from before seller heartbeats
existed (last_seen_at is null), plus any heartbeat-stale ones. Running
auctions are settled with the normal expiry logic (sold to the high bidder
or unsold); no shows, products, bids, or orders are deleted.
"""
from app.database import SessionLocal
from app.routers.streams import expire_stale_streams


def main() -> None:
    db = SessionLocal()
    try:
        ended = expire_stale_streams(db, force_legacy=True)
        print(f"Ended {ended} stale live show(s).")
    finally:
        db.close()


if __name__ == "__main__":
    main()
