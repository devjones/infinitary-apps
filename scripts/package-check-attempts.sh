#!/bin/bash
# Run the deadline inside the container: timing out docker exec on the runner
# would leave the package manager running while the retry tries to take its lock.
set -euo pipefail

limit="$1"
shift
if timeout --kill-after=5s "$limit" "$@"; then
  exit 0
else
  status=$?
fi
printf 'package check: %s exited with status %s; retrying once (limit %s)\n' "$1" "$status" "$limit" >&2
exec timeout --kill-after=5s "$limit" "$@"
