#!/usr/bin/env node
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { homedir } from "node:os";
import { q, run, sshArgv } from "./remote.ts";
import { syncContext } from "./sync.ts";

const USAGE = `Usage:
  claude-remote [ssh-host] [remote-dir] [-- claude-args...]   start Claude Code on a remote project
  claude-remote sync [ssh-host] [remote-dir]                  refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $CLAUDE_REMOTE_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.`;

/** Local tools that would touch the local disk or shell. The remote MCP tools replace them. */
const LOCAL_TOOLS = ["Bash", "PowerShell", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit"];

const prompt = (host: string, root: string, mirror: string, home: string, userDir?: string) => `# Remote harness
The project lives on SSH host ${host} at ${root}. The local directory ${mirror} only mirrors its Claude context: CLAUDE.md, AGENTS.md and .claude/.
Local file and shell tools are disabled. Use the mcp__fs__* tools for file operations and mcp__remote__bash for shell commands; both run on ${host}, and bash starts in ${root}.
A path under ${mirror}, such as a skill script, is the same relative path under ${root}.
After CLAUDE.md, AGENTS.md, .claude/ or .mcp.json changes on the remote host, call mcp__claude-remote__sync_context.${
  userDir
    ? `\nThe remote user's skills, CLAUDE.md and rules from ${home}/.claude are mirrored in ${userDir}/.claude. A path there is the same relative path under ${home}.`
    : ""
}`;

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
  const { mirror, mcpConfig, settings, home, userDir, warnings, pluginDirs, forwards } = await syncContext({
    host,
    root,
  });
  if (warnings) console.error(`claude-remote: sync skipped some files:\n${warnings}`);
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  const args = [
    ...["--mcp-config", mcpConfig],
    ...["--disallowedTools", LOCAL_TOOLS.join(",")],
    ...["--allowedTools", "mcp__remote,mcp__fs,mcp__claude-remote"],
    ...["--settings", settings],
    ...(userDir ? ["--add-dir", userDir] : []),
    ...["--append-system-prompt", prompt(host, root, mirror, home, userDir)],
    ...pluginDirs.flatMap((d) => ["--plugin-dir", d]),
    ...extra,
  ];
  const tunnels = forwards.map((port) => forward(host, port));
  await Promise.all(forwards.map((port) => waitForPort(port)));
  const claude = spawn(process.env.CLAUDE_REMOTE_CLAUDE ?? "claude", args, {
    cwd: mirror,
    stdio: "inherit",
    // Loads CLAUDE.md and rules from the --add-dir user mirror.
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
