# Runs on the remote host, fed to bash over SSH by demo/setup.sh: bash -s -- <check|init|reset> <dir under $HOME>
set -euo pipefail
cmd=$1
dir=$HOME/$2
name=$(basename "$2")
wt=$HOME/$2-wt
# The demo's plugins, installed on this host for remote-coding-agent --provider codex and remote-coding-agent --provider agy to bring along.
marketplace=remote-coding-demo
codex_plugin=demo-codex-plugin@$marketplace
agy_plugin=demo-agy-global
plugin_log=$HOME/.cache/remote-coding-agent-demo
# codex and agy are often on the PATH of a login shell only.
login() { bash -lc "$1" _ "${@:2}"; }
has() { login 'command -v "$1"' "$1" > /dev/null 2>&1; }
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
  chmod +x scripts/check.sh services/worker/job.sh .claude/hooks/log.sh .claude/skills/demo-skill/scripts/hello.sh \
    .agents/hooks/log.sh .agents/skills/demo-agents-skill/scripts/where.sh
  git init -q -b main
  git add -A
  # Global gitignores often exclude .claude/, .mcp.json, .agents/ and .codex/; the worktree needs them.
  git add -f .claude .mcp.json .agents .codex
  git -c user.name=demo -c user.email=demo@example.invalid commit -q -m "remote-coding-agent demo project"
  git worktree add -q -b demo-wt "$wt"
  # For the status row and the files pane: one modified file and one untracked file.
  sed -i 's/hello, /hi, /' src/app.js
  mkdir -p notes
  printf '# todo\n- try every row of DEMO.md\n' > notes/todo.md
  if command -v tmux > /dev/null && ! tmux has-session -t "$name" 2> /dev/null; then
    tmux new-session -d -s "$name" -n shell -c "$dir"
    tmux new-window -t "$name" -n api -c "$dir"
  fi
  if has codex; then
    if login 'codex plugin marketplace add "$1" && codex plugin add "$2"' "$dir" "$codex_plugin" > /dev/null; then
      echo "codex: installed $codex_plugin"
    else
      echo "codex: could not install $codex_plugin" >&2
    fi
  else
    echo "codex not found: $codex_plugin not installed"
  fi
  if has agy; then
    if login 'agy plugin install "$1"' "$dir/plugins/$agy_plugin" > /dev/null; then
      echo "agy: installed $agy_plugin"
    else
      echo "agy: could not install $agy_plugin" >&2
    fi
  else
    echo "agy not found: $agy_plugin not installed"
  fi
  git status --short
  echo "ready: $dir, worktree $wt"
  ;;
reset)
  if [ -d "$wt" ] && [ -d "$dir/.git" ]; then git -C "$dir" worktree remove --force "$wt" || true; fi
  if has codex; then
    login 'codex plugin remove "$1"; codex plugin marketplace remove "$2"' "$codex_plugin" "$marketplace" > /dev/null 2>&1 || true
  fi
  if has agy; then login 'agy plugin uninstall "$1"' "$agy_plugin" > /dev/null 2>&1 || true; fi
  rm -rf "$dir" "$wt" "$plugin_log"
  tmux kill-session -t "$name" 2> /dev/null || true
  echo "removed $dir, $wt and the demo plugins"
  ;;
*)
  echo "unknown command: $cmd" >&2
  exit 2
  ;;
esac
