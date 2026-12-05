#!/bin/sh
set -eu

if [ "${BROWSER_USE_XVFB:-false}" = "true" ] && [ -z "${DISPLAY:-}" ]; then
  exec xvfb-run -a --server-args="-screen 0 ${XVFB_SCREEN:-1920x1080x24}" node apps/browser-worker/dist/main.js
fi

exec node apps/browser-worker/dist/main.js
