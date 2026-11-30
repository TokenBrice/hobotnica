#!/usr/bin/env bash
set -euo pipefail

_default_hobotnica_home='@HOBOTNICA_HOME@'
_default_node_bin='@NODE_BIN@'
_default_hobotnica_bin='@HOBOTNICA_BIN@'
_default_desktop_bin='@HOBOTNICA_DESKTOP_BIN@'

HOBOTNICA_HOST="${HOBOTNICA_HOST:-127.0.0.1}"
HOBOTNICA_PORT="${HOBOTNICA_PORT:-3873}"
HOBOTNICA_LAUNCHER="${HOBOTNICA_LAUNCHER:-auto}"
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
    printf 'Error: cannot resolve %s without realpath or python3.\n' "$target" >&2
    return 1
  fi
}

reject_stock_t3_path() {
  local label="$1" candidate="$2" canonical_candidate="$3"
  local home raw_stock canonical_stock
  for home in "$HOME" "$ACCOUNT_HOME"; do
    raw_stock="${home%/}/.t3"
    canonical_stock="$(resolve_canonical_path "$raw_stock")"
    if [[ "$candidate" == "$raw_stock" || "$candidate" == "$raw_stock/"* \
       || "$canonical_candidate" == "$canonical_stock" || "$canonical_candidate" == "${canonical_stock%/}/"* ]]; then
      printf 'Error: refusing %s=%s (resolves to %s); Hobotnica must not share %s.\n' \
        "$label" "$candidate" "$canonical_candidate" "$raw_stock" >&2
      exit 1
    fi
  done
}

resolve_node_and_cli_bins() {
  local node_bin="$HOBOTNICA_NODE_BIN"
  local cli_bin="$HOBOTNICA_BIN"
  local node_placeholder='@''NODE_BIN''@'
  local bin_placeholder='@''HOBOTNICA_BIN''@'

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

  RESOLVED_NODE_BIN="$node_bin"
  RESOLVED_CLI_BIN="$cli_bin"
}

