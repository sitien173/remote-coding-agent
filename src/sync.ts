import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fetchPlugin, isApproved, type Pending, revision, storePath } from "./plugin-store.ts";
import { resolvePlugins } from "./plugin-sync.ts";
import {
  clientInstalls,
  configDir,
  hasLsp,
  installedPlugins,
  localPort,
  optionDefaults,
  remotePlugins,
} from "./plugins.ts";
import { login, q, type Remote, run, setting, sshArgv, sshStdio } from "./remote.ts";
import type { Agent, AgyPlugin, CodexPlugin, PluginState } from "./remote-server.mjs";

export type { Agent };

/**
 * Project files and directories Claude Code reads from disk. Instruction files (CLAUDE.md, AGENTS.md, rules) are not
 * here: they go into the CLAUDE.md snapshot that only /remote-context rewrites.
 */
const CONTEXT = [
  ".mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/skills",
  ".claude/agents",
  ".claude/commands",
  ".claude/output-styles",
  ".claude/hooks",
];
/**
 * User-level files from the remote ~/.claude. Hook scripts are copied for reference only: hooks run on the remote host.
 * output-styles move into the project mirror, since Claude Code does not read them from an --add-dir directory.
 */
const USER_CONTEXT = [
  ".claude/skills",
  ".claude/agents",
  ".claude/commands",
  ".claude/output-styles",
  ".claude/hooks",
  ".claude/settings.json",
];
const MCP_ENTRY = resolve(import.meta.dirname, "mcp.ts");
/** The bash MCP server, copied to the remote host and started there over one SSH session. */
const REMOTE_SERVER = resolve(import.meta.dirname, "remote-server.mjs");
/**
 * Plugins that clash with the harness: filetree draws the local folder, which here is only the context mirror, beside
 * the remote-status mod's Remote files pane. Plugins with language servers are off too (see syncContext).
 */
const CONFLICTING_PLUGINS = ["filetree@claude-code-filetree"];
/** File tools: the official filesystem MCP server, run on the remote host over one SSH session. */
const FS_PACKAGE = "@modelcontextprotocol/server-filesystem@2.4.3";

export type Json = Record<string, unknown>;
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

/** Local files for a remote project. Codex and Antigravity sessions live in a subdirectory named after the agent. */
export function paths(r: Remote, agent: Agent = "claude") {
  const home = setting("HOME") ?? join(homedir(), ".remote-coding-tool-cli");
  const base = agent === "claude" ? home : join(home, agent);
  const slug = `${r.host}${r.root}`.replace(/[^\w.-]+/g, "_");
  return {
    mirror: join(base, slug),
    mcpConfig: join(base, `${slug}.mcp.json`),
    plugins: join(base, `${slug}.plugins`),
    user: join(base, `${slug}.user`),
    settings: join(base, `${slug}.settings.json`),
    status: join(base, `${slug}.status.json`),
    /** Holds the CLAUDE.md snapshot of the remote instruction files; /remote-context rewrites it. */
    instructions: join(base, `${slug}.instructions`),
  };
}

/** A local shell command that runs script in the remote project, with stdin passed through. */
function remoteCommand(r: Remote, script: string): string {
  const remote = `export CLAUDE_PROJECT_DIR=${q(r.root)}; cd "$CLAUDE_PROJECT_DIR" && ${login(script)}`;
  return [...sshArgv(r.host), remote].map(q).join(" ");
}

export const readJson = (file: string): Json =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {};

