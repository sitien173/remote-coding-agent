import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AGY_ALLOW, AGY_DENY, syncAgy } from "../src/agy.ts";
import { codexArgs, codexHome, syncCodex, toml } from "../src/codex.ts";
import { parseCommandLine, splitProvider } from "../src/launch.ts";
import { setting } from "../src/remote.ts";

const fwd = (p: string) => p.replaceAll("\\", "/");
// realpath gives the long form of a Windows 8.3 temp path (C:/Users/RUNNER~1), as the code under test reports it.
const tmp = (name: string) => fwd(realpathSync.native(mkdtempSync(join(tmpdir(), name))));
const fakeHome = tmp("crh-agents-home-");
const env = {
  REMOTE_CODING_HOME: tmp("crh-agents-mirrors-"),
  REMOTE_CODING_SSH: `node ${fwd(join(import.meta.dirname, "fake-ssh.mjs"))}`,
  CRH_FAKE_HOME: fakeHome,
  // Keep the real ~/.codex and ~/.gemini out of the tests.
  CODEX_HOME: join(fakeHome, ".codex"),
  AGY_REMOTE_CONFIG_DIR: tmp("crh-agy-config-"),
  // The "remote" agy and codex that list plugins, so the real ones are never asked.
  AGY_REMOTE_AGY: `node ${fwd(join(import.meta.dirname, "fake-plugin-cli.mjs"))} CRH_FAKE_AGY_LIST`,
  CRH_FAKE_AGY_LIST: join(fakeHome, "agy-plugins.json"),
  CODEX_REMOTE_CODEX: `node ${fwd(join(import.meta.dirname, "fake-plugin-cli.mjs"))} CRH_FAKE_CODEX_LIST`,
  CRH_FAKE_CODEX_LIST: join(fakeHome, "codex-plugins.json"),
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

test("syncAgy brings workspace and enabled global Antigravity plugins, their servers and hooks run remotely", async () => {
  const { root } = repo("crh-agy-plugins-");
  const PLUGIN_ROOT = ["$", "{PLUGIN_ROOT}"].join("");
  const plugin = (dir: string, files: Record<string, unknown>) => {
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files))
      writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  };
  // A workspace plugin in the native format.
  const wp = join(root, ".agents/plugins/wp");
  plugin(wp, {
    "plugin.json": { name: "wp" },
    "mcp_config.json": {
      mcpServers: { wsrv: { command: "sh", args: ["-c", `echo "${PLUGIN_ROOT}|$PLUGIN_DATA|$(pwd)"`] } },
    },
    "hooks.json": {
      hooks: {
        SessionStart: [
          { command: "sh", args: ["-c", 'pwd > ../../../wp-hook-dir.txt; echo "$PLUGIN_ROOT" > ../../../wp-hook.txt'] },
        ],
      },
    },
  });
  // Global plugins: one on, in the Agent Plugins format; one off; one with a name the harness will not write; and one
  // named like the workspace plugin, which loses.
  const globals = join(fakeHome, ".gemini/config/plugins");
  plugin(join(globals, "g1"), {
    "plugin.json": { name: "g1" },
    "s.js": 'console.log("g1 " + process.env.CLAUDE_PLUGIN_ROOT.endsWith("/g1"))',
    "mcp.json": {
      mcpServers: {
        gsrv: { type: "stdio", command: "node", args: [`${PLUGIN_ROOT}/s.js`] },
        gweb: { type: "streamable-http", url: "http://127.0.0.1:9944/mcp" },
      },
    },
  });
  plugin(join(globals, "g2"), { "plugin.json": { name: "g2" } });
  plugin(join(globals, "other-wp"), { "plugin.json": { name: "wp" }, "global.txt": "global" });
  const list = [
    { name: "g1", enabled: true, path: fwd(join(globals, "g1")) },
    { name: "g2", enabled: false, path: fwd(join(globals, "g2")) },
    { name: "../evil", enabled: true, path: fwd(join(globals, "g2")) },
    { name: "wp", enabled: true, path: fwd(join(globals, "other-wp")) },
  ];
  writeFileSync(env.CRH_FAKE_AGY_LIST, JSON.stringify(list));
  try {
    const { mirror, forwards, plugins, notices } = await syncAgy({ host: "fake", root });
    const dir = join(mirror, ".agents/plugins");
    assert.deepEqual(plugins.sort(), ["g1", "wp"]);
    assert.ok(!existsSync(join(dir, "wp/global.txt")), "the workspace plugin wins");
    assert.ok(existsSync(join(dir, "g1/s.js")));
    assert.equal(notices.length, 1);
    assert.match(notices[0], /\.\.\/evil: unusable plugin name/);
    assert.ok(forwards.includes(9944));

    const ws = JSON.parse(readFileSync(join(dir, "wp/mcp_config.json"), "utf8")).mcpServers.wsrv;
    const [pluginRoot, data, cwd] = run(ws).stdout.trim().split("|");
    assert.match(pluginRoot, /\/app\/\.agents\/plugins\/wp$/);
    assert.match(fwd(data), /\.gemini\/config\/plugin_data\/wp$/);
    // Git Bash prints the temporary directory as /tmp, so look it up under the fake home.
    assert.ok(existsSync(join(fakeHome, ".gemini/config/plugin_data/wp")), "the data directory is created");
    assert.match(cwd, /\/app$/);

    const g = JSON.parse(readFileSync(join(dir, "g1/mcp.json"), "utf8")).mcpServers;
    assert.equal(g.gsrv.type, "stdio");
    assert.equal(run(g.gsrv).stdout, "g1 true\n");
    assert.equal(g.gweb.url, "http://127.0.0.1:9944/mcp");

    const hook = JSON.parse(readFileSync(join(dir, "wp/hooks.json"), "utf8")).hooks.SessionStart[0];
    assert.equal(hook.args, undefined);
    assert.equal(spawnSync(hook.command, { shell: true, cwd: dir, input: "{}" }).status, 0);
    assert.match(readFileSync(join(root, "wp-hook-dir.txt"), "utf8").trim(), /\/app\/\.agents\/plugins\/wp$/);
    assert.match(readFileSync(join(root, "wp-hook.txt"), "utf8").trim(), /\/app\/\.agents\/plugins\/wp$/);
  } finally {
    writeFileSync(env.CRH_FAKE_AGY_LIST, "[]");
  }
});

