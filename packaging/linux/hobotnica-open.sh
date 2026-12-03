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
  local -a cli_args=(open --print --base-dir "$HOBOTNICA_HOME")
  if [[ -n "$DEV_URL" ]]; then cli_args+=(--dev-url "$DEV_URL"); fi

  if [[ -n "$RESOLVED_NODE_BIN" && -x "$RESOLVED_NODE_BIN" && -n "$RESOLVED_CLI_BIN" && -f "$RESOLVED_CLI_BIN" ]]; then
    minted="$("$RESOLVED_NODE_BIN" "$RESOLVED_CLI_BIN" "${cli_args[@]}" 2>/dev/null | tail -n 1 || true)"
  elif command -v hobotnica >/dev/null 2>&1; then
    minted="$(hobotnica "${cli_args[@]}" 2>/dev/null | tail -n 1 || true)"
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

TARGET_KIND=""
TARGET_VALUE=""
DEV_URL=""
NEEDS_YOU=0
if [[ "${1:-}" == --desktop-entry || "${1:-}" == hobotnica://* ]]; then
  if [[ "$1" == --desktop-entry ]]; then shift; fi
  if (($# > 0)); then
    if (($# != 1)) || [[ "$1" != hobotnica://thread/* ]]; then
      printf 'Error: invalid Hobotnica thread URI.\n' >&2
      exit 1
    fi
    TARGET_KIND=uri
    TARGET_VALUE="$1"
    shift
  fi
fi
PASSTHROUGH=()
while (($#)); do
  case "$1" in
    --thread)
      if [[ -n "$TARGET_KIND" || -z "${2:-}" || "$2" == -* || "$2" == hobotnica://* ]]; then
        printf 'Error: --thread requires a single valid thread ID.\n' >&2
        exit 1
      fi
      TARGET_KIND=thread
      TARGET_VALUE="$2"
      shift
      ;;
    --dev-url)
      if [[ -z "${2:-}" || "$2" == -* || "$2" == hobotnica://* ]]; then
        printf 'Error: --dev-url requires a development server URL.\n' >&2
        exit 1
      fi
      DEV_URL="$2"
      shift
      ;;
    --needs-you) NEEDS_YOU=1 ;;
    --desktop-entry|*hobotnica://*)
      printf 'Error: invalid Hobotnica thread URI placement.\n' >&2
      exit 1
      ;;
    *) PASSTHROUGH+=("$1") ;;
  esac
  shift
done
set -- "${PASSTHROUGH[@]}"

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

# hobotnica-desktop validates thread targets and resolves --needs-you over the verified
# local-control.sock itself, so the desktop path needs no Node.js.
if [[ -n "$DESKTOP_BIN" ]]; then
  TARGET_ARGS=()
  case "$TARGET_KIND" in
    uri) TARGET_ARGS=(--desktop-entry "$TARGET_VALUE") ;;
    thread) TARGET_ARGS=(--thread "$TARGET_VALUE") ;;
    *) if [[ "$NEEDS_YOU" == 1 ]]; then TARGET_ARGS=(--needs-you); fi ;;
  esac
  export HOBOTNICA_HOME HOBOTNICA_HOST HOBOTNICA_PORT
  exec "$DESKTOP_BIN" "${TARGET_ARGS[@]}" "$@"
fi

# The Chrome --app fallback still uses Node.js to decode thread URIs, read the presence file for
# --needs-you, mint the launch URL, and merge the thread into the launch fragment.
resolve_node_and_cli_bins
if [[ "$NEEDS_YOU" == 1 && -z "$TARGET_KIND" && "${XDG_RUNTIME_DIR:-}" == /* ]]; then
  reject_stock_t3_path XDG_RUNTIME_DIR "$XDG_RUNTIME_DIR" "$(resolve_canonical_path "$XDG_RUNTIME_DIR")"
  if [[ -n "$RESOLVED_NODE_BIN" ]]; then TARGET_KIND=needs-you; fi
fi

THREAD_ID=""
if [[ -n "$TARGET_KIND" ]]; then
  if [[ -z "$RESOLVED_NODE_BIN" ]]; then
    printf 'Error: Node.js is required to open a Hobotnica thread.\n' >&2
    exit 1
  fi
  if ! THREAD_ID="$("$RESOLVED_NODE_BIN" --input-type=module - "$TARGET_KIND" "$TARGET_VALUE" "$CANONICAL_HOME" "${XDG_RUNTIME_DIR:-}" "$HOBOTNICA_PORT" "${HOBOTNICA_URL:-$DEV_URL}" <<'JS'
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";

const [kind, value, home, runtime, port, configuredUrl] = process.argv.slice(2);
function validThreadId(id) {
  return typeof id === "string" && !id.startsWith("-") &&
    /\P{White_Space}/u.test(id) && [...id].length <= 512 && !/\p{Cc}/u.test(id);
}

const uid = process.geteuid();
const directory = join(runtime, "hobotnica");
function readPrivateJson(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) return null;
    const bytes = Buffer.alloc(64 * 1024 + 1);
    const size = readSync(fd, bytes);
    return size < bytes.length ? JSON.parse(bytes.toString("utf8", 0, size)) : null;
  } finally {
    closeSync(fd);
  }
}
function readNeedsYouThread() {
  for (const path of [runtime, directory]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) return;
  }
  const origin = configuredUrl ? new URL(configuredUrl).origin : null;
  for (const kind of ["userdata", "dev"]) {
    try {
      const state = realpathSync(join(home, kind));
      if (!state.startsWith(home + "/")) continue;
      const record = readPrivateJson(join(state, "server-runtime.json"));
      if (!record || (origin ? new URL(record.devUrl ?? record.origin).origin !== origin
                             : record.devUrl || String(record.port) !== port)) continue;
      const id = createHash("sha256").update(state).digest("hex").slice(0, 24);
      const status = readPrivateJson(join(directory, `status-${id}.json`));
      return status?.version === 1 && status.instanceId === id ? status.needsYouThreadId : undefined;
    } catch {}
  }
}

try {
  let id = value;
  if (kind === "uri") {
    const segment = value.slice("hobotnica://thread/".length);
    if (segment.length > 6144 || /[^A-Za-z0-9._~!$&'()*+,;=:@%\-]/u.test(segment)) process.exit(1);
    id = decodeURIComponent(segment);
  } else if (kind === "needs-you") {
    id = readNeedsYouThread();
  }
  if (validThreadId(id)) process.stdout.write(id);
  else if (kind !== "needs-you") process.exit(1);
} catch {
  if (kind !== "needs-you") process.exit(1);
}
JS
)"; then
    if [[ "$TARGET_KIND" == uri ]]; then
      printf 'Error: invalid Hobotnica thread URI.\n' >&2
    else
      printf 'Error: invalid Hobotnica thread ID.\n' >&2
    fi
    exit 1
  fi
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
if [[ -n "$MINTED_URL" ]]; then LAUNCH_URL="$MINTED_URL"; fi
if [[ -n "$THREAD_ID" && -n "$RESOLVED_NODE_BIN" ]]; then
  LAUNCH_URL="$("$RESOLVED_NODE_BIN" -p '
    const url = new URL(process.argv[1]);
    const fragment = new URLSearchParams(url.hash.slice(1));
    fragment.set("thread", process.argv[2]);
    url.hash = fragment.toString();
    url.href;
  ' -- "$LAUNCH_URL" "$THREAD_ID")"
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
