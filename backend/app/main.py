import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.config import settings
from app.database import Base, engine, get_session_factory
from app.routers import auction, auth, livekit, media, payments, streams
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

app.include_router(auth.router)
app.include_router(streams.router)
app.include_router(livekit.router)
app.include_router(auction.router)
app.include_router(payments.router)
app.include_router(media.router)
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
    }


@app.get("/", tags=["health"])
def root():
    return {"name": "Whatnot Clone API", "docs": "/docs", "health": "/health"}
