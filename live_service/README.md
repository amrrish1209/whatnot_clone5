# Chat Live Service (Elixir/Phoenix)

Chat-only realtime layer for the Whatnot clone. Phoenix Channels sync
viewer chat messages across all viewers in a live room simultaneously
(topic `chat:<stream_id>`). **Auctions, timers, bids, offers and
giveaways stay on the FastAPI backend WebSocket — unchanged.**

## How it fits together

- Frontend (`src/phoenix-chat.ts`) opens a Phoenix socket to
  `VITE_LIVE_SERVICE_URL` when configured, joins `chat:<backend stream id>`
  with the backend session JWT, and sends/receives `new_msg` events.
- `UserSocket` verifies the JWT (HS256, shared `JWT_SECRET_KEY` with
  FastAPI via JOSE) and takes the username from the token's `username`
  claim (falling back to the client display name for older tokens).
- `ChatChannel` trims/validates messages (empty / >500 chars rejected,
  800ms per-user rate limit) and broadcasts them to the room topic.
  The sender receives their own message via the broadcast echo.
- Without `VITE_LIVE_SERVICE_URL`, the web frontend keeps using the
  FastAPI chat transport (also still used by the mobile app).

Known demo limitations: chat history is still seeded by the FastAPI
room socket; seller chat on/off and slow-mode are enforced in the
frontend (Phoenix has no auction state); Phoenix chat users and
FastAPI/mobile chat users don't see each other's messages until the
mobile app also migrates.

## Run locally

```bash
mix deps.get
JWT_SECRET_KEY=dev-only-change-me-with-a-long-random-secret-value mix phx.server
# endpoint on http://127.0.0.1:4001, health at /health
mix test
```

## Deploy on Render

1. New **Web Service** from this repo:
   - Runtime: **Docker**, Dockerfile path: `live_service/Dockerfile`
   - Health check path: `/health`
2. Environment variables:
   - `JWT_SECRET_KEY` — **same value as the FastAPI backend service**
     (check the backend service's Environment tab; if it isn't set
     there, set the same random string on both services).
   - `SECRET_KEY_BASE` — generate a value (Render can generate one).
   - `PHX_HOST` — this new service's hostname (e.g. `whatnot-live.onrender.com`).
   - `PORT` is provided by Render automatically.
3. After deploy, set `VITE_LIVE_SERVICE_URL=wss://<your-live-service-host>`
   in the frontend build env (`.env.production`) and redeploy.
