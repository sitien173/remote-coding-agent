import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fetchPlugin } from "./plugin-store.ts";
import { localPort, pluginServersOnRemote, subPluginPaths } from "./plugins.ts";
import { remotePrompt, type ToolNames } from "./prompt.ts";
import { q, type Remote, sshStdio } from "./remote.ts";
import type { AgyPlugin } from "./remote-server.mjs";
import { harnessServers, type Json, paths, prepareHost, pull, readJson } from "./sync.ts";

/**
 * Workspace customizations Antigravity reads from .agents/ in its working directory. Instruction files (GEMINI.md,
 * AGENTS.md) go into a snapshot instead. skills.json and plugins.json are left out: their paths point into the project,
 * which the mirror does not hold. Workspace plugins come along in .agents/plugins.
 */
export const AGY_CONTEXT = [
  ".agents/skills",
  ".agents/rules",
  ".agents/workflows",
  ".agents/hooks.json",
  ".agents/mcp_config.json",
  ".agents/plugins",
];

/** Antigravity registers an eager MCP tool as mcp_<server>_<tool>. */
export const AGY_TOOLS: ToolNames = {
  bash: "mcp_remote_bash",
  context: "mcp_remote_context",
  fs: "mcp_fs_",
  sync: "mcp_harness_sync_context",
};

/** Permission rules for the session: the harness's MCP tools run without asking, local commands and writes never. */
export const AGY_ALLOW = ["mcp(remote/*)", "mcp(fs/*)", "mcp(harness/*)"];
export const AGY_DENY = ["command(*)", "write_file(*)"];

const HOOK_ENTRY = resolve(import.meta.dirname, "hook.ts");
/** Filesystem tools registered eagerly, so the model sees them as tools instead of looking them up. */
const FS_TOOLS = [
  "read_text_file",
  "read_media_file",
  "read_multiple_files",
  "write_file",
  "edit_file",
  "create_directory",
  "list_directory",
  "directory_tree",
  "move_file",
  "search_files",
  "get_file_info",
];

/** Where agy keeps settings.json on this machine. */
export const agyConfigDir = () => process.env.AGY_REMOTE_CONFIG_DIR ?? join(homedir(), ".gemini", "antigravity-cli");

/** A local hook command that runs script on the remote host in cwd. See hook.ts. */
export function hookCommand(r: Remote, cwd: string, script: string): string {
  const payload = Buffer.from(JSON.stringify({ host: r.host, cwd, script })).toString("base64url");
  // agy runs hooks with cmd /c on Windows, where single quotes do not quote.
  const arg = (s: string) => (process.platform === "win32" ? (/\s/.test(s) ? `"${s}"` : s) : q(s));
  return [arg(process.execPath), arg(HOOK_ENTRY), payload].join(" ");
}

/**
 * Makes every command hook in a mirrored hooks.json run on the remote host in cwd. Both formats are handled: the native
 * one ({ type: "command", command }, grouped under { matcher, hooks } for tool events) and the Agent Plugins one
 * ({ command, args }). prefix goes in front of each script, and sub rewrites the script's words first.
 */
function rewriteHooks(r: Remote, file: string, cwd: string, prefix = "", sub = (s: string) => s): void {
  if (!existsSync(file)) return;
  const spec = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (!node || typeof node !== "object") return;
    const hook = node as { type?: string; command?: unknown; args?: unknown };
    if (typeof hook.command === "string" && (hook.type ?? "command") === "command") {
      const args = Array.isArray(hook.args) ? hook.args.map((a) => q(sub(String(a)))) : [];
      hook.command = hookCommand(r, cwd, prefix + [sub(hook.command), ...args].join(" "));
      delete hook.args;
      return;
    }
    for (const n of Object.values(node)) walk(n);
  };
  walk(spec);
  writeFileSync(file, JSON.stringify(spec, null, 2));
}

/** A plugin folder name the harness writes into the mirror: no separators, no dot names. */
const SAFE_NAME = /^(?!\.\.?$)[\w.-]+$/;

