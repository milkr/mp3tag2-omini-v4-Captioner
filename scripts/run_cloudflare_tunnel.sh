#!/usr/bin/env bash
set -euo pipefail

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-42617}"
TARGET_URL="${TARGET_URL:-http://${HOST}:${PORT}}"

print_help() {
  cat <<'EOF'
Usage:
  bash scripts/run_cloudflare_tunnel.sh

Behavior:
  1. Checks that the local app is reachable
  2. Starts a Cloudflare Tunnel to the local app

Environment variables:
  HOST                       Local host to expose, default: 127.0.0.1
  PORT                       Local port to expose, default: 42617
  TARGET_URL                 Full local URL to expose, overrides HOST/PORT
  CLOUDFLARE_TUNNEL_TOKEN    If set, run a named tunnel with this token
  CLOUDFLARED_TUNNEL_TOKEN   Alias for CLOUDFLARE_TUNNEL_TOKEN

Examples:
  bash scripts/run_cloudflare_tunnel.sh
  PORT=42617 bash scripts/run_cloudflare_tunnel.sh
  CLOUDFLARE_TUNNEL_TOKEN=xxx bash scripts/run_cloudflare_tunnel.sh
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  print_help
  exit 0
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared is not installed. Install it first, then rerun this script." >&2
  exit 1
fi

if ! curl -fsS -I "${TARGET_URL}" >/dev/null 2>&1; then
  cat >&2 <<EOF
Local service is not reachable at:
  ${TARGET_URL}

Start the app first:
  npm start
EOF
  exit 1
fi

TOKEN="${CLOUDFLARE_TUNNEL_TOKEN:-${CLOUDFLARED_TUNNEL_TOKEN:-}}"

echo "Local app detected at ${TARGET_URL}"

if [[ -n "${TOKEN}" ]]; then
  echo "Starting named Cloudflare Tunnel with token..."
  exec cloudflared tunnel --no-autoupdate run --token "${TOKEN}"
fi

echo "Starting Cloudflare Quick Tunnel..."
echo "When the tunnel is ready, cloudflared will print a public https URL below."
exec cloudflared tunnel --no-autoupdate --url "${TARGET_URL}"
