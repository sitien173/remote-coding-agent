import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { approve, removeInstalls, staleMirrorInstalls, storePath } from "../src/plugin-store.ts";
import { watchStatus } from "../src/status.ts";
import { syncContext, trustClaudeProject } from "../src/sync.ts";

const fwd = (p: string) => p.replaceAll("\\", "/");
const root = fwd(mkdtempSync(join(tmpdir(), "crh-remote-")));
const env = {
  CLAUDE_REMOTE_HOME: mkdtempSync(join(tmpdir(), "crh-home-")),
  CLAUDE_REMOTE_SSH: `node ${fwd(join(import.meta.dirname, "fake-ssh.mjs"))}`,
  CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "crh-config-")),
  CRH_FAKE_HOME: fwd(mkdtempSync(join(tmpdir(), "crh-fake-home-"))),
};
Object.assign(process.env, env);
// These tests set the older CLAUDE_REMOTE_* names, which still work; a newer name in the user's shell would win over them.
for (const k of ["HOME", "SSH", "ENV"]) delete process.env[`REMOTE_CODING_${k}`];

/** Connects an MCP client the way Claude Code would, from an entry of the generated MCP config. */
async function connect(server: { command: string; args: string[]; env?: Record<string, string> }) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({ ...server, env: { ...getDefaultEnvironment(), ...env, ...server.env } }),
  );
  return client;
}

let local: Client;
let remote: Client;
before(async () => {
  const { mcpConfig } = await syncContext({ host: "fake", root });
  const servers = JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers;
  [local, remote] = await Promise.all([connect(servers.harness), connect(servers.remote)]);
});
after(() => Promise.all([local.close(), remote.close()]));

async function call(client: Client, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  const res = await client.callTool({ name, arguments: args }, { signal });
  return { text: (res.content as { text: string }[])[0].text, isError: Boolean(res.isError) };
}

test("the remote server has bash and the local one sync_context", async () => {
  assert.deepEqual((await remote.listTools()).tools.map((t) => t.name).sort(), ["bash", "context"]);
  assert.deepEqual(
    (await local.listTools()).tools.map((t) => t.name),
    ["sync_context"],
  );
  assert.match((await call(local, "sync_context")).text, /Synced the remote context/);
});

