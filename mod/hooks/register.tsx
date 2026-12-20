// The remote-status mod for remote-coding-agent sessions:
// - a row above the prompt with the remote host, path, git branch, worktree and tmux windows, from the
//   <mirror>.status.json that remote-coding-agent keeps current over one SSH connection;
// - a "Remote files" pane with the remote project's file tree, git status and changed line counts, listed through
//   mcp__remote__bash, which runs on the remote host over the session's open connection. Files Claude reads, writes
//   and commits light up there, folders open to show them, and the git and gh commands Claude runs show at the bottom;
// - pressing a file in the pane opens a local copy in its default app, or REMOTE_CODING_EDITOR; a save there goes back
//   to the remote host unless the remote file changed since (then the next save overwrites it);
// - /remote-context, which rewrites the CLAUDE.md snapshot of the remote instruction files that Claude Code loads, so
//   an edit reaches Claude only when the person asks (from the next /compact or /clear).
// The session's working directory is the mirror, so a session without that file is not a remote-coding-agent one.
import type { EngineInterface, Register, RenderNode } from "claude-code";
import { atom, read, update } from "claude-code";
import type { Activity, Entry, RemoteFile, RemoteStatus, Snapshot, Tree } from "../types";
import {
  type Tone,
  ancestors,
  fsTouch,
  gitActions,
  isReadOnly,
  movesBranch,
  parentOf,
  readTargets,
  relative,
} from "./activity";
import {
  MAX_OPEN_BYTES,
  type Platform,
  READ_CHUNK,
  localCopy,
  openCommand,
  parseChunk,
  parseWrite,
  q,
  readScript,
  sizeOf,
  writeScripts,
} from "./open";

const PANE = "remote-files";
const status = atom({ plugin: "remote-status", key: "status" } as const, null);
const EMPTY: Tree = { dirs: {}, expanded: [""], git: {}, lines: {}, isLoading: false };
const tree = atom({ plugin: "remote-status", key: "tree" } as const, EMPTY);
const NO_SNAPSHOT: Snapshot = { files: [], dirs: [], isOff: false, isLoaded: false, isLoading: false };
const COMMAND = "remote-context";
const snapshot = atom({ plugin: "remote-status", key: "snapshot" } as const, NO_SNAPSHOT);
const NO_ACTIVITY: Activity = { tones: {} };
const activity = atom({ plugin: "remote-status", key: "activity" } as const, NO_ACTIVITY);
/** How long a lit row stays lit. Long enough to see: a remote listing takes a round trip first. */
const LIGHT_MS = 6000;
/** The theme color of each tone: purple reads, orange writes, green commits. */
const TONE: Record<Tone, string> = { read: "autoAccept", write: "claude", git: "success" };
/** The modified time column needs this many columns; a narrower pane leaves it out. */
const TIME_MIN_COLUMNS = 50;