/**
 * Copies the remote host's enabled global Antigravity plugins into the mirror's .agents/plugins/, where Antigravity
 * loads them for this session only. A workspace plugin of the same folder name wins and stays. Returns the remote
 * plugin behind each folder copied or mirrored, keyed by folder name, and the plugins that could not be copied.
 */
async function copyPlugins(r: Remote, plugins: AgyPlugin[], dir: string) {
  const remote = new Map<string, AgyPlugin>();
  const failed: string[] = [];
  for (const p of plugins) {
    if (p.scope === "workspace") remote.set(posix.basename(p.path), p);
  }
  const present = new Set(existsSync(dir) ? readdirSync(dir) : []);
  await Promise.all(
    plugins
      .filter((p) => p.scope === "global" && p.enabled)
      .map(async (p) => {
        if (!SAFE_NAME.test(p.name)) return failed.push(`${p.name}: unusable plugin name`);
        if (present.has(p.name)) return;
        try {
          await fetchPlugin(r.host, { scope: "user", installPath: p.path } as never, join(dir, p.name));
          remote.set(p.name, p);
        } catch (e) {
          failed.push(`${p.name}: ${(e as Error).message}`);
        }
      }),
  );
  return { remote, failed };
}

/**
 * Points one mirrored plugin at its remote install: stdio MCP servers in mcp_config.json (native) and mcp.json (Agent
 * Plugins) run over SSH with PLUGIN_ROOT and PLUGIN_DATA set to the remote folders, URL servers on localhost get their
 * port forwarded, and hooks run on the remote host in the plugin folder, as Antigravity runs them.
 */
function pointAtRemote(r: Remote, local: string, root: string, data: string, forward: (url: string) => void): void {
  const sub = (s: string) => subPluginPaths(s, root, data);
  for (const name of ["mcp_config.json", "mcp.json"]) pluginServersOnRemote(r, join(local, name), root, data, forward);
  const vars = { PLUGIN_ROOT: root, PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data };
  const exports = Object.entries(vars).map(([k, v]) => `${k}=${q(v)}`);
  // Antigravity runs a plugin's hook commands in the plugin folder.
  rewriteHooks(r, join(local, "hooks.json"), root, `export ${exports.join(" ")}; `, sub);
}

/** The session prompt for Antigravity; remote-coding-agent --provider agy writes it to GEMINI.md in the mirror. */
export function agyPrompt(host: string, root: string, mirror: string, home: string): string {
  return remotePrompt({
    agent: "Antigravity",
    host,
    root,
    mirror,
    home,
    names: AGY_TOOLS,
    localTools:
      "This session's permission rules deny local commands (run_command) and local file writes; local reads only see the mirror.",
    docs: "~/.gemini/GEMINI.md and the GEMINI.md and AGENTS.md files from the repository root down to the project",
    mirrored:
      "the project's .agents/ skills, rules, workflows, hooks and MCP config, this GEMINI.md and an AGENTS.md snapshot",
  });
}

/**
 * Copies the remote project's .agents/ customizations into a local mirror, makes its hooks and stdio MCP servers run
 * on the remote host, adds the harness's servers, and writes the session guidance (GEMINI.md), the instructions
 * snapshot (AGENTS.md) and the session settings.
 */
