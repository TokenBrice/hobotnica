#!/usr/bin/env bash
set -euo pipefail

_default_hobotnica_home='@HOBOTNICA_HOME@'
_default_node_bin='@NODE_BIN@'
_default_hobotnica_bin='@HOBOTNICA_BIN@'

ACCOUNT_UID="$(id -u)"
ACCOUNT_HOME="$(getent passwd "$ACCOUNT_UID" 2>/dev/null | cut -d: -f6)" || ACCOUNT_HOME=""
if [[ "$ACCOUNT_HOME" != /* ]]; then
  ACCOUNT_HOME="$(awk -F: -v uid="$ACCOUNT_UID" '$3 == uid { print $6; exit }' /etc/passwd 2>/dev/null)" || ACCOUNT_HOME=""
fi
if [[ "$ACCOUNT_HOME" != /* || "$ACCOUNT_HOME" == *$'\n'* ]]; then
  printf 'Error: cannot resolve the OS account home for UID %s.\n' "$ACCOUNT_UID" >&2
  exit 1
fi
_effective_home="${HOME:-$ACCOUNT_HOME}"

_unexpanded_home='@''HOBOTNICA_HOME''@'
if [[ -z "${HOBOTNICA_HOME:-}" ]]; then
  if [[ -n "$_default_hobotnica_home" && "$_default_hobotnica_home" != "$_unexpanded_home" ]]; then
    HOBOTNICA_HOME="$_default_hobotnica_home"
  else
    HOBOTNICA_HOME="${_effective_home%/}/.local/share/hobotnica"
  fi
fi
HOBOTNICA_NODE_BIN="${HOBOTNICA_NODE_BIN:-$_default_node_bin}"
HOBOTNICA_BIN="${HOBOTNICA_BIN:-$_default_hobotnica_bin}"

if [[ "$HOBOTNICA_HOME" == "~" ]]; then
  HOBOTNICA_HOME="$_effective_home"
elif [[ "$HOBOTNICA_HOME" == "~/"* ]]; then
  HOBOTNICA_HOME="${_effective_home%/}/${HOBOTNICA_HOME:2}"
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
  local label="$1" candidate="$2" canonical_candidate
  canonical_candidate="$(resolve_canonical_path "$candidate")"
  local home raw_stock canonical_stock
  for home in "${HOME:-}" "$ACCOUNT_HOME"; do
    [[ -n "$home" ]] || continue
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

  if [[ -n "$node_bin" && "$node_bin" != "$node_placeholder" ]]; then
    reject_stock_t3_path "HOBOTNICA_NODE_BIN" "$node_bin"
  fi
  if [[ -n "$cli_bin" && "$cli_bin" != "$bin_placeholder" ]]; then
    reject_stock_t3_path "HOBOTNICA_BIN" "$cli_bin"
  fi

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

reject_stock_t3_path "HOBOTNICA_HOME" "$HOBOTNICA_HOME"
resolve_node_and_cli_bins

if [[ -z "$RESOLVED_NODE_BIN" || ! -x "$RESOLVED_NODE_BIN" ]]; then
  printf 'Error: Node.js executable not found. Reinstall via install-user-service.sh or set HOBOTNICA_NODE_BIN.\n' >&2
  exit 1
fi

if [[ -z "$RESOLVED_CLI_BIN" || ! -f "$RESOLVED_CLI_BIN" ]]; then
  printf 'Error: Hobotnica CLI bundle not found. Build apps/server/dist/bin.mjs or rerun install-user-service.sh.\n' >&2
  exit 1
fi

reject_stock_t3_path "HOBOTNICA_NODE_BIN" "$RESOLVED_NODE_BIN"
reject_stock_t3_path "HOBOTNICA_BIN" "$RESOLVED_CLI_BIN"

if [[ -z "${HOBOTNICA_FOCUS_PEER_BIN:-}" && -x "${_effective_home%/}/.local/bin/hobotnica-focus-peer" ]]; then
  export HOBOTNICA_FOCUS_PEER_BIN="${_effective_home%/}/.local/bin/hobotnica-focus-peer"
fi
if [[ -n "${HOBOTNICA_FOCUS_PEER_BIN:-}" ]]; then
  reject_stock_t3_path "HOBOTNICA_FOCUS_PEER_BIN" "$HOBOTNICA_FOCUS_PEER_BIN"
fi
export HOBOTNICA_HOME
exec "$RESOLVED_NODE_BIN" "$RESOLVED_CLI_BIN" "$@"
