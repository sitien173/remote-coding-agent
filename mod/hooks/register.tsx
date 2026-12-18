// The remote-status mod for claude-remote sessions:
// - a row above the prompt with the remote host, path, git branch, worktree and tmux windows, from the
//   <mirror>.status.json that claude-remote keeps current over one SSH connection;
// - a "Remote files" pane with the remote project's file tree and git status, listed through
//   mcp__remote__bash, which runs on the remote host over the session's open connection.
// The session's working directory is the mirror, so a session without that file is not a claude-remote one.
import type { EngineInterface, Register, RenderNode } from "claude-code";
import { atom, read, update } from "claude-code";
import type { Entry, RemoteStatus, Tree } from "../types";

const PANE = "remote-files";
const status = atom({ plugin: "remote-status", key: "status" } as const, null);
const EMPTY: Tree = { dirs: {}, expanded: [""], git: {}, isLoading: false };
const tree = atom({ plugin: "remote-status", key: "tree" } as const, EMPTY);

/** Quotes a string for a POSIX shell. */
const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * One remote shell script for the git status of the project and the listing of each directory. Sections start
 * with @@GIT and @@DIR <path>; output before the first marker, such as a shell warning, is skipped.
 */
function script(dirs: string[]): string {
  const list = dirs.map(
    (d) =>
      `printf '@@DIR %s\n' ${q(d)}; (cd -- ${q(d || ".")} && find . -mindepth 1 -maxdepth 1 ! -name .git -printf '%y\t%s\t%f\n' 2>/dev/null | head -n 1000; find . -mindepth 1 -maxdepth 1 ! -name .git -printf '%P\n' 2>/dev/null | git check-ignore --stdin 2>/dev/null | sed 's/^/i\t/')`,
  );
  return [
    "printf '@@GIT\\n'",
    "git status --short --untracked-files=all --no-renames -- . 2>/dev/null | head -n 5000",
    ...list,
  ].join("\n");
}

/** Parses script()'s output into git codes and directory listings. */
function parse(text: string): { git: Record<string, string>; dirs: Record<string, Entry[]> } {
  const git: Record<string, string> = {};
  const dirs: Record<string, Entry[]> = {};
  const ignored = new Set<string>();
  let section: string | undefined;
  for (const line of text.split("\n")) {
    if (line === "@@GIT") section = "@@GIT";
    else if (line.startsWith("@@DIR ")) {
      section = line.slice(6);
      dirs[section] = [];
    } else if (section === "@@GIT" && line.length > 3) {
      git[line.slice(3).replace(/^"|"$/g, "")] = line.slice(0, 2).trim();
    } else if (section !== undefined && section !== "@@GIT" && line) {
      const [type, size, ...name] = line.split("\t");
      if (type === "i") ignored.add(`${section}\0${[size, ...name].join("\t")}`);
      else (dirs[section] ??= []).push({ name: name.join("\t"), isDir: type === "d", size: Number(size) || 0 });
    }
  }
  for (const [dir, entries] of Object.entries(dirs)) {
    for (const entry of entries) entry.isIgnored = ignored.has(`${dir}\0${entry.name}`);
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  }
  return { git, dirs };
}

/** The text of a tool call's answer, whatever shape the MCP result took. A refusal throws. */
function textOf(answer: unknown): string {
  type Blocks = { text?: string }[];
  const a = answer as { deny?: string; text?: string; content?: Blocks; result?: string | { content?: Blocks } };
  if (a.deny) throw new Error(a.deny);
  const join = (blocks?: Blocks) => blocks?.map((b) => b.text ?? "").join("");
  if (typeof a.text === "string") return a.text;
  if (typeof a.result === "string") return a.result;
  return join(a.content) ?? join(a.result?.content) ?? "";
}

/** A full refresh under way; another one asked meanwhile shares it. */
let running: Promise<void> | undefined;

function refresh($: EngineInterface, only?: string[]): Promise<void> {
  if (only) return load($, only);
  running ??= load($).finally(() => {
    running = undefined;
  });
  return running;
}

// Lists the given directories, or all expanded ones, and refreshes git status, in one remote call.
async function load($: EngineInterface, only?: string[]) {
  try {
    const current = await read($, tree);
    const dirs = only ?? current.expanded;
    await update($, tree, (t) => ({ ...t, isLoading: true }));
    const result = await $.tool.call({ tool: "mcp__remote__bash", command: script(dirs), timeout_ms: 30_000 });
    const { git, dirs: listed } = parse(textOf(result));
    await update($, tree, (t) => ({
      ...t,
      git,
      dirs: only ? { ...t.dirs, ...listed } : listed,
      error: undefined,
      isLoading: false,
    }));
  } catch (err) {
    // Shown in the pane; a refresh that outlives the session has nowhere to report and stops here.
    const message = err instanceof Error ? err.message : String(err);
    // At session start the MCP servers are still connecting; the status poll tries again.
    const error = /no tool named/.test(message) ? undefined : message;
    await update($, tree, (t) => ({ ...t, error, isLoading: false })).catch(() => {});
  }
}

