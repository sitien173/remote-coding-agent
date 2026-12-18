// @ts-check
/**
 * A dependency-free MCP stdio server. claude-remote copies this file to the remote host and starts it there once per
 * session, over one SSH connection, with `node remote-server.mjs bash <host>`. Each bash call then starts a shell
 * on the remote host directly instead of opening a new SSH connection. The local mcp.ts reuses serve().
 * Keep it to Node built-ins: the remote host has only Node, not this package's dependencies.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { constants, homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";

/**
 * @typedef {{ content: { type: "text", text: string }[], isError: boolean }} ToolResult
 * @typedef {{
 *   description: string,
 *   inputSchema: Record<string, unknown>,
 *   run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>,
 * }} Tool
 */

/** @param {string} text @param {boolean} [isError] @returns {ToolResult} */
export const reply = (text, isError = false) => ({ content: [{ type: "text", text }], isError });

/**
 * Serves tools as MCP over newline-delimited JSON-RPC on stdin and stdout, until stdin closes.
 * @param {{ name: string, version: string, instructions?: string }} info
 * @param {Record<string, Tool>} tools
 */
export function serve(info, tools) {
  /** @type {Map<unknown, AbortController>} */
  const pending = new Map();
  /** @param {unknown} id @param {Record<string, unknown>} body */
  const send = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
  /** @type {Record<string, (params: any) => unknown>} */
  const methods = {
    initialize: (params) => ({
      // Tools work the same in every protocol version, so the client's version is accepted as is.
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: info.name, version: info.version },
      ...(info.instructions ? { instructions: info.instructions } : {}),
    }),
    ping: () => ({}),
    "tools/list": () => ({
      tools: Object.entries(tools).map(([name, t]) => ({
        name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    }),
    "tools/call": async (params) => {
      const tool = Object.hasOwn(tools, params?.name) ? tools[params.name] : undefined;
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
      try {
        return await tool.run(params.arguments ?? {}, params.signal);
      } catch (e) {
        return reply(e instanceof Error ? e.message : String(e), true);
      }
    },
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send(null, { error: { code: -32700, message: "Parse error" } });
    }
    const { id, method, params } = msg ?? {};
    if (method === "notifications/cancelled") return pending.get(params?.requestId)?.abort();
    // Notifications need no answer, and this server sends no requests whose responses would arrive here.
    if (id === undefined || id === null || typeof method !== "string") return;
    const handler = Object.hasOwn(methods, method) ? methods[method] : undefined;
    if (!handler) return send(id, { error: { code: -32601, message: `Method not found: ${method}` } });
    const ac = new AbortController();
    pending.set(id, ac);
    try {
      const result = await handler({ ...params, signal: ac.signal });
      // A cancelled request gets no response.
      if (!ac.signal.aborted) send(id, { result });
    } catch (e) {
      const err = /** @type {{ code?: number, message?: string }} */ (e);
      send(id, { error: { code: err.code ?? -32603, message: err.message ?? String(e) } });
    } finally {
      pending.delete(id);
    }
  });
  // Claude Code closed the session: stop running commands and exit.
  lines.on("close", () => {
    for (const ac of pending.values()) ac.abort();
    process.exit(0);
  });
}

const MAX = 30_000;
const HALF = MAX / 2;
const LIMIT = 3_600_000;

/** Shell variables that describe the shell that printed the environment, not the environment to pass on. */
const SHELL_STATE = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
const MARK = "\0claude-remote-env\0";

/**
 * The environment bash commands run with. By default the server's own, which it got from the login shell that
 * started it. envCmd, such as `NO_TMUX=1 zsh -ic`, names a shell whose environment to use instead: it runs once,
 * prints its environment after a marker, so output from its startup files is skipped, and exits.
 * @param {string | undefined} envCmd
 * @returns {Promise<{ env: NodeJS.ProcessEnv, warning: string }>}
 */
function loadEnv(envCmd) {
  if (!envCmd) return Promise.resolve({ env: process.env, warning: "" });
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", `${envCmd} 'printf "\\0claude-remote-env\\0"; env -0'`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Buffer[]} */
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const fail = (/** @type {string} */ why) =>
      resolve({
        env: process.env,
        warning: `[claude-remote: CLAUDE_REMOTE_ENV ${JSON.stringify(envCmd)} ${why}; using the login environment]\n`,
      });
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString("utf8");
      const at = text.indexOf(MARK);
      if (at < 0) return fail(`failed (exit ${code}): ${Buffer.concat(err).toString("utf8").trim().slice(-500)}`);
      /** @type {NodeJS.ProcessEnv} */
      const env = {};
      for (const entry of text.slice(at + MARK.length).split("\0")) {
        const eq = entry.indexOf("=");
        if (eq > 0 && !SHELL_STATE.has(entry.slice(0, eq))) env[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      resolve({ env, warning: "" });
    });
  });
}

