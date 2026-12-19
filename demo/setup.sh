#!/usr/bin/env bash
# Puts the claude-remote demo project on an SSH host, for the checklist in demo/project/DEMO.md.
#   demo/setup.sh [ssh-host] [dir]           dir is under the remote home; default projects/remote-coding-tool-cli-demo
#   demo/setup.sh --reset [ssh-host] [dir]   removes the project, its -wt worktree and its tmux session
# ssh-host defaults to $REMOTE_CODING_HOST, then $CLAUDE_REMOTE_HOST. Nothing outside dir and dir-wt is touched on the host.
set -euo pipefail
reset=0
if [ "${1:-}" = --reset ]; then
  reset=1
  shift
fi
host=${1:-${REMOTE_CODING_HOST:-${CLAUDE_REMOTE_HOST:-}}}
dir=${2:-projects/remote-coding-tool-cli-demo}
if [ -z "$host" ]; then
  echo "usage: demo/setup.sh [--reset] [ssh-host] [dir]" >&2
  exit 2
fi
case $dir in
/* | *..* | *[!A-Za-z0-9._/-]*)
  echo "dir must be a relative path under the remote home: $dir" >&2
  exit 2
  ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
remote() { ssh "$host" bash -s -- "$1" "$dir" < "$here/remote.sh"; }

if [ "$reset" = 1 ]; then
  remote reset
  exit
fi
remote check
tar -C "$here/project" -czf - . | ssh "$host" "cd ~/$dir && tar -xzf -"
remote init
echo "Start it: claude-remote $host ~/$dir"
