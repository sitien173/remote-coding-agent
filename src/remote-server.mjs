// @ts-check
/**
 * A dependency-free MCP stdio server. claude-remote copies this file to the remote host and starts it there once per
 * session, over one SSH connection, with `node remote-server.mjs bash <host>`. Each bash call then starts a shell
 * on the remote host directly instead of opening a new SSH connection. The local mcp.ts reuses serve().
 * Keep it to Node built-ins: the remote host has only Node, not this package's dependencies.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants, homedir, hostname } from "node:os";
import { join } from "node:path";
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
if (process.argv[2] === "list-mcp") {
  const servers = claudeJsonServers(process.argv[3]);
  /** @param {Record<string, any>} scope */
  const list = (scope) =>
    Object.fromEntries(
      Object.entries(scope).map(([name, { command, args, env, ...rest }]) => [name, command ? { ...rest } : rest]),
    );
  process.stdout.write(JSON.stringify({ user: list(servers.user), local: list(servers.local) }));
}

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
