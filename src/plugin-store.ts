/**
 * The client side of the plugin sync (docs/plugin-sync.md): a store of plugins copied from remote hosts' plugin caches,
 * shared by all mirrors and keyed by plugin and revision, and the approvals a person gave before any of them loads.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { configDir, pathKey } from "./plugins.ts";
import { q, run, setting } from "./remote.ts";
import type { PluginInstall } from "./remote-server.mjs";

/** A plugin from a remote host that needs a person's approval before it loads on the client. */
export interface Pending {
  key: string;
  revision: string;
  /** The marketplace's source as the remote host knows it, without credentials. */
  marketplace: unknown;
  host: string;
  /** The remote install scope it comes from: user, project or local. */
  scope: string;
}

interface Approval {
  key: string;
  revision: string;
  marketplace: string;
  host: string;
  approvedAt: string;
}

/** Where mirrors, the plugin store and plugin approvals live: REMOTE_CODING_HOME, or ~/.remote-coding-agent. */
export const toolHome = () => setting("HOME") ?? join(homedir(), ".remote-coding-agent");
/** Homes of earlier names: nothing reads their mirrors any more. */
const LEGACY_HOMES = [".claude-remote", ".remote-coding-tool-cli", ".remote-coding-agent-cli"];

/**
 * The approvals file. Approvals given under an earlier name, in ~/.remote-coding-agent-cli or ~/.remote-coding-tool-cli,
 * are copied over once, so a plugin approved there need not be approved again.
 */
function trustFile(): string {
  const file = join(toolHome(), "plugin-trust.json");
  const old = [".remote-coding-agent-cli", ".remote-coding-tool-cli"]
    .map((dir) => join(homedir(), dir, "plugin-trust.json"))
    .find((f) => existsSync(f));
  if (!setting("HOME") && !existsSync(file) && old) {
    mkdirSync(toolHome(), { recursive: true });
    copyFileSync(old, file);
  }
  return file;
}
const safe = (s: string) => s.replace(/[^\w.-]+/g, "_");

/** The commit when the remote knows it, else the version. */
export const revision = (i: PluginInstall) => i.gitCommitSha ?? i.version ?? "unversioned";

/** JSON with sorted keys, so the same source always compares equal. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

function approvals(): Approval[] {
  try {
    return (JSON.parse(readFileSync(trustFile(), "utf8")) as { approved?: Approval[] }).approved ?? [];
  } catch {
    return [];
  }
}

/** Approved: the same plugin at the same revision, from a marketplace with the same source. */
export function isApproved(p: Omit<Pending, "host" | "scope">): boolean {
  const marketplace = stable(p.marketplace);
  return approvals().some((a) => a.key === p.key && a.revision === p.revision && a.marketplace === marketplace);
}

/** Records approvals for these plugins. */
export function approve(pending: Pending[]): void {
  const approved = approvals();
  const now = new Date().toISOString();
  for (const p of pending)
    if (!isApproved(p))
      approved.push({
        key: p.key,
        revision: p.revision,
        marketplace: stable(p.marketplace),
        host: p.host,
        approvedAt: now,
      });
  mkdirSync(toolHome(), { recursive: true });
  writeFileSync(trustFile(), JSON.stringify({ approved }, null, 2));
}

/** Where a plugin revision lives in the store. */
export function storePath(key: string, rev: string): string {
  const at = key.lastIndexOf("@");
  const [name, marketplace] = at < 0 ? [key, "unknown"] : [key.slice(0, at), key.slice(at + 1)];
  return join(toolHome(), "plugins", safe(marketplace), safe(name), safe(rev));
}

/**
 * Copies a plugin from the remote host's cache into dest, once: a revision already in the store is not sent again.
 * Symlinks are followed. A failed copy leaves nothing behind, so no partial plugin ever loads.
 */
export async function fetchPlugin(host: string, install: PluginInstall, dest: string): Promise<void> {
  if (existsSync(dest)) return;
  if (!install.installPath) throw new Error("the remote install has no path");
  const res = await run({ host, root: "" }, `tar -C ${q(install.installPath)} -czhf - .`);
  if (res.code !== 0 || !res.stdout.length)
    throw new Error(`copy failed (exit ${res.code}): ${res.stderr.toString("utf8").trim()}`);
  const tmp = `${dest}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", "-"], { cwd: tmp, input: res.stdout });
  if (tar.status !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`tar extract failed: ${tar.stderr}`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(tmp, dest);
}

/** A project or local scope install record that Claude Code keeps for a mirror directory that is gone. */
export interface StaleInstall {
  key: string;
  scope: string;
  projectPath: string;
  reason: string;
}

const installsFile = () => join(configDir(), "plugins", "installed_plugins.json");
type InstallsJson = { plugins?: Record<string, { scope?: string; projectPath?: string }[]> };

/**
 * Install records for mirrors that no longer exist: those under the homes of earlier names (~/.claude-remote,
 * ~/.remote-coding-tool-cli), which no version uses, and those under the current mirror directory whose mirror is gone. Records for any other directory are not touched.
 */
export function staleMirrorInstalls(): StaleInstall[] {
  let json: InstallsJson;
  try {
    json = JSON.parse(readFileSync(installsFile(), "utf8"));
  } catch {
    return [];
  }
  const under = (p: string, root: string) => p.startsWith(pathKey(root) + sep);
  const legacy = LEGACY_HOMES.map((d) => join(homedir(), d));
  const stale: StaleInstall[] = [];
  for (const [key, installs] of Object.entries(json.plugins ?? {}))
    for (const { scope, projectPath } of installs) {
      if ((scope !== "project" && scope !== "local") || !projectPath) continue;
      const p = pathKey(projectPath);
      const old = legacy.find((d) => under(p, d));
      if (old) stale.push({ key, scope, projectPath, reason: `old ~/${basename(old)} mirror` });
      else if (under(p, toolHome()) && !existsSync(projectPath))
        stale.push({ key, scope, projectPath, reason: "mirror no longer exists" });
    }
  return stale;
}

/** Removes these records from Claude Code's installs file, after copying it beside itself. Returns the copy's path. */
export function removeInstalls(stale: StaleInstall[]): string {
  const file = installsFile();
  const text = readFileSync(file, "utf8");
  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  writeFileSync(backup, text);
  const json = JSON.parse(text) as InstallsJson;
  const plugins = json.plugins ?? {};
  for (const key of Object.keys(plugins)) {
    plugins[key] = plugins[key].filter(
      (i) => !stale.some((s) => s.key === key && s.scope === i.scope && s.projectPath === i.projectPath),
    );
    if (!plugins[key].length) delete plugins[key];
  }
  writeFileSync(file, JSON.stringify(json, null, 2));
  return backup;
}