test("bash runs in the project root and reports the exit code", async () => {
  writeFileSync(join(root, "b.txt"), "hello");
  const res = await call(remote, "bash", { command: 'cat b.txt; echo " it\'s"; echo oops >&2; exit 3' });
  assert.equal(res.isError, true);
  assert.match(res.text, /hello it's/);
  assert.match(res.text, /oops/);
  assert.match(res.text, /\[exit 3\]$/);
  const ok = await call(remote, "bash", { command: "cat; echo done" });
  assert.deepEqual(ok, { text: "done\n", isError: false });
});

test("bash stops at the timeout, on cancel, and clips long output", async () => {
  const slow = await call(remote, "bash", { command: "sleep 5", timeout_ms: 300 });
  assert.equal(slow.isError, true);
  assert.match(slow.text, /^\[timed out after 300 ms\]\n\[exit 124\]$/);
  await assert.rejects(call(remote, "bash", { command: "sleep 5" }, AbortSignal.timeout(300)));
  const long = await call(remote, "bash", { command: "head -c 100000 /dev/zero | tr '\\0' a; echo; echo END" });
  assert.match(long.text, /^a{15000}\n\[\.\.\. \d+ bytes cut \.\.\.\]\n/);
  assert.match(long.text, /END\n$/);
  assert.ok(long.text.length < 31_000);
  const bad = await call(remote, "bash", { command: "true", timeout_ms: 0 });
  assert.equal(bad.isError, true);
});

/** Starts the remote server with CLAUDE_REMOTE_ENV set to cmd. */
async function startWithEnv(cmd: string) {
  process.env.CLAUDE_REMOTE_ENV = cmd;
  try {
    const { mcpConfig } = await syncContext({ host: "fake", root });
    return await connect(JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers.remote);
  } finally {
    delete process.env.CLAUDE_REMOTE_ENV;
  }
}

// Skipped on Windows: Git Bash prints PATH as /c/..., which Node on Windows cannot use to find bash.
test("CLAUDE_REMOTE_ENV loads the environment bash commands run with", {
  skip: process.platform === "win32",
}, async () => {
  // Startup files that print to stdout must not leak into the environment or the MCP stream.
  const client = await startWithEnv("echo noise; FOO='a b' bash -c");
  try {
    const res = await call(client, "bash", { command: 'printf "%s|%s" "$FOO" "$PWD"' });
    assert.deepEqual(res, { text: `a b|${root}`, isError: false });
    assert.match(client.getInstructions() ?? "", /never print the whole environment/);
  } finally {
    await client.close();
  }
});

test("a failing CLAUDE_REMOTE_ENV falls back to the login environment and says so once", async () => {
  const client = await startWithEnv("exit 3;");
  try {
    const first = await call(client, "bash", { command: "echo ran" });
    assert.match(first.text, /^\[remote-coding-agent: REMOTE_CODING_ENV "exit 3;" failed \(exit 3\)[^\n]*\]\nran\n$/);
    assert.equal((await call(client, "bash", { command: "echo ran" })).text, "ran\n");
  } finally {
    await client.close();
  }
});

test("syncContext mirrors context and points hooks and MCP servers at the remote", async () => {
  mkdirSync(join(root, ".claude/skills/demo"), { recursive: true });
  mkdirSync(join(root, ".claude/worktrees/w"), { recursive: true });
  writeFileSync(join(root, "CLAUDE.md"), "# remote rules\n");
  writeFileSync(join(root, "AGENTS.md"), "# agent rules\n");
  writeFileSync(join(root, ".claude/skills/demo/SKILL.md"), "---\nname: demo\n---\n");
  writeFileSync(join(root, ".claude/worktrees/w/big.txt"), "x");
  const hook = 'cat > hook-in.json; printf %s "$CLAUDE_PROJECT_DIR" > hook-dir.txt';
  const settings = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hook }] }] } };
  writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(settings));
  const mcp = {
    mcpServers: {
      local: { command: "echo", args: ["hi there"], env: { A: "b c" } },
      web: { type: "http", url: "https://example.invalid/mcp" },
    },
  };
  writeFileSync(join(root, ".mcp.json"), JSON.stringify(mcp));

  const first = await syncContext({ host: "fake", root });
  writeFileSync(join(first.mirror, "stale.txt"), "old");
  const { mirror, mcpConfig } = await syncContext({ host: "fake", root });
  assert.equal(mirror, first.mirror);
  // Instruction files are not mirrored: the mod reads them on the remote host.
  assert.ok(!existsSync(join(mirror, "CLAUDE.md")));
  assert.ok(!existsSync(join(mirror, "AGENTS.md")));
  assert.ok(existsSync(join(mirror, ".claude/skills/demo/SKILL.md")));
  assert.ok(!existsSync(join(mirror, ".claude/worktrees")));
  assert.ok(!existsSync(join(mirror, ".mcp.json")));
  assert.ok(!existsSync(join(mirror, "stale.txt")));

  const servers = JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers;
  assert.deepEqual(servers.web, mcp.mcpServers.web);
  assert.equal(servers.harness.command, process.execPath);
  assert.equal(servers.harness.env.REMOTE_CODING_ROOT, root);
  assert.equal(servers.remote.timeout, 3_660_000);
  assert.match(servers.remote.args.at(-1), /\.cache\/remote-coding-agent\/server-\w{12}\.mjs\W+bash\W+fake/);
  const fsStart = servers.fs.args.at(-1);
  assert.match(fsStart, /mcp-server-filesystem/);
  assert.match(fsStart, /@modelcontextprotocol\/server-filesystem@2\.4\.3/);
  assert.ok(fsStart.includes(root) && fsStart.includes("/tmp"));
  const local = spawnSync(servers.local.command, servers.local.args, { encoding: "utf8" });
  assert.equal(local.stdout, "hi there\n");

  const synced = JSON.parse(readFileSync(join(mirror, ".claude/settings.json"), "utf8"));
  const command = synced.hooks.PreToolUse[0].hooks[0].command;
  const ran = spawnSync("bash", ["-c", command], { input: '{"tool":"x"}', encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(readFileSync(join(root, "hook-in.json"), "utf8"), '{"tool":"x"}');
  assert.equal(readFileSync(join(root, "hook-dir.txt"), "utf8"), root);
});

test("syncContext loads the remote ~/.claude.json user and local MCP servers", async () => {
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-claudejson-")));
  const print = (label: string) => ({
    command: "node",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal MCP config placeholder
    args: ["-e", `console.log("${label}|" + process.argv[1] + "|" + process.env.X)`, "${GREETING:-hi}"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal MCP config placeholder
    env: { X: "${GREETING:-x}y" },
  });
  const claudeJson = {
    mcpServers: {
      greet: { ...print("user"), timeout: 5000 },
      both: print("user"),
      web: { type: "http", url: "http://localhost:9911/mcp", headers: { Authorization: "Bearer t" } },
    },
    projects: {
      [project]: { mcpServers: { both: print("local") } },
      "/elsewhere": { mcpServers: { other: print("x") } },
    },
  };
  // CLAUDE_CONFIG_DIR reaches the fake remote host too, so the remote server reads this file.
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify(claudeJson));
  const runServer = (s: { command: string; args: string[] }) =>
    spawnSync(s.command, s.args, { encoding: "utf8", input: "" }).stdout;
  try {
    const { mcpConfig, forwards } = await syncContext({ host: "fake", root: project });
    const servers = JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers;
    assert.equal(servers.other, undefined);
    assert.deepEqual(servers.web, claudeJson.mcpServers.web);
    assert.ok(forwards.includes(9911));
    assert.equal(servers.greet.timeout, 5000);
    // The client config names the server; its command and env stay on the remote host.
    assert.ok(!JSON.stringify(servers.greet).includes("GREETING"));
    assert.equal(runServer(servers.greet), "user|hi|xy\n");
    assert.equal(runServer(servers.both), "local|hi|xy\n");

    process.env.CLAUDE_REMOTE_ENV = "echo noise; GREETING=hello bash -c";
    const withEnv = JSON.parse(readFileSync((await syncContext({ host: "fake", root: project })).mcpConfig, "utf8"));
    assert.equal(runServer(withEnv.mcpServers.greet), "user|hello|helloy\n");
  } finally {
    delete process.env.CLAUDE_REMOTE_ENV;
    rmSync(join(env.CLAUDE_CONFIG_DIR, ".claude.json"));
  }
});

