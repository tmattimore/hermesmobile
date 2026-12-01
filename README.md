# Hermes Mobile

A lightweight, Cowork-style iPhone/mobile PWA for [Hermes Agent](https://hermes-agent.nousresearch.com/) running on your own machine over Tailscale HTTPS.

## Features
- **Project-first home screen:** Start a new session right from the top composer, switch between your Hermes projects (`projects.db`), and resume recent sessions per project.
- **Expandable project sidebar:** Tap any project in the left drawer to expand its recent sessions, while keeping global Recent Sessions right below.
- **Mid-session model switching:** Switch across any provider/model configured in Hermes (cloud or local) without leaving the conversation.
- **Photo & file uploads:** Attach photos from your camera/library or files from iOS Files directly into a chat session.
- **Voice dictation & read-aloud:** Tap the mic to dictate via Hermes STT (`/api/audio/transcribe`), and toggle Hermes Voice to hear replies read aloud via Hermes TTS (`/api/audio/speak`).
- **MCP & OAuth management:** Test, toggle, or re-authorize configured MCP servers directly from your phone.

## How it works
1. `hermes serve` runs on loopback (`127.0.0.1:9119`), authenticated with a local session token file.
2. `server/index.mjs` listens on `127.0.0.1:8444`, serves the static PWA, and proxies `/api/*`, `/auth/*`, and `/api/ws` to Hermes.
3. **Tailscale Serve** publishes `127.0.0.1:8444` over HTTPS exclusively inside your tailnet (giving iOS Safari a trusted cert for microphone access and Add to Home Screen, with zero public internet exposure).

## Quick Start

### 1. Create a loopback session token & start `hermes serve`
```sh
python3 -c "import secrets, pathlib; p = pathlib.Path.home() / '.hermes/mobile-serve-token'; p.write_text(secrets.token_urlsafe(32) + '\n'); p.chmod(0o600)"

HERMES_DASHBOARD_SESSION_TOKEN="file:$HOME/.hermes/mobile-serve-token" \
  hermes serve --host 127.0.0.1 --port 9119 --skip-build
```

### 2. Install & start Hermes Mobile
```sh
git clone https://github.com/tmattimore/hermesmobile.git
cd hermesmobile
npm install
./scripts/restart.sh
```

### 3. Expose privately over Tailscale HTTPS
```sh
tailscale serve --bg --https=8444 http://127.0.0.1:8444
```

### 4. Add to iPhone Home Screen
1. Connect to your tailnet in the Tailscale iOS app.
2. Open `https://<your-machine>.<your-tailnet>.ts.net:8444` in Safari.
3. Tap **Share → Add to Home Screen**.

## Configuration (Environment Variables)
| Variable | Default | Description |
|---|---|---|
| `HERMES_HOST` | `127.0.0.1` | Host where `hermes serve` is listening |
| `HERMES_PORT` | `9119` | Port where `hermes serve` is listening |
| `LISTEN_HOST` | `127.0.0.1` | Bind address for the PWA proxy |
| `LISTEN_PORT` | `8444` | Bind port for the PWA proxy |
| `HERMES_TOKEN_FILE` | `~/.hermes/mobile-serve-token` | Path to the loopback session token file |
