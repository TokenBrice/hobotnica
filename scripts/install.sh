#!/bin/sh
# Hobotnica local installer stub (clean break from upstream releases).
#
# Environment:
#   HOBOTNICA_HOME  Hobotnica data directory (default: ~/.local/share/hobotnica)
set -eu

fail() {
  printf 'hobotnica install: %s\n' "$1" >&2
  exit 1
}

hobotnica_home="${HOBOTNICA_HOME:-$HOME/.local/share/hobotnica}"
case "$hobotnica_home" in
  /*) ;;
  *) hobotnica_home="$(pwd -P)/$hobotnica_home" ;;
esac
while [ "${hobotnica_home%/}" != "$hobotnica_home" ] && [ "$hobotnica_home" != / ]; do
  hobotnica_home="${hobotnica_home%/}"
done

stock_t3_home="${HOME%/}/.t3"
case "$hobotnica_home" in
  "$stock_t3_home" | "$stock_t3_home"/*)
    fail "refusing to use stock T3 Code home ($stock_t3_home); use ~/.local/share/hobotnica or another directory."
    ;;
esac

fail "remote binary downloads are disabled in Hobotnica; build and run locally from source (default home: ${hobotnica_home})."