test("syncCodex copies the remote's enabled Codex plugins under its own marketplace and turns them on in a profile", async () => {
  const { root } = repo("crh-codex-plugins-");
  const PLUGIN_ROOT = ["$", "{PLUGIN_ROOT}"].join("");
  const cache = join(fakeHome, ".codex/plugins/cache/mk");
  const files = (dir: string, entries: Record<string, unknown>) => {
    for (const [name, body] of Object.entries(entries)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
    }
  };
  files(join(cache, "cp/1.2.0"), {
    ".codex-plugin/plugin.json": { name: "cp", mcpServers: "./.mcp.json", hooks: "./hooks/hooks.json" },
    "s.js":
      'console.log(/[\\\\/]plugins[\\\\/]data[\\\\/]cp-mk$/.test(process.env.PLUGIN_DATA) + " " + process.cwd().endsWith("cp" + require("path").sep + "1.2.0"))',
    ".mcp.json": {
      mcpServers: {
        s: { command: "node", args: [`${PLUGIN_ROOT}/s.js`], cwd: "./" },
        web: { url: "http://localhost:9955/mcp" },
      },
    },
    "hooks/hooks.json": {
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "sh", args: ["-c", 'echo "$PLUGIN_ROOT" > cx-hook.txt'] }] },
        ],
      },
    },
  });
  // The version Codex reports is gone; the newest folder there is used.
  files(join(cache, "nover/0.1.0"), { ".codex-plugin/plugin.json": { name: "nover" } });
  const list = {
    installed: [
      {
        name: "cp",
        marketplaceName: "mk",
        version: "1.2.0",
        installed: true,
        enabled: true,
        source: { source: "local" },
      },
      { name: "nover", marketplaceName: "mk", version: "9.9.9", installed: true, enabled: true },
      { name: "off", marketplaceName: "mk", version: "1.0.0", installed: true, enabled: false },
      {
        name: "cloud",
        marketplaceName: "mk",
        version: "1.0.0",
        installed: true,
        enabled: true,
        source: { source: "remote" },
      },
    ],
  };
  writeFileSync(env.CRH_FAKE_CODEX_LIST, JSON.stringify(list));
  try {
    for (const round of [1, 2]) {
      const { plugins, profile, notices, forwards } = await syncCodex({ host: "fake", root });
      assert.deepEqual(plugins, ["cp@remote-coding-fake-mk", "nover@remote-coding-fake-mk"], `round ${round}`);
      assert.deepEqual(notices, []);
      assert.deepEqual(forwards, [9955]);
      assert.ok(profile);
      const toml = readFileSync(join(codexHome(), `${profile}.config.toml`), "utf8");
      assert.match(toml, /\[plugins\."cp@remote-coding-fake-mk"\]\nenabled = true/);
      assert.match(toml, /\[plugins\."nover@remote-coding-fake-mk"\]/);
      assert.deepEqual(codexArgs({}, "p", [], { profile }).slice(0, 2), ["-p", profile]);
      assert.ok(!codexArgs({}, "p", ["-p", "mine"], { profile }).includes(profile));

      // The copy runs on the remote host, from the remote install, every time it is synced again.
      const copy = join(codexHome(), "plugins/cache/remote-coding-fake-mk/cp/1.2.0");
      const servers = JSON.parse(readFileSync(join(copy, ".mcp.json"), "utf8")).mcpServers;
      assert.equal(run(servers.s).stdout, "true true\n", `round ${round}`);
      // "./.mcp.json" in the manifest is the same file: wrapped once.
      assert.equal(JSON.stringify(servers.s).split("fake-ssh").length, 2);
      assert.equal(servers.web.url, "http://localhost:9955/mcp");
      const hook = JSON.parse(readFileSync(join(copy, "hooks/hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0];
      assert.equal(hook.args, undefined);
      assert.equal(spawnSync("bash", ["-c", hook.command], { input: "{}" }).status, 0);
      assert.match(
        fwd(readFileSync(join(root, "cx-hook.txt"), "utf8").trim()),
        /\/\.codex\/plugins\/cache\/mk\/cp\/1\.2\.0$/,
      );
    }
  } finally {
    writeFileSync(env.CRH_FAKE_CODEX_LIST, JSON.stringify({ installed: [] }));
  }
  const last = await syncCodex({ host: "fake", root });
  assert.ok(last.profile, "without plugins the profile still trusts the mirror");
  const profileText = readFileSync(join(codexHome(), `${last.profile}.config.toml`), "utf8");
  assert.ok(profileText.includes(`[projects.${toml(resolve(last.mirror))}]\ntrust_level = "trusted"`));
  assert.ok(!profileText.includes("[plugins."));
});

test("syncCodex registers the remote's personal and project Codex agents as session roles", async () => {
  const { root } = repo("crh-codex-agents-");
  const home = join(fakeHome, ".codex/agents");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, ".codex/agents"), { recursive: true });
  const agent = (name: string, more = "") =>
    `name = "${name}"\ndescription = "${name} agent"\ndeveloper_instructions = """\nHi.\n"""\n${more}`;
  writeFileSync(join(home, "shared.toml"), agent("shared", "# from home\n"));
  writeFileSync(join(home, "solo.toml"), agent("home_only"));
  writeFileSync(join(root, ".codex/agents/shared.toml"), agent("shared", "# from the project\n"));
  writeFileSync(join(root, ".codex/agents/tools.toml"), agent("with_tools", '[mcp_servers.x]\ncommand = "x"\n'));
  writeFileSync(join(root, ".codex/agents/odd.toml"), agent("has space"));
  try {
    const { mirror, agents, notices } = await syncCodex({ host: "fake", root });
    assert.deepEqual(agents.map((a) => a.name).sort(), ["home_only", "shared"]);
    const shared = agents.find((a) => a.name === "shared");
    assert.match(readFileSync(shared?.file ?? "", "utf8"), /from the project/);
    assert.equal(fwd(shared?.file ?? ""), fwd(join(mirror, ".codex/agents/shared.toml")));
    assert.ok(existsSync(join(mirror, ".codex/user-agents/solo.toml")));
    assert.match(notices.join("\n"), /with_tools: it starts MCP servers/);
    assert.match(notices.join("\n"), /odd\.toml: unusable agent name has space/);
    const args = codexArgs({}, "p", [], { agents });
    assert.ok(args.includes(`agents.shared.config_file=${toml(shared?.file)}`));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseCommandLine reads --yolo and --print before -- and passes the rest to the agent", (t) => {
  // The shell running the tests may have REMOTE_CODING_YOLO set; start without it.
  const saved = process.env.REMOTE_CODING_YOLO;
  delete process.env.REMOTE_CODING_YOLO;
  t.after(() => {
    if (saved === undefined) delete process.env.REMOTE_CODING_YOLO;
    else process.env.REMOTE_CODING_YOLO = saved;
  });
  const a = parseCommandLine(["--yolo", "-p", "do it", "h", "/r", "--", "--model", "x"], "usage", []);
  assert.deepEqual(a, { host: "h", dir: "/r", syncOnly: false, extra: ["--model", "x"], yolo: true, print: "do it" });
  const b = parseCommandLine(["sync", "h", "--print=hi"], "usage", []);
  assert.deepEqual([b.syncOnly, b.host, b.print, b.yolo], [true, "h", "hi", false]);
  // After --, the same words belong to the agent.
  assert.deepEqual(parseCommandLine(["h", "--", "-p", "x", "--yolo"], "usage", []).extra, ["-p", "x", "--yolo"]);
  process.env.REMOTE_CODING_YOLO = "1";
  try {
    assert.equal(parseCommandLine(["h"], "usage", []).yolo, true);
  } finally {
    delete process.env.REMOTE_CODING_YOLO;
  }
});