/**
 * Runs command with bash -c in the server's directory. The server started in a login shell, so commands see the
 * login PATH without paying for a login shell on each call. Output keeps the first and last 15000 bytes.
 * @param {string} command @param {number} timeoutMs @param {AbortSignal} signal @param {NodeJS.ProcessEnv} env
 * @returns {Promise<ToolResult>}
 */
function bash(command, timeoutMs, signal, env) {
  return new Promise((resolve) => {
    // Its own process group, so a timeout or cancel also stops what the command started.
    const group = process.platform !== "win32";
    const child = spawn("bash", ["-c", command], { stdio: ["ignore", "pipe", "pipe"], detached: group, env });
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let total = 0;
    /** @param {Buffer} chunk */
    const take = (chunk) => {
      total += chunk.length;
      if (head.length < HALF) {
        const room = HALF - head.length;
        head = Buffer.concat([head, chunk.subarray(0, room)]);
        chunk = chunk.subarray(room);
      }
      if (!chunk.length) return;
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > 4 * HALF) tail = tail.subarray(tail.length - 2 * HALF);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);

    let note = "";
    let killed = false;
    /** @param {NodeJS.Signals} sig */
    const kill = (sig) => {
      try {
        if (group && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {}
    };
    /** @param {string} why */
    const stop = (why) => {
      if (killed) return;
      killed = true;
      note = why;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 2000).unref();
    };
    const timer = setTimeout(() => stop(`[timed out after ${timeoutMs} ms]`), timeoutMs);
    const onAbort = () => stop("[cancelled]");
    signal.addEventListener("abort", onAbort, { once: true });

    let done = false;
    /** @param {number} code */
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      let out;
      if (total <= head.length + tail.length && total <= MAX) {
        out = Buffer.concat([head, tail]).toString("utf8");
      } else {
        const end = tail.subarray(Math.max(0, tail.length - HALF));
        const cut = total - head.length - end.length;
        out = `${head.toString("utf8")}\n[... ${cut} bytes cut ...]\n${end.toString("utf8")}`;
      }
      if (note) out += `${out.endsWith("\n") || !out ? "" : "\n"}${note}`;
      resolve(reply(code ? `${out}\n[exit ${code}]` : out, code !== 0));
    };
    child.on("error", (e) => {
      note = e.message;
      finish(127);
    });
    child.on("exit", (code, sig) => {
      const exit = killed && note.startsWith("[timed out") ? 124 : (code ?? 128 + (sig ? constants.signals[sig] : 0));
      child.on("close", () => finish(exit));
      // A background job that keeps the pipes open must not hold the call until it ends.
      setTimeout(() => finish(exit), 200);
    });
  });
}

/**
 * The MCP servers Claude Code on this host would load from ~/.claude.json for the project in root: user scope, and
 * local scope, which wins on a name clash.
 * @param {string} root
 * @returns {{ user: Record<string, any>, local: Record<string, any> }}
 */
function claudeJsonServers(root) {
  const file = join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
  try {
    const config = JSON.parse(readFileSync(file, "utf8"));
    return { user: config.mcpServers ?? {}, local: config.projects?.[root]?.mcpServers ?? {} };
  } catch {
    return { user: {}, local: {} };
  }
}

/** Expands ${VAR} and ${VAR:-default} like Claude Code does in MCP configs. @param {string} s */
const expand = (s) => String(s).replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? "");

