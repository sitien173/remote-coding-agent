// Pure helpers for the Remote files pane's Claude activity: which files a tool call read or wrote, and which git and gh
// commands a shell command runs. Paths come back relative to the remote project root, the keys the tree uses.

import type { Tone } from "../types";

export type { Tone };

/** Where tool paths point: the remote project root and home, and the local context mirror that stands for the root. */
export type Places = { root?: string; home?: string; mirror?: string };

/** Splits a shell command into simple commands at &&, ||, ;, | and newlines. Quotes are not parsed. */
const segments = (command: string) => command.split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);

/** The words of a simple command with their quotes stripped, after leading VAR=value assignments and sudo. */
function words(segment: string): string[] {
  const all = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const list = all.map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
  while (list.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0] ?? "") || ["sudo", "command", "exec", "time"].includes(list[0] ?? ""))) list.shift();
  return list;
}

/** git options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/**
 * The git and gh commands in a shell command, as "git commit" or "gh pr create", in order.
 */
export function gitActions(command: string): string[] {
  const found: string[] = [];
  for (const segment of segments(command)) {
    const w = words(segment);
    if (w[0] === "git") {
      let i = 1;
      while (i < w.length && (w[i] ?? "").startsWith("-")) i += GIT_VALUE_OPTIONS.has(w[i] ?? "") ? 2 : 1;
      if (w[i]) found.push(`git ${w[i]}`);
    } else if (w[0] === "gh" && w[1]) {
      found.push(w[2] && !w[2].startsWith("-") ? `gh ${w[1]} ${w[2]}` : `gh ${w[1]}`);
    }
  }
  return found;
}

/** git commands that move the branch row: they talk to a remote or change what HEAD points at. */
const BRANCH_VERBS = new Set(["push", "pull", "fetch", "checkout", "switch", "branch", "merge", "rebase", "tag", "reset", "commit", "cherry-pick", "revert"]);

/** True when one of the actions moves the branch row. */
export const movesBranch = (actions: string[]) =>
  actions.some((a) => a.startsWith("gh ") || BRANCH_VERBS.has(a.split(" ")[1] ?? ""));