/** A modified time on the local clock: 2026-11-04 15:40. */
export function stamp(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Marks the listing script; a tool.call hook that sees it knows the call is the mod's own. */
const MARK = "@@ROOT";

/**
 * One remote shell script for the git status of the project, its changed line counts and the listing of each
 * directory. Sections start with @@GIT, @@LINES, @@COMMITTED and @@DIR <path>; @@ROOT, @@HOME and @@HEAD carry one
 * value each. Output before the first marker, such as a shell warning, is skipped. With since, a commit hash,
 * @@COMMITTED lists the files that changed between it and HEAD.
 */
function script(dirs: string[], since?: string): string {
  const list = dirs.map(
    (d) =>
      `printf '@@DIR %s\n' ${q(d)}; (cd -- ${q(d || ".")} && find . -mindepth 1 -maxdepth 1 ! -name .git -printf '%y\t%s\t%T@\t%f\n' 2>/dev/null | head -n 1000; find . -mindepth 1 -maxdepth 1 ! -name .git -printf '%P\n' 2>/dev/null | git check-ignore --stdin 2>/dev/null | sed 's/^/i\t/')`,
  );
  // An untracked file counts all its lines; grep -I counts none in a binary one, which then shows no count.
  const untracked = [
    "git ls-files --others --exclude-standard -- . 2>/dev/null | head -n 200 | while IFS= read -r f; do",
    `  n=$(grep -Ic '' -- "$f" 2>/dev/null); [ "\${n:-0}" -gt 0 ] && printf '%s\\t0\\t%s\\n' "$n" "$f"`,
    "done",
  ].join("\n");
  return [
    `printf '${MARK} %s\\n' "$(pwd -P)"`,
    "printf '@@HOME %s\\n' \"$HOME\"",
    "printf '@@HEAD %s\\n' \"$(git rev-parse HEAD 2>/dev/null)\"",
    "printf '@@GIT\\n'",
    "git status --short --untracked-files=all --no-renames -- . 2>/dev/null | head -n 5000",
    "printf '@@LINES\\n'",
    "git diff --numstat --relative --no-renames HEAD -- . 2>/dev/null | head -n 5000",
    untracked,
    ...(since ? ["printf '@@COMMITTED\\n'", `git diff --name-only --relative --no-renames ${q(since)} HEAD -- . 2>/dev/null | head -n 200`] : []),
    ...list,
  ].join("\n");
}

type Listing = {
  git: Record<string, string>;
  lines: Record<string, [number, number]>;
  dirs: Record<string, Entry[]>;
  committed: string[];
  root?: string;
  home?: string;
  head?: string;
};

/** Parses script()'s output into git codes, line counts, commits and directory listings. */
function parse(text: string): Listing {
  const git: Record<string, string> = {};
  const lines: Record<string, [number, number]> = {};
  const dirs: Record<string, Entry[]> = {};
  const committed: string[] = [];
  const one: { root?: string; home?: string; head?: string } = {};
  const ignored = new Set<string>();
  const SECTIONS = ["@@GIT", "@@LINES", "@@COMMITTED"];
  const unquote = (p: string) => p.replace(/^"|"$/g, "");
  let section: string | undefined;
  for (const line of text.split("\n")) {
    const value = /^@@(ROOT|HOME|HEAD) ?(.*)$/.exec(line);
    if (value) {
      const key = value[1]?.toLowerCase() as "root" | "home" | "head";
      if (value[2]) one[key] = value[2];
    } else if (SECTIONS.includes(line)) section = line;
    else if (line.startsWith("@@DIR ")) {
      section = line.slice(6);
      dirs[section] = [];
    } else if (section === "@@GIT" && line.length > 3) {
      git[unquote(line.slice(3))] = line.slice(0, 2).trim();
    } else if (section === "@@LINES") {
      const [added, deleted, ...path] = line.split("\t");
      // A binary file shows - for both counts.
      if (path.length && /^\d+$/.test(added ?? "") && /^\d+$/.test(deleted ?? "")) lines[unquote(path.join("\t"))] = [Number(added), Number(deleted)];
    } else if (section === "@@COMMITTED") {
      if (line) committed.push(unquote(line));
    } else if (section !== undefined && line) {
      const [type, size, ...rest] = line.split("\t");
      if (type === "i") ignored.add(`${section}\0${[size, ...rest].join("\t")}`);
      else {
        // find prints the modified time as seconds with a fraction, such as 1700000000.1234567890.
        const [seconds, ...name] = rest;
        const mtime = Math.round(Number(seconds) * 1000) || 0;
        (dirs[section] ??= []).push({ name: name.join("\t"), isDir: type === "d", size: Number(size) || 0, mtime });
      }
    }
  }
  for (const [dir, entries] of Object.entries(dirs)) {
    for (const entry of entries) entry.isIgnored = ignored.has(`${dir}\0${entry.name}`);
    entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  }
  return { git, lines, dirs, committed, ...one };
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

async function refresh($: EngineInterface, only?: string[]): Promise<void> {
  if (only) {
    await load($, only);
    return;
  }
  running ??= load($)
    .then(() => {})
    .finally(() => {
      running = undefined;
    });
  return running;
}

// Lists the given directories, or all expanded ones, and refreshes git status, in one remote call. With since, also
// lists the files the commits after it touched. Resolves the listing, or undefined when the call failed.
async function load($: EngineInterface, only?: string[], since?: string): Promise<Listing | undefined> {
  try {
    const current = await read($, tree);
    const dirs = only ?? current.expanded;
    await update($, tree, (t) => ({ ...t, isLoading: true }));
    const result = await $.tool.call({ tool: "mcp__remote__bash", command: script(dirs, since), timeout_ms: 30_000 });
    const listing = parse(textOf(result));
    await update($, tree, (t) => ({
      ...t,
      git: listing.git,
      lines: listing.lines,
      head: listing.head,
      root: listing.root ?? t.root,
      home: listing.home ?? t.home,
      dirs: only ? { ...t.dirs, ...listing.dirs } : listing.dirs,
      error: undefined,
      isLoading: false,
    }));
    return listing;
  } catch (err) {
    // Shown in the pane; a refresh that outlives the session has nowhere to report and stops here.
    const message = err instanceof Error ? err.message : String(err);
    // At session start the MCP servers are still connecting; the status poll tries again.
    const error = /no tool named/.test(message) ? undefined : message;
    await update($, tree, (t) => ({ ...t, error, isLoading: false })).catch(() => {});
    return undefined;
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

/** Bumped by each light; a timer from an older one leaves the newer light alone. */
let generation = 0;

/**
 * Lights rows for Claude's work: opens the folders above each path, lists the ones the tree has not listed (and,
 * for writes, the folders the files sit in, which may hold new files), then colors the rows that exist for LIGHT_MS.
 * Paths are relative to the project root. branch lights the branch in the pane header.
 */
async function light($: EngineInterface, tones: Record<string, Tone>, branch?: Tone) {
  const paths = Object.keys(tones);
  if (!paths.length && !branch) return;
  const t = await read($, tree);
  const above = [...new Set(paths.flatMap(ancestors))];
  const written = paths.filter((p) => tones[p] !== "read").map(parentOf);
  const toList = [...new Set([...above.filter((d) => !t.dirs[d]), ...written])];
  const opened = above.filter((d) => !t.expanded.includes(d));
  if (opened.length) await update($, tree, (x) => ({ ...x, expanded: [...new Set([...x.expanded, ...opened])] }));
  if (toList.length) await refresh($, toList);
  // A path the listing does not show, such as a file a command only mentioned, stays dark.
  const listed = await read($, tree);
  const shown = (p: string) => (listed.dirs[parentOf(p)] ?? []).some((e) => e.name === p.split("/").at(-1));
  const lit = Object.fromEntries(Object.entries(tones).filter(([p]) => shown(p)));
  if (!Object.keys(lit).length && !branch) return;
  const mine = ++generation;
  await update($, activity, (a) => ({
    ...a,
    tones: { ...a.tones, ...lit },
    branch: branch ?? a.branch,
  }));
  $.clock.after(LIGHT_MS, () => {
    if (generation !== mine) return;
    void update($, activity, (a) => ({ ...a, tones: {}, branch: undefined })).catch(() => {});
  });
}

/** True when a tool's answer reports an error: isError on the call or its MCP result. */
function failed(answer: unknown): boolean {
  const a = answer as { isError?: boolean; result?: { isError?: boolean } };
  return a.isError === true || a.result?.isError === true;
}

/** Remote files opened in a local app, by path relative to the project root. */
type Opened = {
  /** The local copy, beside the mirror. */
  local: string;
  /** The remote file's stamp when the copy was taken or last sent back. */
  stamp: string;
  /** The local copy's modified time then: a later one is a save to send back. */
  mtimeMs: number;
  /** A save already reported as not sent, by its modified time, so the poll reports it once. */
  reportedMs?: number;
};
const opened = new Map<string, Opened>();
/** At most this many chunk reads at once. */
const PARALLEL = 4;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Runs one of the mod's own remote scripts and resolves its output; a failed one throws its last line. */
async function remote($: EngineInterface, command: string): Promise<string> {
  const answer = await $.tool.call({ tool: "mcp__remote__bash", command, timeout_ms: 60_000 });
  const text = textOf(answer);
  if (!failed(answer)) return text;
  const last = text.trim().split("\n").filter((l) => l && !/^\[exit \d+\]$/.test(l)).at(-1);
  throw new Error(last || "the remote command failed");
}

/** Reads a remote file in chunks, a few calls at a time; throws when it changes on the way. */
async function download($: EngineInterface, path: string): Promise<{ stamp: string; base64: string }> {
  const first = parseChunk(await remote($, readScript(path, 0)));
  const size = sizeOf(first.stamp);
  if (size > MAX_OPEN_BYTES) throw new Error(`it is ${mb(size)}; the pane opens files up to ${mb(MAX_OPEN_BYTES)}`);
  const parts = [first.data];
  const count = Math.ceil(size / READ_CHUNK);
  for (let i = 1; i < count; i += PARALLEL) {
    const batch = Array.from({ length: Math.min(PARALLEL, count - i) }, (_, k) =>
      remote($, readScript(path, i + k)).then(parseChunk),
    );
    for (const chunk of await Promise.all(batch)) {
      if (chunk.stamp !== first.stamp) throw new Error("it changed on the remote host while it was copied; try again");
      parts.push(chunk.data);
    }
  }
  return { stamp: first.stamp, base64: parts.join("") };
}

/** Hands a local file to REMOTE_CODING_EDITOR, or else the default app for its type. */
async function launch($: EngineInterface, file: string): Promise<void> {
  const { platform } = await $.session.info();
  const editor = (await $.env.get("REMOTE_CODING_EDITOR"))?.trim() || undefined;
  const { argv, env } = openCommand((platform ?? "unknown") as Platform, file, editor);
  const run = await $.process.run(argv, { ...(env ? { env } : {}), timeoutMs: 15_000 });
  if (run.exitCode !== 0) throw new Error(run.stderr.trim().split("\n")[0] || `${argv[0]} exited with ${run.exitCode}`);
}

/**
 * Copies a remote file beside the mirror and opens it locally. Pending saves go back first; edits whose save met a
 * remote change are kept as <file>.mine before the remote version replaces them.
 */
async function openRemote($: EngineInterface, path: string, mirror: string): Promise<void> {
  const local = localCopy(mirror, path);
  await update($, activity, (a) => ({ ...a, opening: path }));
  try {
    await sendSaves($);
    const known = opened.get(path);
    const now = known ? await $.fs.stat(local).catch(() => undefined) : undefined;
    const kept = known && now && now.mtimeMs !== known.mtimeMs ? `${local}.mine` : "";
    if (kept) await $.fs.copy(local, kept);
    const { stamp, base64 } = await download($, path);
    await $.fs.write(local, { base64 });
    const { mtimeMs } = await $.fs.stat(local);
    opened.set(path, { local, stamp, mtimeMs });
    await launch($, local);
    $.ui.toast(kept ? `Opened the remote ${path}; your unsent edits are in ${kept}` : `Opened ${path}; saving it sends it back to the remote host`);
  } catch (err) {
    $.ui.toast(`Could not open ${path}: ${messageOf(err)}`, { timeoutMs: 8000 });
  } finally {
    await update($, activity, (a) => ({ ...a, opening: a.opening === path ? undefined : a.opening })).catch(() => {});
  }
}

/** A send of saved files under way; a call meanwhile shares it. */
let sending: Promise<void> | undefined;

/**
 * Sends the opened files saved since their copy back to the remote host, each only while the remote file is as it was
 * copied. A save that meets a remote change is not sent and says so once; the next save then overwrites the remote
 * version, which the person chose after that warning.
 */
function sendSaves($: EngineInterface): Promise<void> {
  if (!opened.size) return Promise.resolve();
  sending ??= (async () => {
    for (const [path, o] of opened) {
      const now = await $.fs.stat(o.local).catch(() => undefined);
      if (!now) {
        opened.delete(path);
        continue;
      }
      if (now.mtimeMs === o.mtimeMs || now.mtimeMs === o.reportedMs) continue;
      try {
        if (now.size > MAX_OPEN_BYTES) throw new Error(`it is over ${mb(MAX_OPEN_BYTES)}`);
        const { base64 } = await $.fs.read(o.local, { as: "bytes" });
        const tmp = `/tmp/remote-open-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        let out = "";
        for (const command of writeScripts(path, base64, tmp, o.stamp)) out = await remote($, command);
        const result = parseWrite(out);
        if ("conflict" in result) {
          opened.set(path, { ...o, stamp: result.conflict, reportedMs: now.mtimeMs });
          $.ui.toast(
            `${path} changed on the remote host since you opened it, so your save was not sent. Save again to overwrite the remote version, or open it from the pane to get it.`,
            { timeoutMs: 12_000 },
          );
          continue;
        }
        opened.set(path, { local: o.local, stamp: result.stamp, mtimeMs: now.mtimeMs });
        $.ui.toast(`Saved ${path} to the remote host`);
        void light($, { [path]: "write" }).catch(() => {});
      } catch (err) {
        opened.set(path, { ...o, reportedMs: now.mtimeMs });
        $.ui.toast(`Could not send ${path} to the remote host: ${messageOf(err)}`, { timeoutMs: 12_000 });
      }
    }
  })().finally(() => {
    sending = undefined;
  });
  return sending;
}

/** Lights what an mcp__fs__* call read or wrote. search_files names the files it found in its output. */
async function afterFs($: EngineInterface, touch: { tone: Tone; paths: string[] }, answer: unknown, mirror: string) {
  const t = await read($, tree);
  const at = { root: t.root, home: t.home, mirror };
  const named = touch.paths.length ? touch.paths : textOf(answer).split("\n").slice(0, 12);
  const tones: Record<string, Tone> = {};
  for (const path of named) {
    const rel = path && relative(path, at);
    if (rel) tones[rel] = touch.tone;
  }
  await light($, tones);
}

/**
 * Runs Claude's mcp__remote__bash call and lights what it did: the git and gh commands in it show at the bottom of
 * the pane while they run and after; when the command may have written, a listing compares git status and line
 * counts before and after to light the files it changed, and the files a new commit touched; the files readers such
 * as cat or rg read light as reads.
 */
async function afterBash(
  $: EngineInterface,
  command: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const actions = gitActions(command);
  const text = actions.join(" · ");
  const quiet = isReadOnly(command);
  const before = await read($, tree);
  if (actions.length) await update($, activity, (a): Activity => ({ ...a, git: { text, state: "running" } }));
  let answer: unknown;
  try {
    answer = await run();
  } catch (err) {
    if (actions.length) await update($, activity, (a): Activity => ({ ...a, git: { text, state: "failed" } }));
    throw err;
  }
  const denied = Boolean((answer as { deny?: string }).deny);
  const isError = denied || failed(answer);
  if (actions.length) {
    await update($, activity, (a): Activity => ({
      ...a,
      git: denied ? undefined : { text, state: isError ? "failed" : "done" },
    }));
  }
  if (denied) return answer;
  void (async () => {
    const tones: Record<string, Tone> = {};
    let moved = false;
    if (!quiet && before.root) {
      const after = await load($, undefined, before.head);
      if (after) {
        const paths = new Set([...Object.keys(before.git), ...Object.keys(after.git)]);
        for (const p of paths) {
          if (before.git[p] !== after.git[p] || String(before.lines[p]) !== String(after.lines[p])) tones[p] = "write";
        }
        for (const p of after.committed) tones[p] = "git";
        moved = Boolean(before.head && after.head && before.head !== after.head);
      }
    }
    const at = { root: before.root, home: before.home };
    for (const path of readTargets(command, isError ? "" : textOf(answer))) {
      const rel = relative(path, at);
      if (rel && !tones[rel]) tones[rel] = "read";
    }
    const branch: Tone | undefined = moved || (!isError && movesBranch(actions)) ? "git" : undefined;
    await light($, tones, branch);
  })().catch(() => {});
  return answer;
}

/**
 * Takes a new snapshot of the remote instruction files through mcp__remote__context and writes it over the CLAUDE.md
 * that remote-coding-agent wrote at launch. Claude Code reads it at the next /compact or /clear; nothing else changes it, so
 * the person decides when Claude sees an edit.
 */
async function loadContext($: EngineInterface, file: string, dirs?: string[]): Promise<Snapshot> {
  const before = await read($, snapshot);
  const wanted = dirs ?? before.dirs;
  await update($, snapshot, (s) => ({ ...s, isLoading: true }));
  try {
    const answer = textOf(await $.tool.call({ tool: "mcp__remote__context", dirs: wanted }));
    const { files, markdown } = JSON.parse(answer) as { files: RemoteFile[]; markdown: string };
    await $.fs.write(file, markdown);
    const ctx = (await read($, status))?.ctx;
    const next: Snapshot = { files, ctx, dirs: wanted, isOff: false, isLoaded: true, isLoading: false };
    await update($, snapshot, () => next);
    return next;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // At session start the MCP servers are still connecting; the status poll tries again.
    await update($, snapshot, (s) => ({ ...s, isLoading: false })).catch(() => {});
    return { ...before, error: message };
  }
}

export const register: Register = (on) => {
  let isRemote = false;
  /** The CLAUDE.md snapshot remote-coding-agent keeps beside the mirror, loaded through --add-dir. */
  let snapshotFile = "";
  /** The local context mirror, the session's working directory: a path under it stands for the remote root. */
  let mirror = "";

  on("session.start", async ($, e, next) => {
    const file = `${e.cwd}.status.json`;
    snapshotFile = `${e.cwd}.instructions/CLAUDE.md`;
    mirror = e.cwd;
    let last = "";
    const poll = async () => {
      let text: string;
      try {
        text = await $.fs.read(file);
      } catch {
        return; // not a remote-coding-agent session, or the watcher has not written yet
      }
      if (isRemote) {
        const t = await read($, tree);
        if (!t.dirs[""] && !t.isLoading && !t.error) void refresh($);
        void sendSaves($).catch(() => {});
      }
      if (text === last) return;
      const isFirst = last === "";
      last = text;
      try {
        const parsed = JSON.parse(text) as RemoteStatus;
        const before = await read($, status);
        await update($, status, () => parsed);
        // remote-coding-agent took the snapshot just before the session started: it matches the first checksum.
        if (isFirst) await update($, snapshot, (s) => (s.isLoaded ? s : { ...s, ctx: parsed.ctx, isLoaded: true }));
        // The branch or the number of changes moved: the tree's git marks are stale.
        if (!isFirst && (before?.branch !== parsed.branch || before?.dirty !== parsed.dirty)) void refresh($);
      } catch {}
    };
    await poll();
    $.clock.every(2000, poll);
    isRemote = last !== "";
    if (isRemote) {
      await $.command.register({ name: "files", description: "Show the remote project's files in a pane" });
      await $.command.register({
        name: COMMAND,
        description: "Reload the remote CLAUDE.md, AGENTS.md and rules for Claude; add a folder's with <dir>, or off / on",
      });
      void $.ui.open({ id: PANE, title: "Remote files" });
    }
    return next(e);
  });

  on("command.run", { command: "files" }, async ($) => {
    await $.ui.open({ id: PANE, title: "Remote files" });
    void refresh($);
    return { text: "Remote files pane opened." };
  });

  // Claude's file and shell work on the remote host: light what it read, wrote and committed. The mod's own listing
  // calls pass through here too and are let by.
  on("tool.call", async ($, e, next) => {
    if (!isRemote || next.origin.plugin === "remote-status") return next(e);
    const input = e as unknown as Record<string, unknown>;
    if (e.tool === "mcp__remote__bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!command || command.startsWith(`printf '${MARK}`)) return next(e);
      return (await afterBash($, command, () => next(e))) as Awaited<ReturnType<typeof next>>;
    }
    const touch = fsTouch(e.tool, input);
    if (!touch) return next(e);
    const answer = await next(e);
    if (!answer.deny && !failed(answer)) void afterFs($, touch, answer, mirror).catch(() => {});
    return answer;
  });

  // Claude may have changed files: refresh what the pane shows.
  on("turn.complete", async ($, e, next) => {
    if (isRemote) void refresh($);
    return next(e);
  });

  on("command.run", { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim();
    if (arg === "off") {
      await $.fs.write(snapshotFile, "");
      await update($, snapshot, (s) => ({ ...s, files: [], isOff: true }));
      return { text: `Remote instructions cleared from the snapshot. Claude stops following them after /compact or /clear; /${COMMAND} on brings them back.` };
    }
    const current = await read($, snapshot);
    const added = arg && arg !== "on" ? arg.split(/\s+/).map((d) => d.replace(/^\.?\/+|\/+$/g, "")) : [];
    const s = await loadContext($, snapshotFile, [...new Set([...current.dirs, ...added])]);
    if (s.error) return { text: `Could not read the remote instructions: ${s.error}` };
    const list = s.files.length ? s.files.map((f) => f.label).join(", ") : "none found";
    return {
      text: `Saved ${s.files.length} instruction file${s.files.length === 1 ? "" : "s"} to the snapshot: ${list}. Claude reads them after /compact or /clear.`,
    };
  });

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e);
    const t = await read($, tree);
    const s = await read($, status);
    const a = await read($, activity);
    const showTime = e.props.bodyColumns >= TIME_MIN_COLUMNS;
    const time = (ms: number) => (showTime ? <Text dimColor>{stamp(ms)}</Text> : null);
    // Every changed line in the project, for the top right of the header.
    const total = Object.values(t.lines).reduce((sum, [added, deleted]) => [sum[0] + added, sum[1] + deleted], [0, 0]);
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
            <Box key={`row:${path}`} justifyContent="space-between">
            <Button key="name" onPress={() => toggle($, path)}>
              <Text>
                {indent}
                {open ? "▾ " : "▸ "}
              </Text>
              <Text
                color={a.tones[path] ? TONE[a.tones[path]] : "cyan"}
                bold={Boolean(a.tones[path])}
                dimColor={entry.isIgnored}
              >
                {entry.name}/
              </Text>
              {changed(path) ? <Text color="yellow"> ●</Text> : null}
            </Button>
            {time(entry.mtime)}
            </Box>,
          );
          if (open) walk(path, depth + 1);
        } else {
          const tone = a.tones[path];
          const counts = t.lines[path];
          rows.push(
            <Box key={`row:${path}`} justifyContent="space-between">
            <Box gap="sm">
              <Text>
                {indent}
                {"  "}
              </Text>
              <Button key={`open:${path}`} onPress={() => openRemote($, path, mirror)}>
                <Text color={tone ? TONE[tone] : undefined} bold={Boolean(tone)} dimColor={entry.isIgnored && !tone}>
                  {entry.name}
                </Text>
              </Button>
              {a.opening === path ? <Text dimColor>opening…</Text> : null}
              {mark(t.git[path])}
              {counts && counts[0] ? <Text color="diffAdded">+{counts[0]}</Text> : null}
              {counts && counts[1] ? <Text color="diffRemoved">-{counts[1]}</Text> : null}
            </Box>
            {time(entry.mtime)}
            </Box>,
          );
        }
      }
    };
    walk("", 0);

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
        <Box gap="sm">
          <Text color="cyan">{s ? `${s.host}:${s.path}` : "remote"}</Text>
          {s?.branch ? (
            <Text color={a.branch ? TONE[a.branch] : "green"} bold={Boolean(a.branch)}>
              ⎇ {s.branch}
              {s.ahead ? ` ↑${s.ahead}` : ""}
              {s.behind ? ` ↓${s.behind}` : ""}
            </Text>
          ) : null}
          {s?.dirty ? <Text color="yellow">●{s.dirty}</Text> : null}
          <Button key="refresh" label={t.isLoading ? "…" : "Refresh"} onPress={() => refresh($)} />
          <Button
            key="collapse"
            label="Collapse"
            onPress={() => update($, tree, (x) => ({ ...x, expanded: [""] }))}
          />
        </Box>
          {total[0] || total[1] ? (
            <Box key="total" gap="sm">
              <Text color="diffAdded">+{total[0]}</Text>
              <Text color="diffRemoved">-{total[1]}</Text>
            </Box>
          ) : null}
        </Box>
        {showTime && t.dirs[""]?.length ? (
          <Box justifyContent="flex-end">
            <Text dimColor>{"Modified".padEnd(16)}</Text>
          </Box>
        ) : null}
        {t.error ? <Text color="red">{t.error}</Text> : null}
        {!t.dirs[""] && !t.error ? <Text dimColor>Waiting for the remote connection…</Text> : null}
        {rows}
        {a.git ? (
          <Box gap="sm">
            <Text color={a.git.state === "failed" ? "error" : a.git.state === "done" ? "success" : "warning"}>
              {a.git.state === "failed" ? "✗" : a.git.state === "done" ? "✓" : "…"}
            </Text>
            <Text dimColor>{a.git.text}</Text>
          </Box>
        ) : null}
      </Box>
    );
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    const c = await read($, snapshot);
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
        {c.isOff ? <Text dimColor>context off</Text> : null}
        {!c.isOff && c.ctx && s.ctx && c.ctx !== s.ctx ? <Text color="yellow">context ● changed: /{COMMAND}</Text> : null}
        {s.offline ? <Text color="red">offline</Text> : null}
      </Box>
    );
  });
};
