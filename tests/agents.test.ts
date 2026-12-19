import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AGY_ALLOW, AGY_DENY, syncAgy } from "../src/agy.ts";
import { codexArgs, syncCodex, toml } from "../src/codex.ts";
import { setting } from "../src/remote.ts";

const fwd = (p: string) => p.replaceAll("\\", "/");
const tmp = (name: string) => fwd(mkdtempSync(join(tmpdir(), name)));
const fakeHome = tmp("crh-agents-home-");
const env = {
  REMOTE_CODING_HOME: tmp("crh-agents-mirrors-"),
  REMOTE_CODING_SSH: `node ${fwd(join(import.meta.dirname, "fake-ssh.mjs"))}`,
  CRH_FAKE_HOME: fakeHome,
  // Keep the real ~/.codex and ~/.gemini out of the tests.
  CODEX_HOME: join(fakeHome, ".codex"),
  AGY_REMOTE_CONFIG_DIR: tmp("crh-agy-config-"),
};
Object.assign(process.env, env);
// The user's own shell setting would change how servers start; these tests use the login shell.
for (const k of ["CLAUDE_REMOTE_ENV", "REMOTE_CODING_ENV", "CLAUDE_REMOTE_HOME", "CLAUDE_REMOTE_SSH"])
  delete process.env[k];

type Server = { command: string; args: string[]; env?: Record<string, string> };

async function connect(server: Server) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({ ...server, env: { ...getDefaultEnvironment(), ...env, ...server.env } }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  return { text: (res.content as { text: string }[])[0].text, isError: Boolean(res.isError) };
}

const run = (s: { command: string; args: string[] }) => spawnSync(s.command, s.args, { encoding: "utf8", input: "" });

/** A repository with the project one level down, so instruction files load from both. */
function repo(name: string) {
  const top = tmp(name);
  mkdirSync(join(top, ".git"));
  const root = join(top, "app");
  mkdirSync(root);
  return { top, root: fwd(root) };
}

test("settings read REMOTE_CODING_* first and fall back to CLAUDE_REMOTE_*", () => {
  try {
    process.env.CLAUDE_REMOTE_CLAUDE = "old";
    assert.equal(setting("CLAUDE"), "old");
    process.env.REMOTE_CODING_CLAUDE = "new";
    assert.equal(setting("CLAUDE"), "new");
    // An empty new value still wins, so it can turn an old one off.
    process.env.REMOTE_CODING_CLAUDE = "";
    assert.equal(setting("CLAUDE"), "");
  } finally {
    delete process.env.CLAUDE_REMOTE_CLAUDE;
    delete process.env.REMOTE_CODING_CLAUDE;
  }
});

test("toml writes strings, arrays and inline tables codex -c accepts", () => {
  assert.equal(toml('a "b"\nc\\'), '"a \\"b\\"\\nc\\\\"');
  assert.equal(
    toml({ command: "ssh", args: ["-T", "x y"], n: 3, ok: true, "a.b": "c" }),
    '{ command = "ssh", args = ["-T", "x y"], n = 3, ok = true, "a.b" = "c" }',
  );
  const args = codexArgs({ remote: { command: "ssh" } }, "be remote", ["exec", "hi"]);
  assert.deepEqual(args.slice(0, 4), ["--disable", "shell_tool", "--disable", "view_image"]);
  assert.ok(args.includes('mcp_servers.remote={ command = "ssh" }'));
  assert.ok(args.includes('developer_instructions="be remote"'));
  assert.deepEqual(args.slice(-3), ["exec", "--skip-git-repo-check", "hi"]);
  assert.deepEqual(codexArgs({}, "p", ["resume"]).slice(-1), ["resume"]);
});

