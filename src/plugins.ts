import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, relative, resolve } from "node:path";
import { type Remote, sshStdio } from "./remote.ts";

type Json = Record<string, unknown>;
export interface Server {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** A server that runs files from the plugin itself must stay local: those files are not on the remote host. */
const USES_PLUGIN_FILES = /\$\{(CLAUDE_)?PLUGIN_(ROOT|DATA)\}/;

export const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

const readJson = (file: string): Json | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : undefined;

/** Expands ${VAR} and ${VAR:-default} like Claude Code does in MCP configs. */
/** Plus ${user_config.KEY} from a plugin's options, as Claude Code expands it in a plugin's MCP config. */
const expand = (s: string, options: Record<string, unknown> = {}) =>
  s
    .replace(/\$\{user_config\.([\w-]+)\}/g, (_, k) => String(options[k] ?? ""))
    .replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? "");

/**
 * The port of an MCP URL on localhost, which needs forwarding to reach the server on the remote host. options are the
 * plugin's option values, for a URL that names one.
 */
export function localPort(raw: string, options?: Record<string, unknown>): number | undefined {
  const s = expand(raw, options);
  const url = URL.canParse(s) ? new URL(s) : undefined;
  return url && LOCAL_HOSTS.has(url.hostname) && url.port ? Number(url.port) : undefined;
}

/** The file that declares a plugin's MCP servers, and the object inside it that holds them. */
function mcpDeclaration(root: string): { file: string; json: Json; servers: Record<string, Server> } | undefined {
  const manifestFile = join(root, ".claude-plugin", "plugin.json");
  const declared = readJson(manifestFile)?.mcpServers;
  if (declared && typeof declared === "object") {
    const json = readJson(manifestFile) as Json;
    return { file: manifestFile, json, servers: json.mcpServers as Record<string, Server> };
  }
  const file = join(root, typeof declared === "string" ? declared : ".mcp.json");
  const json = readJson(file);
  if (!json) return undefined;
  return { file, json, servers: (json.mcpServers ?? json) as Record<string, Server> };
}

/** A path in a form that compares equal for the same directory; Windows paths ignore case. */
export const pathKey = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

/** One install of a plugin on the client whose files are on disk. */
export interface ClientInstall {
  scope: string;
  root: string;
  version?: string;
  gitCommitSha?: string;
}

/**
 * The client's plugin installs, by plugin@marketplace key: user scope, plus project and local scope installs made for
 * projectDir, since Claude Code loads those too in a session there. Most specific first: local, project, user.
 */
export function clientInstalls(projectDir?: string): Record<string, ClientInstall[]> {
  const installed = (readJson(join(configDir(), "plugins", "installed_plugins.json"))?.plugins ?? {}) as Record<
    string,
    { scope?: string; installPath?: string; projectPath?: string; version?: string; gitCommitSha?: string }[]
  >;
  const dir = projectDir === undefined ? undefined : pathKey(projectDir);
  const out: Record<string, ClientInstall[]> = {};
  for (const [key, installs] of Object.entries(installed)) {
    const mine = installs
      .filter(
        (i) =>
          i.installPath &&
          existsSync(i.installPath) &&
          (i.scope === "user" || (dir !== undefined && i.projectPath !== undefined && pathKey(i.projectPath) === dir)),
      )
      .map((i) => ({
        scope: i.scope ?? "user",
        root: i.installPath as string,
        ...(i.version ? { version: i.version } : {}),
        ...(i.gitCommitSha ? { gitCommitSha: i.gitCommitSha } : {}),
      }))
      .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
    if (mine.length) out[key] = mine;
  }
  return out;
}

/** Install scopes, most specific first. */
export const SCOPE_RANK: Record<string, number> = { local: 0, project: 1, user: 2 };

/** The root of each installed plugin the client loads in projectDir, by plugin@marketplace key. */
export function installedPlugins(projectDir?: string): Record<string, string> {
  return Object.fromEntries(Object.entries(clientInstalls(projectDir)).map(([key, [first]]) => [key, first.root]));
}

/** Whether a plugin runs language servers: lspServers in its manifest, or a .lsp.json at its root. */
export function hasLsp(root: string): boolean {
  return (
    readJson(join(root, ".claude-plugin", "plugin.json"))?.lspServers !== undefined ||
    existsSync(join(root, ".lsp.json"))
  );
}

/** A plugin a session loads, and where its files and data directory are on the remote host, when it has them there. */
export interface SessionPlugin {
  key: string;
  root: string;
  /** Not installed on the client: loads with --plugin-dir even when nothing in it changes. */
  always?: boolean;
  remoteRoot?: string;
  remoteData?: string;
}

/** A plugin's option defaults, from the userConfig of its manifest. */
export function optionDefaults(root: string): Record<string, unknown> {
  const declared = (readJson(join(root, ".claude-plugin", "plugin.json"))?.userConfig ?? {}) as Record<
    string,
    { default?: unknown }
  >;
  return Object.fromEntries(Object.entries(declared).map(([k, v]) => [k, v?.default]));
}

/**
 * Makes the MCP servers of the plugins a session loads reach the remote host. A plugin with stdio servers gets a copy in
 * outDir whose servers start over ssh; Claude Code loads it with --plugin-dir in place of the installed one.
 * A server that runs the plugin's own files (${CLAUDE_PLUGIN_ROOT}, ${CLAUDE_PLUGIN_DATA}) runs on the remote host from
 * the remote install's files when the remote has them, and on the client otherwise; localServers names the latter.
 * HTTP servers on localhost are reported as ports to forward over ssh.
 */
