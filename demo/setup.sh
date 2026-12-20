#!/usr/bin/env bash
# Puts the demo project on an SSH host, for the checklists in demo/project/DEMO.md (remote-coding-agent, remote-coding-agent --provider codex,
# remote-coding-agent --provider agy). Where codex and agy are installed on the host, it also installs the demo's Codex and Antigravity plugins.
#   demo/setup.sh [ssh-host] [dir]           dir is under the remote home; default projects/remote-coding-agent-demo
#   demo/setup.sh --reset [ssh-host] [dir]   removes the project, its -wt worktree, its tmux session and the demo plugins
# ssh-host defaults to $REMOTE_CODING_HOST, then $CLAUDE_REMOTE_HOST. Outside dir and dir-wt, only the demo plugins'
# entries are added on the host (codex: marketplace remote-coding-demo; agy: plugin demo-agy-global) and --reset removes them.
set -euo pipefail
reset=0
if [ "${1:-}" = --reset ]; then
  reset=1
  shift
fi
host=${1:-${REMOTE_CODING_HOST:-${CLAUDE_REMOTE_HOST:-}}}
dir=${2:-projects/remote-coding-agent-demo}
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
echo "Start it: remote-coding-agent $host ~/$dir"
echo "      or: remote-coding-agent --provider codex $host ~/$dir"
echo "      or: remote-coding-agent --provider agy $host ~/$dir"
