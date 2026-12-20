import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fetchPlugin } from "./plugin-store.ts";
import { localPort, pluginServersOnRemote, subPluginPaths } from "./plugins.ts";
import { remotePrompt, type ToolNames } from "./prompt.ts";
import { q, type Remote } from "./remote.ts";
import type { CodexPlugin } from "./remote-server.mjs";
import { harnessServers, paths, prepareHost, pull, readJson, rewriteHooks } from "./sync.ts";

/** Project files Codex reads from its working directory. Instruction files go into the AGENTS.md snapshot instead. */
export const CODEX_CONTEXT = [".agents/skills", ".codex/skills", ".codex/hooks.json", ".codex/agents"];

/** A Codex agent registered for the session: its role name and its TOML file in the mirror. */
export interface CodexAgent {
  name: string;
  file: string;
}

/** The top-level part of a TOML file: everything before its first table header. */
const topLevel = (text: string) => text.split(/^\s*\[/m)[0];

/**
 * The Codex agents for the session: the remote host's personal ones, written into the mirror's .codex/user-agents/,
 * then the project's .codex/agents/, which win on a name both use. Codex loads project agents only in a trusted
 * project, which the mirror is not, so each one goes to Codex as -c agents.<name>.config_file instead. An agent that
 * starts MCP servers of its own is left out: they would start on this machine.
 */
function codexAgents(mirror: string, user: { file: string; text: string }[]) {
  const userDir = join(mirror, ".codex", "user-agents");
  const files: string[] = [];
  for (const a of user) {
    if (!SAFE_PART.test(a.file)) continue;
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, a.file), a.text);
    files.push(join(userDir, a.file));
  }
  const projectDir = join(mirror, ".codex", "agents");
  if (existsSync(projectDir)) {
    for (const f of readdirSync(projectDir)) if (f.endsWith(".toml")) files.push(join(projectDir, f));
  }
  const agents = new Map<string, CodexAgent>();
  const skipped: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const name = /^\s*name\s*=\s*(?:"([^"\\]*)"|'([^']*)')/m.exec(topLevel(text));
    const role = name?.[1] ?? name?.[2] ?? basename(file, ".toml");
    if (!/^[\w-]+$/.test(role)) skipped.push(`${basename(file)}: unusable agent name ${role}`);
    else if (/^\s*\[\s*mcp_servers\b/m.test(text) || /^\s*mcp_servers\s*[.=]/m.test(topLevel(text)))
      skipped.push(`${role}: it starts MCP servers of its own, which would run on this machine`);
    else agents.set(role, { name: role, file });
  }
  return { agents: [...agents.values()], skipped };
}

/** Codex names an MCP tool mcp__<server>__<tool>. */
export const CODEX_TOOLS: ToolNames = {
  bash: "mcp__remote__bash",
  context: "mcp__remote__context",
  fs: "mcp__fs__",
  sync: "mcp__harness__sync_context",
};

/** A value as TOML, for `codex -c key=value`. Strings use JSON escapes, which TOML basic strings share. */
export function toml(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v).replaceAll("\u007f", "\\u007f");
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(toml).join(", ")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
    return `{ ${entries.map(([k, x]) => `${key(k)} = ${toml(x)}`).join(", ")} }`;
  }
  throw new Error(`cannot write ${typeof v} as TOML`);
}

/** Where Codex keeps its configuration and plugin cache on this machine. */
export const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");

/** A name part the harness writes into Codex's plugin cache and plugin ids. */
const SAFE_PART = /^(?!\.\.?$)[\w.-]+$/;
const MANIFESTS = [".codex-plugin/plugin.json", "plugin.json", ".claude-plugin/plugin.json"];

/** The files of a plugin that name its MCP servers and hooks: the usual ones, and the ones its manifest points to. */
function pluginFiles(dir: string) {
  const mcp = [".mcp.json", "mcp.json"];
  const hooks = ["hooks/hooks.json"];
  for (const m of MANIFESTS) {
    const spec = readJson(join(dir, m));
    if (typeof spec.mcpServers === "string") mcp.push(spec.mcpServers);
    if (typeof spec.hooks === "string") hooks.push(spec.hooks);
  }
  // Each file once, however it is written ("./.mcp.json" is ".mcp.json"): a second rewrite would wrap it again.
  const files = (names: string[]) =>
    [...new Set(names.map((f) => relative(dir, join(dir, f))))].filter(
      (rel) => rel && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(join(dir, rel)),
    );
  return { mcp: files(mcp), hooks: files(hooks) };
}

