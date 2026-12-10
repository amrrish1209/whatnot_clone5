from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # PostgreSQL in production (see .env.example / docker-compose.yml).
    # Tests override this with a temporary SQLite URL.
    DATABASE_URL: str = "postgresql+psycopg://whatnot:whatnot@localhost:5432/whatnot_clone"

    JWT_SECRET_KEY: str = "dev-only-change-me-with-a-long-random-secret-value"
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60

    CORS_ORIGINS: str = "http://localhost:5173,http://localhost:5174,http://localhost:4174,http://localhost:5175,https://localhost,capacitor://localhost,http://localhost"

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

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
