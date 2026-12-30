#!/usr/bin/env bash
# Replay one intake eval cached-only with append on, then append off.
# A miss in the first mode still runs the second, so CI reports both.
set -uo pipefail

if [ "$#" -lt 1 ]; then
  echo "replay-append-modes: need an eval script" >&2
  exit 2
fi

script=$1
shift
fails=0
if ! node "$script" --cached-only --append-on "$@"; then
  fails=1
fi
if ! node "$script" --cached-only --append-off "$@"; then
  fails=1
fi
exit "$fails"
