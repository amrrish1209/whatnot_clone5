from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.database import Base, engine
from app.routers import auction, auth, payments, streams
from app.ws import router as ws_router


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Local/SQLite convenience: create tables automatically.
    # PostgreSQL deployments use Alembic (`alembic upgrade head`).
    if settings.DATABASE_URL.startswith("sqlite"):
        Base.metadata.create_all(bind=engine)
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
app.include_router(auction.router)
app.include_router(payments.router)
app.include_router(ws_router)


@app.get("/health", tags=["health"])
def health():
    return {"status": "ok", "database": settings.DATABASE_URL.split("://")[0]}


@app.get("/", tags=["health"])
def root():
    return {"name": "Whatnot Clone API", "docs": "/docs", "health": "/health"}