/**
 * Copies the remote host's enabled Codex plugins into Codex's plugin cache on this machine, under a marketplace name of
 * the harness's own (remote-coding-<host>-<marketplace>), so the user's own installs are never touched. Their stdio MCP
 * servers and hooks are rewritten to run on the remote host, with PLUGIN_ROOT and PLUGIN_DATA set to the remote
 * folders. Each copy is fetched fresh, as the remote has it now, and swapped in at the end.
 */
async function copyCodexPlugins(r: Remote, plugins: CodexPlugin[]) {
  const ids: string[] = [];
  const failed: string[] = [];
  const forwards: number[] = [];
  const forward = (url: string) => {
    const port = localPort(url);
    if (port) forwards.push(port);
  };
  const host = r.host.replace(/[^\w-]/g, "-");
  await Promise.all(
    plugins.map(async (p) => {
      const id = `${p.name}@${p.marketplace}`;
      if (![p.name, p.marketplace, p.version].every((s) => SAFE_PART.test(s))) {
        failed.push(`${id}: unusable plugin name or version`);
        return;
      }
      const marketplace = `remote-coding-${host}-${p.marketplace}`.replace(/[^\w-]/g, "-");
      const dest = join(codexHome(), "plugins", "cache", marketplace, p.name, p.version);
      const incoming = `${dest}.incoming-${process.pid}`;
      try {
        rmSync(incoming, { recursive: true, force: true });
        await fetchPlugin(r.host, { scope: "user", installPath: p.path } as never, incoming);
        const files = pluginFiles(incoming);
        for (const f of files.mcp) pluginServersOnRemote(r, join(incoming, f), p.path, p.dataDir, forward);
        const vars = {
          PLUGIN_ROOT: p.path,
          PLUGIN_DATA: p.dataDir,
          CLAUDE_PLUGIN_ROOT: p.path,
          CLAUDE_PLUGIN_DATA: p.dataDir,
        };
        const prefix = `export ${Object.entries(vars)
          .map(([k, v]) => `${k}=${q(v)}`)
          .join(" ")}; `;
        const sub = (s: string) => subPluginPaths(s, p.path, p.dataDir);
        for (const f of files.hooks) rewriteHooks(r, join(incoming, f), prefix, sub);
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dirname(dest), { recursive: true });
        renameSync(incoming, dest);
        ids.push(`${p.name}@${marketplace}`);
      } catch (e) {
        rmSync(incoming, { recursive: true, force: true });
        failed.push(`${id}: ${(e as Error).message}`);
      }
    }),
  );
  return { ids: ids.sort(), failed, forwards: [...new Set(forwards)] };
}

/**
 * Writes the Codex profile for sessions on this mirror, <CODEX_HOME>/remote-coding-<host>-<hash>.config.toml, and
 * returns its name for `codex -p`. It trusts the mirror, the harness's own directory, so Codex does not ask, and turns
 * on the plugins copied from the remote host. A profile is the one place this can go for a session: `-c` cannot name
 * a project whose path has a dot in it. config.toml is never written.
 */
function writeProfile(r: Remote, mirror: string, ids: string[]): string {
  const name = `remote-coding-${r.host.replace(/[^\w-]/g, "-")}-${createHash("sha256").update(mirror).digest("hex").slice(0, 8)}`;
  const body = [
    `# Written by remote-coding-agent --provider codex for ${r.host}:${r.root} on each start: trusts its mirror and turns on the plugins copied`,
    "# from that host.",
    "",
    // Codex keys projects by the native path: backslashes on Windows.
    `[projects.${toml(resolve(mirror))}]`,
    'trust_level = "trusted"',
    ...ids.flatMap((id) => ["", `[plugins.${toml(id)}]`, "enabled = true"]),
  ];
  mkdirSync(codexHome(), { recursive: true });
  writeFileSync(join(codexHome(), `${name}.config.toml`), `${body.join("\n")}\n`);
  return name;
}

/**
 * Copies the remote project's Codex skills and hooks into a local mirror, writes the remote instruction files there as
 * one AGENTS.md, and returns the MCP servers for the session. Hooks run on the remote host.
 */
