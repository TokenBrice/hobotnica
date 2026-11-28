#!/usr/bin/env bash
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true

DRY_RUN=0
PORT="3873"
NO_ENABLE=0

usage() {
  cat <<'EOF'
Usage: install-user-service.sh [OPTIONS]

Render and install the Hobotnica systemd --user service, XDG desktop entry,
and launcher (native Tauri v2 desktop shell hobotnica-desktop with isolated
Chrome --app fallback) without touching ~/.t3.

Options:
  --dry-run       Print rendered unit, desktop entry, and target paths without writing files
  --port <port>   Server loopback port (default: 3873)
  --no-enable     Install files only; do not print auto-enable cutover as active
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

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
HOBOTNICA_BIN="${HOBOTNICA_BIN:-${REPO_ROOT}/apps/server/dist/bin.mjs}"
HOBOTNICA_DESKTOP_BIN="${HOBOTNICA_DESKTOP_BIN:-${REPO_ROOT}/apps/desktop/target/release/hobotnica-desktop}"
HOBOTNICA_HOME="${HOBOTNICA_HOME:-${HOME}/.local/share/hobotnica}"

reject_control_chars "HOME" "$HOME"
reject_control_chars "HOBOTNICA_HOME" "$HOBOTNICA_HOME"
reject_control_chars "HOBOTNICA_BIN" "$HOBOTNICA_BIN"
reject_control_chars "HOBOTNICA_DESKTOP_BIN" "$HOBOTNICA_DESKTOP_BIN"
reject_control_chars "REPO_ROOT" "$REPO_ROOT"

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

is_forbidden_stock_path() {
  local candidate="$1"
  local raw_stock="${HOME%/}/.t3"
  local canonical_stock
  canonical_stock="$(resolve_canonical_path "$raw_stock")"
  local canonical_candidate
  canonical_candidate="$(resolve_canonical_path "$candidate")"

  if [[ "$candidate" == "$raw_stock" || "$candidate" == "$raw_stock/"* \
     || "$canonical_candidate" == "$canonical_stock" || "$canonical_candidate" == "$canonical_stock/"* \
     || "$candidate" == *"/.t3" || "$candidate" == *"/.t3/"* \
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
    printf 'Error: refusing %s=%s because it resolves inside a forbidden ~/.t3 path.\n' \
      "$name" "$value" >&2
    exit 1
  fi
}

if is_forbidden_stock_path "$HOBOTNICA_HOME"; then
  printf 'Error: refusing HOBOTNICA_HOME=%s because it resolves inside stock %s/.t3.\n' \
    "$HOBOTNICA_HOME" "${HOME%/}" >&2
  exit 1
fi

if is_forbidden_stock_path "$HOBOTNICA_DESKTOP_BIN"; then
  printf 'Error: refusing HOBOTNICA_DESKTOP_BIN=%s because it resolves inside a forbidden path.\n' \
    "$HOBOTNICA_DESKTOP_BIN" >&2
  exit 1
fi

if [[ ! -f "$HOBOTNICA_BIN" ]]; then
  printf 'Error: missing built server bundle at %s\n' "$HOBOTNICA_BIN" >&2
  printf 'Build it first with:\n  vp run --filter hobotnica build\n' >&2
  exit 1
fi

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  printf 'Error: node binary not found in PATH.\n' >&2
  exit 1
fi
reject_control_chars "NODE_BIN" "$NODE_BIN"

if is_forbidden_stock_path "$NODE_BIN"; then
  printf 'Error: resolved node binary lies inside a forbidden path: %s\n' "$NODE_BIN" >&2
  exit 1
fi

validate_node_version() {
  local node_bin="$1"
  local raw_ver
  raw_ver="$("$node_bin" -v 2>/dev/null || true)"
  if [[ "$raw_ver" =~ ^v?([0-9]+)\.([0-9]+)(\.[0-9]+)? ]]; then
    local major="${BASH_REMATCH[1]}"
    local minor="${BASH_REMATCH[2]}"
    if (( (10#$major == 22 && 10#$minor >= 16) \
       || (10#$major == 23 && 10#$minor >= 11) \
       || (10#$major == 24 && 10#$minor >= 10) \
       || (10#$major >= 25) )); then
      return 0
    fi
    printf 'Error: unsupported Node.js version %s at %s (requires ^22.16 || ^23.11 || >=24.10).\n' \
      "$raw_ver" "$node_bin" >&2
    return 1
  fi
  if ((DRY_RUN == 1)); then
    return 0
  fi
  printf 'Error: could not determine Node.js version from %s.\n' "$node_bin" >&2
  return 1
}

validate_node_version "$NODE_BIN"

find_xdg_glm_acp_binary() {
  local data_home="${XDG_DATA_HOME:-${HOME}/.local/share}"
  local glm_root="${data_home%/}/glm-acp-agent"
  local newest=""
  local candidate
  if [[ -d "$glm_root" ]]; then
    for candidate in "$glm_root"/*/glm-acp-agent; do
      if [[ -f "$candidate" && -x "$candidate" ]]; then
        if is_forbidden_stock_path "$candidate"; then
          continue
        fi
        if [[ -z "$newest" || "$candidate" -nt "$newest" ]]; then
          newest="$candidate"
        elif [[ ! "$newest" -nt "$candidate" ]]; then
          local cand_dir newest_dir
          cand_dir="$(dirname "$candidate")"
          newest_dir="$(dirname "$newest")"
          if [[ "$cand_dir" -nt "$newest_dir" ]]; then
            newest="$candidate"
          elif [[ ! "$newest_dir" -nt "$cand_dir" && "$candidate" > "$newest" ]]; then
            newest="$candidate"
          fi
        fi
      fi
    done
  fi
  if [[ -n "$newest" ]]; then
    printf '%s\n' "$newest"
    return 0
  fi
  return 1
}

print_glm_diagnostic() {
  local glm_bin
  glm_bin="$(find_xdg_glm_acp_binary || true)"
  if [[ -n "$glm_bin" ]]; then
    printf 'Detected local GLM ACP binary (newest mtime, resolved dynamically at runtime): %s\n' "$glm_bin"
  fi
}

collect_extra_path() {
  local -a dirs=()
  local -A seen=()
  local dir cmd resolved_cmd
  local xdg_data_home="${XDG_DATA_HOME:-${HOME}/.local/share}"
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
  for cmd in codex claude agy glm-acp-agent hyprctl; do
    resolved_cmd="$(command -v "$cmd" 2>/dev/null || true)"
    if [[ -n "$resolved_cmd" ]]; then
      add_dir "$(dirname "$resolved_cmd")"
    fi
  done

  for dir in \
    "${HOME}/.local/bin" \
    "${HOME}/.local/share/mise/shims" \
    "${HOME}/.bun/bin" \
    "${HOME}/.cargo/bin" \
    "${HOME}/.npm-global/bin"; do
    add_dir "$dir"
  done

  local IFS=":"
  printf '%s' "${dirs[*]}"
}

warn_missing_zai_env() {
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  local sd_env
  if ! sd_env="$(systemctl --user show-environment 2>/dev/null)"; then
    return 0
  fi
  if ! printf '%s\n' "$sd_env" | grep -Eq '^(Z_AI_API_KEY|ZAI_API_KEY)=.+'; then
    printf 'Warning: neither Z_AI_API_KEY nor ZAI_API_KEY is set in `systemctl --user show-environment`; GLM ACP sessions may fail to authenticate until imported.\n' >&2
  fi
}

hyprland_uses_lua() {
  local cfg_home="${XDG_CONFIG_HOME:-${HOME}/.config}"
  if [[ -f "${cfg_home%/}/hypr/hyprland.lua" || -f "${HOME%/}/.config/hypr/hyprland.lua" ]]; then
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

XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}"
XDG_DATA_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}"
reject_control_chars "XDG_CONFIG_HOME" "$XDG_CONFIG_DIR"
reject_control_chars "XDG_DATA_HOME" "$XDG_DATA_DIR"
reject_t3_path "XDG_CONFIG_HOME" "$XDG_CONFIG_DIR"
reject_t3_path "XDG_DATA_HOME" "$XDG_DATA_DIR"

TARGET_SERVICE="${XDG_CONFIG_DIR%/}/systemd/user/hobotnica.service"
TARGET_DESKTOP="${XDG_DATA_DIR%/}/applications/hobotnica.desktop"
TARGET_OPEN_BIN="${HOME}/.local/bin/hobotnica-open"
TARGET_DESKTOP_BIN="${HOME}/.local/bin/hobotnica-desktop"
reject_t3_path "TARGET_SERVICE" "$TARGET_SERVICE"
reject_t3_path "TARGET_DESKTOP" "$TARGET_DESKTOP"
reject_t3_path "TARGET_OPEN_BIN" "$TARGET_OPEN_BIN"
reject_t3_path "TARGET_DESKTOP_BIN" "$TARGET_DESKTOP_BIN"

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
if [[ ! -f "$ICON_PATH" ]]; then
  ICON_PATH="utilities-terminal"
fi

SERVICE_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica.service")"
DESKTOP_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica.desktop")"
OPEN_TEMPLATE="$(<"${SCRIPT_DIR}/hobotnica-open.sh")"

DEFAULT_HOBOTNICA_HOME="${HOME%/}/.local/share/hobotnica"
RESOLVED_HOBOTNICA_HOME="$(resolve_canonical_path "$HOBOTNICA_HOME")"
RESOLVED_DEFAULT_HOME="$(resolve_canonical_path "$DEFAULT_HOBOTNICA_HOME")"
reject_control_chars "RESOLVED_HOBOTNICA_HOME" "$RESOLVED_HOBOTNICA_HOME"

SD_NODE_BIN="$(escape_systemd_quoted "$NODE_BIN")"
SD_HOBOTNICA_BIN="$(escape_systemd_quoted "$HOBOTNICA_BIN")"
SD_WORKDIR="$(escape_systemd_unquoted_path "$REPO_ROOT")"
SD_EXTRA_PATH="$(escape_systemd_quoted "$EXTRA_PATH")"
SD_CUSTOM_HOME="$(escape_systemd_quoted "$RESOLVED_HOBOTNICA_HOME")"

RENDERED_SERVICE="$SERVICE_TEMPLATE"
RENDERED_SERVICE="${RENDERED_SERVICE//"@NODE_BIN@"/$SD_NODE_BIN}"
RENDERED_SERVICE="${RENDERED_SERVICE//"@HOBOTNICA_BIN@"/$SD_HOBOTNICA_BIN}"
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
DESKTOP_ICON="$(escape_desktop_string "$ICON_PATH")"
DESKTOP_WM_CLASS_ESCAPED="$(escape_desktop_string "$DESKTOP_WM_CLASS")"

RENDERED_DESKTOP="$DESKTOP_TEMPLATE"
RENDERED_DESKTOP="${RENDERED_DESKTOP//"@HOBOTNICA_OPEN_BIN@"/$DESKTOP_OPEN_BIN}"
RENDERED_DESKTOP="${RENDERED_DESKTOP//"@HOBOTNICA_ICON@"/$DESKTOP_ICON}"
RENDERED_DESKTOP="${RENDERED_DESKTOP//"@HOBOTNICA_WM_CLASS@"/$DESKTOP_WM_CLASS_ESCAPED}"

SH_NODE_BIN="$(escape_sh_single_quoted "$NODE_BIN")"
SH_HOBOTNICA_BIN="$(escape_sh_single_quoted "$HOBOTNICA_BIN")"
SH_HOBOTNICA_HOME="$(escape_sh_single_quoted "$RESOLVED_HOBOTNICA_HOME")"
SH_DESKTOP_BIN="$(escape_sh_single_quoted "$OPEN_DESKTOP_BIN")"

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
  printf 'Target launcher: %s\n' "$TARGET_OPEN_BIN"
  if ((HAS_DESKTOP_BIN == 1)); then
    printf 'Target shell:    %s (from %s)\n\n' "$TARGET_DESKTOP_BIN" "$HOBOTNICA_DESKTOP_BIN"
  else
    printf 'Target shell:    not built (%s); hobotnica-open will fall back to Chrome --app\n\n' "$HOBOTNICA_DESKTOP_BIN"
  fi
  printf -- '--- %s ---\n%s\n\n' "$TARGET_SERVICE" "$RENDERED_SERVICE"
  printf -- '--- %s ---\n%s\n' "$TARGET_DESKTOP" "$RENDERED_DESKTOP"
  print_glm_diagnostic
  warn_missing_zai_env
  print_hyprland_hint
  exit 0
fi

mkdir -p "$(dirname "$TARGET_SERVICE")" "$(dirname "$TARGET_DESKTOP")" "$(dirname "$TARGET_OPEN_BIN")"

if [[ -f "$TARGET_SERVICE" ]]; then
  EXISTING_SERVICE="$(<"$TARGET_SERVICE")"
  if [[ "$EXISTING_SERVICE" != "$RENDERED_SERVICE" ]]; then
    cp -p "$TARGET_SERVICE" "${TARGET_SERVICE}.bak"
    printf 'Note: overwriting modified %s (backup saved to %s.bak)\n' "$TARGET_SERVICE" "$TARGET_SERVICE"
  fi
fi

printf '%s\n' "$RENDERED_SERVICE" >"$TARGET_SERVICE"
chmod 0644 "$TARGET_SERVICE"

printf '%s\n' "$RENDERED_DESKTOP" >"$TARGET_DESKTOP"
chmod 0644 "$TARGET_DESKTOP"

printf '%s\n' "$RENDERED_OPEN" >"$TARGET_OPEN_BIN"
chmod 0755 "$TARGET_OPEN_BIN"

if ((HAS_DESKTOP_BIN == 1)); then
  if [[ "$(resolve_canonical_path "$HOBOTNICA_DESKTOP_BIN")" != "$(resolve_canonical_path "$TARGET_DESKTOP_BIN")" ]]; then
    TMP_DESKTOP_BIN="${TARGET_DESKTOP_BIN}.tmp.$$"
    cp "$HOBOTNICA_DESKTOP_BIN" "$TMP_DESKTOP_BIN"
    chmod 0755 "$TMP_DESKTOP_BIN"
    mv -f "$TMP_DESKTOP_BIN" "$TARGET_DESKTOP_BIN"
  fi
fi

printf 'Installed:\n'
printf '  %s\n' "$TARGET_SERVICE"
printf '  %s\n' "$TARGET_DESKTOP"
printf '  %s\n' "$TARGET_OPEN_BIN"
if ((HAS_DESKTOP_BIN == 1)); then
  printf '  %s\n\n' "$TARGET_DESKTOP_BIN"
else
  printf '\nNote: desktop shell not built (%s); hobotnica-open will fall back to Chrome --app (build with: vp run desktop:build).\n\n' "$HOBOTNICA_DESKTOP_BIN"
fi

if ((NO_ENABLE == 1)); then
  printf 'Skipping service enablement (--no-enable). When ready, run:\n'
else
  printf 'Next steps to enable and start the user service:\n'
fi
printf '  systemctl --user daemon-reload && systemctl --user enable --now hobotnica.service\n'
printf '  systemctl --user status hobotnica.service\n'
print_glm_diagnostic
warn_missing_zai_env
print_hyprland_hint
