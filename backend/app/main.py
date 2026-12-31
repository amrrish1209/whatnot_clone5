import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.config import settings
from app.database import Base, engine, get_session_factory
from app.routers import addresses, admin, auction, auth, landing, livekit, media, messages, notifications, payments, referrals, social, streams
from app.routers.media import UPLOAD_DIR
from app.ws import router as ws_router


logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Local/SQLite convenience: create tables automatically.
    # PostgreSQL deployments use Alembic (`alembic upgrade head`).
    if settings.DATABASE_URL.startswith("sqlite"):
        Base.metadata.create_all(bind=engine)
    # Redeploys wipe the ephemeral uploads folder: restore any missing
    # sample-image copies from the repo-shipped samples (best-effort).
    try:
        repaired = auction.repair_sample_images(get_session_factory())
        if repaired:
            logger.info("Restored %s sample product images after restart", repaired)
    except Exception:
        logger.warning("Sample image repair on startup failed", exc_info=True)
    # Seed the admin account (from ADMIN_* env vars, demo defaults in
    # config) so /admin is usable out of the box. Change its password
    # after first login via Account -> Change password.
    try:
        from sqlalchemy import select as _select

        from app.models import Role, User
        from app.security import hash_password

        factory_fn = app.dependency_overrides.get(get_session_factory, get_session_factory)
        db = factory_fn()()
        try:
            admin_user = db.scalar(_select(User).where(User.email == settings.ADMIN_EMAIL))
            if admin_user is None:
                username = settings.ADMIN_USERNAME or "admin"
                if db.scalar(_select(User).where(User.username == username)) is not None:
                    username = f"{username}{db.scalar(_select(User.id).order_by(User.id.desc()).limit(1)) or 0}"
                db.add(User(
                    email=settings.ADMIN_EMAIL,
                    username=username,
                    full_name=settings.ADMIN_NAME or "Admin",
                    hashed_password=hash_password(settings.ADMIN_PASSWORD),
                    role=Role.SELLER,
                    country="",
                    is_admin=True,
                ))
                db.commit()
                logger.info("Seeded admin user %s", settings.ADMIN_EMAIL)
            elif not admin_user.is_admin:
                admin_user.is_admin = True
                db.commit()
        finally:
            db.close()
    except Exception:
        logger.warning("Admin seed on startup failed", exc_info=True)
    yield


app = FastAPI(
    title="Whatnot Clone API",
    description="Users, live streams, auction products, bids and orders. "
    "Auth: POST /auth/register or /auth/login, then send the JWT as "
    "'Authorization: Bearer <token>'.",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _timing_and_media_cache(request, call_next):
    """Per-endpoint timing log (method, route template, status, ms — no
    secrets/query strings) for before/after p50/p95 reads, plus long
    cache headers on uploaded media so repeat image loads are local."""
    start = time.perf_counter()
    response = await call_next(request)
    ms = (time.perf_counter() - start) * 1000
    route = request.scope.get("route")
    path = getattr(route, "path", request.url.path)
    logger.info("http %s %s %s %.1fms", request.method, path, response.status_code, ms)
    if request.url.path.startswith("/media/"):
        response.headers.setdefault("Cache-Control", "public, max-age=86400, immutable")
    return response

app.include_router(auth.router)
app.include_router(addresses.router)
app.include_router(admin.router)
app.include_router(streams.router)
app.include_router(livekit.router)
app.include_router(auction.router)
app.include_router(payments.router)
app.include_router(media.router)
app.include_router(messages.router)
app.include_router(social.router)
app.include_router(notifications.router)
app.include_router(referrals.router)
app.include_router(landing.router)
app.include_router(ws_router)

# Serve uploaded product videos (POST /media/video) at /media/<filename>.
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/media", StaticFiles(directory=UPLOAD_DIR), name="media")


@app.get("/health", tags=["health"])
def health():
    return {
        "status": "ok",
        "database": settings.DATABASE_URL.split("://")[0],
        # Boolean only — never expose the LiveKit keys themselves.
        "livekit_configured": settings.livekit_configured,
        # Boolean only — never expose the service-account key itself.
        "push_configured": settings.firebase_push_configured,
    }


@app.get("/", tags=["health"])
def root():
    return {"name": "Whatnot Clone API", "docs": "/docs", "health": "/health"}