export async function syncCodex(r: Remote) {
  const { mirror } = paths(r, "codex");
  const warnings = [await pull(r, CODEX_CONTEXT, mirror)];
  rewriteHooks(r, join(mirror, ".codex", "hooks.json"));
  const { home, server, claudeJson } = await prepareHost(r, "codex");
  const instructions = claudeJson.instructions ?? "";
  // Codex loads AGENTS.md from its working directory; pull has emptied the mirror, so an old snapshot is gone.
  if (instructions) writeFileSync(join(mirror, "AGENTS.md"), instructions);
  const copied = await copyCodexPlugins(r, claudeJson.codexPlugins ?? []);
  const profile = writeProfile(r, mirror, copied.ids);
  const { agents, skipped } = codexAgents(mirror, claudeJson.codexAgents ?? []);
  const notices = [
    ...(copied.failed.length ? [`Codex plugins not copied from ${r.host}:\n  ${copied.failed.join("\n  ")}`] : []),
    ...(skipped.length ? [`Codex agents left out:\n  ${skipped.join("\n  ")}`] : []),
  ];
  const h = harnessServers(r, home, server, "codex");
  // The harness's own tools need no approval prompt, as remote-coding-agent does for mcp__remote and mcp__fs.
  const approve = { default_tools_approval_mode: "approve" };
  const servers: Record<string, Record<string, unknown>> = {
    // bash's own limit is 60 minutes; the per-call timeout sits above it so Codex does not abort first.
    remote: { ...h.remote, startup_timeout_sec: 60, tool_timeout_sec: 3660, ...approve },
    // The first start may download the filesystem server with npx.
    fs: { ...h.fs, startup_timeout_sec: 180, tool_timeout_sec: 600, ...approve },
    harness: { ...h.local, startup_timeout_sec: 60, tool_timeout_sec: 600, ...approve },
  };
  return {
    mirror,
    home,
    servers,
    instructions,
    plugins: copied.ids,
    profile,
    agents,
    notices,
    forwards: copied.forwards,
    warnings: warnings.filter(Boolean).join("\n"),
  };
}

/** The session prompt for Codex. */
export function codexPrompt(host: string, root: string, mirror: string, home: string): string {
  return remotePrompt({
    agent: "Codex",
    host,
    root,
    mirror,
    home,
    names: CODEX_TOOLS,
    localTools:
      "Your local shell tool is turned off for this session. Do not use apply_patch or any other local edit: it would change the local mirror, not the project.",
    docs: "~/.codex/AGENTS.md and the AGENTS.md files from the repository root down to the project",
    mirrored: "the project's .agents/skills, .codex/skills and .codex/hooks.json, and an AGENTS.md snapshot",
  });
}

/**
 * codex arguments that make the session work on the remote project: the local shell off, the harness prompt as
 * developer instructions, and the MCP servers, all as -c overrides that last for this session only, and the profile
 * that turns on the remote's plugins, and the remote's agents as roles.
 */
/** Whether codex arguments choose a profile of their own; Codex takes one. */
export const hasProfile = (extra: string[]) =>
  extra.some((a) => a === "-p" || a === "--profile" || a.startsWith("--profile="));

export function codexArgs(
  servers: Record<string, unknown>,
  prompt: string,
  extra: string[] = [],
  {
    profile,
    agents = [],
    yolo = false,
    print,
  }: { profile?: string; agents?: CodexAgent[]; yolo?: boolean; print?: string } = {},
): string[] {
  // --print runs one turn with codex exec, after any exec options the user gave.
  const given =
    print === undefined
      ? extra
      : extra[0] === "exec" || extra[0] === "e"
        ? [...extra, print]
        : ["exec", ...extra, print];
  // codex exec refuses a directory outside a git repository unless told otherwise; the mirror is one.
  const sub = given[0] === "exec" || given[0] === "e";
  const rest =
    sub && !given.includes("--skip-git-repo-check") ? [given[0], "--skip-git-repo-check", ...given.slice(1)] : given;
  return [
    // The profile turns on the plugins copied from the remote host, unless the user chose a profile of their own.
    ...(profile && !hasProfile(extra) ? ["-p", profile] : []),
    // --yolo: no approval prompts, and the mirrored hooks run without Codex's per-hook trust.
    ...(yolo ? ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"] : []),
    // view_image would show local files, and the mirror holds none; remote images come through mcp__fs__read_media_file.
    ...["--disable", "shell_tool", "--disable", "view_image"],
    ...["-c", `developer_instructions=${toml(prompt)}`],
    // The snapshot can be longer than Codex's default 32 KiB for project docs.
    ...["-c", "project_doc_max_bytes=262144"],
    ...Object.entries(servers).flatMap(([name, s]) => ["-c", `mcp_servers.${name}=${toml(s)}`]),
    // The remote's agents, as roles for this session; their files are in the mirror.
    ...agents.flatMap((a) => ["-c", `agents.${a.name}.config_file=${toml(a.file)}`]),
    ...rest,
  ];
}
