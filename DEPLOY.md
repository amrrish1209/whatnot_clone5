# Running all the time — so others can open it anytime

You have two options. **Option A (internet)** is the real “anyone, anytime”
setup. **Option B (your PC)** only works while your PC is on, and only
people on your home Wi-Fi can reach it easily.

---

## Option A — Internet, 24/7 (recommended, free tiers)

Your PC can be off. Two free services:

### 1. Backend + database on Render

1. Push this project to a **GitHub** repository (Render deploys from GitHub).
2. Create a free account at https://render.com → **New + → Blueprint**.
3. Connect the repo — Render reads `render.yaml` in the project root and
   creates the API service (`backend/Dockerfile`, runs
   `alembic upgrade head` then Uvicorn on `$PORT`) plus a PostgreSQL
   database named `whatnot_clone`, automatically wiring `DATABASE_URL`.
4. Note the API URL it gives you, e.g. `https://whatnot-clone-api.onrender.com`.
   Check `https://…/health` — it should return `{"status":"ok",…}`.

Free-tier notes: the web service sleeps when idle (first visit after idle
takes ~30s to wake) and the free Postgres expires after 30 days — for a
longer-lived free database, create one at https://neon.tech and set its
connection string as the service’s `DATABASE_URL` env var instead.

### 2. Frontend on Cloudflare Pages (or Netlify)

1. Create a free account at https://dash.cloudflare.com (Workers &
   Pages) → **Create → Pages → Connect to Git**, pick the same repo.
2. Build settings:
   - Build command: `npm run build`
   - Output directory: `dist`
   - Environment variable: `VITE_API_URL=https://whatnot-clone-api.onrender.com`
     (your Render API URL from step 1 — this is baked in at build time)
3. Deploy. You get a public URL like `https://whatnot-clone.pages.dev`.
4. Back in Render, set the API service env var
   `CORS_ORIGINS=https://whatnot-clone.pages.dev,https://localhost,capacitor://localhost,http://localhost:5174`
   and let it redeploy. Now anyone can open your Pages URL, sign up,
   bid, and pay (Stripe test mode works with the fake gateway until you
   add a real `sk_test_…` key in Render env vars).

### 3. Optional: your own domain

Both services let you attach a custom domain in their dashboards
(free Let’s Encrypt certificate included). Update `CORS_ORIGINS` and
rebuild the frontend with the new API URL if the API domain changes.

---

## Option B — Always-on on your own PC (same Wi-Fi only)

Everything is already scripted:

```powershell
# one-time: auto-start at every Windows logon
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1

# any time: start backend (:8000) + frontend preview (:4174, all interfaces)
powershell -ExecutionPolicy Bypass -File .\start-all.ps1

# stop everything
powershell -ExecutionPolicy Bypass -File .\stop-all.ps1
```

- People on your home Wi-Fi open: `http://<your-PC-LAN-IP>:4174`
  (find it with `ipconfig` in PowerShell, look for IPv4 Address)
- Requirements: PC stays on and signed in (disable sleep), and the two
  terminal windows stay open (or the autostart task running them).
- People **outside** your Wi-Fi cannot reach this without router port
  forwarding or a tunnel — not recommended for the dev SQLite setup;
  use Option A for public access.

## LiveKit webcam video (optional)

Seller camera video runs over WebRTC (LiveKit). Create a free project
at <https://cloud.livekit.io>, then copy the project values (Settings
→ API Keys / project URL) into the **backend** environment:

| Variable | Value |
|---|---|
| `LIVEKIT_API_KEY` | API Key from LiveKit Cloud |
| `LIVEKIT_API_SECRET` | API Secret from LiveKit Cloud |
| `LIVEKIT_URL` | `wss://<your-project>.livekit.cloud` |

Locally, paste them into `backend/.env` (see `backend/.env.example`)
and restart the API. On Render, set the same three as **service env
vars** and redeploy/restart. Never commit real keys.

Behavior: `POST /streams/{id}/livekit-token` gives the owning seller a
publisher token and buyers a viewer (subscribe-only) token. With no
keys set (`GET /health` → `"livekit_configured": false`) the rooms
fall back to the product video/image stage, so nothing breaks.

## Run commands recap (VS Code)

| What | Command |
|---|---|
| Backend (SQLite, local) | `cd backend` then `$env:DATABASE_URL="sqlite:///./dev.db"; .\.venv\Scripts\python.exe -m uvicorn app.main:app --port 8000` |
| Frontend (dev) | `npm run dev -- --port 5174` |
| Frontend (production preview) | `npm run build` then `npm run preview -- --host --port 4174` |
| Backend tests | `cd backend; .\.venv\Scripts\python.exe -m pytest tests -q` |
| Stop local servers | `powershell -ExecutionPolicy Bypass -File .\stop-all.ps1` |
