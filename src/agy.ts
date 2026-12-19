import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { localPort } from "./plugins.ts";
import { remotePrompt, type ToolNames } from "./prompt.ts";
import { q, type Remote, sshStdio } from "./remote.ts";
import { harnessServers, type Json, paths, prepareHost, pull, readJson } from "./sync.ts";

/**
 * Workspace customizations Antigravity reads from .agents/ in its working directory. Instruction files (GEMINI.md,
 * AGENTS.md) go into a snapshot instead. skills.json and plugins.json are left out: their paths point into the project,
 * which the mirror does not hold.
 */
export const AGY_CONTEXT = [
  ".agents/skills",
  ".agents/rules",
  ".agents/workflows",
  ".agents/hooks.json",
  ".agents/mcp_config.json",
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

/** Makes every command hook in a mirrored .agents/hooks.json run on the remote host, in the remote .agents/. */
function rewriteHooks(r: Remote, file: string): void {
  if (!existsSync(file)) return;
  const spec = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
  const cwd = posix.join(r.root, ".agents");
  const fix = (h: unknown) => {
    const hook = h as { type?: string; command?: unknown } | null;
    if (hook && typeof hook.command === "string" && (hook.type ?? "command") === "command") {
      hook.command = hookCommand(r, cwd, hook.command);
    }
  };
  // Grouped events (PreToolUse, PostToolUse) wrap handlers in { matcher, hooks }; the others list handlers directly.
  for (const named of Object.values(spec)) {
    for (const list of Object.values(named ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        fix(item);
        for (const h of (item as { hooks?: unknown[] })?.hooks ?? []) fix(h);
      }
    }
  }
  writeFileSync(file, JSON.stringify(spec, null, 2));
}

/** The session prompt for Antigravity; agy-remote writes it to GEMINI.md in the mirror. */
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
  rewriteHooks(r, join(dot, "hooks.json"));
  const { home, server, claudeJson } = await prepareHost(r, "agy");

  const forwards: number[] = [];
  const viaUrl = (s: Json) => {
    const url = s.url ?? s.serverUrl;
    if (typeof url !== "string") return false;
    const port = localPort(url);
    if (port) forwards.push(port);
    return true;
  };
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
    forwards: [...new Set(forwards)],
    warnings: warnings.filter(Boolean).join("\n"),
  };
}
