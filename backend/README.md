# Whatnot Clone API — FastAPI + PostgreSQL

Backend for the Whatnot-style live shopping clone in the parent folder.
The frontend is unchanged; this is a standalone `backend/` project.
Interactive docs: `http://localhost:8000/docs` once running.

## Stack

FastAPI · SQLAlchemy 2.0 · Alembic · Pydantic v2 · PyJWT · bcrypt ·
PostgreSQL via psycopg 3. (Equals the Node/Express/Prisma alternative in
one typed Python service; models are dialect-portable so the test suite
runs on a temporary SQLite DB.)

## Database models (`app/models.py`)

| Model | Key fields | Notes |
|---|---|---|
| **User** | `id, email*, username*, full_name, hashed_password, role (buyer\|seller), country, is_active, created_at, updated_at` | Buyers and sellers in one table; `*` = unique |
| **Stream** | `id, seller_id → users, title, category, status (scheduled\|live\|ended), viewer_count, started_at, ended_at, created_at` | A live room owned by one seller |
| **Product** | `id, stream_id → streams, seller_id → users, title, description, category, condition, image_url, starting_price, buy_now_price, current_price, status (queued\|live\|sold\|unsold\|cancelled), queue_position, closed_at, created_at` | Item queued for auction; `UNIQUE(stream_id, queue_position)`; `current_price` denormalizes the top bid |
| **Bid** | `id, product_id → products, stream_id → streams, user_id → users, amount, created_at` | Indexes on `(product_id, amount)` and `(product_id, created_at)` for leader/history queries |
| **Order** | `id, product_id* → products, stream_id, buyer_id, seller_id, bid_id → bids, amount, status (pending_payment\|paid\|shipped\|delivered\|cancelled\|refunded), payment_provider, payment_intent_id*, payment_status, payment_error, payment_method_id → payment_methods, paid_at, created_at, updated_at` | One order per won product (`product_id` unique); buyer = winning bidder; auto-charged at settlement |
| **PaymentMethod** | `id, user_id → users, provider, provider_payment_method_id, provider_customer_id, brand, last4, exp_month, exp_year, is_default, created_at` | Buyer's saved Stripe card (ids + display info only, never PAN); required before bidding |

Relationships: User 1—N Streams/Products/Bids, Stream 1—N Products/Bids/
Orders, Product 1—N Bids and 1—1 Order, Bid 1—1 Order.

## JWT authentication (`app/security.py`, `app/routers/auth.py`)

- `POST /auth/register` — `{email, username, full_name, password (≥8), role, country}` → `201 {access_token, token_type, user}`; duplicate email/username → `409`. Passwords stored as bcrypt hashes.
- `POST /auth/login` — `{email, password}` → same token payload; wrong credentials → `401`.
- Tokens: HS256 JWT (`sub`=user id, `email`, `role`, `iat`, `exp`), sent as `Authorization: Bearer <token>`. Expiry from `ACCESS_TOKEN_EXPIRE_MINUTES` (default 43200 = 30 days).
- `GET /auth/me` — current user. Role guards: only **sellers** create streams/products and close auctions; sellers cannot bid on their own products.

## Auction flow endpoints

| Endpoint | Who | Behavior |
|---|---|---|
| `POST /streams` · `GET /streams?status=&category=` · `GET /streams/{id}` | seller / public | Create/list live rooms |
| `PATCH /streams/{id}/status` | owning seller | scheduled → live → ended (stamps times) |
| `POST /streams/{id}/products` | owning seller | Queue a product (auto queue position) |
| `GET /streams/{id}/products` · `GET /products/{id}` | public | Queue / detail, ordered by position |
| `PATCH /products/{id}/status` | owning seller | queued → live, or cancel |
| `POST /products/{id}/bids` | any user except the seller | Must exceed `current_price`, product must be `live`; reaching Buy Now closes instantly |
| `GET /products/{id}/bids` | public | Bid history, highest first |
| `POST /products/{id}/close` | owning seller | Highest bid wins → creates **Order** (`pending_payment`), product `sold`; no bids → `unsold` |
| `GET /orders` · `GET /orders/{id}` | buyer or seller of that order | Scoped to the requesting user |
| `PATCH /orders/{id}/status` | buyer pays; seller ships/delivers | `pending_payment → paid → shipped → delivered`, cancel rules enforced |

## Payments — Stripe test mode (`app/payments.py`)

Gateway selection (`PAYMENTS_PROVIDER`): `auto` uses the **real Stripe
API** when `STRIPE_SECRET_KEY=sk_test_…` is set, otherwise a local
**fake gateway** simulates PaymentIntents deterministically (no keys or
network needed): `pm_card_visa` → succeeded (…4242),
`pm_card_chargeDeclined` → declined, `pm_card_authenticationRequired`
→ requires_action. Set `PAYMENTS_CURRENCY` (default `gbp`).

| Endpoint | Behavior |
|---|---|
| `POST /payments/method` `{payment_method_id, set_as_default}` | Attach a Stripe PaymentMethod to the signed-in buyer (creates/reuses their Stripe Customer, stores brand/last4/expiry only). **Required before bidding** — bids without one get `402` (HTTP and WebSocket) |
| `GET /payments/methods` | The buyer's saved cards, default first |
| `DELETE /payments/methods/{id}` | Detach + delete; next card is promoted to default |
| `POST /orders/{id}/retry-payment` | Buyer re-attempts the auto-charge (e.g. after a decline + saving a working card) |