test("syncCodex mirrors skills and hooks, snapshots AGENTS.md and serves the remote tools", async () => {
  const { top, root } = repo("crh-codex-");
  mkdirSync(join(fakeHome, ".codex"), { recursive: true });
  writeFileSync(join(fakeHome, ".codex/AGENTS.md"), "# codex user rules\n");
  writeFileSync(join(top, "AGENTS.md"), "# repo rules\n");
  writeFileSync(join(root, "AGENTS.md"), "# app rules\n");
  writeFileSync(join(root, "AGENTS.override.md"), "# app override\n");
  writeFileSync(join(root, "CLAUDE.md"), "# claude only\n");
  for (const d of [".agents/skills/a", ".codex/skills/c", ".claude/skills/x"]) {
    mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, d, "SKILL.md"), "---\nname: s\n---\n");
  }
  const hook = "cat > codex-hook-in.json";
  writeFileSync(
    join(root, ".codex/hooks.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hook }] }] } }),
  );

  const { mirror, servers, instructions } = await syncCodex({ host: "fake", root });
  assert.ok(existsSync(join(mirror, ".agents/skills/a/SKILL.md")));
  assert.ok(existsSync(join(mirror, ".codex/skills/c/SKILL.md")));
  assert.ok(!existsSync(join(mirror, ".claude")));
  // Codex's order: the user's file, then each directory from the repository root down; an override replaces AGENTS.md.
  assert.equal(readFileSync(join(mirror, "AGENTS.md"), "utf8"), instructions);
  const order = ["# codex user rules", "# repo rules", "# app override"].map((s) => instructions.indexOf(s));
  assert.ok(
    order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])),
    String(order),
  );
  assert.ok(!instructions.includes("# app rules") && !instructions.includes("# claude only"));
  assert.match(instructions, /through mcp__remote__bash/);

  const command = JSON.parse(readFileSync(join(mirror, ".codex/hooks.json"), "utf8")).hooks.Stop[0].hooks[0].command;
  assert.equal(spawnSync("bash", ["-c", command], { input: "{}" }).status, 0);
  assert.equal(readFileSync(join(root, "codex-hook-in.json"), "utf8"), "{}");

  assert.equal(servers.remote.tool_timeout_sec, 3660);
  assert.equal(servers.fs.default_tools_approval_mode, "approve");
  const [remote, harness] = await Promise.all([connect(servers.remote as Server), connect(servers.harness as Server)]);
  try {
    assert.deepEqual((await remote.listTools()).tools.map((t) => t.name).sort(), ["bash", "context"]);
    assert.match(remote.getInstructions() ?? "", /mcp__fs__\*/);
    const ctx = JSON.parse((await call(remote, "context")).text) as { files: { label: string }[] };
    assert.deepEqual(
      ctx.files.map((f) => f.label),
      ["~/.codex/AGENTS.md", fwd(join(top, "AGENTS.md")).replace(fakeHome, "~"), "AGENTS.override.md"],
    );
    assert.match((await call(harness, "sync_context")).text, /new session/);
  } finally {
    await Promise.all([remote.close(), harness.close()]);
  }
});

