#!/usr/bin/env bash
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

DRY_RUN=0
PORT="3873"
NO_ENABLE=0
STAGED=0

usage() {
  cat <<'EOF'
Usage: install-user-service.sh [OPTIONS]

Render and install the Hobotnica systemd --user service, XDG desktop entry,
and launcher (native Tauri v2 desktop shell hobotnica-desktop with isolated
Chrome --app fallback) without touching ~/.t3.

Options:
  --dry-run       Print rendered unit, desktop entry, and target paths without writing files
  --port <port>   Server loopback port (default: 3873)
  --no-enable     Install files only without reloading or restarting the service
  --staged        Use the existing release selected by HOBOTNICA_HOME/releases/current
  -h, --help      Show this help message
EOF
}

while (($# > 0)); do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --port)
      if (($# < 2)); then
        printf 'Error: --port requires an argument.\n' >&2
        exit 1
      fi
      PORT="$2"
      shift 2
      ;;
    --port=*)
      PORT="${1#--port=}"
      shift
      ;;
    --staged)
      STAGED=1
      shift
      ;;
    --no-enable)
      NO_ENABLE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! [[ "$PORT" =~ ^[1-9][0-9]*$ ]] || ((10#$PORT < 1 || 10#$PORT > 65535)); then
  printf 'Error: invalid --port value "%s" (expected integer 1-65535 without leading zeros).\n' "$PORT" >&2
  exit 1
fi

reject_control_chars() {
  local label="$1"
  local value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" =~ [[:cntrl:]] ]]; then
    printf 'Error: %s must not contain newlines or control characters.\n' "$label" >&2
    exit 1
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
INSTALL_HOME="${HOME:-$ACCOUNT_HOME}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
HOBOTNICA_CUSTOM_BIN="${HOBOTNICA_BIN:-}"
HOBOTNICA_BIN="${HOBOTNICA_BIN:-${REPO_ROOT}/apps/server/dist/bin.mjs}"
HOBOTNICA_DESKTOP_BIN="${HOBOTNICA_DESKTOP_BIN:-${REPO_ROOT}/apps/desktop/target/release/hobotnica-desktop}"
HOBOTNICA_FOCUS_PEER_BIN="${HOBOTNICA_FOCUS_PEER_BIN:-${REPO_ROOT}/apps/desktop/target/release/hobotnica-focus-peer}"
HOBOTNICA_HOME="${HOBOTNICA_HOME:-${INSTALL_HOME%/}/.local/share/hobotnica}"

reject_control_chars "HOME" "${HOME:-}"
reject_control_chars "ACCOUNT_HOME" "$ACCOUNT_HOME"
reject_control_chars "HOBOTNICA_HOME" "$HOBOTNICA_HOME"
reject_control_chars "HOBOTNICA_BIN" "$HOBOTNICA_BIN"
reject_control_chars "HOBOTNICA_DESKTOP_BIN" "$HOBOTNICA_DESKTOP_BIN"
reject_control_chars "HOBOTNICA_FOCUS_PEER_BIN" "$HOBOTNICA_FOCUS_PEER_BIN"
reject_control_chars "REPO_ROOT" "$REPO_ROOT"

if [[ "$HOBOTNICA_HOME" == "~" ]]; then
  HOBOTNICA_HOME="$INSTALL_HOME"
elif [[ "$HOBOTNICA_HOME" == "~/"* ]]; then
  HOBOTNICA_HOME="${INSTALL_HOME%/}/${HOBOTNICA_HOME:2}"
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

is_forbidden_stock_path() {
  local candidate="$1"
  local canonical_candidate
  canonical_candidate="$(resolve_canonical_path "$candidate")" || return 0

  local home raw_stock canonical_stock
  for home in "${HOME:-}" "$ACCOUNT_HOME"; do
    [[ -n "$home" ]] || continue
    raw_stock="${home%/}/.t3"
    canonical_stock="$(resolve_canonical_path "$raw_stock")" || return 0
    if [[ "$candidate" == "$raw_stock" || "$candidate" == "$raw_stock/"* \
       || "$canonical_candidate" == "$canonical_stock" || "$canonical_candidate" == "${canonical_stock%/}/"* ]]; then
      return 0
    fi
  done

  if [[ "$candidate" == *"/.t3" || "$candidate" == *"/.t3/"* \
     || "$canonical_candidate" == *"/.t3" || "$canonical_candidate" == *"/.t3/"* ]]; then
    return 0
  fi
  local lower_candidate
  lower_candidate="$(printf '%s' "$canonical_candidate" | tr '[:upper:]' '[:lower:]')"
  if [[ "$lower_candidate" == *"t3code"* ]]; then
    return 0
  fi
  return 1
}

reject_t3_path() {
  local name="$1"
  local value="$2"
  if is_forbidden_stock_path "$value"; then
    printf 'Error: refusing %s=%s because it resolves inside a forbidden ~/.t3 or t3code path.\n' \
      "$name" "$value" >&2
    exit 1
  fi
}

if is_forbidden_stock_path "$HOBOTNICA_HOME"; then
  printf 'Error: refusing HOBOTNICA_HOME=%s because it resolves inside a forbidden ~/.t3 or t3code path.\n' \
    "$HOBOTNICA_HOME" >&2
  exit 1
fi

if is_forbidden_stock_path "$HOBOTNICA_DESKTOP_BIN"; then
  printf 'Error: refusing HOBOTNICA_DESKTOP_BIN=%s because it resolves inside a forbidden ~/.t3 or t3code path.\n' \
    "$HOBOTNICA_DESKTOP_BIN" >&2
  exit 1
fi

reject_t3_path "HOBOTNICA_FOCUS_PEER_BIN" "$HOBOTNICA_FOCUS_PEER_BIN"

HOBOTNICA_WORKDIR="$REPO_ROOT"
RELEASE_DIR="$(resolve_canonical_path "$HOBOTNICA_HOME")/releases"
if ((STAGED == 1)) || [[ -z "$HOBOTNICA_CUSTOM_BIN" && -L "$RELEASE_DIR/current" ]]; then
  STAGED=1
  CURRENT_RELEASE="$(readlink -- "$RELEASE_DIR/current" 2>/dev/null || true)"
  if [[ ! "$CURRENT_RELEASE" =~ ^([0-9a-f]{40}|baseline-[0-9a-f]{40}-unstamped)$ ]] ||
     [[ "$(resolve_canonical_path "$RELEASE_DIR/current")" != "$RELEASE_DIR/$CURRENT_RELEASE" ]]; then
    printf 'Error: stage and select a valid release under %s before installing in staged mode.\n' "$RELEASE_DIR" >&2
    exit 1
  fi
  HOBOTNICA_WORKDIR="$RELEASE_DIR/current"
  HOBOTNICA_BIN="$HOBOTNICA_WORKDIR/dist/bin.mjs"
fi

if [[ ! -f "$HOBOTNICA_BIN" ]]; then
  printf 'Error: missing built server bundle at %s\n' "$HOBOTNICA_BIN" >&2
  printf 'Build it first with:\n  vp run --filter hobotnica build\n' >&2
  exit 1
fi

if ((STAGED == 0)) && [[ "$HOBOTNICA_BIN" != /* ]]; then
  HOBOTNICA_BIN="$(resolve_canonical_path "$HOBOTNICA_BIN")"
  reject_control_chars "HOBOTNICA_BIN" "$HOBOTNICA_BIN"
fi
reject_t3_path "HOBOTNICA_BIN" "$HOBOTNICA_BIN"

# The build stamps dist/build-info.json with the commit it was built from.
read_build_commit() {
  local info="$1"
  if [[ -f "$info" ]]; then
    sed -n 's/.*"commitSha"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' "$info" | head -n 1
  fi
}

BUILD_INFO="$(dirname -- "$HOBOTNICA_BIN")/build-info.json"
# -f and sed follow symlinks, so refuse a stamp that resolves into ~/.t3 before reading it.
reject_t3_path "BUILD_INFO" "$BUILD_INFO"
BUILT_SHA="$(read_build_commit "$BUILD_INFO")"
# An unstamped baseline's stamp names the checkout HEAD at staging time, not the build commit.
if ((STAGED == 1)) && [[ "$CURRENT_RELEASE" == baseline-*-unstamped ]]; then
  BUILT_SHA="unknown (unstamped baseline)"
fi
SELECTED_SHA=""
SELECTED_FROM=""
STAGED_RELEASE=""
if ((STAGED == 1)); then
  SELECTED_SHA="$CURRENT_RELEASE"
  SELECTED_FROM="$RELEASE_DIR/current"
  STAGED_RELEASE="$(readlink -- "$RELEASE_DIR/staged" 2>/dev/null || true)"
  if [[ ! "$STAGED_RELEASE" =~ ^[0-9a-f]{40}$ || "$STAGED_RELEASE" == "$CURRENT_RELEASE" ]]; then
    STAGED_RELEASE=""
  fi
elif [[ -z "$HOBOTNICA_CUSTOM_BIN" ]]; then
  SELECTED_FROM="checkout $REPO_ROOT"
  if command -v git >/dev/null 2>&1; then
    SELECTED_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null || true)"
  fi
fi

print_release_selection() {
  printf 'Server build:\n'
  if [[ -z "$SELECTED_FROM" ]]; then
    printf '  Selected: custom HOBOTNICA_BIN\n'
  else
    printf '  Selected: %s (%s)\n' "${SELECTED_SHA:-unknown}" "$SELECTED_FROM"
  fi
  printf '  Built:    %s (%s)\n' "${BUILT_SHA:-unknown, no build-info.json}" "$HOBOTNICA_BIN"
  if ((STAGED == 0)) && [[ -n "$SELECTED_SHA" && -n "$BUILT_SHA" && "$SELECTED_SHA" != "$BUILT_SHA" ]]; then
    printf 'Warning: the server bundle was built from %s, but the checkout is at %s. Rebuild with: vp run --filter hobotnica build\n' \
      "$BUILT_SHA" "$SELECTED_SHA" >&2
  fi
  if [[ -n "$STAGED_RELEASE" ]]; then
    printf 'Release %s is staged but not active. Run `hobotnica update activate %s` to switch to it.\n' \
      "$STAGED_RELEASE" "$STAGED_RELEASE"
  fi
}

XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-${INSTALL_HOME%/}/.config}"
XDG_DATA_DIR="${XDG_DATA_HOME:-${INSTALL_HOME%/}/.local/share}"
reject_control_chars "XDG_CONFIG_HOME" "$XDG_CONFIG_DIR"
reject_control_chars "XDG_DATA_HOME" "$XDG_DATA_DIR"
reject_t3_path "XDG_CONFIG_HOME" "$XDG_CONFIG_DIR"
reject_t3_path "XDG_DATA_HOME" "$XDG_DATA_DIR"

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  printf 'Error: node binary not found in PATH.\n' >&2
  exit 1
fi
reject_control_chars "NODE_BIN" "$NODE_BIN"
reject_t3_path "NODE_BIN" "$NODE_BIN"
# A version-manager shim can provision a runtime while answering a probe.
if ((DRY_RUN == 0)); then
  NODE_EXEC_PATH="$("$NODE_BIN" -p 'process.execPath' 2>/dev/null || true)"
  if [[ "$NODE_EXEC_PATH" == /* && -x "$NODE_EXEC_PATH" ]]; then
    NODE_BIN="$NODE_EXEC_PATH"
  fi
fi
NODE_BIN="$(resolve_canonical_path "$NODE_BIN")"
reject_control_chars "NODE_BIN" "$NODE_BIN"
reject_t3_path "NODE_BIN" "$NODE_BIN"

validate_node_version() {
  local node_bin="$1"
  local raw_ver
  raw_ver="$("$node_bin" -v 2>/dev/null || true)"
  if [[ "$raw_ver" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)([+-].*)?$ ]]; then
    local major="${BASH_REMATCH[1]}"
    local minor="${BASH_REMATCH[2]}"
    local patch="${BASH_REMATCH[3]}"
    if (( 10#$major > 26 || (10#$major == 26 && (10#$minor > 13 || (10#$minor == 13 && 10#$patch >= 1))) )); then
      return 0
    fi
    printf 'Error: unsupported Node.js version %s at %s (requires >=26.13.1).\n' \
      "$raw_ver" "$node_bin" >&2
    return 1
  fi
  printf 'Error: could not determine Node.js version from %s.\n' "$node_bin" >&2
  return 1
}

if ((DRY_RUN == 0)); then validate_node_version "$NODE_BIN"; fi

VERSION_MANAGER_PATH='/(\.?nvm|\.?fnm|\.?mise|\.?asdf|\.?volta|\.vite-plus)/'
if [[ "$NODE_BIN" =~ $VERSION_MANAGER_PATH || "$(resolve_canonical_path "$NODE_BIN")" =~ $VERSION_MANAGER_PATH ]]; then
  printf 'Warning: systemd ExecStart uses a version-manager Node path (%s). Rerun the installer after changing Node versions, or install Node at a stable path.\n' "$NODE_BIN" >&2
fi

collect_extra_path() {
  local -a dirs=()
  local -A seen=()
  local dir cmd resolved_cmd
  local xdg_data_home="${XDG_DATA_HOME:-${INSTALL_HOME%/}/.local/share}"
  local xdg_glm_root="${xdg_data_home%/}/glm-acp-agent"
  local canonical_glm_root
  canonical_glm_root="$(resolve_canonical_path "$xdg_glm_root")"

  add_dir() {
    local d="$1"
    [[ -n "$d" && -d "$d" ]] || return 0
    if [[ "$d" == *$'\n'* || "$d" == *$'\r'* || "$d" =~ [[:cntrl:]] ]]; then
      return 0
    fi
    case "$d" in
      /usr/local/bin|/usr/bin|/bin) return 0 ;;
    esac
    if is_forbidden_stock_path "$d"; then
      return 0
    fi
    local canonical_d
    canonical_d="$(resolve_canonical_path "$d")"
    # Never pin XDG glm-acp-agent/<hash> dirs into PATH; server GlmAcpDiscovery chooses newest mtime dynamically.
    if [[ "$d" == "$xdg_glm_root" || "$d" == "$xdg_glm_root/"* \
       || "$canonical_d" == "$canonical_glm_root" || "$canonical_d" == "$canonical_glm_root/"* ]]; then
      return 0
    fi
    if [[ -z "${seen[$d]+x}" ]]; then
      seen["$d"]=1
      dirs+=("$d")
    fi
  }

  add_dir "$(dirname "$NODE_BIN")"
  for cmd in codex claude agy glm-acp-agent grok dsh hyprctl pw-record wpctl pactl; do
    resolved_cmd="$(command -v "$cmd" 2>/dev/null || true)"
    if [[ -n "$resolved_cmd" ]]; then
      add_dir "$(dirname "$resolved_cmd")"
    fi
  done

  for dir in \
    "${INSTALL_HOME%/}/.local/bin" \
    "${INSTALL_HOME%/}/.local/share/mise/shims" \
    "${INSTALL_HOME%/}/.bun/bin" \
    "${INSTALL_HOME%/}/.cargo/bin" \
    "${INSTALL_HOME%/}/.npm-global/bin"; do
    add_dir "$dir"
  done

  local IFS=":"
  printf '%s' "${dirs[*]}"
}

warn_missing_systemd_env() {
  local sd_env
  local current_desktop="${XDG_CURRENT_DESKTOP:-}"
  if ! command -v systemctl >/dev/null 2>&1 || ! sd_env="$(systemctl --user show-environment 2>/dev/null)"; then
    return 0
  fi
  if ! grep -Eq '^(Z_AI_API_KEY|ZAI_API_KEY)=.+' <<<"$sd_env"; then
    printf 'Warning: neither Z_AI_API_KEY nor ZAI_API_KEY is set in `systemctl --user show-environment`; GLM ACP sessions may fail to authenticate until imported.\n' >&2
  fi
  local runtime="${PIPEWIRE_RUNTIME_DIR:-${XDG_RUNTIME_DIR:-}}"
  if { command -v pw-record >/dev/null 2>&1 || [[ -n "$runtime" && -S "$runtime/${PIPEWIRE_REMOTE:-pipewire-0}" ]]; } &&
     { ! grep -q '^PIPEWIRE_RUNTIME_DIR=.' <<<"$sd_env" || ! grep -q '^PIPEWIRE_REMOTE=.' <<<"$sd_env"; }; then
    printf 'Warning: PIPEWIRE_RUNTIME_DIR or PIPEWIRE_REMOTE is missing from the systemd user environment. Voice uses PipeWire defaults. For a custom socket, run systemctl --user import-environment PIPEWIRE_RUNTIME_DIR PIPEWIRE_REMOTE.\n' >&2
  fi
  if [[ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" || "${current_desktop,,}" == *hyprland* ]] &&
     ! grep -Eq '^HYPRLAND_INSTANCE_SIGNATURE=.+' <<<"$sd_env"; then
    printf 'Warning: HYPRLAND_INSTANCE_SIGNATURE is missing from the systemd user environment. For Hyprland focus, run systemctl --user import-environment HYPRLAND_INSTANCE_SIGNATURE WAYLAND_DISPLAY from your Hyprland session.\n' >&2
  fi
}

hyprland_uses_lua() {
  local cfg_home="${XDG_CONFIG_HOME:-${INSTALL_HOME%/}/.config}"
  if [[ -f "${cfg_home%/}/hypr/hyprland.lua" || -f "${INSTALL_HOME%/}/.config/hypr/hyprland.lua" ]]; then
    return 0
  fi
  if ! command -v hyprctl >/dev/null 2>&1; then
    return 1
  fi
  local ver_out major="" minor=""
  ver_out="$(hyprctl version 2>/dev/null || true)"
  if [[ "$ver_out" =~ Hyprland[[:space:]]+v?([0-9]+)\.([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"
    minor="${BASH_REMATCH[2]}"
  elif [[ "$ver_out" =~ Tag:[[:space:]]*v?([0-9]+)\.([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"
    minor="${BASH_REMATCH[2]}"
  elif [[ "$ver_out" =~ (^|[[:space:]])v?([0-9]+)\.([0-9]+)(\.[0-9]+)?([[:space:]]|$) ]]; then
    major="${BASH_REMATCH[2]}"
    minor="${BASH_REMATCH[3]}"
  else
    return 1
  fi
  if ((10#$major > 0 || (10#$major == 0 && 10#$minor >= 57))); then
    return 0
  fi
  return 1
}

print_hyprland_hint() {
  if hyprland_uses_lua; then
    local rules_lua="${SCRIPT_DIR}/hyprland-rules.lua"
    local lua_path="${rules_lua//\\/\\\\}"
    lua_path="${lua_path//\"/\\\"}"
    printf '\nHyprland Lua config detected. Add to ~/.config/hypr/hyprland.lua:\n'
    printf '  dofile("%s")\n' "$lua_path"
  fi
}

escape_systemd_quoted() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  printf '%s' "$s"
}

escape_systemd_exec_arg() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  s="${s//\$/\$\$}"
  printf '%s' "$s"
}

escape_systemd_unquoted_path() {
  local s="$1"
  s="${s//%/%%}"
  printf '%s' "$s"
}

escape_desktop_exec_arg() {
  local s="$1"
  # Escape Exec-level double-quoted special chars + field code %, then Desktop Entry string backslashes.
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//\$/\\\$}"
  s="${s//\`/\\\`}"
  s="${s//%/%%}"
  s="${s//\\/\\\\}"
  printf '%s' "$s"
}

escape_desktop_string() {
  local s="$1"
  s="${s//\\/\\\\}"
  printf '%s' "$s"
}

escape_sh_single_quoted() {
  local s="$1"
  local sq="'"
  local rep="'\\''"
  printf '%s' "${s//"$sq"/$rep}"
}

EXTRA_PATH="$(collect_extra_path)"

TARGET_SERVICE="${XDG_CONFIG_DIR%/}/systemd/user/hobotnica.service"
TARGET_DESKTOP="${XDG_DATA_DIR%/}/applications/hobotnica.desktop"
TARGET_ICON="${XDG_DATA_DIR%/}/icons/hicolor/scalable/apps/hobotnica.svg"
TARGET_ICON_PNG="${XDG_DATA_DIR%/}/icons/hicolor/128x128/apps/hobotnica.png"
TARGET_CLI_BIN="${INSTALL_HOME%/}/.local/bin/hobotnica"
TARGET_OPEN_BIN="${INSTALL_HOME%/}/.local/bin/hobotnica-open"
TARGET_DESKTOP_BIN="${INSTALL_HOME%/}/.local/bin/hobotnica-desktop"
TARGET_FOCUS_PEER_BIN="${INSTALL_HOME%/}/.local/bin/hobotnica-focus-peer"
reject_t3_path "TARGET_SERVICE" "$TARGET_SERVICE"
reject_t3_path "TARGET_DESKTOP" "$TARGET_DESKTOP"
reject_t3_path "TARGET_ICON" "$TARGET_ICON"
reject_t3_path "TARGET_ICON_PNG" "$TARGET_ICON_PNG"
reject_t3_path "SERVICE_BACKUP" "${TARGET_SERVICE}.bak"
reject_t3_path "DESKTOP_BACKUP" "${TARGET_DESKTOP}.bak"
reject_t3_path "TARGET_CLI_BIN" "$TARGET_CLI_BIN"
reject_t3_path "TARGET_OPEN_BIN" "$TARGET_OPEN_BIN"
reject_t3_path "TARGET_DESKTOP_BIN" "$TARGET_DESKTOP_BIN"
reject_t3_path "TARGET_FOCUS_PEER_BIN" "$TARGET_FOCUS_PEER_BIN"
MIME_APPS="${XDG_CONFIG_DIR%/}/mimeapps.list"
reject_t3_path "MIME_APPS" "$MIME_APPS"
reject_t3_path "MIME_APPS_TEMP" "$(resolve_canonical_path "$MIME_APPS").new"
reject_t3_path "MIME_CACHE" "${XDG_DATA_DIR%/}/applications/mimeinfo.cache"
reject_t3_path "ICON_THEME_CACHE" "${XDG_DATA_DIR%/}/icons/hicolor/icon-theme.cache"

HAS_DESKTOP_BIN=0
if [[ -f "$HOBOTNICA_DESKTOP_BIN" && -x "$HOBOTNICA_DESKTOP_BIN" ]]; then
  HAS_DESKTOP_BIN=1
fi

if ((HAS_DESKTOP_BIN == 1)); then
  DESKTOP_WM_CLASS="hobotnica-desktop"
  OPEN_DESKTOP_BIN="$TARGET_DESKTOP_BIN"
else
  # Chromium derives URL app StartupWMClass from host + path without port.
  DESKTOP_WM_CLASS="chrome-127.0.0.1__-Hobotnica"
  OPEN_DESKTOP_BIN=""
fi

ICON_PATH="${REPO_ROOT}/apps/cockpit/public/favicon.svg"
reject_t3_path "ICON_PATH" "$ICON_PATH"
if [[ ! -f "$ICON_PATH" ]]; then
  printf 'Error: missing Hobotnica icon at %s.\n' "$ICON_PATH" >&2
  exit 1
fi
ICON_PNG_PATH="${REPO_ROOT}/apps/desktop/icons/128x128.png"
if [[ ! -f "$ICON_PNG_PATH" ]]; then
  ICON_PNG_PATH="${HOBOTNICA_WORKDIR}/dist/client/hobotnica-128.png"
fi
if [[ ! -f "$ICON_PNG_PATH" ]]; then
  ICON_PNG_PATH="${REPO_ROOT}/apps/server/dist/client/hobotnica-128.png"
fi
if [[ ! -f "$ICON_PNG_PATH" ]]; then
  printf 'Error: missing Hobotnica PNG icon at %s.\n' "$ICON_PNG_PATH" >&2
  exit 1
fi
reject_t3_path "ICON_PNG_PATH" "$ICON_PNG_PATH"

SERVICE_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica.service")"
DESKTOP_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica.desktop")"
CLI_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica.sh")"
OPEN_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica-open.sh")"

DEFAULT_HOBOTNICA_HOME="${INSTALL_HOME%/}/.local/share/hobotnica"
RESOLVED_HOBOTNICA_HOME="$(resolve_canonical_path "$HOBOTNICA_HOME")"
RESOLVED_DEFAULT_HOME="$(resolve_canonical_path "$DEFAULT_HOBOTNICA_HOME")"
reject_control_chars "RESOLVED_HOBOTNICA_HOME" "$RESOLVED_HOBOTNICA_HOME"

if [[ "$HOBOTNICA_WORKDIR" == *'\' ]]; then
  printf 'Error: HOBOTNICA_WORKDIR must not end with a backslash: %s\n' "$HOBOTNICA_WORKDIR" >&2
  exit 1
fi

SD_NODE_BIN="$(escape_systemd_quoted "$NODE_BIN")"
SD_EXEC_HOBOTNICA_BIN="$(escape_systemd_exec_arg "$HOBOTNICA_BIN")"
SD_WORKDIR="$(escape_systemd_unquoted_path "$HOBOTNICA_WORKDIR")"
RELEASE_HOOKS=""
if ((STAGED == 1)); then
  RELEASE_HOOKS="$(cat <<'EOF'
ExecStartPost=:/bin/sh -c 'if test -f ../handoff.pending; then exec "$1" ./dist/bin.mjs update check-handoff; fi' hobotnica "@NODE_BIN@"
ExecStopPost=:/bin/sh -c 'if test "$SERVICE_RESULT" != success && test -f ../handoff.pending; then exec "$1" ../previousRelease/dist/bin.mjs update recover-handoff; fi' hobotnica "@NODE_BIN@"
TimeoutStartSec=630s
EOF
)"
  # ExecStartPost=:/ExecStopPost=: suppress systemd $VAR expansion, so keep literal $.
  RELEASE_HOOKS="${RELEASE_HOOKS//"@NODE_BIN@"/$SD_NODE_BIN}"
fi
SD_EXTRA_PATH="$(escape_systemd_quoted "$EXTRA_PATH")"
SD_CUSTOM_HOME="$(escape_systemd_quoted "$RESOLVED_HOBOTNICA_HOME")"

# systemd does not expand $VAR or unescape $$ in the ExecStart executable path.
RENDERED_SERVICE="${SERVICE_TEMPLATE//"@NODE_BIN@"/$SD_NODE_BIN}"
RENDERED_SERVICE="${RENDERED_SERVICE//"@HOBOTNICA_BIN@"/$SD_EXEC_HOBOTNICA_BIN}"
RENDERED_SERVICE="${RENDERED_SERVICE//"@HOBOTNICA_RELEASE_HOOKS@"/$RELEASE_HOOKS}"
RENDERED_SERVICE="${RENDERED_SERVICE//"@HOBOTNICA_WORKDIR@"/$SD_WORKDIR}"
RENDERED_SERVICE="${RENDERED_SERVICE//"--port 3873"/"--port ${PORT}"}"
if [[ -n "$EXTRA_PATH" ]]; then
  RENDERED_SERVICE="${RENDERED_SERVICE//"@EXTRA_PATH@"/$SD_EXTRA_PATH}"
else
  RENDERED_SERVICE="${RENDERED_SERVICE//"Environment=\"PATH=@EXTRA_PATH@:"/"Environment=\"PATH="}"
fi
if [[ "$RESOLVED_HOBOTNICA_HOME" != "$RESOLVED_DEFAULT_HOME" ]]; then
  RENDERED_SERVICE="${RENDERED_SERVICE//"Environment=\"HOBOTNICA_HOME=%h/.local/share/hobotnica\""/"Environment=\"HOBOTNICA_HOME=${SD_CUSTOM_HOME}\""}"
fi

DESKTOP_OPEN_BIN="$(escape_desktop_exec_arg "$TARGET_OPEN_BIN")"
DESKTOP_WM_CLASS_ESCAPED="$(escape_desktop_string "$DESKTOP_WM_CLASS")"

RENDERED_DESKTOP="$DESKTOP_TEMPLATE"
RENDERED_DESKTOP="${RENDERED_DESKTOP//"@HOBOTNICA_OPEN_BIN@"/$DESKTOP_OPEN_BIN}"
RENDERED_DESKTOP="${RENDERED_DESKTOP//"@HOBOTNICA_WM_CLASS@"/$DESKTOP_WM_CLASS_ESCAPED}"

SH_NODE_BIN="$(escape_sh_single_quoted "$NODE_BIN")"
SH_HOBOTNICA_BIN="$(escape_sh_single_quoted "$HOBOTNICA_BIN")"
SH_HOBOTNICA_HOME="$(escape_sh_single_quoted "$RESOLVED_HOBOTNICA_HOME")"
SH_DESKTOP_BIN="$(escape_sh_single_quoted "$OPEN_DESKTOP_BIN")"

RENDERED_CLI="$CLI_TEMPLATE"
RENDERED_CLI="${RENDERED_CLI//"@HOBOTNICA_HOME@"/$SH_HOBOTNICA_HOME}"
RENDERED_CLI="${RENDERED_CLI//"@NODE_BIN@"/$SH_NODE_BIN}"
RENDERED_CLI="${RENDERED_CLI//"@HOBOTNICA_BIN@"/$SH_HOBOTNICA_BIN}"

RENDERED_OPEN="$OPEN_TEMPLATE"
RENDERED_OPEN="${RENDERED_OPEN//"@HOBOTNICA_HOME@"/$SH_HOBOTNICA_HOME}"
RENDERED_OPEN="${RENDERED_OPEN//"@NODE_BIN@"/$SH_NODE_BIN}"
RENDERED_OPEN="${RENDERED_OPEN//"@HOBOTNICA_BIN@"/$SH_HOBOTNICA_BIN}"
RENDERED_OPEN="${RENDERED_OPEN//"@HOBOTNICA_DESKTOP_BIN@"/$SH_DESKTOP_BIN}"
RENDERED_OPEN="${RENDERED_OPEN//"HOBOTNICA_PORT:-3873"/"HOBOTNICA_PORT:-${PORT}"}"

if ((DRY_RUN == 1)); then
  printf '=== DRY RUN (no files written) ===\n'
  printf 'Target service:  %s\n' "$TARGET_SERVICE"
  printf 'Target desktop:  %s\n' "$TARGET_DESKTOP"
  printf 'Target icon:     %s\n' "$TARGET_ICON"
  printf 'Target PNG icon: %s (from %s)\n' "$TARGET_ICON_PNG" "$ICON_PNG_PATH"
  printf 'Target CLI:      %s\n' "$TARGET_CLI_BIN"
  printf 'Target launcher: %s\n' "$TARGET_OPEN_BIN"
  if [[ -f "$HOBOTNICA_FOCUS_PEER_BIN" && -x "$HOBOTNICA_FOCUS_PEER_BIN" ]]; then
    printf 'Target focus helper: %s (from %s)\n' "$TARGET_FOCUS_PEER_BIN" "$HOBOTNICA_FOCUS_PEER_BIN"
  fi
  if ((HAS_DESKTOP_BIN == 1)); then
    printf 'Target shell:    %s (from %s)\n' "$TARGET_DESKTOP_BIN" "$HOBOTNICA_DESKTOP_BIN"
  else
    printf 'Target shell:    not built (%s); hobotnica-open will fall back to Chrome --app\n' "$HOBOTNICA_DESKTOP_BIN"
  fi
  print_release_selection
  printf '\n'
  printf -- '--- %s ---\n%s\n\n' "$TARGET_SERVICE" "$RENDERED_SERVICE"
  printf -- '--- %s ---\n%s\n' "$TARGET_DESKTOP" "$RENDERED_DESKTOP"
  warn_missing_systemd_env
  print_hyprland_hint
  exit 0
fi

mkdir -p "$(dirname "$TARGET_SERVICE")" "$(dirname "$TARGET_DESKTOP")" "$(dirname "$TARGET_ICON")" "$(dirname "$TARGET_ICON_PNG")" "$(dirname "$TARGET_OPEN_BIN")"

install_atomic() (
  local target="$1" mode="$2" source="$3" temp
  temp="$(mktemp -- "${target}.tmp.XXXXXX")"
  trap 'rm -f -- "$temp"' EXIT
  cat -- "$source" >"$temp"
  chmod -- "$mode" "$temp"
  mv -fT -- "$temp" "$target"
)

backup_config() (
  local target="$1" backup="${1}.bak" temp
  temp="$(mktemp -- "${backup}.tmp.XXXXXX")"
  trap 'rm -f -- "$temp"' EXIT
  cp --preserve=timestamps -- "$target" "$temp"
  chmod --reference="$target" -- "$temp"
  if ! mv -nT -- "$temp" "$backup"; then
    [[ -e "$backup" || -L "$backup" ]] || return 1
  fi
  if [[ -e "$temp" ]]; then
    backup+=".$(date +%Y%m%d-%H%M%S).${temp##*.}"
    mv -nT -- "$temp" "$backup"
    if [[ -e "$temp" ]]; then
      printf 'Error: backup already exists at %s.\n' "$backup" >&2
      return 1
    fi
  fi
  printf 'Note: overwriting modified %s (backup saved to %s)\n' "$target" "$backup"
)

install_config() {
  local target="$1"
  local rendered="$2"
  if [[ -f "$target" ]]; then
    if cmp -s "$target" <(printf '%s\n' "$rendered"); then
      if [[ "$(stat -c '%a' -- "$target")" == 644 ]]; then return; fi
    else
      backup_config "$target"
    fi
  fi
  install_atomic "$target" 0644 <(printf '%s\n' "$rendered")
}

install_config "$TARGET_SERVICE" "$RENDERED_SERVICE"
install_config "$TARGET_DESKTOP" "$RENDERED_DESKTOP"
install_atomic "$TARGET_ICON" 0644 "$ICON_PATH"
install_atomic "$TARGET_ICON_PNG" 0644 "$ICON_PNG_PATH"
install_atomic "$TARGET_CLI_BIN" 0755 <(printf '%s\n' "$RENDERED_CLI")
install_atomic "$TARGET_OPEN_BIN" 0755 <(printf '%s\n' "$RENDERED_OPEN")

if ((HAS_DESKTOP_BIN == 1)); then
  LDCONFIG_BIN="$(PATH="$PATH:/sbin:/usr/sbin" command -v ldconfig 2>/dev/null || true)"
  if [[ -z "$LDCONFIG_BIN" ]] ||
     ! "$LDCONFIG_BIN" -p 2>/dev/null | awk '/lib(ayatana-)?appindicator3\.so\.1[[:space:]]/ { found = 1 } END { exit !found }'; then
    printf 'Warning: AppIndicator runtime library not found. Install libayatana-appindicator or libappindicator-gtk3 on Arch, or libayatana-appindicator3-1 on Debian, to enable the Hobotnica tray.\n' >&2
  fi
  if [[ "$(resolve_canonical_path "$HOBOTNICA_DESKTOP_BIN")" != "$(resolve_canonical_path "$TARGET_DESKTOP_BIN")" ]]; then
    install_atomic "$TARGET_DESKTOP_BIN" 0755 "$HOBOTNICA_DESKTOP_BIN"
  fi
fi

if [[ -f "$HOBOTNICA_FOCUS_PEER_BIN" && -x "$HOBOTNICA_FOCUS_PEER_BIN" ]] &&
   [[ "$(resolve_canonical_path "$HOBOTNICA_FOCUS_PEER_BIN")" != "$(resolve_canonical_path "$TARGET_FOCUS_PEER_BIN")" ]]; then
  install_atomic "$TARGET_FOCUS_PEER_BIN" 0755 "$HOBOTNICA_FOCUS_PEER_BIN"
fi

if command -v gtk-update-icon-cache >/dev/null 2>&1 &&
   [[ -f "${XDG_DATA_DIR%/}/icons/hicolor/icon-theme.cache" ]]; then
  gtk-update-icon-cache -q -t -f "${XDG_DATA_DIR%/}/icons/hicolor" ||
    printf 'Warning: could not refresh the Hobotnica icon cache.\n' >&2
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$(dirname "$TARGET_DESKTOP")" ||
    printf 'Warning: could not update the desktop application database.\n' >&2
fi
if command -v xdg-mime >/dev/null 2>&1; then
  XDG_CURRENT_DESKTOP=X-Generic DE=generic xdg-mime default hobotnica.desktop x-scheme-handler/hobotnica ||
    printf 'Warning: could not register the hobotnica:// URI handler.\n' >&2
fi

printf 'Installed:\n'
printf '  %s\n' "$TARGET_SERVICE"
printf '  %s\n' "$TARGET_DESKTOP"
printf '  %s\n' "$TARGET_ICON"
printf '  %s\n' "$TARGET_ICON_PNG"
printf '  %s\n' "$TARGET_CLI_BIN"
printf '  %s\n' "$TARGET_OPEN_BIN"
if [[ -x "$TARGET_FOCUS_PEER_BIN" ]]; then
  printf '  %s\n' "$TARGET_FOCUS_PEER_BIN"
fi
if ((HAS_DESKTOP_BIN == 1)); then
  printf '  %s\n\n' "$TARGET_DESKTOP_BIN"
else
  printf '\nNote: desktop shell not built (%s); hobotnica-open will fall back to Chrome --app (build with: vp run desktop:build).\n\n' "$HOBOTNICA_DESKTOP_BIN"
fi
print_release_selection
printf '\n'

if ((NO_ENABLE == 1)); then
  printf 'Skipping service reload and restart (--no-enable). When ready, run:\n'
  printf '  systemctl --user daemon-reload && systemctl --user enable --now hobotnica.service\n'
  printf '  systemctl --user restart hobotnica.service  # if it was already running\n'
elif command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet hobotnica.service; then
  if ! fragment_path="$(systemctl --user show -p FragmentPath --value hobotnica.service 2>/dev/null)" || [[ -z "$fragment_path" ]]; then
    printf 'Warning: could not determine the active hobotnica.service unit path. Skipping reload and restart.\n' >&2
  elif [[ "$(resolve_canonical_path "$fragment_path")" != "$(resolve_canonical_path "$TARGET_SERVICE")" ]]; then
    printf 'Warning: active hobotnica.service is loaded from a different path (%s). Skipping reload and restart of %s.\n' \
      "$fragment_path" "$TARGET_SERVICE" >&2
  elif [[ -n "${HOBOTNICA_THREAD_ID:-}" ]]; then
    printf 'Skipping service reload and restart from a Hobotnica thread. Run this from a terminal when ready:\n'
    printf '  systemctl --user daemon-reload && systemctl --user restart hobotnica.service\n'
  else
    systemctl --user daemon-reload
    systemctl --user restart hobotnica.service
    printf 'Restarted the active hobotnica.service.\n'
  fi
else
  printf 'To enable and start the user service, run:\n'
  printf '  systemctl --user daemon-reload && systemctl --user enable --now hobotnica.service\n'
fi
printf '  systemctl --user status hobotnica.service\n'
warn_missing_systemd_env
print_hyprland_hint
