# Mini Rally Rush — Worldwide Multiplayer Relay

Lightweight HTTP + WebSocket relay server for **Mini Rally Rush** (Windows ↔ Android ↔ Web) by Manoj Olina Gaming Studios.

## Health Check
- `GET /health` → `{ "ok": true, "game": "Mini Rally Rush", ... }`

## Deploy on Render (Free Tier)
1. Click **New + → Blueprint** (or **Web Service**) on Render.com.
2. Select this repository (`mini-rally-rush-relay`).
3. Render reads `render.yaml` automatically (`rootDir: server`, `healthCheckPath: /health`).
4. Once live, copy your `https://<service>.onrender.com` URL and use `wss://<service>.onrender.com` in **Mini Rally Rush**.