test("syncContext copies only the context parts of .claude", async () => {
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-ctx-")));
  mkdirSync(join(project, ".claude/rules"), { recursive: true });
  writeFileSync(join(project, "AGENTS.md"), "# agent rules\n");
  writeFileSync(join(project, ".claude/CLAUDE.md"), "# nested rules\n");
  writeFileSync(join(project, ".claude/rules/testing.md"), "# testing\n");
  writeFileSync(join(project, ".claude/history.jsonl"), "private\n");
  writeFileSync(join(project, ".claude/.credentials.json"), "{}");
  mkdirSync(join(project, ".claude/agents"), { recursive: true });
  writeFileSync(join(project, ".claude/agents/reviewer.md"), "# reviewer\n");
  const { mirror, warnings } = await syncContext({ host: "fake", root: project });
  assert.equal(warnings, "");
  assert.ok(existsSync(join(mirror, ".claude/agents/reviewer.md")));
  for (const f of ["AGENTS.md", ".claude/CLAUDE.md", ".claude/rules"]) assert.ok(!existsSync(join(mirror, f)), f);
  assert.ok(!existsSync(join(mirror, ".claude/history.jsonl")));
  assert.ok(!existsSync(join(mirror, ".claude/.credentials.json")));
});

test("syncContext follows skill symlinks and survives broken ones", {
  skip: process.platform === "win32",
}, async () => {
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-link-")));
  mkdirSync(join(project, ".agents/skills/real"), { recursive: true });
  mkdirSync(join(project, ".claude/skills"), { recursive: true });
  writeFileSync(join(project, ".agents/skills/real/SKILL.md"), "---\nname: real\n---\n");
  symlinkSync("../../.agents/skills/real", join(project, ".claude/skills/real"));
  symlinkSync("../../.agents/skills/gone", join(project, ".claude/skills/gone"));
  const { mirror, warnings } = await syncContext({ host: "fake", root: project });
  assert.ok(existsSync(join(mirror, ".claude/skills/real/SKILL.md")));
  assert.match(warnings, /gone/);
});