// list-mcp <root>: the servers from ~/.claude.json, for the client's MCP config. A stdio server is listed without its
// command, args and env, which stay on this host; the client starts it by name with `mcp`.
// mcp <root> <name>: starts a stdio server from ~/.claude.json, with stdin and stdout passed through.
if (process.argv[2] === "mcp") {
  const [root, name] = process.argv.slice(3);
  const { user, local } = claudeJsonServers(root);
  const server = Object.hasOwn(local, name) ? local[name] : Object.hasOwn(user, name) ? user[name] : undefined;
  if (!server?.command) {
    console.error(`claude-remote: no stdio MCP server ${name} in ~/.claude.json for ${root}`);
    process.exit(1);
  }
  const env = { ...process.env };
  for (const [k, v] of Object.entries(server.env ?? {})) env[k] = expand(v);
  const child = spawn(expand(server.command), (server.args ?? []).map(expand), { stdio: "inherit", env });
  for (const sig of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"])) process.on(sig, () => child.kill(sig));
  child.on("error", (e) => {
    console.error(`claude-remote: cannot start MCP server ${name}: ${e.message}`);
    process.exit(127);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}

/** The user's home: $HOME, as the shell and Claude Code on this host see it. */
const userHome = () => process.env.HOME || homedir();

/** An @path import: after a line start or whitespace, and shaped like a path rather than an @mention. */
const IMPORT = /(^|\s)@([^\s`]*[./][^\s`]*?)(?=[),;:]?(\s|$))/g;

/**
 * Replaces the @imports of instruction text with the files' content, five levels deep like Claude Code. Imports in
 * code fences stay, as do those that name no readable file.
 * @param {string} text @param {string} base the directory relative imports start from @param {number} depth
 * @returns {string}
 */
function expandImports(text, base, depth = 0) {
  if (depth > 4) return text;
  let fenced = false;
  return text
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("```")) fenced = !fenced;
      if (fenced) return line;
      return line.replace(IMPORT, (whole, lead, target) => {
        const path = target.startsWith("~/") ? join(userHome(), target.slice(2)) : resolve(base, target);
        try {
          return lead + expandImports(readFileSync(path, "utf8"), dirname(path), depth + 1).trimEnd();
        } catch {
          return whole;
        }
      });
    })
    .join("\n");
}