**Automatic winner charge:** whenever an auction settles — seller
closes it, a Buy-Now bid lands, or the WebSocket countdown expires —
`charge_winner` creates + confirms (off-session) a PaymentIntent for
the order amount against the buyer's default card, with an idempotency
key of `order-{id}-pm-{pm_id}`. Success flips the order to `paid`
(`payment_intent_id`, `payment_status`, `paid_at` recorded); failure
leaves it `pending_payment` with the decline reason for a retry.
Orders gained `payment_provider/payment_intent_id/payment_status/
payment_error/payment_method_id` columns (migration `6fc3d44d7116`).

## WebSockets — live rooms (`app/ws.py`)

`GET /ws/stream/{stream_id}?token=<access_token>` (JWT required, close
code `4401` if missing/invalid, `4404` if the stream does not exist).
On connect you get `{"type": "connected", ..., "auction": {...} | null}`.

| Client → server | Server → everyone in the room |
|---|---|
| `{"type":"chat","text":"..."}` | `chat` with user/username/text/timestamp |
| `{"type":"pin_product","product_id":N,"duration_seconds":30}` (seller owner only; default 30s) | `auction_started` — product goes `live`, countdown (re)starts; re-pinning replaces the timer |
| `{"type":"place_bid","product_id":N,"amount":"120"}` | `bid_placed` (with `ends_at`, `extended` flag); then `auction_extended` when anti-sniping fires; `auction_ended` at expiry/Buy-Now with winner + order id |
| `{"type":"ping"}` | `pong` |

Invalid input (too-low/self/closed bids, non-seller pinning, …) gets a
unicast `{"type":"error","detail":...}` — never broadcast.

**Atomic bids:** each bid is one transaction — `SELECT ... FOR UPDATE`
(PostgreSQL row lock) plus an atomic compare-and-swap
`UPDATE ... SET current_price=:amount WHERE current_price < :amount AND
status='live'`. A concurrent lower bid matches 0 rows and is rejected,
so the price can never move backwards, across threads or processes.
Reaching `buy_now_price` settles (creates the Order) in the same
transaction.

**Countdown & anti-sniping:** pinning starts an asyncio countdown task;
at expiry the product settles in the DB (highest bid → Order, else
`unsold`) and `auction_ended` broadcasts. A bid accepted with
≤ 5 seconds remaining extends the deadline by **5 seconds**
(`extended: true` on `bid_placed`, plus an `auction_extended` event);
a per-stream asyncio lock serializes bids vs. settlement.

```python
import asyncio, json, websockets
async with websockets.connect(f"ws://localhost:8000/ws/stream/1?token={token}") as ws:
    print(await ws.recv())  # {"type": "connected", ...}
    await ws.send(json.dumps({"type": "chat", "text": "hi"}))
    await ws.send(json.dumps({"type": "place_bid", "product_id": 1, "amount": "120"}))
```

## Run it

### Option A — Docker (PostgreSQL + API)

```bash
cp .env.example .env   # change JWT_SECRET_KEY
docker compose up --build
```

### Option B — local venv + your own PostgreSQL

```bash
# PostgreSQL: create the db/user matching DATABASE_URL, e.g.
#   CREATE USER whatnot WITH PASSWORD 'whatnot';
#   CREATE DATABASE whatnot_clone OWNER whatnot;
py -3.12 -m venv .venv
.venv\Scripts\activate        # Windows; `source .venv/bin/activate` on Linux/macOS
pip install -r requirements.txt
cp .env.example .env          # set DATABASE_URL + JWT_SECRET_KEY
alembic upgrade head
uvicorn app.main:app --port 8000 --reload
```

Local quick-smoke without Postgres (SQLite, tables auto-create):
`DATABASE_URL=sqlite:///./dev.db uvicorn app.main:app --port 8000`

## Try it

```bash
curl -X POST localhost:8000/auth/register -H 'Content-Type: application/json' -d '{"email":"seller@example.com","username":"seller1","password":"password123","role":"seller"}'
curl -X POST localhost:8000/auth/login    -H 'Content-Type: application/json' -d '{"email":"seller@example.com","password":"password123"}'
# then: curl localhost:8000/streams -H "Authorization: Bearer <token>"
```

## Tests

```bash
python -m pytest tests -q    # 22 passed — full flow on temp SQLite:
                             # register/login/JWT, seller-only streams,
                             # queue → live → bid rules → close → order → pay → ship, Buy Now,
                             # WebSocket chat/pin/countdown/anti-sniping + concurrent-bid atomicity,
                             # saved payment methods + automatic winner charging (decline → retry → paid)
```

## Layout

```
app/
  main.py        FastAPI app, CORS (localhost:5173/5174), /health
  config.py      DATABASE_URL, JWT settings from env/.env
  database.py    Engine/session/Base
  models.py      User, Stream, Product, Bid, Order
  schemas.py     Pydantic request/response models
  security.py    bcrypt hashing, JWT create/decode, role guards
  ws.py          /ws/stream/{stream_id}: chat, pin countdown, atomic bids, anti-sniping
  payments.py    Stripe/fake gateway, saved cards, automatic winner charging
  routers/
    auth.py      /auth/register, /auth/login, /auth/me
    streams.py   /streams CRUD + status
    auction.py   products, bids, close-auction, orders
alembic/         initial migration (users/streams/products/bids/orders)
tests/test_api.py
docker-compose.yml   Postgres 17 + API services
```
