#!/usr/bin/env bash
# Logs a hook event on the remote host: proves hooks run there, with CLAUDE_PROJECT_DIR set to the remote path.
mkdir -p "$CLAUDE_PROJECT_DIR/.demo"
input=$(cat)
event=$(printf '%s' "$input" | jq -r '.hook_event_name // "?"' 2>/dev/null)
tool=$(printf '%s' "$input" | jq -r '.tool_name // ""' 2>/dev/null)
printf '%s %s %s %s on %s\n' "$(date +%T)" "$1" "$event" "$tool" "$(hostname)" >> "$CLAUDE_PROJECT_DIR/.demo/hooks.log"
if [ "$1" = session-start ]; then
  echo "Hook codeword: HAZEL (SessionStart hook ran on $(hostname))."
fi