test("syncContext runs plugin stdio servers remotely and forwards localhost HTTP ports", async () => {
  const config = env.CLAUDE_CONFIG_DIR;
  const plugin = (name: string, files: Record<string, unknown>) => {
    const dir = join(config, "plugins", "cache", name);
    for (const [file, json] of Object.entries(files)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(json));
    }
    return [{ scope: "user", installPath: dir }];
  };
  const plugins: Record<string, { scope: string; installPath: string; projectPath?: string }[]> = {
    "remote-one@m": plugin("remote-one", {
      ".claude-plugin/plugin.json": { name: "remote-one", mcpServers: "./servers.json" },
      "servers.json": { mcpServers: { tool: { command: "echo", args: ["from remote"], timeout: 600 } } },
      "skills/s/SKILL.md": "skill",
    }),
    "web@m": plugin("web", {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal MCP config placeholder
      ".mcp.json": { mcpServers: { web: { type: "http", url: "${CRH_TEST_URL:-http://127.0.0.1:8765/mcp}" } } },
    }),
    "local@m": plugin("local", {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal MCP config placeholder
      ".mcp.json": { mcpServers: { own: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } },
    }),
    "off@m": plugin("off", { ".mcp.json": { mcpServers: { x: { command: "echo" } } } }),
    "ts-lsp@m": plugin("ts-lsp", {
      ".claude-plugin/plugin.json": { name: "ts-lsp", lspServers: { ts: { command: "typescript-language-server" } } },
    }),
  };
  // A server that runs the plugin's own files: it reports where it runs from.
  writeFileSync(
    join(config, "plugins", "cache", "local", "server.js"),
    "const fs = require('node:fs'); const e = process.env; process.stdout.write(JSON.stringify({ root: e.CLAUDE_PLUGIN_ROOT, data: e.CLAUDE_PLUGIN_DATA, script: process.argv[1], dataExists: fs.existsSync(e.CLAUDE_PLUGIN_DATA) }));",
  );
  writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
  const user = { enabledPlugins: { "remote-one@m": true, "off@m": false, "web@m": false, "ts-lsp@m": true } };
  writeFileSync(join(config, "settings.json"), JSON.stringify(user));

  const project = fwd(mkdtempSync(join(tmpdir(), "crh-plugins-")));
  mkdirSync(join(project, ".claude"));
  const projectSettings = {
    enabledPlugins: { "web@m": true, "local@m": true, "ghost@m": true, "gone@m": false, "core@builtin": true },
  };
  writeFileSync(join(project, ".claude/settings.json"), JSON.stringify(projectSettings));
  const { pluginDirs, forwards, settings, notices } = await syncContext({ host: "fake", root: project });
  const flagged = JSON.parse(readFileSync(settings, "utf8")).enabledPlugins;
  // Language servers would read the mirror, so LSP plugins are off.
  assert.equal(flagged["ts-lsp@m"], false);
  // Enabled remotely but installed only there: reported, and off, so Claude Code does not install it on the client.
  assert.equal(flagged["ghost@m"], false);
  assert.equal(flagged["web@m"], true);
  assert.equal(flagged["core@builtin"], true);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /ghost@m/);
  assert.doesNotMatch(notices[0], /gone@m|web@m|local@m|core@builtin/);
  assert.deepEqual(forwards, [8765]);
  assert.equal(pluginDirs.length, 2);
  const copy = pluginDirs.find((d) => d.endsWith("remote-one"));
  assert.ok(copy);
  assert.ok(existsSync(join(copy, "skills/s/SKILL.md")));
  const server = JSON.parse(readFileSync(join(copy, "servers.json"), "utf8")).mcpServers.tool;
  assert.equal(server.timeout, 600);
  assert.equal(spawnSync(server.command, server.args, { encoding: "utf8" }).stdout, "from remote\n");
  const installed = JSON.parse(readFileSync(join(config, "plugins/cache/remote-one/servers.json"), "utf8"));
  assert.equal(installed.mcpServers.tool.command, "echo");
  // The remote host has local@m installed too, so its own-files server runs there, from the remote's files, with the
  // plugin's paths on the remote host and its data directory created.
  const ownCopy = pluginDirs.find((d) => d.endsWith("local"));
  assert.ok(ownCopy);
  const own = JSON.parse(readFileSync(join(ownCopy, ".mcp.json"), "utf8")).mcpServers.own;
  assert.doesNotMatch(JSON.stringify(own), /CLAUDE_PLUGIN_ROOT\}/);
  const ran = JSON.parse(spawnSync(own.command, own.args, { encoding: "utf8" }).stdout);
  const remoteInstall = join(config, "plugins", "cache", "local");
  assert.equal(ran.root, remoteInstall);
  assert.equal(ran.script, join(remoteInstall, "server.js"));
  assert.match(ran.data, /data[\\/]local-m$/);
  assert.equal(ran.dataExists, true);

  // A project-scope install made for the mirror loads there too, so it stays on; one for another directory does not.
  const { mirror } = await syncContext({ host: "fake", root: project });
  const forDir = (scope: string, projectPath: string) => [
    { ...plugin("ghost", { ".claude-plugin/plugin.json": { name: "ghost" } })[0], scope, projectPath },
  ];
  // Claude Code records Windows paths in any case.
  plugins["ghost@m"] = forDir("project", process.platform === "win32" ? mirror.toUpperCase() : mirror);
  plugins["elsewhere@m"] = forDir("local", join(mirror, "..", "other"));
  // Installed only for the mirror, so the remote host does not have it: its own-files server stays on this machine.
  plugins["mirror-only@m"] = [
    {
      ...plugin("mirror-only", {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal MCP config placeholder
        ".mcp.json": { mcpServers: { own: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } },
      })[0],
      scope: "project",
      projectPath: mirror,
    },
  ];
  writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
  writeFileSync(
    join(project, ".claude/settings.json"),
    JSON.stringify({
      enabledPlugins: { ...projectSettings.enabledPlugins, "elsewhere@m": true, "mirror-only@m": true },
    }),
  );
  const again = await syncContext({ host: "fake", root: project });
  const flaggedAgain = JSON.parse(readFileSync(again.settings, "utf8")).enabledPlugins;
  assert.equal(flaggedAgain["ghost@m"], true);
  assert.equal(flaggedAgain["elsewhere@m"], false);
  assert.match(again.notices[0], /elsewhere@m/);
  assert.doesNotMatch(again.notices[0], /ghost@m/);
  assert.match(again.notices.join("\n"), /run on this machine, not on fake.*mirror-only@m: own/);
  assert.doesNotMatch(again.notices.join("\n"), /local@m: own/);
});

