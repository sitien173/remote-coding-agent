import { spawn } from "node:child_process";

export interface Remote {
  host: string;
  /** Absolute project directory on the remote host. Empty means the login directory. */
  root: string;
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  /** stdout and stderr merged in arrival order. */
  all: Buffer;
}

/**
 * A user setting: REMOTE_CODING_<name>, or the older CLAUDE_REMOTE_<name> when that is unset. An empty value counts
 * as set, so REMOTE_CODING_ENV= turns off a CLAUDE_REMOTE_ENV that is still exported.
 */
export const setting = (name: string): string | undefined =>
  process.env[`REMOTE_CODING_${name}`] ?? process.env[`CLAUDE_REMOTE_${name}`];

/** Quotes a string for a POSIX shell. */
export const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** Runs script in a bash login shell, so PATH matches an interactive ssh login: nvm, ~/.local/bin. */
export const login = (script: string): string => `exec bash -lc ${q(script)}`;

/**
 * ssh argv up to and including the host. REMOTE_CODING_SSH replaces the ssh binary and may add
 * options, for example "ssh -F /path/config". Connections are multiplexed where OpenSSH supports it.
 */
export function sshArgv(host: string): string[] {
  const base = (setting("SSH") ?? "ssh").split(/\s+/).filter(Boolean);
  const mux =
    process.platform === "win32"
      ? []
      : ["-o", "ControlMaster=auto", "-o", "ControlPath=~/.ssh/remote-coding-%C", "-o", "ControlPersist=600"];
  // Keepalives notice a dead link on the long-lived MCP sessions.
  return [...base, "-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=30", ...mux, host];
}

/**
 * A stdio MCP server entry rewritten to start over ssh in r.root. Other fields, such as timeout, stay.
 * With REMOTE_CODING_ENV set, the server starts in that shell, so it sees the user's interactive environment the way
 * it would under a Claude Code started from that shell. userEnv: false keeps the faster login shell.
 */
export function sshStdio(
  r: Remote,
  server: { command: string; args?: string[]; env?: Record<string, string> } & Record<string, unknown>,
  { userEnv = true } = {},
): Record<string, unknown> {
  const { command, args = [], env = {}, ...rest } = server;
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const argv = [...(vars.length ? ["env", ...vars] : []), command, ...args].map(q).join(" ");
  const envCmd = userEnv ? setting("ENV") : undefined;
  // Startup files may print to stdout, which carries the MCP stream. They print into /dev/null; fd 3 keeps the real
  // stdout and the server gets it back.
  const start = envCmd
    ? `exec 3>&1 >/dev/null && ${envCmd} ${q('exec "$@" >&3 3>&-')} _ ${argv}`
    : login(`exec ${argv}`);
  const [cmd, ...ssh] = sshArgv(r.host);
  return { ...rest, command: cmd, args: [...ssh, `cd ${q(r.root)} && ${start}`] };
}

/** Runs a POSIX shell script on the remote host, inside r.root when set. */
export function run(
  r: Remote,
  script: string,
  opts: { input?: string | Buffer; timeoutMs?: number } = {},
): Promise<RunResult> {
  const [cmd, ...args] = sshArgv(r.host);
  const remote = r.root ? `cd ${q(r.root)} && ${script}` : script;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args, remote], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const all: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => {
      out.push(c);
      all.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      err.push(c);
      all.push(c);
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          all.push(Buffer.from(`\n[timed out after ${opts.timeoutMs} ms]`));
          child.kill();
        }, opts.timeoutMs)
      : undefined;
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 124, stdout: Buffer.concat(out), stderr: Buffer.concat(err), all: Buffer.concat(all) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}