resolve_desktop_binary() {
  local desktop_placeholder='@''HOBOTNICA_DESKTOP_BIN''@'

  if [[ -n "${HOBOTNICA_DESKTOP_BIN:-}" ]]; then
    if [[ -f "$HOBOTNICA_DESKTOP_BIN" && -x "$HOBOTNICA_DESKTOP_BIN" ]]; then
      printf '%s\n' "$HOBOTNICA_DESKTOP_BIN"
      return 0
    fi
    printf 'Error: HOBOTNICA_DESKTOP_BIN is not executable: %s\n' \
      "$HOBOTNICA_DESKTOP_BIN" >&2
    exit 1
  fi

  if [[ -n "$_default_desktop_bin" && "$_default_desktop_bin" != "$desktop_placeholder" \
     && -f "$_default_desktop_bin" && -x "$_default_desktop_bin" ]]; then
    printf '%s\n' "$_default_desktop_bin"
    return 0
  fi

  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local repo_desktop_bin="${script_dir}/../../apps/desktop/target/release/hobotnica-desktop"
  if [[ -f "$repo_desktop_bin" && -x "$repo_desktop_bin" ]]; then
    printf '%s\n' "$repo_desktop_bin"
    return 0
  fi

  if command -v hobotnica-desktop >/dev/null 2>&1; then
    command -v hobotnica-desktop
    return 0
  fi

  return 1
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
  local minted=""
  resolve_node_and_cli_bins

  if [[ -n "$RESOLVED_NODE_BIN" && -x "$RESOLVED_NODE_BIN" && -n "$RESOLVED_CLI_BIN" && -f "$RESOLVED_CLI_BIN" ]]; then
    minted="$("$RESOLVED_NODE_BIN" "$RESOLVED_CLI_BIN" open --print --base-dir "$HOBOTNICA_HOME" 2>/dev/null | tail -n 1 || true)"
  elif command -v hobotnica >/dev/null 2>&1; then
    minted="$(hobotnica open --print --base-dir "$HOBOTNICA_HOME" 2>/dev/null | tail -n 1 || true)"
  fi

  if [[ "$minted" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):([0-9]+)([/?#].*)?$ ]]; then
    if [[ "${BASH_REMATCH[2]}" == "$HOBOTNICA_PORT" ]]; then
      printf '%s\n' "$minted"
    else
      printf 'Warning: ignoring minted launch URL on port %s (expected HOBOTNICA_PORT=%s); falling back to %s.\n' \
        "${BASH_REMATCH[2]}" "$HOBOTNICA_PORT" "$BASE_URL" >&2
    fi
  fi
}

ACCOUNT_UID="$(id -u)"
ACCOUNT_HOME="$(getent passwd "$ACCOUNT_UID" 2>/dev/null | cut -d: -f6)" || ACCOUNT_HOME=""
if [[ "$ACCOUNT_HOME" != /* ]]; then
  ACCOUNT_HOME="$(awk -F: -v uid="$ACCOUNT_UID" '$3 == uid { print $6; exit }' /etc/passwd 2>/dev/null)" || ACCOUNT_HOME=""
fi
if [[ "$ACCOUNT_HOME" != /* || "$ACCOUNT_HOME" == *$'\n'* ]]; then
  printf 'Error: cannot resolve the OS account home for UID %s.\n' "$ACCOUNT_UID" >&2
  exit 1
fi
CANONICAL_HOME="$(resolve_canonical_path "$HOBOTNICA_HOME")"
reject_stock_t3_path HOBOTNICA_HOME "$HOBOTNICA_HOME" "$CANONICAL_HOME"

if ! [[ "$HOBOTNICA_PORT" =~ ^[1-9][0-9]*$ ]] || ((10#$HOBOTNICA_PORT < 1 || 10#$HOBOTNICA_PORT > 65535)); then
  printf 'Error: invalid HOBOTNICA_PORT=%s (expected 1-65535).\n' "$HOBOTNICA_PORT" >&2
  exit 1
fi

DESKTOP_BIN=""
case "$HOBOTNICA_LAUNCHER" in
  auto)
    if [[ -z "${HOBOTNICA_BROWSER_EXECUTABLE:-}" ]]; then
      DESKTOP_BIN="$(resolve_desktop_binary || true)"
    fi
    ;;
  desktop)
    DESKTOP_BIN="$(resolve_desktop_binary || true)"
    if [[ -z "$DESKTOP_BIN" ]]; then
      printf 'Error: hobotnica-desktop binary not found (build with: vp run desktop:build, or set HOBOTNICA_LAUNCHER=chrome).\n' >&2
      exit 1
    fi
    ;;
  chrome)
    DESKTOP_BIN=""
    ;;
  *)
    printf 'Error: invalid HOBOTNICA_LAUNCHER=%s (expected auto, desktop, or chrome).\n' \
      "$HOBOTNICA_LAUNCHER" >&2
    exit 1
    ;;
esac

if [[ -n "$DESKTOP_BIN" ]]; then
  resolve_node_and_cli_bins
  export HOBOTNICA_HOME HOBOTNICA_HOST HOBOTNICA_PORT
  if [[ -n "$RESOLVED_NODE_BIN" && -x "$RESOLVED_NODE_BIN" ]]; then
    export HOBOTNICA_NODE_BIN="$RESOLVED_NODE_BIN"
  else
    unset HOBOTNICA_NODE_BIN || true
  fi
  if [[ -n "$RESOLVED_CLI_BIN" && -f "$RESOLVED_CLI_BIN" ]]; then
    export HOBOTNICA_BIN="$RESOLVED_CLI_BIN"
  else
    unset HOBOTNICA_BIN || true
  fi
  exec "$DESKTOP_BIN" "$@"
fi

for arg in "$@"; do
  case "$arg" in
    --user-data-dir|--user-data-dir=*|--profile-directory|--profile-directory=*|-user-data-dir|-user-data-dir=*|-profile-directory|-profile-directory=*)
      printf 'Error: refusing Chromium profile override %s.\n' "${arg%%=*}" >&2
      exit 1
      ;;
  esac
done

RAW_PROFILE_DIR="${CANONICAL_HOME%/}/chrome-profile"
PROFILE_DIR="$(resolve_canonical_path "$RAW_PROFILE_DIR")"
reject_stock_t3_path chrome-profile "$RAW_PROFILE_DIR" "$PROFILE_DIR"
if [[ "$PROFILE_DIR" != "${CANONICAL_HOME%/}/"* ]]; then
  printf 'Error: refusing chrome-profile=%s outside HOBOTNICA_HOME.\n' "$PROFILE_DIR" >&2
  exit 1
fi
BROWSER="$(detect_browser)"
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
