#!/usr/bin/env bash
set -euo pipefail

# Helper script for Ubuntu Server (22.04 / 24.04) to launch MoreLogin or AdsPower
# inside an Xvfb virtual display so antidetect Chromium windows run headfully
# without exposing detectable --headless flags.
#
# Usage:
#   ./scripts/ubuntu-antidetect-daemon.sh --provider=morelogin [--bin=/path/to/MoreLogin.AppImage]
#   ./scripts/ubuntu-antidetect-daemon.sh --provider=adspower --api-key=YOUR_KEY [--port=50325]
#   ./scripts/ubuntu-antidetect-daemon.sh --install-deps

PROVIDER=""
BIN_PATH=""
DISPLAY_NUM=":99"
SCREEN_SIZE="${XVFB_SCREEN:-1920x1080x24}"
ADSPOWER_API_KEY="${ADSPOWER_API_KEY:-}"
ADSPOWER_PORT="${ADSPOWER_PORT:-50325}"
INSTALL_DEPS=false

for arg in "$@"; do
  case "$arg" in
    --provider=*) PROVIDER="${arg#*=}" ;;
    --bin=*) BIN_PATH="${arg#*=}" ;;
    --display=*) DISPLAY_NUM="${arg#*=}" ;;
    --api-key=*) ADSPOWER_API_KEY="${arg#*=}" ;;
    --port=*) ADSPOWER_PORT="${arg#*=}" ;;
    --install-deps) INSTALL_DEPS=true ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$INSTALL_DEPS" = true ]; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends \
    xvfb xauth curl libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 \
    libcups2 libdrm2 libdbus-1-3 libgbm1 libasound2 libx11-xcb1 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2
  echo "System dependencies installed."
  exit 0
fi

for cmd in Xvfb curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required command '$cmd'. Run with --install-deps first." >&2
    exit 1
  fi
done

ensure_xvfb() {
  if ! pgrep -f "Xvfb ${DISPLAY_NUM}" >/dev/null 2>&1; then
    echo "Starting Xvfb on ${DISPLAY_NUM} (${SCREEN_SIZE})..."
    Xvfb "${DISPLAY_NUM}" -screen 0 "${SCREEN_SIZE}" -ac +extension GLX +render -noreset >/tmp/xvfb-socio.log 2>&1 &
    sleep 1
  fi
  export DISPLAY="${DISPLAY_NUM}"
}

case "$PROVIDER" in
  morelogin)
    ensure_xvfb
    TARGET_BIN="${BIN_PATH:-${MORELOGIN_BIN:-morelogin}}"
    if [ ! -x "$TARGET_BIN" ] && ! command -v "$TARGET_BIN" >/dev/null 2>&1; then
      echo "MoreLogin binary not found at '$TARGET_BIN'. Pass --bin=/path/to/MoreLogin.AppImage" >&2
      exit 1
    fi
    echo "Starting MoreLogin under DISPLAY=${DISPLAY}..."
    "$TARGET_BIN" --no-sandbox >/tmp/morelogin-daemon.log 2>&1 &
    echo "Waiting for MoreLogin Local API (http://127.0.0.1:40000)..."
    for _ in $(seq 1 30); do
      if curl -fsS -X POST http://127.0.0.1:40000/api/env/page \
        -H "Content-Type: application/json" \
        -d '{"pageNo":1,"pageSize":1}' >/dev/null 2>&1; then
        echo "MoreLogin Local API is ready at http://127.0.0.1:40000"
        exit 0
      fi
      sleep 1
    done
    echo "MoreLogin Local API did not respond in time; inspect /tmp/morelogin-daemon.log" >&2
    exit 1
    ;;

  adspower)
    if [ -z "$ADSPOWER_API_KEY" ]; then
      echo "--api-key=... (or ADSPOWER_API_KEY env) is required for AdsPower headless daemon" >&2
      exit 1
    fi
    ensure_xvfb
    TARGET_BIN="${BIN_PATH:-${ADSPOWER_BIN:-adspower_global}}"
    if [ ! -x "$TARGET_BIN" ] && ! command -v "$TARGET_BIN" >/dev/null 2>&1; then
      echo "AdsPower binary not found at '$TARGET_BIN'. Pass --bin=/path/to/adspower_global" >&2
      exit 1
    fi
    echo "Starting AdsPower daemon under DISPLAY=${DISPLAY} on port ${ADSPOWER_PORT}..."
    "$TARGET_BIN" --headless=true --api-key="${ADSPOWER_API_KEY}" --api-port="${ADSPOWER_PORT}" >/tmp/adspower-daemon.log 2>&1 &
    echo "Waiting for AdsPower Local API (http://127.0.0.1:${ADSPOWER_PORT})..."
    for _ in $(seq 1 30); do
      if curl -fsS "http://127.0.0.1:${ADSPOWER_PORT}/status" >/dev/null 2>&1; then
        echo "AdsPower Local API is ready at http://127.0.0.1:${ADSPOWER_PORT}"
        exit 0
      fi
      sleep 1
    done
    echo "AdsPower Local API did not respond in time; inspect /tmp/adspower-daemon.log" >&2
    exit 1
    ;;

  *)
    echo "Usage: $0 --provider=morelogin|adspower [--bin=...] [--api-key=...] [--install-deps]" >&2
    exit 1
    ;;
esac