test("plugin MCP URLs that name a plugin option get their localhost port forwarded", async () => {
  const config = env.CLAUDE_CONFIG_DIR;
  const userSettingsFile = join(config, "settings.json");
  const saved = readFileSync(userSettingsFile, "utf8");
  const plugin = (name: string, files: Record<string, unknown>) => {
    const dir = join(config, "plugins", "cache", "opts", name);
    for (const [file, json] of Object.entries(files)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(json));
    }
    return [{ scope: "user", installPath: dir }];
  };
  const manifest = (name: string, url: string) => ({ name, userConfig: { url: { type: "string", default: url } } });
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal plugin option placeholder
  const fromOption = "${user_config.url}";
  writeFileSync(
    join(config, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        // Like refract: a stdio server too, so it loads with --plugin-dir, as chan@inline.
        "chan@m": plugin("chan", {
          ".claude-plugin/plugin.json": manifest("chan", "http://127.0.0.1:9000/mcp"),
          ".mcp.json": { mcpServers: { web: { type: "http", url: fromOption }, relay: { command: "echo" } } },
        }),
        "plain@m": plugin("plain", {
          ".claude-plugin/plugin.json": manifest("plain", "http://localhost:9922/mcp"),
          ".mcp.json": { mcpServers: { web: { type: "http", url: fromOption } } },
        }),
        "unset@m": plugin("unset", {
          ".claude-plugin/plugin.json": { name: "unset" },
          ".mcp.json": { mcpServers: { web: { type: "http", url: fromOption } } },
        }),
      },
    }),
  );
  writeFileSync(
    userSettingsFile,
    JSON.stringify({
      enabledPlugins: { "chan@m": true, "plain@m": true, "unset@m": true },
      // Options apply by the id the plugin loads under; chan@m's own id is not it.
      pluginConfigs: {
        "chan@inline": { options: { url: "http://127.0.0.1:9911" } },
        "chan@m": { options: { url: "http://127.0.0.1:9999" } },
      },
    }),
  );
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-opts-")));
  mkdirSync(join(project, ".claude"));
  // The project's local settings outrank the plugin's default.
  writeFileSync(
    join(project, ".claude/settings.local.json"),
    JSON.stringify({ pluginConfigs: { "plain@m": { options: { url: "http://127.0.0.1:9933/mcp" } } } }),
  );
  try {
    const { forwards } = await syncContext({ host: "fake", root: project });
    assert.deepEqual([...forwards].sort(), [9911, 9933]);
  } finally {
    writeFileSync(userSettingsFile, saved);
  }
});

test("syncContext reads the remote marketplaces and the installs for this project, without credentials", async () => {
  // The fake ssh runs on this machine, so the remote Claude Code config is the test's CLAUDE_CONFIG_DIR.
  const pluginsDir = join(env.CLAUDE_CONFIG_DIR, "plugins");
  mkdirSync(join(pluginsDir, "cache", "kept"), { recursive: true });
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-state-")));
  const install = (scope: string, installPath: string, projectPath?: string) => ({
    scope,
    installPath,
    version: "1.0.0",
    gitCommitSha: "abc",
    installedAt: "2026-01-01T00:00:00.000Z",
    ...(projectPath ? { projectPath } : {}),
  });
  writeFileSync(
    join(pluginsDir, "known_marketplaces.json"),
    JSON.stringify({
      pub: { source: { source: "github", repo: "o/r" }, installLocation: "/remote/path", lastUpdated: "x" },
      priv: { source: { source: "git", url: "https://user:tok3n@git.example.com/r.git" } },
      hdr: {
        source: { source: "url", url: "https://example.com/m.json", headers: { Authorization: "Bearer s3cret" } },
      },
    }),
  );
  writeFileSync(
    join(pluginsDir, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "kept@pub": [install("user", join(pluginsDir, "cache", "kept"))],
        "proj@pub": [install("project", join(pluginsDir, "cache", "gone"), project)],
        "other@pub": [install("local", join(pluginsDir, "cache", "kept"), join(project, "..", "elsewhere"))],
      },
    }),
  );
  const { remotePluginState: state } = await syncContext({ host: "fake", root: project });
  assert.deepEqual(state.marketplaces.pub, { source: { source: "github", repo: "o/r" } });
  assert.deepEqual(state.marketplaces.priv, { source: { source: "git", url: "https://git.example.com/r.git" } });
  assert.deepEqual(state.marketplaces.hdr, { source: { source: "url", url: "https://example.com/m.json" } });
  assert.doesNotMatch(JSON.stringify(state), /tok3n|s3cret|installedAt/);
  assert.equal(state.installs["kept@pub"][0].cached, true);
  assert.equal(state.installs["kept@pub"][0].gitCommitSha, "abc");
  assert.deepEqual(
    state.installs["proj@pub"].map((i) => [i.scope, i.cached]),
    [["project", false]],
  );
  assert.equal(state.installs["other@pub"], undefined);
  // Other agents get no plugin state.
  const codex = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../src/remote-server.mjs"), "list-mcp", project, "codex"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(JSON.parse(codex.stdout).plugins, undefined);
  rmSync(join(pluginsDir, "known_marketplaces.json"));
});

