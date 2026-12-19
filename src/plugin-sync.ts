/**
 * Plugin sync across Claude Code's scopes (docs/plugin-sync.md): decides, for each plugin the settings name, whether it
 * is on, which settings layer decided, and where its files come from. Pure: reads nothing and writes nothing.
 */
import { type ClientInstall, SCOPE_RANK } from "./plugins.ts";
import type { PluginInstall } from "./remote-server.mjs";

/** Settings layers in Claude Code's order, lowest first: client user, remote user, project, local. */
export type Layer = "client-user" | "user" | "project" | "local";
export const LAYERS: readonly Layer[] = ["client-user", "user", "project", "local"];

/**
 * Where an enabled plugin's files come from:
 * client: the client's own install, the same version as the remote's or the remote has none;
 * remote-cache: the remote host's install, to copy over SSH;
 * builtin: ships inside Claude Code;
 * missing: neither, so it does not load.
 */
export type Source = "client" | "remote-cache" | "builtin" | "missing";

export interface Resolved {
  key: string;
  enabled: boolean;
  /** The settings layer whose value won. */
  layer: Layer;
  source: Source;
  /** The client install to load, for source client. */
  client?: ClientInstall;
  /** The remote install to copy, for source remote-cache. */
  remote?: PluginInstall;
  /** Source client although the remote has another version that could not be used. */
  versionMismatch?: boolean;
  /**
   * The remote host's most specific install whose files are there, whatever the source: MCP servers that run the
   * plugin's own files run there, from these files. Absent when the remote's files are of another version than the
   * client's.
   */
  remoteFiles?: PluginInstall;
}

/**
 * Same files: the commits match when both are known, else the versions when both are known. When neither can be
 * compared they count as the same, so a plugin this machine has installed never gives way to code from the remote host.
 */
function sameVersion(a: { version?: string; gitCommitSha?: string }, b: { version?: string; gitCommitSha?: string }) {
  if (a.gitCommitSha && b.gitCommitSha) return a.gitCommitSha === b.gitCommitSha;
  if (a.version && b.version) return a.version === b.version;
  return true;
}

/**
 * Resolves every plugin that any layer names in enabledPlugins. The last layer that names a plugin decides whether it is
 * on. Files: the client's install when it matches the remote's most specific install or the remote has none; else the
 * remote's most specific install whose files are there; else the client's install of another version; else missing.
 */
export function resolvePlugins(
  layers: Partial<Record<Layer, { enabledPlugins?: Record<string, unknown> } | undefined>>,
  client: Record<string, ClientInstall[]>,
  remote: Record<string, PluginInstall[]>,
): Resolved[] {
  const decided = new Map<string, { enabled: boolean; layer: Layer }>();
  for (const layer of LAYERS)
    for (const [key, on] of Object.entries(layers[layer]?.enabledPlugins ?? {}))
      if (typeof on === "boolean") decided.set(key, { enabled: on, layer });

  return [...decided].map(([key, { enabled, layer }]): Resolved => {
    const base = { key, enabled, layer };
    if (key.endsWith("@builtin")) return { ...base, source: "builtin" };
    const mine = client[key]?.[0];
    const theirs = [...(remote[key] ?? [])].sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
    const copyable = theirs.find((i) => i.cached);
    if (mine && (!theirs.length || sameVersion(mine, theirs[0]))) {
      const files = copyable && sameVersion(mine, copyable) ? { remoteFiles: copyable } : {};
      return { ...base, source: "client", client: mine, ...files };
    }
    if (copyable) return { ...base, source: "remote-cache", remote: copyable, remoteFiles: copyable };
    if (mine) return { ...base, source: "client", client: mine, versionMismatch: true };
    return { ...base, source: "missing" };
  });
}
