#!/usr/bin/env bash
set -euo pipefail

_default_hobotnica_home='@HOBOTNICA_HOME@'
_default_node_bin='@NODE_BIN@'
_default_hobotnica_bin='@HOBOTNICA_BIN@'

HOBOTNICA_HOST="${HOBOTNICA_HOST:-127.0.0.1}"
HOBOTNICA_PORT="${HOBOTNICA_PORT:-3873}"
HOBOTNICA_OZONE_PLATFORM="${HOBOTNICA_OZONE_PLATFORM:-auto}"
_unexpanded_home='@''HOBOTNICA_HOME''@'
if [[ -z "${HOBOTNICA_HOME:-}" ]]; then
  if [[ -n "$_default_hobotnica_home" && "$_default_hobotnica_home" != "$_unexpanded_home" ]]; then
    HOBOTNICA_HOME="$_default_hobotnica_home"
  else
    HOBOTNICA_HOME="${HOME}/.local/share/hobotnica"
  fi
fi
HOBOTNICA_NODE_BIN="${HOBOTNICA_NODE_BIN:-$_default_node_bin}"
HOBOTNICA_BIN="${HOBOTNICA_BIN:-$_default_hobotnica_bin}"

if [[ "$HOBOTNICA_HOME" == "~" ]]; then
  HOBOTNICA_HOME="$HOME"
elif [[ "$HOBOTNICA_HOME" == "~/"* ]]; then
  HOBOTNICA_HOME="${HOME}/${HOBOTNICA_HOME#~/}"
fi

resolve_canonical_path() {
  local target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath -m -- "$target"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$target"
  else
    printf '%s\n' "$target"
  fi
}

reject_stock_t3_home() {
  local candidate="$1"
  local raw_stock="${HOME%/}/.t3"
  local canonical_stock
  canonical_stock="$(resolve_canonical_path "$raw_stock")"
  local canonical_candidate
  canonical_candidate="$(resolve_canonical_path "$candidate")"

  if [[ "$candidate" == "$raw_stock" || "$candidate" == "$raw_stock/"* \
     || "$canonical_candidate" == "$canonical_stock" || "$canonical_candidate" == "$canonical_stock/"* ]]; then
    printf 'Error: refusing HOBOTNICA_HOME=%s (resolves to %s); Hobotnica must not share %s.\n' \
      "$candidate" "$canonical_candidate" "$raw_stock" >&2
    exit 1
  fi
}

detect_browser() {
  if [[ -n "${HOBOTNICA_BROWSER_EXECUTABLE:-}" ]]; then
    if [[ -x "$HOBOTNICA_BROWSER_EXECUTABLE" ]]; then
      printf '%s\n' "$HOBOTNICA_BROWSER_EXECUTABLE"
      return 0
    fi
    printf 'Error: HOBOTNICA_BROWSER_EXECUTABLE is not executable: %s\n' \
      "$HOBOTNICA_BROWSER_EXECUTABLE" >&2
    exit 1
  fi

  local candidate
  for candidate in google-chrome-stable google-chrome chromium chromium-browser; do
    if command -v "$candidate" >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done

  printf 'Error: no Chrome/Chromium executable found in PATH (set HOBOTNICA_BROWSER_EXECUTABLE).\n' >&2
  exit 1
}

mint_launch_url() {
  local node_bin="$HOBOTNICA_NODE_BIN"
  local cli_bin="$HOBOTNICA_BIN"
  local node_placeholder='@''NODE_BIN''@'
  local bin_placeholder='@''HOBOTNICA_BIN''@'
  local minted=""

  if [[ -z "$node_bin" || "$node_bin" == "$node_placeholder" || ! -x "$node_bin" ]]; then
    node_bin="$(command -v node 2>/dev/null || true)"
  fi
  if [[ -z "$cli_bin" || "$cli_bin" == "$bin_placeholder" || ! -f "$cli_bin" ]]; then
    local script_dir
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ -f "${script_dir}/../../apps/server/dist/bin.mjs" ]]; then
      cli_bin="${script_dir}/../../apps/server/dist/bin.mjs"
    else
      cli_bin=""
    fi
  fi

  if [[ -n "$node_bin" && -x "$node_bin" && -n "$cli_bin" && -f "$cli_bin" ]]; then
    minted="$("$node_bin" "$cli_bin" open --print --base-dir "$HOBOTNICA_HOME" 2>/dev/null | tail -n 1 || true)"
  elif command -v hobotnica >/dev/null 2>&1; then
    minted="$(hobotnica open --print --base-dir "$HOBOTNICA_HOME" 2>/dev/null | tail -n 1 || true)"
  fi

  if [[ "$minted" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]+([/?#].*)?$ ]]; then
    printf '%s\n' "$minted"
  fi
}

reject_stock_t3_home "$HOBOTNICA_HOME"

if ! [[ "$HOBOTNICA_PORT" =~ ^[1-9][0-9]*$ ]] || ((10#$HOBOTNICA_PORT < 1 || 10#$HOBOTNICA_PORT > 65535)); then
  printf 'Error: invalid HOBOTNICA_PORT=%s (expected 1-65535).\n' "$HOBOTNICA_PORT" >&2
  exit 1
fi

BROWSER="$(detect_browser)"
PROFILE_DIR="${HOBOTNICA_HOME%/}/chrome-profile"
(umask 077 && mkdir -p "$PROFILE_DIR")

if [[ "$HOBOTNICA_HOST" == *:* && "$HOBOTNICA_HOST" != \[*\] ]]; then
  BASE_URL="http://[${HOBOTNICA_HOST}]:${HOBOTNICA_PORT}"
else
  BASE_URL="http://${HOBOTNICA_HOST}:${HOBOTNICA_PORT}"
fi

LAUNCH_URL="$BASE_URL"
MINTED_URL="$(mint_launch_url || true)"
if [[ -n "$MINTED_URL" ]]; then
  LAUNCH_URL="$MINTED_URL"
fi

CHROME_ARGS=(
  --user-data-dir="$PROFILE_DIR"
  --profile-directory=Hobotnica
  --class=Hobotnica
  --app="$LAUNCH_URL"
  --no-first-run
  --no-default-browser-check
  --new-window
)

case "$HOBOTNICA_OZONE_PLATFORM" in
  wayland)
    CHROME_ARGS+=(--ozone-platform=wayland --disable-features=Vulkan)
    ;;
  auto)
    if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
      CHROME_ARGS+=(--ozone-platform=wayland --disable-features=Vulkan)
    fi
    ;;
  x11)
    CHROME_ARGS+=(--ozone-platform=x11)
    ;;
  *)
    printf 'Error: invalid HOBOTNICA_OZONE_PLATFORM=%s (expected auto, wayland, or x11).\n' \
      "$HOBOTNICA_OZONE_PLATFORM" >&2
    exit 1
    ;;
esac

exec "$BROWSER" "${CHROME_ARGS[@]}" "$@"