/** Replaces dest with the files that exist in the remote r.root. Returns what tar skipped, such as broken symlinks. */
export async function pull(r: Remote, files: string[], dest: string): Promise<string> {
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

/**
 * Makes every command hook in a synced settings file run on the remote host. Codex's hooks.json has the same shape.
 * prefix goes in front of each script, and sub rewrites the command and its arguments first.
 */
export function rewriteHooks(r: Remote, file: string, prefix = "", sub = (s: string) => s): void {
  if (!existsSync(file)) return;
  const settings = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, { hooks?: Hook[] }[]> };
  for (const groups of Object.values(settings.hooks ?? {})) {
    for (const hook of groups.flatMap((g) => g.hooks ?? [])) {
      if (hook.type !== "command" || typeof hook.command !== "string") continue;
      const script = hook.args ? [hook.command, ...hook.args].map((s) => q(sub(s))).join(" ") : sub(hook.command);
      hook.command = remoteCommand(r, prefix + script);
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

/** One plugin in claude-remote plugins status: the settings layer that decided, where its files come from, what happens. */
export interface PluginReportRow {
  key: string;
  layer: string;
  source: string;
  status: string;
}

export type ClaudeJsonServers = {
  user?: Record<string, Json>;
  local?: Record<string, Json>;
  instructions?: string;
  /** Claude Code's marketplaces and installs on the remote host; absent for other agents. */
  plugins?: PluginState;
  /** Antigravity's global and workspace plugins on the remote host, for agy-remote. */
  agyPlugins?: AgyPlugin[];
  /** Codex's enabled plugins on the remote host, with their cache folders, for codex-remote. */
  codexPlugins?: CodexPlugin[];
  /** Codex's personal agents on the remote host (<CODEX_HOME>/agents/*.toml), for codex-remote. */
  codexAgents?: { file: string; text: string }[];
};

/**
 * Reads the remote home directory, copies remote-server.mjs to ~/.cache/remote-coding-tool-cli on the remote host, named by
 * its content hash so an unchanged file is not sent again, lists the MCP servers of the agent's remote user config
 * (~/.claude.json for Claude Code) and renders the instruction files the agent would load. One SSH round trip.
 */
export async function prepareHost(
  r: Remote,
  agent: Agent = "claude",
): Promise<{ home: string; server: string; claudeJson: ClaudeJsonServers }> {
  const code = readFileSync(REMOTE_SERVER);
  const name = `.cache/remote-coding-tool-cli/server-${createHash("sha256").update(code).digest("hex").slice(0, 12)}.mjs`;
  const list = login(`exec node "$HOME"/${name} list-mcp ${q(r.root)}${agent === "claude" ? "" : ` ${agent}`}`);
  const script = `cd "$HOME" && pwd -P && f=${name} && { [ -f "$f" ] || { mkdir -p .cache/remote-coding-tool-cli && cat > "$f.$" && mv "$f.$" "$f"; }; } && { ${list} || true; }`;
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
 * Marks dir as trusted in Claude Code's global config (~/.claude.json, or .claude.json in CLAUDE_CONFIG_DIR), as
 * accepting the trust dialog there would, so the mirror opens without it and print mode gets its full settings. Only
 * that one project entry changes; the file is replaced in one rename. Returns false when the file does not exist yet.
 */
export function trustClaudeProject(dir: string): boolean {
  const file = join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
  if (!existsSync(file)) return false;
  const config = JSON.parse(readFileSync(file, "utf8")) as Json;
  const projects = (config.projects ?? {}) as Record<string, Json>;
  const slashed = resolve(dir).replaceAll("\\", "/");
  // Claude Code has used both spellings of a Windows drive letter as a key.
  const keys = [
    ...new Set([
      slashed,
      slashed.replace(/^[A-Z]:/, (d) => d.toLowerCase()),
      slashed.replace(/^[a-z]:/, (d) => d.toUpperCase()),
    ]),
  ];
  if (keys.every((k) => projects[k]?.hasTrustDialogAccepted === true)) return true;
  for (const k of keys) projects[k] = { ...projects[k], hasTrustDialogAccepted: true };
  config.projects = projects;
  const tmp = `${file}.remote-coding-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(config, null, 2));
  renameSync(tmp, file);
  return true;
}

/** Variables the local harness server needs to find the remote project again. */
function localEnv(r: Remote, agent: Agent): Record<string, string> {
  const env: Record<string, string> = { REMOTE_CODING_HOST: r.host, REMOTE_CODING_ROOT: r.root };
  if (agent !== "claude") env.REMOTE_CODING_AGENT = agent;
  // Under the new names, whichever name the user set them with.
  for (const k of ["SSH", "HOME", "ENV"]) {
    const v = setting(k);
    if (v) env[`REMOTE_CODING_${k}`] = v;
  }
  return env;
}

/**
 * The three servers every session gets, in the neutral { command, args, env } shape each agent's config takes:
 * remote (bash and context, on the remote host over one SSH session), fs (the filesystem MCP server, on the remote
 * host) and local (sync_context, on the client, because it writes the local mirror).
 */
export function harnessServers(r: Remote, home: string, server: string, agent: Agent) {
  const envCmd = setting("ENV");
  // It loads REMOTE_CODING_ENV itself, and falls back to the login environment when that fails.
  const remote = sshStdio(
    r,
    {
      command: "node",
      args: [server, "bash", r.host, ...(envCmd ? [envCmd] : [])],
      ...(agent === "claude" ? {} : { env: { REMOTE_CODING_AGENT: agent } }),
    },
    { userEnv: false },
  ) as { command: string; args: string[] };
  // A global install starts faster than npx. Allowed: the project, the remote home for user skills, and /tmp.
  const fsStart = `command -v mcp-server-filesystem >/dev/null 2>&1 && exec mcp-server-filesystem "$@" || exec npx -y ${FS_PACKAGE} "$@"`;
  const fs = sshStdio(
    r,
    { command: "sh", args: ["-c", fsStart, "sh", ...new Set([r.root, home || r.root, "/tmp"])] },
    { userEnv: false },
  ) as { command: string; args: string[] };
  const local = { command: process.execPath, args: [MCP_ENTRY], env: localEnv(r, agent) };
  return { remote, fs, local };
}

/**
 * Copies the remote project's Claude context into a local mirror directory, and the remote user's skills into a second
 * one, then writes the MCP config and flag settings for the session. Hooks and stdio MCP
 * servers, including those of installed plugins, are rewritten to run on the remote host.
 */
export async function syncContext(r: Remote, { yolo = false }: { yolo?: boolean } = {}) {
  const { mirror, mcpConfig, plugins, user, settings, status, instructions } = paths(r);
  const warnings = [await pull(r, CONTEXT, mirror)];
  for (const f of ["settings.json", "settings.local.json"]) rewriteHooks(r, join(mirror, ".claude", f));

  // A session in the remote home already has the user files in its project mirror.
  const { home, server, claudeJson } = await prepareHost(r);
  let userDir: string | undefined;
  let remoteUser: Json = {};
  rmSync(user, { recursive: true, force: true });
  if (home && home !== r.root) {
    warnings.push(await pull({ host: r.host, root: home }, USER_CONTEXT, user));
    const userSettings = join(user, ".claude", "settings.json");
    rewriteHooks(r, userSettings);
    remoteUser = readJson(userSettings);
    rmSync(userSettings, { force: true });
    // A project style of the same name wins, as it does over a user style in Claude Code.
    const styles = join(user, ".claude", "output-styles");
    if (existsSync(styles)) {
      cpSync(styles, join(mirror, ".claude", "output-styles"), { recursive: true, force: false });
      rmSync(styles, { recursive: true, force: true });
    }
    userDir = user;
  }
  // Flag settings outrank project settings, so they carry the full merge in Claude Code's own order.
  const layers = [
    readJson(join(configDir(), "settings.json")),
    remoteUser,
    readJson(join(mirror, ".claude", "settings.json")),
    readJson(join(mirror, ".claude", "settings.local.json")),
  ];
  const outputStyle = layers.findLast((s) => typeof s.outputStyle === "string")?.outputStyle;
  const installed = installedPlugins(mirror);
  // Language servers would run on the client against the mirror, which holds no code.
  const lsp = Object.keys(installed).filter((key) => hasLsp(installed[key]));
  const enabledPlugins = Object.assign(
    {},
    ...layers.map((s) => s.enabledPlugins ?? {}),
    // Off in remote sessions, whatever the settings say.
    Object.fromEntries([...CONFLICTING_PLUGINS, ...lsp].map((p) => [p, false])),
  ) as Record<string, boolean>;
  // Where each enabled plugin's files come from: this machine's install, or the remote host's, copied into the store
  // once a person approved it. A plugin from the remote loads with --plugin-dir, as <name>@inline.
  const state = claudeJson.plugins ?? { marketplaces: {}, installs: {} };
  const resolved = resolvePlugins(
    { "client-user": layers[0], user: remoteUser, project: layers[2], local: layers[3] },
    clientInstalls(mirror),
    state.installs,
  );
  const fromRemote: { key: string; root: string; always: true }[] = [];
  const missing: string[] = [];
  const pending: Pending[] = [];
  // With --yolo, plugins that wait for approval load for this session anyway; nothing is recorded as approved.
  const unapproved: string[] = [];
  const failed: string[] = [];
  const otherVersion: string[] = [];
  // What happens to each plugin the settings name, for claude-remote plugins status.
  const report: PluginReportRow[] = [];
  for (const p of resolved) {
    const row = (status: string) => report.push({ key: p.key, layer: p.layer, source: p.source, status });
    if (!p.enabled) {
      row("off in settings");
      continue;
    }
    if (enabledPlugins[p.key] !== true) {
      row(CONFLICTING_PLUGINS.includes(p.key) ? "off: clashes with the Remote files pane" : "off: language server");
      continue;
    }
    if (p.versionMismatch) otherVersion.push(p.key);
    if (p.source === "builtin") {
      row("loads: built into Claude Code");
      continue;
    }
    if (p.source === "client") {
      row(
        p.versionMismatch
          ? `loads: this machine's install, another version than ${r.host}'s`
          : "loads: this machine's install",
      );
      continue;
    }
    // Claude Code installs an enabled plugin at user scope, without asking, when the client knows its marketplace. Off
    // here, so remote settings never install code on the client; a copy from the remote loads as <name>@inline instead.
    enabledPlugins[p.key] = false;
    if (p.source === "missing" || !p.remote) {
      // A plugin only this machine's user settings turn on is the user's own business, as in a plain session.
      if (p.layer !== "client-user") missing.push(p.key);
      row("does not load: installed neither here nor there");
      continue;
    }
    const marketplace = state.marketplaces[p.key.slice(p.key.lastIndexOf("@") + 1)]?.source;
    const item = { key: p.key, revision: revision(p.remote), marketplace, host: r.host, scope: p.remote.scope };
    const approved = isApproved(item);
    if (!approved && !yolo) {
      pending.push(item);
      row(`does not load: waits for approval (${item.revision})`);
      continue;
    }
    if (!approved) unapproved.push(`${p.key} (${item.revision})`);
    const dest = storePath(p.key, item.revision);
    try {
      await fetchPlugin(r.host, p.remote, dest);
    } catch (e) {
      failed.push(`${p.key}: ${(e as Error).message}`);
      row("does not load: copy failed");
      continue;
    }
    // Language servers would run on the client against the mirror, which holds no code.
    if (hasLsp(dest)) {
      row("off: language server");
      continue;
    }
    fromRemote.push({ key: p.key, root: dest, always: true });
    row(`loads: copy from ${r.host} (${item.revision})`);
  }
  const notices = [
    missing.length
      ? `plugins enabled on ${r.host} that neither this machine nor ${r.host} has installed, so they do not load: ${missing.join(", ")}. Install one with: claude plugin install <plugin>@<marketplace> (add its marketplace first with /plugin marketplace add).`
      : "",
    pending.length
      ? `plugins enabled on ${r.host} that are not approved on this machine yet, so they do not load: ${pending.map((p) => `${p.key} (${p.revision})`).join(", ")}. Plugins run code here. Review and approve them with: claude-remote plugins trust ${r.host} ${r.root}`
      : "",
    failed.length ? `plugins that could not be copied from ${r.host}, so they do not load: ${failed.join("; ")}` : "",
    unapproved.length
      ? `--yolo: plugins from ${r.host} that no one approved load for this session and run code on this machine: ${unapproved.join(", ")}`
      : "",
    otherVersion.length
      ? `plugins that load in this machine's version, because the one on ${r.host} is not in its plugin cache: ${otherVersion.join(", ")}`
      : "",
  ].filter(Boolean);
  writeFileSync(
    settings,
    JSON.stringify(
      {
        enabledPlugins,
        ...(outputStyle ? { outputStyle } : {}),
        // --yolo starts Claude Code with --dangerously-skip-permissions; this skips its one-time warning dialog.
        ...(yolo ? { skipDangerousModePermissionPrompt: true } : {}),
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

  const harness = harnessServers(r, home, server, "claude");
  // bash: one SSH session to a server on the remote host. Claude Code aborts idle stdio tool calls after 30 minutes;
  // a per-server timeout above the 60 minute bash limit lifts that.
  servers.remote = { ...harness.remote, timeout: 3_660_000 };
  // sync_context writes the local mirror, so it runs on the client.
  servers.harness = harness.local;
  servers.fs = harness.fs;
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: servers }, null, 2));
  // Where each plugin's files and data directory are on the remote host, for servers that run the plugin's own files.
  const onRemote = (key: string) => {
    const files = resolved.find((p) => p.key === key)?.remoteFiles?.installPath;
    if (!files || !state.dataDir) return {};
    return { remoteRoot: files, remoteData: posix.join(state.dataDir, key.replace(/[^\w-]+/g, "-")) };
  };
  const plugin = remotePlugins(
    r,
    plugins,
    [
      ...Object.entries(installed)
        .filter(([key]) => enabledPlugins[key] === true)
        .map(([key, root]) => ({ key, root })),
      ...fromRemote,
    ].map((p) => ({ ...p, ...onRemote(p.key) })),
    // Option values as Claude Code applies them in the mirror: defaults, then this machine's user settings, the project's
    // and the project's local settings. Sensitive options are kept elsewhere and are not needed here.
    (id, root) =>
      Object.assign(
        optionDefaults(root),
        ...[layers[0], layers[2], layers[3]].map(
          (s) => ((s.pluginConfigs as Record<string, { options?: Json }> | undefined)?.[id]?.options ?? {}) as Json,
        ),
      ),
  );
  if (plugin.localServers.length)
    notices.push(
      `plugin MCP servers that run on this machine, not on ${r.host}, because ${r.host} does not have the same version of their plugin installed: ${plugin.localServers.join(", ")}`,
    );
  return {
    mirror,
    mcpConfig,
    settings,
    status,
    home,
    userDir,
    /** The snapshot directory and the CLAUDE.md for it, read on the remote host now; only a launch writes it. */
    instructionsDir: instructions,
    instructions: claudeJson.instructions ?? "",
    warnings: warnings.filter(Boolean).join("\n"),
    notices,
    /** Plugins from the remote host that wait for approval: claude-remote plugins trust. */
    pending,
    /** Every plugin the settings name and what happens to it: claude-remote plugins status. */
    pluginReport: report,
    /** The remote host's marketplaces and plugin installs for this project, for the plugin sync (docs/plugin-sync.md). */
    remotePluginState: claudeJson.plugins ?? { marketplaces: {}, installs: {} },
    pluginDirs: plugin.pluginDirs,
    forwards: [...new Set([...forwards, ...plugin.forwards])],
  };
}
