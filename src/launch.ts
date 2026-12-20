import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { homedir } from "node:os";
import { q, run, sshArgv } from "./remote.ts";

/** The command's name, for usage and messages. */
export const NAME = "remote-coding-agent";

/** The agents remote-coding-agent drives, chosen with --provider. */
export const PROVIDERS = ["claude", "codex", "agy"] as const;
export type Provider = (typeof PROVIDERS)[number];

/**
 * Takes --provider <name> or --provider=<name> out of the arguments before --, so the rest parse as before. Without it,
 * the provider is $REMOTE_CODING_PROVIDER, or else claude. Throws on a missing or unknown name.
 */
export function splitProvider(argv: string[]): { provider: Provider; argv: string[] } {
  const dash = argv.indexOf("--");
  const mine = dash < 0 ? argv : argv.slice(0, dash);
  const rest: string[] = [];
  let chosen = process.env.REMOTE_CODING_PROVIDER || undefined;
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i];
    if (a === "--provider") {
      chosen = mine[++i];
      if (chosen === undefined) throw new Error(`--provider needs one of ${PROVIDERS.join(", ")}`);
    } else if (a.startsWith("--provider=")) chosen = a.slice("--provider=".length);
    else rest.push(a);
  }
  const provider = chosen ?? "claude";
  if (!(PROVIDERS as readonly string[]).includes(provider))
    throw new Error(`unknown provider ${JSON.stringify(provider)}; use one of ${PROVIDERS.join(", ")}`);
  return { provider: provider as Provider, argv: dash < 0 ? rest : [...rest, ...argv.slice(dash)] };
}

/** What remote-coding-agent reads from its command line, after --provider. */
export interface CommandLine {
  host: string;
  /** The remote directory as typed, with a local home the shell expanded mapped back to ~. */
  dir?: string;
  /** `sync`: refresh the mirror and exit. */
  syncOnly: boolean;
  /** Arguments after --, passed to the agent unchanged. */
  extra: string[];
  /** --yolo, or REMOTE_CODING_YOLO=1: the agent's own switches that skip every permission prompt. */
  yolo: boolean;
  /** --print <prompt>: one non-interactive turn with this prompt, then exit with the agent's exit code. */
  print?: string;
}

/** The options every provider takes before --, for the usage text. */
export const RUN_OPTIONS = `Options (before --):
  --print <prompt>, -p <prompt>   run one prompt non-interactively and exit (claude -p, codex exec, agy -p)
  --yolo                          skip every permission prompt, with the agent's own bypass switches; also
                                  REMOTE_CODING_YOLO=1. Only for a remote host and project you trust.`;

/**
 * Parses [sync] [--yolo] [--print <prompt>] [ssh-host] [remote-dir] [-- agent-args...]. hostVars name the environment variables the host defaults
 * to, first match wins. Prints usage and exits on --help or a missing host.
 */
export function parseCommandLine(argv: string[], usage: string, hostVars: string[]): CommandLine {
  const dash = argv.indexOf("--");
  const mine = dash < 0 ? argv : argv.slice(0, dash);
  const extra = dash < 0 ? [] : argv.slice(dash + 1);
  let yolo = ["1", "true", "yes"].includes((process.env.REMOTE_CODING_YOLO ?? "").toLowerCase());
  let print: string | undefined;
  const own: string[] = [];
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i];
    if (a === "--yolo") yolo = true;
    else if (a === "--print" || a === "-p") {
      print = mine[++i];
      if (print === undefined) {
        console.error(`${a} needs a prompt\n\n${usage}`);
        process.exit(2);
      }
    } else if (a.startsWith("--print=")) print = a.slice("--print=".length);
    else own.push(a);
  }
  const syncOnly = own[0] === "sync";
  const rest = syncOnly ? own.slice(1) : own;
  if (rest[0] === "-h" || rest[0] === "--help") {
    console.log(usage);
    process.exit(0);
  }
  const isDir = (s?: string) => s !== undefined && /^([/~.]|[A-Za-z]:[\\/])/.test(s);
  const envHost = hostVars.map((v) => process.env[v]).find(Boolean);
  const [host, typed] = rest[0] === undefined || isDir(rest[0]) ? [envHost, rest[0]] : rest;
  // PowerShell and Git Bash expand ~ to the local home directory before we see it; map that back to the remote home.
  // Git Bash writes C:\Users\me as /c/Users/me.
  const winHome = homedir().replaceAll("\\", "/").toLowerCase();
  const homes = [winHome, winHome.replace(/^([a-z]):/, "/$1")];
  const slashed = typed?.replaceAll("\\", "/");
  const localHome = homes.find((h) => slashed?.toLowerCase() === h || slashed?.toLowerCase().startsWith(`${h}/`));
  const dir = slashed && localHome ? `~${slashed.slice(localHome.length)}` : typed;
  if (!host || host.startsWith("-")) {
    console.error(usage);
    process.exit(2);
  }
  return { host, dir, syncOnly, extra, yolo, print };
}

/** The absolute, symlink-free path of dir on host. */
export async function resolveRoot(host: string, dir = "~"): Promise<string> {
  const expr = dir === "~" ? '"$HOME"' : dir.startsWith("~/") ? `"$HOME"/${q(dir.slice(2))}` : q(dir);
  const res = await run({ host, root: "" }, `cd ${expr} && pwd -P`);
  if (res.code) throw new Error(`cannot open ${dir} on ${host} (exit ${res.code}): ${res.stderr}`);
  return res.stdout.toString("utf8").trim();
}

/** Forwards a local port to the same port on the remote host, for MCP servers served on localhost there. */
export function forward(host: string, port: number) {
  const [cmd, ...args] = sshArgv(host);
  const opts = ["-N", "-o", "ExitOnForwardFailure=yes", "-L", `${port}:127.0.0.1:${port}`];
  return spawn(cmd, [...args.slice(0, -1), ...opts, host], { stdio: "ignore" });
}

/** Waits until a local port accepts connections, so MCP servers behind a tunnel connect at startup. */
export async function waitForPort(port: number, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const open = await new Promise<boolean>((resolve) => {
      const s = connect(port, "127.0.0.1", () => {
        s.destroy();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
    if (open) return;
  }
}

/**
 * Opens the tunnels, waits for them, then runs the agent in the foreground with the terminal. Exits with the agent's
 * exit code after closing the tunnels and any other helper processes.
 */
export async function launchAgent(opts: {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  host: string;
  forwards: number[];
  env?: NodeJS.ProcessEnv;
  helpers?: ChildProcess[];
}): Promise<void> {
  const tunnels = [...opts.forwards.map((port) => forward(opts.host, port)), ...(opts.helpers ?? [])];
  await Promise.all(opts.forwards.map((port) => waitForPort(port)));
  const child = spawn(opts.command, opts.args, { cwd: opts.cwd, stdio: "inherit", env: opts.env ?? process.env });
  process.on("SIGINT", () => {}); // the agent handles Ctrl+C itself
  child.on("error", (e) => {
    for (const t of tunnels) t.kill();
    console.error(`${opts.name}: cannot start ${opts.command}: ${e.message}`);
    process.exit(1);
  });
  child.on("exit", (code) => {
    for (const t of tunnels) t.kill();
    process.exit(code ?? 1);
  });
}