test("syncContext loads approved plugins from the remote host's cache and holds back the rest", async () => {
  const pluginsDir = join(env.CLAUDE_CONFIG_DIR, "plugins");
  const project = fwd(mkdtempSync(join(tmpdir(), "crh-fetch-")));
  const cached = (name: string, files: Record<string, unknown>) => {
    const dir = fwd(join(pluginsDir, "remote-cache", name));
    for (const [f, content] of Object.entries(files)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), typeof content === "string" ? content : JSON.stringify(content));
    }
    return dir;
  };
  const served = cached("served", {
    ".claude-plugin/plugin.json": { name: "served" },
    ".mcp.json": { mcpServers: { tool: { command: "echo", args: ["from remote"] } } },
  });
  const skilled = cached("skilled", {
    ".claude-plugin/plugin.json": { name: "skilled" },
    "skills/s/SKILL.md": "skill",
  });
  const lsp = cached("lsp", { ".claude-plugin/plugin.json": { name: "lsp", lspServers: { x: { command: "x" } } } });
  // Project-scope installs on the "remote" for this project: this machine's sessions in the mirror do not see them.
  const remoteState = (sha: string, repo: string) => {
    const at = (installPath: string) => [
      { scope: "project", projectPath: project, installPath, version: "1.0.0", gitCommitSha: sha },
    ];
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "served@m": at(served), "skilled@m": at(skilled), "lsp@m": at(lsp) } }),
    );
    writeFileSync(
      join(pluginsDir, "known_marketplaces.json"),
      JSON.stringify({ m: { source: { source: "github", repo } } }),
    );
  };
  remoteState("c1", "o/r");
  mkdirSync(join(project, ".claude"));
  writeFileSync(
    join(project, ".claude/settings.json"),
    JSON.stringify({ enabledPlugins: { "served@m": true, "skilled@m": true, "lsp@m": true } }),
  );
  const keys = ["lsp@m", "served@m", "skilled@m"];
  const flagsOf = (s: { settings: string }) => JSON.parse(readFileSync(s.settings, "utf8")).enabledPlugins;

  // Not approved: nothing is copied or loaded, and Claude Code must not install them either.
  const first = await syncContext({ host: "fake", root: project });
  assert.deepEqual(first.pending.map((p) => p.key).sort(), keys);
  assert.deepEqual(first.pending[0].marketplace, { source: "github", repo: "o/r" });
  assert.match(first.notices.join("\n"), /remote-coding-agent plugins trust fake /);
  assert.deepEqual(
    keys.map((k) => flagsOf(first)[k]),
    [false, false, false],
  );
  assert.deepEqual(first.pluginDirs, []);
  assert.ok(!existsSync(storePath("skilled@m", "c1")));

  // --yolo: they load for this session without approval, with a notice, and nothing is recorded as approved.
  const yolo = await syncContext({ host: "fake", root: project }, { yolo: true });
  assert.deepEqual(yolo.pending, []);
  assert.ok(yolo.pluginDirs.includes(storePath("skilled@m", "c1")));
  assert.match(yolo.notices.join("\n"), /--yolo: .*skilled@m \(c1\)/);
  assert.equal(JSON.parse(readFileSync(yolo.settings, "utf8")).skipDangerousModePermissionPrompt, true);
  assert.equal((await syncContext({ host: "fake", root: project })).pending.length, 3);

  // Approved: copied into the store and loaded with --plugin-dir; their plugin@marketplace keys stay off.
  approve(first.pending);
  const second = await syncContext({ host: "fake", root: project });
  assert.deepEqual(second.pending, []);
  assert.deepEqual(
    keys.map((k) => flagsOf(second)[k]),
    [false, false, false],
  );
  assert.ok(second.pluginDirs.includes(storePath("skilled@m", "c1")));
  assert.ok(existsSync(join(storePath("skilled@m", "c1"), "skills/s/SKILL.md")));
  const copy = second.pluginDirs.find((d) => d.endsWith("served"));
  assert.ok(copy);
  const server = JSON.parse(readFileSync(join(copy, ".mcp.json"), "utf8")).mcpServers.tool;
  assert.equal(spawnSync(server.command, server.args, { encoding: "utf8" }).stdout, "from remote\n");
  // Language servers would read the mirror: copied, but not loaded.
  assert.ok(!second.pluginDirs.includes(storePath("lsp@m", "c1")));
  const statusOf = (s: { pluginReport: { key: string; layer: string; status: string }[] }) =>
    Object.fromEntries(s.pluginReport.map((p) => [p.key, `${p.layer}: ${p.status}`]));
  assert.deepEqual(statusOf(first)["served@m"], "project: does not load: waits for approval (c1)");
  // Earlier tests leave plugins in this machine's user settings; only this test's three matter here.
  const mine = (s: Record<string, string>) => Object.fromEntries(keys.map((k) => [k, s[k]]));
  assert.deepEqual(mine(statusOf(second)), {
    "served@m": "project: loads: copy from fake (c1)",
    "skilled@m": "project: loads: copy from fake (c1)",
    "lsp@m": "project: off: language server",
  });

  // A new commit, or the same marketplace name from another source, asks again.
  remoteState("c2", "o/r");
  assert.deepEqual(
    (await syncContext({ host: "fake", root: project })).pending.map((p) => p.revision),
    ["c2", "c2", "c2"],
  );
  remoteState("c1", "someone-else/r");
  assert.equal((await syncContext({ host: "fake", root: project })).pending.length, 3);
  rmSync(join(pluginsDir, "known_marketplaces.json"));
});