async function toggle($: EngineInterface, dir: string) {
  const t = await read($, tree);
  if (t.expanded.includes(dir)) {
    await update($, tree, (x) => ({ ...x, expanded: x.expanded.filter((d) => d !== dir && !d.startsWith(`${dir}/`)) }));
    return;
  }
  await update($, tree, (x) => ({ ...x, expanded: [...x.expanded, dir] }));
  if (!t.dirs[dir]) await refresh($, [dir]);
}

export const register: Register = (on) => {
  let isRemote = false;

  on("session.start", async ($, e, next) => {
    const file = `${e.cwd}.status.json`;
    let last = "";
    const poll = async () => {
      let text: string;
      try {
        text = await $.fs.read(file);
      } catch {
        return; // not a claude-remote session, or the watcher has not written yet
      }
      if (isRemote) {
        const t = await read($, tree);
        if (!t.dirs[""] && !t.isLoading && !t.error) void refresh($);
      }
      if (text === last) return;
      const isFirst = last === "";
      last = text;
      try {
        const parsed = JSON.parse(text) as RemoteStatus;
        const before = await read($, status);
        await update($, status, () => parsed);
        // The branch or the number of changes moved: the tree's git marks are stale.
        if (!isFirst && (before?.branch !== parsed.branch || before?.dirty !== parsed.dirty)) void refresh($);
      } catch {}
    };
    await poll();
    $.clock.every(2000, poll);
    isRemote = last !== "";
    if (isRemote) {
      await $.command.register({ name: "files", description: "Show the remote project's files in a pane" });
      void $.ui.open({ id: PANE, title: "Remote files" });
    }
    return next(e);
  });

  on("command.run", { command: "files" }, async ($) => {
    await $.ui.open({ id: PANE, title: "Remote files" });
    void refresh($);
    return { text: "Remote files pane opened." };
  });

  // Claude may have changed files: refresh what the pane shows.
  on("turn.complete", async ($, e, next) => {
    if (isRemote) void refresh($);
    return next(e);
  });

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e);
    const t = await read($, tree);
    const s = await read($, status);
    const changed = (path: string) =>
      Object.keys(t.git).some((p) => p === path || p.startsWith(`${path}/`));
    const mark = (code: string | undefined) =>
      code === "??" ? <Text color="green">U</Text>
      : code?.includes("D") ? <Text color="red">D</Text>
      : code?.includes("A") ? <Text color="green">A</Text>
      : code ? <Text color="yellow">{code[0]}</Text>
      : null;

    const rows: RenderNode[] = [];
    const walk = (dir: string, depth: number) => {
      for (const entry of t.dirs[dir] ?? []) {
        if (rows.length >= 2000) return;
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        const indent = "  ".repeat(depth);
        if (entry.isDir) {
          const open = t.expanded.includes(path);
          rows.push(
            <Button key={`row:${path}`} onPress={() => toggle($, path)}>
              <Text>
                {indent}
                {open ? "▾ " : "▸ "}
              </Text>
              <Text color="cyan" dimColor={entry.isIgnored}>
                {entry.name}/
              </Text>
              {changed(path) ? <Text color="yellow"> ●</Text> : null}
            </Button>,
          );
          if (open) walk(path, depth + 1);
        } else {
          rows.push(
            <Box key={`row:${path}`} gap="sm">
              <Text dimColor={entry.isIgnored}>
                {indent}
                {"  "}
                {entry.name}
              </Text>
              {mark(t.git[path])}
            </Box>,
          );
        }
      }
    };
    walk("", 0);

    return (
      <Box flexDirection="column">
        <Box gap="sm">
          <Text color="cyan">{s ? `${s.host}:${s.path}` : "remote"}</Text>
          {s?.branch ? <Text color="green">⎇ {s.branch}</Text> : null}
          <Button key="refresh" label={t.isLoading ? "…" : "Refresh"} onPress={() => refresh($)} />
          <Button
            key="collapse"
            label="Collapse"
            onPress={() => update($, tree, (x) => ({ ...x, expanded: [""] }))}
          />
        </Box>
        {t.error ? <Text color="red">{t.error}</Text> : null}
        {!t.dirs[""] && !t.error ? <Text dimColor>Waiting for the remote connection…</Text> : null}
        {rows}
      </Box>
    );
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    if (!s || e.props.hasSurvey) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const ahead = s.ahead ? ` ↑${s.ahead}` : "";
    const behind = s.behind ? ` ↓${s.behind}` : "";
    return (
      <Box gap="sm">
        <Text dimColor>⇄</Text>
        <Text color="cyan">
          {s.host}:{s.path}
        </Text>
        {s.branch ? (
          <Text color="green">
            ⎇ {s.branch}
            {ahead}
            {behind}
          </Text>
        ) : null}
        {s.dirty ? <Text color="yellow">●{s.dirty}</Text> : null}
        {s.worktree ? <Text color="magenta">worktree {s.worktree}</Text> : null}
        {s.tmux ? (
          <Text dimColor>
            tmux {s.tmuxSession}: {s.tmux}
          </Text>
        ) : null}
        {s.offline ? <Text color="red">offline</Text> : null}
      </Box>
    );
  });
};
