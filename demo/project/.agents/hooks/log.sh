#!/usr/bin/env bash
# Logs a Codex or Antigravity hook event on the remote host into <project>/.demo/hooks.log.
root=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$root/.demo"
cat > /dev/null
printf '%s %s on %s in %s\n' "$(date +%T)" "$1" "$(hostname)" "$(pwd)" >> "$root/.demo/hooks.log"
