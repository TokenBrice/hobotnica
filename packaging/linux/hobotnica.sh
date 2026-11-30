#!/usr/bin/env bash
set -euo pipefail

_default_hobotnica_home='@HOBOTNICA_HOME@'
_default_node_bin='@NODE_BIN@'
_default_hobotnica_bin='@HOBOTNICA_BIN@'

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

reject_stock_t3_path() {
  local label="$1"
  local candidate="$2"
  local raw_stock="${HOME%/}/.t3"
  local canonical_stock
  canonical_stock="$(resolve_canonical_path "$raw_stock")"
  local canonical_candidate
  canonical_candidate="$(resolve_canonical_path "$candidate")"

  if [[ "$candidate" == "$raw_stock" || "$candidate" == "$raw_stock/"* \
     || "$canonical_candidate" == "$canonical_stock" || "$canonical_candidate" == "$canonical_stock/"* ]]; then
    printf 'Error: refusing %s=%s (resolves to %s); Hobotnica must not share %s.\n' \
      "$label" "$candidate" "$canonical_candidate" "$raw_stock" >&2
    exit 1
  fi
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

if [[ -z "${HOBOTNICA_FOCUS_PEER_BIN:-}" && -x "${HOME}/.local/bin/hobotnica-focus-peer" ]]; then
  export HOBOTNICA_FOCUS_PEER_BIN="${HOME}/.local/bin/hobotnica-focus-peer"
fi
export HOBOTNICA_HOME
exec "$RESOLVED_NODE_BIN" "$RESOLVED_CLI_BIN" "$@"
