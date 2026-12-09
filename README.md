# Whatnot clone — live shopping marketplace

A UI lookalike of Whatnot's **public** logged-out pages,
investigated with [REA](https://github.com/morluto/rea)
(see [`REA_EVIDENCE.md`](./REA_EVIDENCE.md) for observations, inferences
and unknowns). Restyled to match Whatnot's observed visual design:
yellow `#ffe414` hero/bands, black `#111` sections/buttons/footer,
black-pill CTAs, bold system-ui type. All code and visuals are original
(no Whatnot assets, logos, images, video, code or APIs copied); the QR
block is decorative. Not affiliated with Whatnot Inc. — do not pass
it off as the real Whatnot.

## Run

```bash
npm install
npm run dev      # http://localhost:5173 (5174 if 5173 is taken)
npm run build    # production build
```

### Backend (FastAPI + PostgreSQL, in `backend/`)

The frontend is wired to the API at `VITE_API_URL` (default
`http://localhost:8000`, see `.env.example`): JWT sign-up/login, backend
streams merged into the live feed, real bids/Buy Now on backend lots,
backend orders + pay, and Seller Studio creating real streams/products.
If the API is offline, the original simulated demo rooms/auth take over.

```bash
cd backend
docker compose up --build     # Postgres + API on :8000
# or: pip install -r requirements.txt && alembic upgrade head && uvicorn app.main:app --port 8000
```

### Mobile app

Installable **PWA** (bottom nav on phones, home-screen icon, offline
shell) plus **Capacitor** Android/iOS wrappers around the same build —
see [`MOBILE_APP.md`](./MOBILE_APP.md).

## Features

- **Landing + live feed** — search, category chips (Trading Cards, Comics,
  Sneakers, Fashion, Designer Toys, Coins & Money, Beauty, Collectibles),
  follow sellers, live-now grid with viewer counts and current lots.
- **Live rooms (real backend auctions)** — seller pins a lot to start a
  **30-second** auction (starting price is seller-set); buyers bid over
  WebSocket with 5s anti-sniping extensions, live chat from real
  accounts, bid history, Buy Now, and automatic winner charging to the
  buyer's saved card. No simulated bidders.
- **Auth modal** — Sign up / Log in tabs mirroring the observed fields
  (name, email/username, password + show/hide, country, account type
  buyer/seller, 18+ checkbox, Google/Facebook/Apple buttons).
  Registers/logs in against the FastAPI backend (JWT in `localStorage`).
- **Seller page + studio** — fee tiers down to 3%, seller stories carousel,
  FAQ accordion, and a “Seller Studio” to create your own live show.
- **Orders + saved cards** — save a test card in Orders (required before
  bidding); winners are charged automatically via Stripe test mode.
  Unpaid backend orders can also be paid/retry-charged from here.

State (user, follows, orders) persists in `localStorage`.