/** The .md files under dir, sorted, any depth. @param {string} dir @returns {string[]} */
function markdownUnder(dir) {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".md"))
      .map((d) => join(d.parentPath, d.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * The instruction files Claude Code would load for root, in its order: the user's ~/.claude/CLAUDE.md and rules, then
 * the project's CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md and .claude/rules, with AGENTS.md where a directory has
 * no CLAUDE.md. dirs adds the files of those subdirectories and the directories between.
 * @param {string} root @param {string[]} dirs
 * @returns {{ label: string, path: string, kind: "user" | "project" | "local", content: string }[]}
 */
function instructions(root, dirs = []) {
  const home = userHome();
  const slash = (/** @type {string} */ p) => p.replaceAll("\\", "/");
  /** @type {{ label: string, path: string, kind: "user" | "project" | "local", content: string }[]} */
  const found = [];
  const seen = new Set();
  /** @param {string} path */
  const add = (path) => {
    let real;
    let text;
    try {
      real = realpathSync(path);
      text = readFileSync(real, "utf8");
    } catch {
      return false;
    }
    if (seen.has(real)) return true;
    seen.add(real);
    const label = slash(path).startsWith(`${slash(root)}/`)
      ? slash(relative(root, path))
      : slash(path).replace(slash(home), "~");
    const kind = !label.startsWith("~/") ? (label.endsWith("CLAUDE.local.md") ? "local" : "project") : "user";
    found.push({ label, path: slash(path), kind, content: expandImports(text, dirname(real)).trim() });
    return true;
  };
  /** @param {string} dir @param {boolean} isRoot */
  const project = (dir, isRoot) => {
    const claude = [add(join(dir, "CLAUDE.md")), isRoot && add(join(dir, ".claude", "CLAUDE.md"))].some(Boolean);
    if (!claude && !add(join(dir, "AGENTS.md")) && isRoot) add(join(dir, ".claude", "AGENTS.md"));
    add(join(dir, "CLAUDE.local.md"));
  };
  add(join(home, ".claude", "CLAUDE.md"));
  for (const rule of markdownUnder(join(home, ".claude", "rules"))) add(rule);
  project(root, true);
  for (const rule of markdownUnder(join(root, ".claude", "rules"))) add(rule);
  for (const dir of dirs) {
    const rel = relative(root, resolve(root, dir));
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const parts = rel.split(/[\\/]/).filter(Boolean);
    for (let i = 1; i <= parts.length; i++) project(join(root, ...parts.slice(0, i)), false);
  }
  return found;
}

/**
 * The instruction files as one Markdown file for the local snapshot that Claude Code loads as CLAUDE.md.
 * @param {ReturnType<typeof instructions>} found @returns {string}
 */
function renderInstructions(found) {
  if (!found.length) return "";
  const head = [
    "# Remote project instructions",
    "These files were written for sessions that run on the remote host. Every tool, command, script, package manager, path and environment variable they name exists on the remote host only. Run each of them through mcp__remote__bash, and read or edit files through the mcp__fs__* tools. Never run, install or look for any of them on the local machine, even where a file says to run it locally or names a tool that the local machine also has.",
    "Where a tool they name is also an MCP server or MCP tool in this session (the same name, or plainly the same tool), call that MCP tool instead of running the command through mcp__remote__bash: it is the same tool, already set up for the remote project.",
    "The files below are as they were when the user last loaded them: at session start, or with /remote-context. Follow them as you would CLAUDE.md.",
  ].join("\n\n");
  return `${[head, ...found.map((f) => `## ${f.label} (${f.path})\n\n${f.content}`)].join("\n\n")}\n`;
}

if (process.argv[2] === "list-mcp") {
  const servers = claudeJsonServers(process.argv[3]);
  /** @param {Record<string, any>} scope */
  const list = (scope) =>
    Object.fromEntries(
      Object.entries(scope).map(([name, { command, args, env, ...rest }]) => [name, command ? { ...rest } : rest]),
    );
  const root = process.argv[3];
  const files = root ? renderInstructions(instructions(root)) : "";
  process.stdout.write(JSON.stringify({ user: list(servers.user), local: list(servers.local), instructions: files }));
}

if (process.argv[2] === "bash") {
  const host = process.argv[3] || hostname();
  const envCmd = process.argv[4];
  const root = process.cwd();
  // Loads while Claude Code starts up; the first bash call waits for it.
  const ready = loadEnv(envCmd);
  let warned = false;
  const secrets = envCmd
    ? " The environment comes from the user's shell startup files and holds API keys and tokens: never print the whole environment (env, printenv, set, export -p) or the value of a secret variable."
    : "";
  serve(
    {
      name: "claude-remote",
      version: "0.2.0",
      instructions: `bash runs on SSH host ${host} in ${root}. File operations go through the mcp__fs__* tools, which run on the same host. Search with rg, grep or find through bash.${secrets}`,
    },
    {
      context: {
        description: `Read the remote project's instruction files as Claude Code would load them: the user's ~/.claude/CLAUDE.md and rules, the project's CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md, .claude/rules, and AGENTS.md where a directory has no CLAUDE.md, with @imports resolved, as JSON: { files: [{ label, path, kind }], markdown }. The session loads a snapshot of them as CLAUDE.md that the user refreshes with /remote-context; this tool only reads.`,
        inputSchema: {
          type: "object",
          properties: {
            dirs: {
              type: "array",
              items: { type: "string" },
              description: "Subdirectories, relative to the project root, whose CLAUDE.md files to add",
            },
          },
        },
        run: async ({ dirs }) => {
          const list = Array.isArray(dirs) ? dirs.filter((d) => typeof d === "string") : [];
          const found = instructions(root, list);
          const files = found.map(({ label, path, kind }) => ({ label, path, kind }));
          return reply(JSON.stringify({ files, markdown: renderInstructions(found) }));
        },
      },
      bash: {
        description: `Run a bash command on ${host} in ${root}. Each call starts a fresh bash shell with the login environment, so cd and exported variables do not persist. stdout and stderr are merged; stdin is empty.`,
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeout_ms: {
              type: "integer",
              minimum: 1,
              maximum: LIMIT,
              description: "Default and maximum 3600000, 60 minutes",
            },
          },
          required: ["command"],
        },
        run: async ({ command, timeout_ms }, signal) => {
          if (typeof command !== "string") throw new Error("command must be a string");
          const t = timeout_ms ?? LIMIT;
          if (!Number.isInteger(t) || /** @type {number} */ (t) < 1 || /** @type {number} */ (t) > LIMIT) {
            throw new Error(`timeout_ms must be an integer from 1 to ${LIMIT}`);
          }
          const { env, warning } = await ready;
          const res = await bash(command, /** @type {number} */ (t), signal, env);
          if (warning && !warned) {
            warned = true;
            res.content[0].text = warning + res.content[0].text;
          }
          return res;
        },
      },
    },
  );
}
