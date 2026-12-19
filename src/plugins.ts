import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { type Remote, sshStdio } from "./remote.ts";

type Json = Record<string, unknown>;
interface Server {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** A server that runs files from the plugin itself must stay local: those files are not on the remote host. */
const USES_PLUGIN_FILES = /\$\{CLAUDE_PLUGIN_(ROOT|DATA)\}/;

export const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

const readJson = (file: string): Json | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : undefined;

/** Expands ${VAR} and ${VAR:-default} like Claude Code does in MCP configs. */
const expand = (s: string) => s.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? "");

/** The port of an MCP URL on localhost, which needs forwarding to reach the server on the remote host. */
export function localPort(raw: string): number | undefined {
  const url = URL.canParse(expand(raw)) ? new URL(expand(raw)) : undefined;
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

/**
 * Makes the MCP servers of the plugins a session loads reach the remote host. A plugin with stdio servers gets a copy in
 * outDir whose servers start over ssh; Claude Code loads it with --plugin-dir in place of the installed one.
 * HTTP servers on localhost are reported as ports to forward over ssh. A plugin marked always is not installed on the
 * client, so it loads with --plugin-dir even when nothing in it changes.
 */
export function remotePlugins(
  r: Remote,
  outDir: string,
  plugins: { key: string; root: string; always?: boolean }[],
): { pluginDirs: string[]; forwards: number[] } {
  rmSync(outDir, { recursive: true, force: true });
  const pluginDirs: string[] = [];
  const forwards = new Set<number>();

  for (const { key, root, always } of plugins) {
    const decl = mcpDeclaration(root);
    if (!decl) {
      if (always) pluginDirs.push(root);
      continue;
    }
    let rewritten = false;
    for (const [name, server] of Object.entries(decl.servers)) {
      if (typeof server.url === "string") {
        const port = localPort(server.url);
        if (port) forwards.add(port);
      } else if (server.command && !USES_PLUGIN_FILES.test(JSON.stringify([server.command, server.args]))) {
        decl.servers[name] = sshStdio(r, { ...server, command: server.command }) as Server;
        rewritten = true;
      }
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
  return { pluginDirs, forwards: [...forwards] };
}