test("prune finds install records of mirrors that are gone, and removes only those", () => {
  const file = join(env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json");
  const here = join(env.CLAUDE_REMOTE_HOME, "fake_here");
  mkdirSync(here, { recursive: true });
  const rec = (scope: string, projectPath?: string) => ({
    scope,
    installPath: "/x",
    ...(projectPath ? { projectPath } : {}),
  });
  const legacy = join(homedir(), ".claude-remote", "old_mirror");
  const renamed = join(homedir(), ".remote-coding-tool-cli", "old_mirror");
  const gone = join(env.CLAUDE_REMOTE_HOME, "fake_gone");
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      plugins: {
        "a@m": [rec("user"), rec("project", legacy), rec("local", gone), rec("project", here)],
        "b@m": [rec("project", legacy), rec("local", renamed)],
        // Another project's install, even one that is gone, is not this tool's business.
        "c@m": [rec("project", join(tmpdir(), "someone-elses-project-that-is-gone"))],
      },
    }),
  );
  const stale = staleMirrorInstalls();
  assert.deepEqual(
    stale.map((s) => [s.key, s.scope, s.reason]),
    [
      ["a@m", "project", "old ~/.claude-remote mirror"],
      ["a@m", "local", "mirror no longer exists"],
      ["b@m", "project", "old ~/.claude-remote mirror"],
      ["b@m", "local", "old ~/.remote-coding-tool-cli mirror"],
    ],
  );
  const before = readFileSync(file, "utf8");
  const backup = removeInstalls(stale);
  assert.equal(readFileSync(backup, "utf8"), before);
  const after = JSON.parse(readFileSync(file, "utf8")).plugins;
  assert.deepEqual(after["a@m"], [rec("user"), rec("project", here)]);
  assert.equal(after["b@m"], undefined);
  assert.equal(after["c@m"].length, 1);
  assert.deepEqual(staleMirrorInstalls(), []);
  rmSync(backup);
});

test("syncContext brings the remote user's skills, agents, commands, styles, plugins and hooks", async () => {
  const home = env.CRH_FAKE_HOME;
  mkdirSync(join(home, ".claude/skills/mine"), { recursive: true });
  writeFileSync(join(home, ".claude/skills/mine/SKILL.md"), "---\nname: mine\n---\n");
  for (const d of ["agents", "commands", "output-styles", "hooks"])
    mkdirSync(join(home, ".claude", d), { recursive: true });
  writeFileSync(join(home, ".claude/agents/helper.md"), "---\nname: helper\n---\n");
  writeFileSync(join(home, ".claude/commands/ship.md"), "ship it\n");
  writeFileSync(join(home, ".claude/output-styles/terse.md"), "user terse\n");
  writeFileSync(join(home, ".claude/output-styles/mine.md"), "user mine\n");
  writeFileSync(join(home, ".claude/hooks/guard.sh"), "exit 0\n");
  mkdirSync(join(home, ".agents"), { recursive: true });
  writeFileSync(join(home, ".claude/CLAUDE.md"), "# remote user rules\n@~/.agents/AGENTS.md\nmail me@example.com\n");
  writeFileSync(join(home, ".agents/AGENTS.md"), "# agent rules\n@nested.md\n```\n@not-an-import.md\n```\n");
  writeFileSync(join(home, ".agents/nested.md"), "# nested rules\n");
  writeFileSync(join(home, ".claude/history.jsonl"), "private\n");
  const hook = 'printf %s "$CLAUDE_PROJECT_DIR" > user-hook.txt';
  const userSettings = {
    enabledPlugins: { "user-plugin@m": true, "not-here@m": true },
    outputStyle: "terse",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: hook }] }] },
  };
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(userSettings));
  const userPlugin = join(env.CLAUDE_CONFIG_DIR, "plugins", "cache", "user-plugin");
  mkdirSync(userPlugin, { recursive: true });
  writeFileSync(
    join(env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "user-plugin@m": [{ scope: "user", installPath: userPlugin }] } }),
  );

  const project = fwd(mkdtempSync(join(tmpdir(), "crh-user-")));
  mkdirSync(join(project, ".claude/output-styles"), { recursive: true });
  writeFileSync(join(project, ".claude/output-styles/mine.md"), "project mine\n");
  const { userDir, settings, mirror } = await syncContext({ host: "fake", root: project });
  assert.ok(userDir);
  assert.ok(existsSync(join(userDir, ".claude/skills/mine/SKILL.md")));
  for (const f of ["agents/helper.md", "commands/ship.md", "hooks/guard.sh"]) {
    assert.ok(existsSync(join(userDir, ".claude", f)), f);
  }
  // Output styles load from the project mirror; a project style of the same name wins.
  assert.ok(!existsSync(join(userDir, ".claude/output-styles")));
  assert.equal(readFileSync(join(mirror, ".claude/output-styles/terse.md"), "utf8"), "user terse\n");
  assert.equal(readFileSync(join(mirror, ".claude/output-styles/mine.md"), "utf8"), "project mine\n");
  assert.ok(!existsSync(join(userDir, ".claude/CLAUDE.md")));
  assert.ok(!existsSync(join(userDir, ".claude/history.jsonl")));
  assert.ok(!existsSync(join(userDir, ".claude/settings.json")));

  const flags = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(flags.enabledPlugins["user-plugin@m"], true);
  assert.equal(flags.enabledPlugins["not-here@m"], false);
  assert.equal(flags.outputStyle, "terse");
  const command = flags.hooks.SessionStart[0].hooks[0].command;
  assert.equal(spawnSync("bash", ["-c", command], { input: "{}" }).status, 0);
  assert.equal(readFileSync(join(project, "user-hook.txt"), "utf8"), project);

  // In the remote home itself the project mirror already holds these files.
  const homeRoot = spawnSync("bash", ["-c", `cd ${JSON.stringify(home)} && pwd -P`], {
    encoding: "utf8",
  }).stdout.trim();
  assert.equal((await syncContext({ host: "fake", root: homeRoot })).userDir, undefined);
});