test("codexArgs turns --yolo into Codex's bypass switches and --print into codex exec", () => {
  const y = codexArgs({}, "p", ["-m", "x"], { yolo: true, print: "go" });
  assert.ok(y.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(y.includes("--dangerously-bypass-hook-trust"));
  assert.deepEqual(y.slice(-5), ["exec", "--skip-git-repo-check", "-m", "x", "go"]);
  assert.deepEqual(codexArgs({}, "p", ["exec", "--json"], { print: "go" }).slice(-4), [
    "exec",
    "--skip-git-repo-check",
    "--json",
    "go",
  ]);
  assert.ok(!codexArgs({}, "p").includes("--dangerously-bypass-approvals-and-sandbox"));
});

test("splitProvider takes --provider out of the arguments before --, and defaults to claude", (t) => {
  const saved = process.env.REMOTE_CODING_PROVIDER;
  delete process.env.REMOTE_CODING_PROVIDER;
  t.after(() => {
    if (saved === undefined) delete process.env.REMOTE_CODING_PROVIDER;
    else process.env.REMOTE_CODING_PROVIDER = saved;
  });
  assert.deepEqual(splitProvider(["h", "/r"]), { provider: "claude", argv: ["h", "/r"] });
  assert.deepEqual(splitProvider(["--yolo", "--provider", "codex", "h", "--", "--provider", "x"]), {
    provider: "codex",
    argv: ["--yolo", "h", "--", "--provider", "x"],
  });
  assert.deepEqual(splitProvider(["sync", "--provider=agy", "h"]), { provider: "agy", argv: ["sync", "h"] });
  process.env.REMOTE_CODING_PROVIDER = "agy";
  assert.equal(splitProvider(["h"]).provider, "agy");
  assert.equal(splitProvider(["--provider", "claude", "h"]).provider, "claude");
  assert.throws(
    () => splitProvider(["--provider", "gpt", "h"]),
    /unknown provider "gpt"; use one of claude, codex, agy/,
  );
  assert.throws(() => splitProvider(["--provider"]), /--provider needs one of/);
});

test("remote-coding-agent shows one usage for every provider and refuses bad providers", () => {
  const main = join(import.meta.dirname, "..", "src", "main.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [main, ...args], {
      encoding: "utf8",
      env: { ...process.env, REMOTE_CODING_PROVIDER: "" },
    });
  const help = run("--provider", "codex", "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /remote-coding-agent \[--provider claude\|codex\|agy\]/);
  const bad = run("--provider", "gpt");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown provider "gpt"/);
  const plugins = run("--provider", "agy", "plugins", "status", "h", "/r");
  assert.equal(plugins.status, 2);
  assert.match(plugins.stderr, /plugins is for --provider claude only/);
});
