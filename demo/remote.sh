# Runs on the remote host, fed to bash over SSH by demo/setup.sh: bash -s -- <check|init|reset> <dir under $HOME>
set -euo pipefail
cmd=$1
dir=$HOME/$2
name=$(basename "$2")
wt=$HOME/$2-wt
case $cmd in
check)
  if [ -e "$dir" ] || [ -e "$wt" ]; then
    echo "$dir or $wt already exists; run demo/setup.sh --reset first" >&2
    exit 1
  fi
  mkdir -p "$dir"
  ;;
init)
  cd "$dir"
  mv gitignore .gitignore
  chmod +x scripts/check.sh services/worker/job.sh .claude/hooks/log.sh .claude/skills/demo-skill/scripts/hello.sh
  git init -q -b main
  git add -A
  # Global gitignores often exclude .claude/ and .mcp.json; the worktree needs them.
  git add -f .claude .mcp.json
  git -c user.name=demo -c user.email=demo@example.invalid commit -q -m "remote-coding-tool-cli demo project"
  git worktree add -q -b demo-wt "$wt"
  # For the status row and the files pane: one modified file and one untracked file.
  sed -i 's/hello, /hi, /' src/app.js
  mkdir -p notes
  printf '# todo\n- try every row of DEMO.md\n' > notes/todo.md
  if command -v tmux > /dev/null && ! tmux has-session -t "$name" 2> /dev/null; then
    tmux new-session -d -s "$name" -n shell -c "$dir"
    tmux new-window -t "$name" -n api -c "$dir"
  fi
  git status --short
  echo "ready: $dir, worktree $wt"
  ;;
reset)
  if [ -d "$wt" ] && [ -d "$dir/.git" ]; then git -C "$dir" worktree remove --force "$wt" || true; fi
  rm -rf "$dir" "$wt"
  tmux kill-session -t "$name" 2> /dev/null || true
  echo "removed $dir and $wt"
  ;;
*)
  echo "unknown command: $cmd" >&2
  exit 2
  ;;
esac
