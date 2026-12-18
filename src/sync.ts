import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { configDir, localPort, remotePlugins } from "./plugins.ts";
import { login, q, type Remote, run, sshArgv, sshStdio } from "./remote.ts";

/** Project files and directories Claude Code reads its context from. Everything else in .claude stays remote. */
const CONTEXT = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".mcp.json",
  ".claude/CLAUDE.md",
  ".claude/AGENTS.md",
  ".claude/rules",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills",
  ".claude/agents",
  ".claude/commands",
  ".claude/output-styles",
  ".claude/hooks",
];
/** User-level files from the remote ~/.claude that shape a session. Hook scripts stay remote, where hooks run. */
const USER_CONTEXT = [".claude/CLAUDE.md", ".claude/rules", ".claude/skills", ".claude/settings.json"];
const MCP_ENTRY = resolve(import.meta.dirname, "mcp.ts");
/** The bash MCP server, copied to the remote host and started there over one SSH session. */
const REMOTE_SERVER = resolve(import.meta.dirname, "remote-server.mjs");
/**
 * Plugins that clash with the harness: filetree draws the local folder, which here is only the context mirror, beside
 * the remote-status mod's Remote files pane.
 */
const CONFLICTING_PLUGINS = ["filetree@claude-code-filetree"];
/** File tools: the official filesystem MCP server, run on the remote host over one SSH session. */
const FS_PACKAGE = "@modelcontextprotocol/server-filesystem@2.4.3";

type Json = Record<string, unknown>;
interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}
interface Hook {
  type?: string;
  command?: string;
  args?: string[];
}

export function paths(r: Remote) {
  const base = process.env.CLAUDE_REMOTE_HOME ?? join(homedir(), ".claude-remote");
  const slug = `${r.host}${r.root}`.replace(/[^\w.-]+/g, "_");
  return {
    mirror: join(base, slug),
    mcpConfig: join(base, `${slug}.mcp.json`),
    plugins: join(base, `${slug}.plugins`),
    user: join(base, `${slug}.user`),
    settings: join(base, `${slug}.settings.json`),
    status: join(base, `${slug}.status.json`),
  };
}

/** A local shell command that runs script in the remote project, with stdin passed through. */
function remoteCommand(r: Remote, script: string): string {
  const remote = `export CLAUDE_PROJECT_DIR=${q(r.root)}; cd "$CLAUDE_PROJECT_DIR" && ${login(script)}`;
  return [...sshArgv(r.host), remote].map(q).join(" ");
}

const readJson = (file: string): Json => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {});

/** Replaces dest with the files that exist in the remote r.root. Returns what tar skipped, such as broken symlinks. */
async function pull(r: Remote, files: string[], dest: string): Promise<string> {
  const pack = `set --; for f in ${files.join(" ")}; do if [ -e "$f" ]; then set -- "$@" "$f"; fi; done; if [ $# -gt 0 ]; then tar -czhf - "$@"; fi`;
  const res = await run(r, pack);
  // tar still writes the archive when it skips an unreadable file or a broken symlink.
  if (res.code !== 0 && !res.stdout.length) {
    throw new Error(`context sync from ${r.host} failed (exit ${res.code}): ${res.stderr}`);
  }
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(dest)) rmSync(join(dest, entry), { recursive: true, force: true });
  if (res.stdout.length) {
    const tar = spawnSync("tar", ["-xzf", "-"], { cwd: dest, input: res.stdout });
    if (tar.status !== 0) throw new Error(`tar extract failed: ${tar.stderr}`);
  }
  return res.code ? res.stderr.toString("utf8").trim() : "";
}

/** Instruction files whose @imports Claude Code follows. */
const INSTRUCTIONS = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/AGENTS.md"];
/** An @path import: after a line start or whitespace, and shaped like a path rather than an @mention. */
const IMPORT = /(^|\s)@([^\s`]*[./][^\s`]*?)(?=[),;:]?(\s|$))/g;

/**
 * Inlines the @imports of instruction text that the mirror cannot resolve, such as @/home/me/.agents/AGENTS.md,
 * with the file's content from the remote host. Claude Code does not expand imports in an --add-dir CLAUDE.md, so
 * inlining is what makes them load. Imported files are handled the same way, five levels deep like Claude Code.
 * localDir is where the text lives in the mirror; imports that resolve there stay for Claude Code to expand.
 */
