import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { remotePrompt, type ToolNames } from "./prompt.ts";
import type { Remote } from "./remote.ts";
import { harnessServers, paths, prepareHost, pull, rewriteHooks } from "./sync.ts";

/** Project files Codex reads from its working directory. Instruction files go into the AGENTS.md snapshot instead. */
export const CODEX_CONTEXT = [".agents/skills", ".codex/skills", ".codex/hooks.json"];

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
  const h = harnessServers(r, home, server, "codex");
  // The harness's own tools need no approval prompt, as claude-remote does for mcp__remote and mcp__fs.
  const approve = { default_tools_approval_mode: "approve" };
  const servers: Record<string, Record<string, unknown>> = {
    // bash's own limit is 60 minutes; the per-call timeout sits above it so Codex does not abort first.
    remote: { ...h.remote, startup_timeout_sec: 60, tool_timeout_sec: 3660, ...approve },
    // The first start may download the filesystem server with npx.
    fs: { ...h.fs, startup_timeout_sec: 180, tool_timeout_sec: 600, ...approve },
    harness: { ...h.local, startup_timeout_sec: 60, tool_timeout_sec: 600, ...approve },
  };
  return { mirror, home, servers, instructions, warnings: warnings.filter(Boolean).join("\n") };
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
 * developer instructions, and the MCP servers, all as -c overrides that last for this session only.
 */
export function codexArgs(servers: Record<string, unknown>, prompt: string, extra: string[] = []): string[] {
  // codex exec refuses a directory outside a git repository unless told otherwise; the mirror is one.
  const sub = extra[0] === "exec" || extra[0] === "e";
  const rest =
    sub && !extra.includes("--skip-git-repo-check") ? [extra[0], "--skip-git-repo-check", ...extra.slice(1)] : extra;
  return [
    // view_image would show local files, and the mirror holds none; remote images come through mcp__fs__read_media_file.
    ...["--disable", "shell_tool", "--disable", "view_image"],
    ...["-c", `developer_instructions=${toml(prompt)}`],
    // The snapshot can be longer than Codex's default 32 KiB for project docs.
    ...["-c", "project_doc_max_bytes=262144"],
    ...Object.entries(servers).flatMap(([name, s]) => ["-c", `mcp_servers.${name}=${toml(s)}`]),
    ...rest,
  ];
}
