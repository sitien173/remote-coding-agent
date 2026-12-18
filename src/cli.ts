#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { q, run, sshArgv } from "./remote.ts";
import { watchStatus } from "./status.ts";
import { syncContext } from "./sync.ts";

const USAGE = `Usage:
  claude-remote [ssh-host] [remote-dir] [-- claude-args...]   start Claude Code on a remote project
  claude-remote sync [ssh-host] [remote-dir]                  refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $CLAUDE_REMOTE_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.`;

/** The remote-status mod: the remote branch, worktree and tmux windows above the prompt. */
const STATUS_MOD = resolve(import.meta.dirname, "../mod");

/** Local tools that would touch the local disk or shell. The remote MCP tools replace them. */
const LOCAL_TOOLS = ["Bash", "PowerShell", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit"];

/** The system prompt that tells Claude how to work on the remote project. */
function prompt(host: string, root: string, mirror: string, home: string, userDir?: string): string {
  const s = posix.basename(root) || "work";
  const userEnv = process.env.CLAUDE_REMOTE_ENV;
  return `# Remote harness

This session works on a project on another machine. The local machine only holds Claude Code, the Claude login and the SSH keys.

## Where work happens

- The project lives on SSH host ${host} at ${root}.
- Local Bash, PowerShell, Read, Edit, Write, Glob, Grep and NotebookEdit are disabled. Use the mcp__fs__* tools for file work and mcp__remote__bash for shell commands. Both run on ${host}.
- mcp__fs__* is the filesystem MCP server on ${host}. It allows ${root}, ${home || "the remote home"} and /tmp. Use absolute paths. mcp__fs__read_media_file shows remote images.
- The local working directory ${mirror} only mirrors the project's .claude/ skills, agents, commands, hooks and settings, and its .mcp.json. Do not edit it; the next sync overwrites it.
- A path under ${mirror}, such as a skill script, is the same relative path under ${root}.${
    userDir
      ? `\n- The remote user's skills, agents, commands and hook scripts from ${home}/.claude are mirrored in ${userDir}/.claude; the user's output styles are in the project mirror. A path there is the same relative path under ${home}.`
      : ""
  }

## Remote shell

- Each mcp__remote__bash call is a fresh bash shell in ${root}. cd and exported variables do not persist. Chain commands with && or use absolute paths.${
    userEnv
      ? `\n- Its environment comes from the user's shell startup files (\`${userEnv}\`), loaded once at session start. It holds API keys and tokens. Never print the whole environment (env, printenv, set, export -p) or the value of a secret variable; check whether one is set with [ -n "$NAME" ].`
      : ""
  }
- Search with rg through mcp__remote__bash, or with mcp__fs__search_files.
- Put scratch files in /tmp on ${host}.
- The default and maximum timeout is 60 minutes. A timeout or cancel stops the command and everything it started.

## Long jobs and dev servers

Run dev servers, watchers and jobs that may take longer than 60 minutes in a tmux window on ${host}, not in the foreground of mcp__remote__bash. The window outlives the call, the Claude session and SSH drops, and the user can watch it with \`ssh ${host} -t tmux attach -t ${s}\`. If tmux is missing, use \`nohup <command> > /tmp/<name>.log 2>&1 &\` and read the log.

- Use ${s} as the session name and give each window a short, unique name, for example server.
- Start a window. -e "PATH=$PATH" is required, because the tmux server may not have the login PATH. The trailing part keeps the window open with the exit code after the command ends:
  \`\`\`bash
  S=${s}; tmux has-session -t $S 2>/dev/null || tmux new-session -d -s $S -c "$PWD"
  tmux new-window -d -t $S -n server -c "$PWD" -e "PATH=$PATH" 'npm run dev; echo "[exit $?]"; exec bash'
  \`\`\`
- Read the output: tmux capture-pane -p -t ${s}:server -S -200. Use -S - for the whole history, which keeps the last 2000 lines. For longer output, also tee the command into /tmp/${s}-<window>.log.
- Stop it: tmux send-keys -t ${s}:server C-c, then tmux kill-window -t ${s}:server when done.
- List windows with tmux list-windows -t ${s}. Only stop or kill windows you started; the user may run their own tmux sessions there.

## Context changes

- The project's instructions (CLAUDE.md, AGENTS.md, .claude/rules and the user's ~/.claude/CLAUDE.md, read on ${host}) are loaded as a CLAUDE.md snapshot taken at session start. The user refreshes it with /remote-context, or adds a subdirectory's CLAUDE.md with /remote-context <dir>; the new snapshot applies after /compact or /clear. After you edit an instruction file, tell the user to run /remote-context and then /compact; mcp__remote__context reads the current files without changing the snapshot.
- After .claude/ or .mcp.json change on ${host}, call mcp__claude-remote__sync_context. Then ask the user to run /reload-skills, or /reload-plugins for hooks and agents. Changes to .mcp.json or ~/.claude.json MCP servers need a new session.
- Project hooks and stdio MCP servers run on ${host}.`;
}