async function inlineImports(r: Remote, home: string, text: string, remoteFile: string, localDir?: string, depth = 0) {
  if (depth > 4) return text;
  const lines = text.split("\n");
  let fenced = false;
  for (const [i, line] of lines.entries()) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    for (const [, , target] of line.matchAll(IMPORT)) {
      if (localDir && existsSync(resolve(localDir, target))) continue;
      const remote = target.startsWith("~/")
        ? posix.join(home, target.slice(2))
        : posix.resolve(posix.dirname(remoteFile), target);
      const res = await run({ host: r.host, root: "" }, `cat -- ${q(remote)}`);
      if (res.code) continue;
      const content = await inlineImports(r, home, res.stdout.toString("utf8"), remote, undefined, depth + 1);
      lines[i] = lines[i].replace(`@${target}`, () => content.trimEnd());
    }
  }
  return lines.join("\n");
}

async function inlineFileImports(r: Remote, home: string, file: string, remoteFile: string) {
  if (!existsSync(file)) return;
  writeFileSync(file, await inlineImports(r, home, readFileSync(file, "utf8"), remoteFile, dirname(file)));
}

/** Makes every command hook in a synced settings file run on the remote host. */
function rewriteHooks(r: Remote, file: string): void {
  if (!existsSync(file)) return;
  const settings = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, { hooks?: Hook[] }[]> };
  for (const groups of Object.values(settings.hooks ?? {})) {
    for (const hook of groups.flatMap((g) => g.hooks ?? [])) {
      if (hook.type !== "command" || typeof hook.command !== "string") continue;
      const script = hook.args ? [hook.command, ...hook.args].map(q).join(" ") : hook.command;
      hook.command = remoteCommand(r, script);
      delete hook.args;
    }
  }
  writeFileSync(file, JSON.stringify(settings, null, 2));
}

/** Reads the project's .mcp.json and makes its stdio servers start on the remote host. */
function remoteMcpServers(r: Remote, file: string): Record<string, Json> {
  if (!existsSync(file)) return {};
  const servers = ((JSON.parse(readFileSync(file, "utf8")) as Json).mcpServers ?? {}) as Record<string, Json>;
  for (const [name, server] of Object.entries(servers) as [string, McpServer][]) {
    // http and sse servers keep their URL
    if (server.command) servers[name] = sshStdio(r, { ...server, command: server.command });
  }
  return servers;
}

type ClaudeJsonServers = { user?: Record<string, Json>; local?: Record<string, Json> };

/**
 * Reads the remote home directory, copies remote-server.mjs to ~/.cache/claude-remote on the remote host, named by
 * its content hash so an unchanged file is not sent again, and lists the MCP servers of the remote ~/.claude.json.
 * One SSH round trip.
 */
async function prepareHost(r: Remote): Promise<{ home: string; server: string; claudeJson: ClaudeJsonServers }> {
  const code = readFileSync(REMOTE_SERVER);
  const name = `.cache/claude-remote/server-${createHash("sha256").update(code).digest("hex").slice(0, 12)}.mjs`;
  const list = login(`exec node "$HOME"/${name} list-mcp ${q(r.root)}`);
  const script = `cd "$HOME" && pwd -P && f=${name} && { [ -f "$f" ] || { mkdir -p .cache/claude-remote && cat > "$f.$" && mv "$f.$" "$f"; }; } && { ${list} || true; }`;
  const res = await run({ host: r.host, root: "" }, script, { input: code });
  const [home, ...rest] = res.stdout.toString("utf8").split("\n");
  if (res.code || !home.trim()) throw new Error(`cannot prepare ${r.host} (exit ${res.code}): ${res.stderr}`);
  let claudeJson: ClaudeJsonServers = {};
  try {
    claudeJson = JSON.parse(rest.join("\n") || "{}");
  } catch {}
  return { home: home.trim(), server: posix.join(home.trim(), name), claudeJson };
}

/**
 * Copies the remote project's Claude context into a local mirror directory, and the remote user's skills, CLAUDE.md
 * and rules into a second one, then writes the MCP config and flag settings for the session. Hooks and stdio MCP
 * servers, including those of installed plugins, are rewritten to run on the remote host.
 */