export function remotePlugins(
  r: Remote,
  outDir: string,
  plugins: SessionPlugin[],
  /** A plugin's option values by the id it loads under: <name>@inline for one loaded with --plugin-dir. */
  optionsOf: (id: string, root: string) => Record<string, unknown> = (_, root) => optionDefaults(root),
): { pluginDirs: string[]; forwards: number[]; localServers: string[] } {
  rmSync(outDir, { recursive: true, force: true });
  const pluginDirs: string[] = [];
  const forwards = new Set<number>();
  const localServers: string[] = [];

  for (const { key, root, always, remoteRoot, remoteData } of plugins) {
    const decl = mcpDeclaration(root);
    if (!decl) {
      if (always) pluginDirs.push(root);
      continue;
    }
    let rewritten = false;
    const urls: string[] = [];
    for (const [name, server] of Object.entries(decl.servers)) {
      if (typeof server.url === "string") {
        urls.push(server.url);
      } else if (server.command && !USES_PLUGIN_FILES.test(JSON.stringify([server.command, server.args, server.env]))) {
        decl.servers[name] = sshStdio(r, { ...server, command: server.command }) as Server;
        rewritten = true;
      } else if (server.command && remoteRoot && remoteData) {
        decl.servers[name] = sshStdio(r, {
          ...onRemoteFiles(server as Server & { command: string }, remoteRoot, remoteData),
        }) as Server;
        rewritten = true;
      } else if (server.command) {
        localServers.push(`${key}: ${name}`);
      }
    }
    // A plugin loaded with --plugin-dir has the id <name>@inline, and Claude Code fills its URLs from that id's options.
    const name = key.includes("@") ? key.slice(0, key.lastIndexOf("@")) : key;
    const options = optionsOf(always || rewritten ? `${name}@inline` : key, root);
    for (const url of urls) {
      const port = localPort(url, options);
      if (port) forwards.add(port);
    }
    if (!rewritten) {
      if (always) pluginDirs.push(root);
      continue;
    }
    const copy = join(outDir, key.split("@")[0]);
    cpSync(root, copy, { recursive: true });
    writeFileSync(join(copy, relative(root, decl.file)), JSON.stringify(decl.json, null, 2));
    pluginDirs.push(copy);
  }
  return { pluginDirs, forwards: [...forwards], localServers };
}

/**
 * Points one MCP config file of a plugin copied from the remote host at the remote install, in place: stdio servers run
 * over SSH there (see onRemoteFiles), a relative cwd from the plugin root and none from the project, and URLs on
 * localhost go to forward for a tunnel. Takes { mcpServers: {...} } and the flat map Claude plugins also use.
 */
export function pluginServersOnRemote(
  r: Remote,
  file: string,
  root: string,
  data: string,
  forward: (url: string) => void,
): void {
  if (!existsSync(file)) return;
  const spec = JSON.parse(readFileSync(file, "utf8")) as Json;
  const servers = (spec.mcpServers && typeof spec.mcpServers === "object" ? spec.mcpServers : spec) as Record<
    string,
    unknown
  >;
  const sub = (s: string) => subPluginPaths(s, root, data);
  for (const [key, value] of Object.entries(servers)) {
    if (!value || typeof value !== "object") continue;
    const s = value as Json;
    const url = s.url ?? s.serverUrl;
    if (typeof url === "string") {
      forward(sub(url));
      continue;
    }
    if (typeof s.command !== "string") continue;
    const { cwd, ...rest } = s;
    const dir = typeof cwd === "string" ? sub(cwd) : undefined;
    const at = dir === undefined ? r.root : dir.startsWith("/") ? dir : posix.join(root, dir);
    const wrapped = onRemoteFiles({ ...rest, command: s.command } as Server & { command: string }, root, data);
    servers[key] = sshStdio({ host: r.host, root: at }, wrapped as never);
  }
  writeFileSync(file, JSON.stringify(spec, null, 2));
}

/** Replaces the plugin path placeholders, Claude Code's and the plain ones Codex and Antigravity use. */
export const subPluginPaths = (s: string, root: string, data: string) =>
  s.replace(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/g, () => root).replace(/\$\{(?:CLAUDE_)?PLUGIN_DATA\}/g, () => data);

/**
 * A server that runs the plugin's own files, pointed at the remote install: the placeholders become the remote paths, and
 * the server gets them as PLUGIN_ROOT and PLUGIN_DATA, and the CLAUDE_ names, too, as the agents would set them. The data
 * directory is created first, as the agents do.
 */
export function onRemoteFiles(
  server: Server & { command: string },
  root: string,
  data: string,
): Server & { command: string } {
  const sub = (s: string) => subPluginPaths(s, root, data);
  const env = Object.fromEntries(Object.entries(server.env ?? {}).map(([k, v]) => [k, sub(v)]));
  const paths = { PLUGIN_ROOT: root, PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data };
  return {
    ...server,
    command: "sh",
    args: ["-c", 'mkdir -p "$PLUGIN_DATA" && exec "$@"', "sh", sub(server.command), ...(server.args ?? []).map(sub)],
    env: { ...env, ...paths },
  };
}