export async function syncAgy(r: Remote) {
  const { mirror, settings } = paths(r, "agy");
  const warnings = [await pull(r, AGY_CONTEXT, mirror)];
  const dot = join(mirror, ".agents");
  rewriteHooks(r, join(dot, "hooks.json"), posix.join(r.root, ".agents"));
  const { home, server, claudeJson } = await prepareHost(r, "agy");

  const forwards: number[] = [];
  const forward = (url: string) => {
    const port = localPort(url);
    if (port) forwards.push(port);
  };
  const viaUrl = (s: Json) => {
    const url = s.url ?? s.serverUrl;
    if (typeof url !== "string") return false;
    forward(url);
    return true;
  };

  // Plugins: the workspace ones came with the mirror, the enabled global ones are copied in next to them. All of their
  // servers and hooks run on the remote host, so nothing from them runs here.
  const pluginDir = join(dot, "plugins");
  const { remote, failed } = await copyPlugins(r, claudeJson.agyPlugins ?? [], pluginDir);
  const notices = failed.length ? [`Antigravity plugins not copied from ${r.host}:\n  ${failed.join("\n  ")}`] : [];
  const plugins = existsSync(pluginDir) ? readdirSync(pluginDir) : [];
  for (const name of plugins) {
    const p = remote.get(name);
    const root = p?.path ?? posix.join(r.root, ".agents", "plugins", name);
    const data = p?.dataDir ?? posix.join(home, ".gemini", "config", "plugin_data", name);
    pointAtRemote(r, join(pluginDir, name), root, data, forward);
  }
  // Global servers from the remote ~/.gemini/config/mcp_config.json start by name, so their command and env stay there.
  const global = Object.fromEntries(
    Object.entries(claudeJson.user ?? {}).map(([name, s]) => [
      name,
      viaUrl(s) ? s : sshStdio(r, { ...s, command: "node", args: [server, "mcp", r.root, name, "agy"] }),
    ]),
  );
  // Workspace servers win over global ones, as in Antigravity.
  const workspace = Object.fromEntries(
    Object.entries((readJson(join(dot, "mcp_config.json")).mcpServers ?? {}) as Record<string, Json>).map(
      ([name, s]) => {
        if (viaUrl(s) || typeof s.command !== "string") return [name, s];
        const { cwd, ...rest } = s;
        const at = typeof cwd !== "string" ? r.root : cwd.startsWith("/") ? cwd : posix.join(r.root, cwd);
        return [name, sshStdio({ host: r.host, root: at }, { ...(rest as Json), command: s.command } as never)];
      },
    ),
  );
  const h = harnessServers(r, home, server, "agy");
  const eager = (names: string[]) => Object.fromEntries(names.map((n) => [n, { eager: true }]));
  const servers = {
    ...global,
    ...workspace,
    // bash's own limit is 60 minutes; the server timeout sits above it.
    remote: { ...h.remote, timeoutSeconds: 3660, tools: eager(["bash", "context"]) },
    // The first start may download the filesystem server with npx.
    fs: { ...h.fs, timeoutSeconds: 600, tools: eager(FS_TOOLS) },
    harness: { ...h.local, tools: eager(["sync_context"]) },
  };
  // A project without .agents/ still gets the harness's servers.
  mkdirSync(dot, { recursive: true });
  writeFileSync(join(dot, "mcp_config.json"), JSON.stringify({ mcpServers: servers }, null, 2));

  // Rules: the session guidance, and the remote instruction files as they are now.
  writeFileSync(join(mirror, "GEMINI.md"), agyPrompt(r.host, r.root, mirror, home));
  const instructions = claudeJson.instructions ?? "";
  if (instructions) writeFileSync(join(mirror, "AGENTS.md"), instructions);

  // --settings replaces whole keys for the session, so the client's own lists are carried over.
  const client = readJson(join(agyConfigDir(), "settings.json"));
  const perms = (client.permissions ?? {}) as Record<string, string[] | undefined>;
  const merge = (a: unknown, b: string[]) => [...new Set([...(Array.isArray(a) ? (a as string[]) : []), ...b])];
  const session = {
    // The mirror holds a workspace .agents/mcp_config.json, which loads only in a trusted workspace.
    trustedWorkspaces: merge(client.trustedWorkspaces, [mirror]),
    permissions: { ...perms, allow: merge(perms.allow, AGY_ALLOW), deny: merge(perms.deny, AGY_DENY) },
  };
  writeFileSync(settings, JSON.stringify(session, null, 2));

  return {
    mirror,
    settings,
    home,
    instructions,
    plugins,
    notices,
    forwards: [...new Set(forwards)],
    warnings: warnings.filter(Boolean).join("\n"),
  };
}