export async function syncContext(r: Remote) {
  const { mirror, mcpConfig, plugins, user, settings, status } = paths(r);
  const warnings = [await pull(r, CONTEXT, mirror)];
  for (const f of ["settings.json", "settings.local.json"]) rewriteHooks(r, join(mirror, ".claude", f));

  // A session in the remote home already has the user files in its project mirror.
  const { home, server, claudeJson } = await prepareHost(r);
  for (const f of INSTRUCTIONS) await inlineFileImports(r, home, join(mirror, f), posix.join(r.root, f));
  let userDir: string | undefined;
  let remoteUser: Json = {};
  rmSync(user, { recursive: true, force: true });
  if (home && home !== r.root) {
    warnings.push(await pull({ host: r.host, root: home }, USER_CONTEXT, user));
    const userClaudeMd = join(user, ".claude", "CLAUDE.md");
    await inlineFileImports(r, home, userClaudeMd, posix.join(home, ".claude", "CLAUDE.md"));
    const userSettings = join(user, ".claude", "settings.json");
    rewriteHooks(r, userSettings);
    remoteUser = readJson(userSettings);
    rmSync(userSettings, { force: true });
    userDir = user;
  }
  // Flag settings outrank project settings, so they carry the full merge in Claude Code's own order.
  const localUser = readJson(join(configDir(), "settings.json"));
  const enabledPlugins = Object.assign(
    {},
    ...[
      localUser,
      remoteUser,
      readJson(join(mirror, ".claude", "settings.json")),
      readJson(join(mirror, ".claude", "settings.local.json")),
    ].map((s) => s.enabledPlugins ?? {}),
    // Off in remote sessions, whatever the settings say.
    Object.fromEntries(CONFLICTING_PLUGINS.map((p) => [p, false])),
  ) as Record<string, boolean>;
  writeFileSync(
    settings,
    JSON.stringify(
      {
        enabledPlugins,
        ...(remoteUser.hooks ? { hooks: remoteUser.hooks } : {}),
      },
      null,
      2,
    ),
  );
  // MCP servers in Claude Code's order: local scope over the project's .mcp.json over user scope.
  // A stdio server from ~/.claude.json starts by name, so its command and env stay on the remote host.
  const forwards: number[] = [];
  const fromClaudeJson = (scope: Record<string, Json> = {}) =>
    Object.fromEntries(
      Object.entries(scope).map(([name, s]) => {
        if (typeof s.url !== "string")
          return [name, sshStdio(r, { ...s, command: "node", args: [server, "mcp", r.root, name] })];
        const port = localPort(s.url);
        if (port) forwards.push(port);
        return [name, s];
      }),
    );
  const servers: Record<string, Json> = {
    ...fromClaudeJson(claudeJson.user),
    ...remoteMcpServers(r, join(mirror, ".mcp.json")),
    ...fromClaudeJson(claudeJson.local),
  };
  rmSync(join(mirror, ".mcp.json"), { force: true });

  const env: Record<string, string> = { CLAUDE_REMOTE_HOST: r.host, CLAUDE_REMOTE_ROOT: r.root };
  for (const k of ["CLAUDE_REMOTE_SSH", "CLAUDE_REMOTE_HOME", "CLAUDE_REMOTE_ENV"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  // bash: one SSH session to a server on the remote host. Claude Code aborts idle stdio tool calls after 30 minutes;
  // a per-server timeout above the 60 minute bash limit lifts that.
  servers.remote = sshStdio(
    r,
    {
      command: "node",
      args: [server, "bash", r.host, ...(process.env.CLAUDE_REMOTE_ENV ? [process.env.CLAUDE_REMOTE_ENV] : [])],
      timeout: 3_660_000,
    },
    // It loads CLAUDE_REMOTE_ENV itself, and falls back to the login environment when that fails.
    { userEnv: false },
  );
  // sync_context writes the local mirror, so it runs on the client.
  servers["claude-remote"] = { command: process.execPath, args: [MCP_ENTRY], env };
  // A global install starts faster than npx. Allowed: the project, the remote home for user skills, and /tmp.
  const fsStart = `command -v mcp-server-filesystem >/dev/null 2>&1 && exec mcp-server-filesystem "$@" || exec npx -y ${FS_PACKAGE} "$@"`;
  servers.fs = sshStdio(
    r,
    {
      command: "sh",
      args: ["-c", fsStart, "sh", ...new Set([r.root, home || r.root, "/tmp"])],
    },
    { userEnv: false },
  );
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: servers }, null, 2));
  const plugin = remotePlugins(r, plugins, enabledPlugins);
  return {
    mirror,
    mcpConfig,
    settings,
    status,
    home,
    userDir,
    warnings: warnings.filter(Boolean).join("\n"),
    pluginDirs: plugin.pluginDirs,
    forwards: [...new Set([...forwards, ...plugin.forwards])],
  };
}
