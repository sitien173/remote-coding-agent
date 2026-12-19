// Pure helpers for opening a remote file in a local app from the Remote files pane: the remote shell scripts that read
// a file in chunks and write it back, their parsing, and the command that hands a local copy to the default app.

/** Quotes a string for a POSIX shell. */
export const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * Raw bytes per read call. mcp__remote__bash keeps the first and last 15000 bytes of output, so one chunk's base64
 * (24000 characters) and its stamp line fit whole; a multiple of 3, so the chunks' base64 joins into the file's.
 */
export const READ_CHUNK = 18_000;
/** Base64 characters per write call: under Linux's 128 KiB limit on one argument, and a multiple of 4. */
export const WRITE_CHUNK = 96_000;
/** The largest file the pane opens: $.fs reads a local copy back as base64, at most 4 MiB of it, with room to spare. */
export const MAX_OPEN_BYTES = 3_000_000;

/** The remote stat that tells whether a file changed: its size, then its modified time to the nanosecond. */
const STAT = (path: string) => `stat -c '%s %y' -- ${q(path)}`;

/** The size of a file from its stamp. */
export const sizeOf = (stamp: string) => Number(stamp.split(" ")[0]) || 0;

/** Reads chunk index of a file, relative to the project root, as @@STAT <stamp> and @@DATA <base64>. */
export function readScript(path: string, index: number): string {
  return [
    `s=$(${STAT(path)}) || exit 1`,
    "printf '@@STAT %s\\n' \"$s\"",
    "printf '@@DATA '",
    `dd if=${q(path)} bs=${READ_CHUNK} skip=${index} count=1 2>/dev/null | base64 -w0`,
  ].join("\n");
}

/** Parses readScript()'s output; output before @@STAT, such as a shell warning, is skipped. */
export function parseChunk(text: string): { stamp: string; data: string } {
  const stamp = /^@@STAT (.+)$/m.exec(text)?.[1];
  const data = /^@@DATA ([A-Za-z0-9+/=]*)\s*$/m.exec(text)?.[1];
  if (stamp === undefined || data === undefined) throw new Error(text.trim().split("\n").at(-1) || "no answer from the remote host");
  return { stamp, data };
}

/**
 * The commands that write base64 back to path through tmp, one per call. The last one replaces the file only while
 * its stamp is still stamp, keeping its mode and owner, and prints @@STAT <new stamp>, or else @@CONFLICT <stamp>.
 */
export function writeScripts(path: string, base64: string, tmp: string, stamp: string): string[] {
  const parts: string[] = [];
  for (let i = 0; i < base64.length; i += WRITE_CHUNK) parts.push(base64.slice(i, i + WRITE_CHUNK));
  const writes = parts.length
    ? parts.map((p, i) => `printf %s '${p}' | base64 -d ${i ? ">>" : ">"} ${q(tmp)} || exit 1`)
    : [`: > ${q(tmp)} || exit 1`];
  const replace = [
    `now=$(${STAT(path)} 2>/dev/null)`,
    `if [ "$now" != ${q(stamp)} ]; then rm -f -- ${q(tmp)}; printf '@@CONFLICT %s\\n' "$now"; exit 0; fi`,
    `cat -- ${q(tmp)} > ${q(path)} && rm -f -- ${q(tmp)} || exit 1`,
    `printf '@@STAT %s\\n' "$(${STAT(path)})"`,
  ].join("\n");
  writes[writes.length - 1] += `\n${replace}`;
  return writes;
}

/** Parses the last write command's output: the new stamp, or the one that stopped it. */
export function parseWrite(text: string): { stamp: string } | { conflict: string } {
  const stamp = /^@@STAT (.+)$/m.exec(text)?.[1];
  if (stamp !== undefined) return { stamp };
  const conflict = /^@@CONFLICT ?(.*)$/m.exec(text)?.[1];
  if (conflict !== undefined) return { conflict };
  throw new Error(text.trim().split("\n").at(-1) || "no answer from the remote host");
}

/** Where the local copy of a remote file goes: beside the mirror, as <mirror>.open/<path>. */
export const localCopy = (mirror: string, path: string) => `${mirror.replace(/[\\/]+$/, "")}.open/${path}`;

export type Platform = "macos" | "windows" | "wsl" | "linux" | "unknown";

/** Splits a command line into words; double and single quotes group, without escapes. */
export function words(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
}

/** Runs PowerShell's Start-Process, which opens a file with its default app, or starts a program, and returns. */
const WIN_START = [
  "$ErrorActionPreference = 'Stop'",
  "$a = @{ FilePath = $env:REMOTE_OPEN_PROGRAM }",
  "if ($env:REMOTE_OPEN_ARGS) { $a.ArgumentList = $env:REMOTE_OPEN_ARGS }",
  "Start-Process @a",
].join("; ");
/** Starts "$@" apart from Claude Code and returns at once; a program that is not there fails. */
const POSIX_START = 'command -v "$1" >/dev/null 2>&1 || { echo "$1: not found" >&2; exit 127; }; setsid -f "$@" </dev/null >/dev/null 2>&1 || ("$@" </dev/null >/dev/null 2>&1 &)';

/**
 * The command that opens a local file: in editor when one is given (REMOTE_CODING_EDITOR, such as "code" or
 * "subl -n"), else in the file type's default app. Each returns once the app has started.
 */
export function openCommand(platform: Platform, file: string, editor?: string): { argv: string[]; env?: Record<string, string> } {
  const program = editor ? words(editor) : [];
  if (platform === "windows") {
    const native = file.replaceAll("/", "\\");
    const env: Record<string, string> = program[0]
      ? { REMOTE_OPEN_PROGRAM: program[0], REMOTE_OPEN_ARGS: [...program.slice(1), `"${native}"`].join(" ") }
      : { REMOTE_OPEN_PROGRAM: native, REMOTE_OPEN_ARGS: "" };
    return { argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WIN_START], env };
  }
  if (program[0]) return { argv: ["sh", "-c", POSIX_START, "sh", ...program, file] };
  if (platform === "macos") return { argv: ["open", "--", file] };
  const opener = platform === "wsl" ? 'if command -v wslview >/dev/null 2>&1; then set -- wslview "$@"; else set -- xdg-open "$@"; fi; ' : "set -- xdg-open \"$@\"; ";
  return { argv: ["sh", "-c", `${opener}${POSIX_START}`, "sh", file] };
}
