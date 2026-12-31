from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # PostgreSQL in production (see .env.example / docker-compose.yml).
    # Tests override this with a temporary SQLite URL.
    DATABASE_URL: str = "postgresql+psycopg://whatnot:whatnot@localhost:5432/whatnot_clone"

    JWT_SECRET_KEY: str = "dev-only-change-me-with-a-long-random-secret-value"
    # Google Sign-In: OAuth Web Client ID (also set as VITE_GOOGLE_CLIENT_ID
    # at frontend build time). Empty = aud check skipped (dev only).
    GOOGLE_CLIENT_ID: str = ""
    # Additional accepted OAuth Web Client IDs (comma-separated) for Google
    # ID tokens — e.g. the Firebase project's web client used by the Expo
    # app's native Google Sign-In (see mobile/google-services.json).
    GOOGLE_CLIENT_IDS: str = ""
    # Firebase Auth: project id used as the audience/issuer check for
    # Firebase ID tokens posted to /auth/firebase. No service-account key
    # is needed — tokens are verified against Google's public certs.
    FIREBASE_PROJECT_ID: str = ""
    # Firebase Cloud Messaging (push "seller you follow is LIVE" alerts).
    # Sending needs a service-account key: Firebase Console -> Project
    # settings -> Service accounts -> Generate new private key, then set
    # FIREBASE_SERVICE_ACCOUNT_EMAIL (client_email) and
    # FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY (private_key) from that JSON.
    # Render env vars only — never commit the private key. Empty = the
    # follow/token APIs still work, but no pushes are sent.
    FIREBASE_SERVICE_ACCOUNT_EMAIL: str = ""
    FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY: str = ""
    # Seconds to wait before re-checking Expo push receipts that were not
    # ready on the immediate fetch (receipts lag delivery). 0 disables the
    # delayed recheck. Never log tokens — receipts log short prefixes only.
    PUSH_RECEIPT_DELAY_SECONDS: int = 60
    # Background auction-expiry sweeper (settles + rolls due auctions even
    # with no countdown task). Always on in production; the websocket test
    # fixture disables it (single shared SQLite connection there) and the
    # dedicated sweeper test re-enables it explicitly.
    EXPIRY_SWEEPER_ENABLED: bool = True
    # Public origin used to build share/notification links. This is the
    # backend's own public host (it serves assetlinks.json + landing
    # pages); set SHOPON_PUBLIC_URL to a custom domain when one exists
    # and serve the same well-known/landing routes from it.
    FRONTEND_URL: str = "https://whatnot-clone5.onrender.com"
    # Base for referral invite + share links shown to users.
    SHOPON_PUBLIC_URL: str = "https://whatnot-clone5.onrender.com"
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 43200

    CORS_ORIGINS: str = "http://localhost:5173,http://localhost:5174,http://localhost:4174,http://localhost:5175,https://localhost,capacitor://localhost,http://localhost"

    # Admin account (seeded on startup if missing). Override via env in
    # production; change the password after first login (Account settings).
    ADMIN_EMAIL: str = "admin@whatnot-clone.app"
    ADMIN_PASSWORD: str = "Admin12345"
    ADMIN_USERNAME: str = "admin"
    ADMIN_NAME: str = "Admin"

    # Payments (Stripe test mode). With PAYMENTS_PROVIDER=auto (default)
    # a real sk_test_.../sk_live_... key selects the Stripe gateway;
    # otherwise a local fake gateway simulates PaymentIntents so the
    # whole flow works without keys/network (see app/payments.py).
    PAYMENTS_PROVIDER: str = "auto"  # auto | stripe | fake
    STRIPE_SECRET_KEY: str = ""
    STRIPE_PUBLISHABLE_KEY: str = ""
    PAYMENTS_CURRENCY: str = "gbp"

    # Automatic AI product images (Pollinations.ai, no API key needed).
    # When a seller queues a product without an image_url, the backend
    # stores a generated-image URL built from the title/category (see
    # app/imagegen.py). Set AI_PRODUCT_IMAGES=false to disable.
    AI_PRODUCT_IMAGES: bool = True
    POLLINATIONS_BASE_URL: str = "https://image.pollinations.ai/prompt"
    AI_IMAGE_WIDTH: int = 1024
    AI_IMAGE_HEIGHT: int = 1024
    # Fetch the generated image once at creation and self-host it under
    # /media/ai/... so viewers never hit Pollinations' busy queue.
    # Set AI_IMAGE_PREFETCH=false to only store the Pollinations URL.
    AI_IMAGE_PREFETCH: bool = True
    AI_IMAGE_FETCH_ATTEMPTS: int = 3
    AI_IMAGE_FETCH_TIMEOUT_SECONDS: float = 25.0
    AI_IMAGE_RETRY_DELAY_SECONDS: float = 4.0

    # LiveKit WebRTC live video. Free project keys come from LiveKit
    # Cloud (Settings -> API Keys / project URL). Leave blank to disable
    # live camera video; the rooms then fall back to product videos.
    # Never commit real keys (backend/.env and Render env vars only).
    LIVEKIT_API_KEY: str = ""
    LIVEKIT_API_SECRET: str = ""
    LIVEKIT_URL: str = ""  # wss://<project>.livekit.cloud
    LIVEKIT_WS_URL: str = ""  # optional alias; LIVEKIT_URL is used if empty
    LIVEKIT_TOKEN_TTL_SECONDS: int = 21600  # 6 hours

    @property
    def livekit_api_key(self) -> str:
        return self.LIVEKIT_API_KEY.strip()

    @property
    def livekit_api_secret(self) -> str:
        return self.LIVEKIT_API_SECRET.strip()

    @property
    def livekit_ws_url(self) -> str:
        return (self.LIVEKIT_WS_URL or self.LIVEKIT_URL).strip()

    @property
    def livekit_configured(self) -> bool:
        return bool(self.livekit_api_key and self.livekit_api_secret and self.livekit_ws_url)

    @property
    def firebase_push_configured(self) -> bool:
        return bool(
            self.FIREBASE_PROJECT_ID.strip()
            and self.FIREBASE_SERVICE_ACCOUNT_EMAIL.strip()
            and self.FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY.strip()
        )

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
