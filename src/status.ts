import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { posix } from "node:path";
import { q, sshArgv } from "./remote.ts";

/** What mod/ shows above the prompt about the remote project. Keep it in step with mod/types/index.d.ts. */
export interface RemoteStatus {
  host: string;
  /** The project path, with the remote home shortened to ~. */
  path: string;
  /** The tmux session the session prompt tells Claude to use for long jobs. */
  tmuxSession: string;
  branch?: string;
  dirty?: number;
  ahead?: number;
  behind?: number;
  /** Name of the linked git worktree the project root is in. */
  worktree?: string;
  /** Windows of the tmux session, comma separated. */
  tmux?: string;
  /** A checksum of the instruction files; a change means the session's snapshot of them is stale. */
  ctx?: string;
  /** The SSH connection that keeps this current has ended. */
  offline?: boolean;
}

/**
 * Prints one tab-separated line every 5 seconds: branch, changed files, commits behind and ahead of upstream,
 * linked worktree name, and the tmux session's windows. Printing every time also ends the loop soon after the
 * connection closes, when a write fails. $1 is the tmux session name.
 */
const LOOP = `while :; do
  b= d=0 behind=0 ahead=0 wt=
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    b=$(git branch --show-current 2>/dev/null)
    [ -n "$b" ] || b="@$(git rev-parse --short HEAD 2>/dev/null)"
    d=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')
    counts=$(git rev-list --left-right --count '@{upstream}...HEAD' 2>/dev/null)
    if [ -n "$counts" ]; then behind=\${counts%%[!0-9]*} ahead=\${counts##*[!0-9]}; fi
    if [ "$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)" != "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then
      wt=$(basename "$(git rev-parse --show-toplevel)")
    fi
  fi
  tw=$(tmux list-windows -t "=$1" -F '#W' 2>/dev/null | paste -sd, -)
  ctx=$({ cat CLAUDE.md .claude/CLAUDE.md CLAUDE.local.md AGENTS.md .claude/AGENTS.md "$HOME/.claude/CLAUDE.md"; find .claude/rules "$HOME/.claude/rules" -name '*.md' -type f -exec cat {} +; } 2>/dev/null | cksum | cut -d' ' -f1)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$b" "$d" "$behind" "$ahead" "$wt" "$tw" "$ctx" || exit
  sleep 5
done`;

/** The tmux session name for a project root, as the session prompt names it. */
export const tmuxSession = (root: string) => posix.basename(root) || "work";

/**
 * Keeps file current with the remote project's git and tmux state over one SSH connection, for the remote-status mod in mod/.
 * Returns the ssh process; kill it when the session ends.
 */
export function watchStatus(host: string, root: string, home: string, file: string) {
  const path = home && (root === home || root.startsWith(`${home}/`)) ? `~${root.slice(home.length)}` : root;
  let status: RemoteStatus = { host, path, tmuxSession: tmuxSession(root) };
  const save = (next: RemoteStatus) => {
    status = next;
    writeFileSync(file, JSON.stringify(status));
  };
  save(status);
  const [cmd, ...args] = sshArgv(host);
  const loop = `cd ${q(root)} && exec sh -c ${q(LOOP)} sh ${q(status.tmuxSession)}`;
  const child = spawn(cmd, [...args, loop], { stdio: ["ignore", "pipe", "ignore"] });
  let buffered = "";
  let last = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (buffered + chunk).split("\n");
    buffered = lines.pop() ?? "";
    const line = lines.at(-1);
    if (line === undefined || line === last) return;
    last = line;
    const [branch, dirty, behind, ahead, worktree, tmux, ctx] = line.split("\t");
    const { host: h, path: p, tmuxSession: s } = status;
    save({
      host: h,
      path: p,
      tmuxSession: s,
      branch,
      dirty: +dirty,
      ahead: +ahead,
      behind: +behind,
      worktree,
      tmux,
      ctx,
    });
  });
  child.on("error", () => {});
  child.on("exit", () => save({ ...status, offline: true }));
  return child;
}