test("the context tool reads the instruction files Claude Code would load, with imports", async () => {
  // The user's ~/.claude/CLAUDE.md and its imports come from the test before this one.
  mkdirSync(join(root, ".claude/rules"), { recursive: true });
  writeFileSync(join(root, ".claude/rules/style.md"), "# style\n");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub/CLAUDE.md"), "# sub rules\n");
  writeFileSync(join(root, "sub/AGENTS.md"), "# sub agents\n");
  const res = await call(remote, "context", { dirs: ["sub", "../outside"] });
  const { files, markdown } = JSON.parse(res.text) as {
    files: { label: string; path: string; kind: string }[];
    markdown: string;
  };
  assert.deepEqual(
    files.map((f) => [f.label, f.kind]),
    [
      ["~/.claude/CLAUDE.md", "user"],
      ["CLAUDE.md", "project"],
      [".claude/rules/style.md", "project"],
      ["sub/CLAUDE.md", "project"],
    ],
  );
  assert.ok(files.every((f) => f.path.endsWith(f.label.replace("~/", ""))));
  assert.ok(markdown.startsWith("# Remote project instructions\n"));
  assert.ok(files.every((f) => markdown.includes(`## ${f.label} (${f.path})`)));
  const body = markdown;
  assert.ok(
    body.includes(
      "# remote user rules\n# agent rules\n# nested rules\n```\n@not-an-import.md\n```\nmail me@example.com",
    ),
  );
  // AGENTS.md loads only where a directory has no CLAUDE.md.
  assert.ok(!body.includes("# agent rules\n\n") && !body.includes("sub agents"));
  // A launch writes the same snapshot, without the subdirectories.
  const synced = await syncContext({ host: "fake", root });
  assert.ok(synced.instructions.includes("## CLAUDE.md (") && !synced.instructions.includes("sub rules"));
  assert.ok(body.includes("# sub rules"));
});

test("the status watcher reports the remote branch, changes and worktree", async () => {
  const repo = fwd(mkdtempSync(join(tmpdir(), "crh-status-")));
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "trunk");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  writeFileSync(join(repo, "a.txt"), "x");
  const worktree = fwd(join(repo, "..", `${repo.split("/").at(-1)}-wt`));
  git("worktree", "add", "-q", "-b", "side", worktree);

  const file = join(env.CLAUDE_REMOTE_HOME, "status-test.json");
  const status = () => JSON.parse(readFileSync(file, "utf8"));
  const watch = async (root: string, done: (s: Record<string, unknown>) => boolean) => {
    const child = watchStatus("fake", root, "", file);
    for (let i = 0; i < 100 && !done(status()); i++) await new Promise((r) => setTimeout(r, 100));
    child.kill();
    // The loop behind the fake ssh holds the pipe open; closing our end ends it at its next write.
    child.stdout?.destroy();
  };
  await watch(repo, (s) => s.branch !== undefined);
  assert.match(status().ctx, /^\d+$/);
  assert.deepEqual(
    { ...status(), offline: undefined, ctx: undefined },
    {
      host: "fake",
      path: repo,
      tmuxSession: repo.split("/").at(-1),
      branch: "trunk",
      dirty: 1,
      ahead: 0,
      behind: 0,
      worktree: "",
      tmux: "",
      offline: undefined,
      ctx: undefined,
    },
  );
  await watch(worktree, (s) => s.branch === "side");
  assert.equal(status().worktree, worktree.split("/").at(-1));
});

test("trustClaudeProject trusts the session's directories in Claude Code's global config and keeps the rest", () => {
  const file = join(env.CLAUDE_CONFIG_DIR, ".claude.json");
  const had = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  try {
    rmSync(file, { force: true });
    assert.equal(trustClaudeProject("/nowhere"), false, "no config yet: nothing written");
    assert.ok(!existsSync(file));
    writeFileSync(file, JSON.stringify({ numStartups: 3, projects: { "/other": { allowedTools: ["a"] } } }));
    const dir = mkdtempSync(join(tmpdir(), "crh-trust-"));
    const user = `${dir}.user`;
    const instructions = `${dir}.instructions`;
    assert.equal(trustClaudeProject(dir, user, instructions), true);
    const config = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(config.numStartups, 3);
    assert.deepEqual(config.projects["/other"], { allowedTools: ["a"] });
    for (const d of [dir, user, instructions])
      assert.equal(config.projects[fwd(resolve(d))].hasTrustDialogAccepted, true);
    // Already trusted: the file is left as it is.
    const before = readFileSync(file, "utf8");
    assert.equal(trustClaudeProject(user, dir), true);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    if (had === undefined) rmSync(file, { force: true });
    else writeFileSync(file, had);
  }
});