/** Programs that print files and change nothing; their file arguments count as reads. */
const READERS = new Set(["cat", "head", "tail", "less", "more", "bat", "batcat", "wc", "nl", "file", "stat", "md5sum", "sha256sum", "diff", "cmp", "sed", "awk", "jq", "xxd", "hexdump", "strings"]);
/** Programs that search; their output names the files they found. */
const SEARCHERS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack", "git"]);
/** Other programs that leave the files alone. */
const QUIET = new Set(["ls", "find", "fd", "fdfind", "tree", "pwd", "echo", "printf", "du", "df", "which", "type", "sort", "uniq", "cut", "tr", "true", "false", "date", "env", "uname", "whoami", "id", "ps", "basename", "dirname", "realpath", "readlink", "test", "[", "column", "rg", "grep", "egrep", "fgrep", "ag", "ack"]);
/** git commands that leave the work tree, index and refs alone. */
const QUIET_GIT = new Set(["status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "ls-tree", "grep", "describe", "shortlog", "cat-file", "rev-list", "for-each-ref", "check-ignore", "config", "remote", "branch", "tag", "worktree"]);

/**
 * True when the command plainly changes no file: every program in it only reads, and it writes no redirect other than
 * to /dev/null or another stream. sed -i, git commit and the like make it a writer. Unknown programs count as writers.
 */
export function isReadOnly(command: string): boolean {
  const unredirected = command.replace(/\d*>&\d+|&?\d*>>?\s*\/dev\/null/g, "");
  if (/>/.test(unredirected)) return false;
  return segments(command).every((segment) => {
    const w = words(segment);
    const program = w[0] ?? "";
    if (program === "git") {
      const verb = gitActions(segment)[0]?.slice(4) ?? "";
      // branch, tag and config only list without arguments past options.
      if (["branch", "tag", "config", "remote", "worktree"].includes(verb)) return w.slice(2).every((x) => x.startsWith("-") || ["list", "-v", "-vv"].includes(x));
      return QUIET_GIT.has(verb);
    }
    if (program === "sed") return !w.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith("--in-place"));
    if (program === "find") return !w.some((x) => ["-delete", "-exec", "-execdir", "-ok", "-fprint"].includes(x));
    return READERS.has(program) || QUIET.has(program);
  });
}

/** True when a reader's option takes the next word as its value, as head -n 5 or awk -F , does. */
const takesValue = (program: string, option: string) =>
  ((program === "head" || program === "tail") && ["-n", "-c", "--lines", "--bytes"].includes(option)) ||
  (["sed", "awk", "jq"].includes(program) && ["-e", "-f", "-v", "-F"].includes(option));
/** A word that is a plain path: no globs, variables, substitutions or URLs. */
const plain = (w: string) => w.length > 0 && !/[*?[\]{}$`<>()]|:\/\//.test(w);

/**
 * The files a shell command read: the file arguments of readers such as cat or sed -n, and the paths that search
 * output (rg, grep -n, git grep) names at the start of its lines. At most limit paths, as the command wrote them.
 */
export function readTargets(command: string, output: string, limit = 12): string[] {
  const found = new Set<string>();
  let searched = false;
  for (const segment of segments(command)) {
    const w = words(segment);
    const program = w[0] ?? "";
    if (SEARCHERS.has(program) && (program !== "git" || w[1] === "grep")) searched = true;
    if (!READERS.has(program)) continue;
    // sed, awk and jq take a script before their files.
    let script = ["sed", "awk", "jq"].includes(program) && !w.includes("-e") && !w.includes("-f");
    for (let i = 1; i < w.length; i++) {
      const x = w[i] ?? "";
      if (takesValue(program, x)) {
        i++;
        continue;
      }
      if (x.startsWith("-")) continue;
      if (script) {
        script = false;
        continue;
      }
      if (plain(x)) found.add(x);
    }
  }
  if (searched) {
    for (const line of output.split("\n")) {
      if (found.size >= limit) break;
      const m = /^([^\s:]+):\d+[:-]/.exec(line) ?? /^([^\s:]+\.[A-Za-z0-9]+)$/.exec(line);
      if (m?.[1] && plain(m[1])) found.add(m[1]);
    }
  }
  return [...found].slice(0, limit);
}

/**
 * The files an mcp__fs__* call reads or writes, from its input. search_files reads what it finds, which only its
 * output names: that one returns read with no paths, and the caller takes them from the output.
 */
export function fsTouch(tool: string, input: Record<string, unknown>): { tone: Tone; paths: string[] } | undefined {
  const name = tool.replace(/^mcp__fs__/, "");
  if (name === tool) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? [v] : []);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  switch (name) {
    case "read_text_file":
    case "read_file":
    case "read_media_file":
      return { tone: "read", paths: str(input.path) };
    case "read_multiple_files":
      return { tone: "read", paths: list(input.paths) };
    case "search_files":
      return { tone: "read", paths: [] };
    case "edit_file":
      return { tone: input.dryRun === true ? "read" : "write", paths: str(input.path) };
    case "write_file":
    case "create_directory":
      return { tone: "write", paths: str(input.path) };
    case "move_file":
      return { tone: "write", paths: [...str(input.source), ...str(input.destination)] };
    default:
      return undefined;
  }
}

/** Resolves ., .. and repeated slashes; undefined when .. climbs out of the start. */
function normalize(path: string): string | undefined {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return undefined;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/**
 * A tool path relative to the remote project root, the key the tree uses: absolute under the root, ~/ under the
 * remote home, under the local mirror (which stands for the root), or relative to the root, where mcp__remote__bash
 * runs. undefined for a path outside the project, or the root itself.
 */
export function relative(path: string, at: Places): string | undefined {
  let p = path.trim().replaceAll("\\", "/");
  const mirror = at.mirror?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (mirror && (p === mirror || p.startsWith(`${mirror}/`))) return normalize(p.slice(mirror.length)) || undefined;
  if (p.startsWith("~/") && at.home) p = `${at.home}${p.slice(1)}`;
  if (p.startsWith("/")) {
    const root = at.root?.replace(/\/+$/, "");
    if (!root || !p.startsWith(`${root}/`)) return undefined;
    p = p.slice(root.length + 1);
  }
  return normalize(p) || undefined;
}

/** The folders above a relative path, outermost first: "a/b/c.ts" gives ["a", "a/b"]. */
export function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** The folder a relative path sits in; "" for the root. */
export const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