test("syncAgy mirrors .agents, runs hooks and MCP servers remotely and writes session settings", async () => {
  const { top, root } = repo("crh-agy-");
  mkdirSync(join(fakeHome, ".gemini/config"), { recursive: true });
  writeFileSync(join(fakeHome, ".gemini/GEMINI.md"), "# gemini user rules\n");
  writeFileSync(join(top, "GEMINI.md"), "# repo gemini\n");
  writeFileSync(join(root, "AGENTS.md"), "# app agents\n");
  mkdirSync(join(root, ".agents/skills/s"), { recursive: true });
  mkdirSync(join(root, ".agents/rules"), { recursive: true });
  mkdirSync(join(root, "tools"), { recursive: true });
  writeFileSync(join(root, ".agents/skills/s/SKILL.md"), "---\nname: s\n---\n");
  writeFileSync(join(root, ".agents/rules/style.md"), "# style\n");
  writeFileSync(join(root, ".agents/skills.json"), "{}");
  const hooks = {
    gate: {
      PreToolUse: [{ matcher: "*", hooks: [{ command: "cat > ../agy-hook-in.json; pwd > ../agy-hook-dir.txt" }] }],
    },
    hello: { SessionStart: [{ type: "command", command: "echo hi > ../agy-start.txt", timeout: 5 }] },
  };
  writeFileSync(join(root, ".agents/hooks.json"), JSON.stringify(hooks));
  const workspace = {
    mcpServers: {
      here: { command: "pwd", cwd: "tools", disabled: false },
      web: { serverUrl: "http://localhost:9922/mcp" },
      both: { command: "echo", args: ["workspace"] },
    },
  };
  writeFileSync(join(root, ".agents/mcp_config.json"), JSON.stringify(workspace));
  const global = {
    mcpServers: {
      greet: { command: "node", args: ["-e", 'console.log("global " + process.env.G)'], env: { G: "hi" } },
      both: { command: "echo", args: ["global"] },
    },
  };
  writeFileSync(join(fakeHome, ".gemini/config/mcp_config.json"), JSON.stringify(global));
  writeFileSync(
    join(env.AGY_REMOTE_CONFIG_DIR, "settings.json"),
    JSON.stringify({ model: "m", trustedWorkspaces: ["/mine"], permissions: { allow: ["command(git status)"] } }),
  );

  const { mirror, settings, forwards, instructions } = await syncAgy({ host: "fake", root });
  assert.ok(existsSync(join(mirror, ".agents/skills/s/SKILL.md")));
  assert.ok(existsSync(join(mirror, ".agents/rules/style.md")));
  assert.ok(!existsSync(join(mirror, ".agents/skills.json")));
  assert.match(readFileSync(join(mirror, "GEMINI.md"), "utf8"), /mcp_remote_bash/);
  assert.equal(readFileSync(join(mirror, "AGENTS.md"), "utf8"), instructions);
  const order = ["# gemini user rules", "# repo gemini", "# app agents"].map((s) => instructions.indexOf(s));
  assert.ok(
    order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])),
    String(order),
  );

  const servers = JSON.parse(readFileSync(join(mirror, ".agents/mcp_config.json"), "utf8")).mcpServers;
  assert.deepEqual(servers.web, workspace.mcpServers.web);
  assert.deepEqual(forwards, [9922]);
  assert.equal(servers.here.disabled, false);
  // Git Bash may print the temporary directory as /tmp, so compare the end of the path.
  assert.match(run(servers.here).stdout.trim(), /\/app\/tools$/);
  assert.equal(run(servers.both).stdout, "workspace\n");
  assert.ok(!JSON.stringify(servers.greet).includes("process.env.G"));
  assert.equal(run(servers.greet).stdout, "global hi\n");
  assert.equal(servers.remote.tools.bash.eager, true);
  assert.equal(servers.fs.tools.read_text_file.eager, true);
  assert.equal(servers.harness.env.REMOTE_CODING_AGENT, "agy");

  const session = JSON.parse(readFileSync(settings, "utf8"));
  assert.deepEqual(session.trustedWorkspaces, ["/mine", mirror]);
  assert.deepEqual(session.permissions.allow, ["command(git status)", ...AGY_ALLOW]);
  assert.deepEqual(session.permissions.deny, AGY_DENY);
  assert.equal(session.model, undefined);

  // agy runs hooks with sh -c, or cmd /c on Windows, from the directory that holds hooks.json.
  const mirrored = JSON.parse(readFileSync(join(mirror, ".agents/hooks.json"), "utf8"));
  const pre = mirrored.gate.PreToolUse[0];
  assert.equal(pre.matcher, "*");
  const shell = (command: string) =>
    spawnSync(command, { shell: true, cwd: join(mirror, ".agents"), input: '{"toolCall":{}}', encoding: "utf8" });
  assert.equal(shell(pre.hooks[0].command).status, 0);
  assert.equal(readFileSync(join(root, "agy-hook-in.json"), "utf8"), '{"toolCall":{}}');
  assert.match(readFileSync(join(root, "agy-hook-dir.txt"), "utf8").trim(), /\/app\/\.agents$/);
  assert.equal(mirrored.hello.SessionStart[0].timeout, 5);
  assert.equal(shell(mirrored.hello.SessionStart[0].command).status, 0);
  assert.equal(readFileSync(join(root, "agy-start.txt"), "utf8"), "hi\n");

  const remote = await connect(servers.remote);
  try {
    assert.match(remote.getInstructions() ?? "", /mcp_fs_\*/);
    const ctx = JSON.parse((await call(remote, "context")).text) as { files: { label: string }[] };
    assert.equal(ctx.files.length, 3);
    assert.match((await call(remote, "bash", { command: "pwd" })).text.trim(), /\/app$/);
  } finally {
    await remote.close();
  }
});

test("syncAgy and syncCodex work on a project with no agent files", async () => {
  const root = tmp("crh-bare-");
  const agy = await syncAgy({ host: "fake", root });
  const servers = JSON.parse(readFileSync(join(agy.mirror, ".agents/mcp_config.json"), "utf8")).mcpServers;
  // The fake home may still hold the global servers of the test before; the harness's three must be there.
  for (const name of ["fs", "harness", "remote"]) assert.ok(servers[name], name);
  assert.ok(existsSync(join(agy.mirror, "GEMINI.md")));
  const codex = await syncCodex({ host: "fake", root });
  assert.deepEqual(Object.keys(codex.servers).sort(), ["fs", "harness", "remote"]);
});