async function resolveRoot(host: string, dir = "~"): Promise<string> {
  const expr = dir === "~" ? '"$HOME"' : dir.startsWith("~/") ? `"$HOME"/${q(dir.slice(2))}` : q(dir);
  const res = await run({ host, root: "" }, `cd ${expr} && pwd -P`);
  if (res.code) throw new Error(`cannot open ${dir} on ${host} (exit ${res.code}): ${res.stderr}`);
  return res.stdout.toString("utf8").trim();
}

/** Forwards a local port to the same port on the remote host, for plugin MCP servers served on localhost there. */
function forward(host: string, port: number) {
  const [cmd, ...args] = sshArgv(host);
  const opts = ["-N", "-o", "ExitOnForwardFailure=yes", "-L", `${port}:127.0.0.1:${port}`];
  return spawn(cmd, [...args.slice(0, -1), ...opts, host], { stdio: "ignore" });
}

/** Waits until a local port accepts connections, so MCP servers behind a tunnel connect at startup. */
async function waitForPort(port: number, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const open = await new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1", () => {
        s.destroy();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
    if (open) return;
  }
}

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const own = dash < 0 ? argv : argv.slice(0, dash);
const extra = dash < 0 ? [] : argv.slice(dash + 1);
const syncOnly = own[0] === "sync";
const rest = syncOnly ? own.slice(1) : own;
if (rest[0] === "-h" || rest[0] === "--help") {
  console.log(USAGE);
  process.exit(0);
}
const isDir = (s?: string) => s !== undefined && /^([/~.]|[A-Za-z]:[\\/])/.test(s);
const [host, typed] = rest[0] === undefined || isDir(rest[0]) ? [process.env.CLAUDE_REMOTE_HOST, rest[0]] : rest;
// PowerShell and Git Bash expand ~ to the local home directory before we see it; map that back to the remote home.
// Git Bash writes C:\Users\me as /c/Users/me.
const winHome = homedir().replaceAll("\\", "/").toLowerCase();
const homes = [winHome, winHome.replace(/^([a-z]):/, "/$1")];
const slashed = typed?.replaceAll("\\", "/");
const localHome = homes.find((h) => slashed?.toLowerCase() === h || slashed?.toLowerCase().startsWith(`${h}/`));
const dir = slashed && localHome ? `~${slashed.slice(localHome.length)}` : typed;
if (!host || host.startsWith("-")) {
  console.error(USAGE);
  process.exit(2);
}

try {
  const root = await resolveRoot(host, dir);
  const synced = await syncContext({
    host,
    root,
  });
  const { mirror, mcpConfig, settings, status, home, userDir, warnings, pluginDirs, forwards } = synced;
  if (warnings) console.error(`claude-remote: sync skipped some files:\n${warnings}`);
  for (const notice of synced.notices) console.error(`claude-remote: ${notice}`);
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  // The session's snapshot of the remote instruction files: Claude Code loads it as CLAUDE.md, and only /remote-context
  // changes it, taking effect at the next /compact or /clear.
  mkdirSync(synced.instructionsDir, { recursive: true });
  writeFileSync(join(synced.instructionsDir, "CLAUDE.md"), synced.instructions);
  const args = [
    ...["--mcp-config", mcpConfig],
    ...["--disallowedTools", LOCAL_TOOLS.join(",")],
    ...["--allowedTools", "mcp__remote,mcp__fs,mcp__claude-remote"],
    ...["--settings", settings],
    ...(userDir ? ["--add-dir", userDir] : []),
    ...["--add-dir", synced.instructionsDir],
    ...["--append-system-prompt", prompt(host, root, mirror, home, userDir)],
    ...[STATUS_MOD, ...pluginDirs].flatMap((d) => ["--plugin-dir", d]),
    ...extra,
  ];
  const tunnels = [...forwards.map((port) => forward(host, port)), watchStatus(host, root, home, status)];
  await Promise.all(forwards.map((port) => waitForPort(port)));
  const claude = spawn(process.env.CLAUDE_REMOTE_CLAUDE ?? "claude", args, {
    cwd: mirror,
    stdio: "inherit",
    env: { ...process.env, CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" },
  });
  process.on("SIGINT", () => {}); // Claude Code handles Ctrl+C itself
  claude.on("error", (e) => {
    console.error(`claude-remote: cannot start claude: ${e.message}`);
    process.exit(1);
  });
  claude.on("exit", (code) => {
    for (const t of tunnels) t.kill();
    process.exit(code ?? 1);
  });
} catch (e) {
  console.error(`claude-remote: ${(e as Error).message}`);
  process.exit(1);
}
