# Plugin and marketplace sync across scopes

Status: design. Phase 0 tests done on 2026-12-19 with Claude Code 2.1.353 on a Windows client. Claude Code first;
`--provider codex` and `--provider agy` come later.

## Goal

A `remote-coding-agent` session loads the plugins the remote host turns on at each of Claude Code's three scopes (user,
project, local), from the marketplaces the remote host knows, without writing anything into the client's own
`~/.claude`. Plain `claude` sessions on the client must not change because a remote session ran.

## Today

- `enabledPlugins` is merged from client user, remote user, project and local settings into the generated
  `--settings` file (`src/sync.ts`, `syncContext`). Project and local settings are mirrored verbatim.
- Plugin files come only from the client's user-scope installs (`installedPlugins()` in `src/plugins.ts`).
- Marketplaces are not synced: neither the remote `~/.claude/plugins/known_marketplaces.json` nor any
  `extraKnownMarketplaces` setting is read.
- `installed_plugins.json` keeps project-scope entries for mirror paths that no longer exist, such as the old
  `~/.claude-remote` mirrors.

## Phase 0 findings

Each test ran `claude -p` with `CLAUDE_CONFIG_DIR` set to an empty temporary directory, a local `directory`
marketplace and a probe plugin whose `SessionStart` hook logged `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA`.
Hooks fire before the login check, so no API call was made.

| # | Setup | Result |
| --- | --- | --- |
| A | `--plugin-dir <plugin>` only | Loads as `probe@inline`; data directory `plugins/data/probe-inline`. Nothing written to the installs file. |
| B | `--settings` with `extraKnownMarketplaces` and `enabledPlugins` | Marketplace added to the user's `known_marketplaces.json`; plugin **installed at user scope** with no prompt. |
| B2 | The same two keys in the project's `.claude/settings.json` | Ignored: no marketplace, no install, no load. |
| B3 | `--settings` with `extraKnownMarketplaces` only | Marketplace added to the user's `known_marketplaces.json`. |
| D2 | Plugin installed at user scope, plus `--plugin-dir` of the same plugin | Loads once, as the `--plugin-dir` copy; data moves to `probe-inline`. |
| D3 | Marketplace known to the client, plugin not installed, `--settings` with `enabledPlugins` only | Plugin **installed at user scope** with no prompt, and loads. |

Consequences:

1. **Bug in the current harness (D3).** The `--settings` file carries the remote's `enabledPlugins`. When the client
   already knows the plugin's marketplace (for example `claude-plugins-official`), Claude Code installs the plugin
   into the client's user scope and loads it. The launch notice that says the plugin "does not load" is wrong in that
   case, and the remote settings choose what code is installed on the client. Fix first (phase 1).
2. **Marketplaces cannot go in `--settings` (B, B3).** That writes to the client's user scope. Marketplace sync
   stays inside the harness.
3. **`--plugin-dir` loses the plugin's identity (A, D2).** The plugin becomes `<name>@inline`. Its data directory,
   saved `/plugin configure` options and `enabledPlugins` key differ from the installed plugin's. This already
   happens to the plugins `remotePlugins()` rewrites today.
4. B2 ran in `-p` mode. An interactive session may offer to install project-declared marketplaces after the trust
   dialog; that is untested (see open questions).

## Design

The remote host is the source of truth. The client loads plugins for the session only.

| Remote scope | Read from (remote) | Lands on the client as |
| --- | --- | --- |
| user | `~/.claude/settings.json`, `~/.claude/plugins/known_marketplaces.json`, `installed_plugins.json` (scope `user`) | Entries in the generated `--settings` file and the harness's plugin list |
| project | `<root>/.claude/settings.json`, `installed_plugins.json` (scope `project`, `projectPath` = root) | Mirrored `.claude/settings.json` |
| local | `<root>/.claude/settings.local.json`, `installed_plugins.json` (scope `local`, `projectPath` = root) | Mirrored `.claude/settings.local.json` |

Precedence stays as today, lowest to highest: client user, remote user, project, local.

Each enabled plugin's files are found in this order:

1. The client's own install at any scope, when its version or commit matches the remote's.
2. The remote's `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>`, copied with tar over SSH into a shared
   store, `~/.remote-coding-agent/plugins/<marketplace>/<plugin>/<commit or version>`, once.
3. Otherwise not loaded, and named in the launch notice.

Plugins from steps 1 and 2 go through `remotePlugins()` as today (stdio MCP servers over SSH, LSP and conflicting
plugins off) and load with `--plugin-dir`. The `--settings` file sets every enabled plugin that the client has not
installed to `false`, so Claude Code never installs one itself (finding 1).

### Trust

Plugins run code on the client: hooks, MCP servers and mods. A plugin from a marketplace source or at a commit not
approved before does not load; the launch notice names it and the command that approves it. Approvals live in
`~/.remote-coding-agent/plugin-trust.json`, keyed by marketplace source and plugin commit. Without this, anyone
who can edit a remote repository's `.claude/settings.json` could choose code that runs on the client.

## Phases

1. **Stop the silent installs.** Done 2026-12-19. In the `--settings` file, turn off every enabled plugin that the client has not
   installed (except `@builtin`). Project and local installs made for the mirror directory count as installed.
   Known gap: `remotePlugins()` still rewrites only user-scope installs, so the stdio MCP servers of those mirror
   installs run on the client; phase 4 covers them.
2. **Read.** Done 2026-12-19: `syncContext` returns `remotePluginState`; marketplace URLs lose user info and
   `headers`. Extend `list-mcp` in `src/remote-server.mjs` to return each scope's `enabledPlugins` and
   `extraKnownMarketplaces`, the remote `known_marketplaces.json`, and the remote install records for user scope and
   for this project. Same SSH round trip as today.
3. **Resolve.** Done 2026-12-19: `resolvePlugins()` in `src/plugin-sync.ts`, tests in `tests/plugin-sync.test.ts`. A pure function `resolvePlugins(layers, clientInstalls, remoteInstalls)` that returns, per plugin,
   the winning scope and the file source (client, remote cache, missing). Unit tested.
4. **Copy files.** Done 2026-12-19: `src/plugin-store.ts` (store, approvals), `remote-coding-agent plugins trust`. Plugins
   whose installs cannot be compared (no commit or version on either side) load from the client. Fill the store from the remote cache, skipping what is already there; apply the trust check.
   `installedPlugins()` takes the extra roots so `remotePlugins()` handles them as it does installed plugins.
5. **Housekeeping.** Done 2026-12-19: `remote-coding-agent plugins status|prune`. Copies in the store that no approval or
   session uses are not removed yet. `remote-coding-agent plugins <host> <dir>`: a per-scope table of what loads and why, and removal of
   install entries whose `projectPath` is a mirror that no longer exists.
6. **Later.** Write-back of `/plugin` changes made in a session to the remote settings; adapters for `--provider codex`
   and `--provider agy` once their plugin models are checked.

## Open questions

- Interactive sessions: does the trust dialog for the mirror offer to install marketplaces and plugins declared in the
  mirrored project settings (B2 in interactive mode)? If so, strip `extraKnownMarketplaces` from the mirrored
  settings files.
- Remote hosts without Claude Code have no plugin cache (step 2). Fetching from the marketplace source on the client
  needs client credentials for private marketplaces; left out until needed.
- Whether `<name>@inline` losing saved options and data matters for the plugins in real use; if it does, a
  session-scoped `CLAUDE_CONFIG_DIR` is the alternative to evaluate, at the cost of the client's login and settings.

## Codex and Antigravity (research, 2026-12-19)

Tested with Codex CLI 0.179.0 and Antigravity CLI 1.6.1 on a Windows client, each in a throwaway home or workspace
(Codex: `CODEX_HOME` in a temporary directory; Antigravity: a temporary workspace and `agy acp`, which starts a
session without a prompt). Sources: developers.openai.com/plugins/build/plugins, antigravity.google/docs/plugins and
/docs/build-plugins.

### How each agent scopes plugins

| | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Scopes | user, project, local | user (`~/.codex/config.toml`), project (`.codex/config.toml`, trusted projects only) | global (`~/.gemini/config/plugins/<name>/`), workspace (`.agents/plugins/<name>/`, `.agents/plugins.json`) |
| Marketplaces | `known_marketplaces.json`, `extraKnownMarketplaces` | `[marketplaces.<name>]` with `source_type`, `source`; repo `.agents/plugins/marketplace.json`; personal `~/.agents/plugins/marketplace.json` | `antigravity-plugins-official`, `antigravity-plugins-partners`, GitHub URLs, local folders |
| Installed files | `~/.claude/plugins/cache/<m>/<p>/<v>` | `~/.codex/plugins/cache/<m>/<p>/<v>` | the plugin folder itself |
| On or off | `enabledPlugins` per settings file | `[plugins."<p>@<m>"] enabled` | `agy plugin enable/disable`; storage not documented |
| Manifest | `.claude-plugin/plugin.json` | `plugin.json` or `.codex-plugin/plugin.json`; reads Claude manifests too | `plugin.json` or `.antigravity-plugin/plugin.json` |
| MCP servers | `.mcp.json` or manifest | `.mcp.json` / `mcp.json` | `mcp_config.json` (native), `mcp.json` |
| Plugin paths | `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` | `PLUGIN_ROOT`, `PLUGIN_DATA` (and the Claude names) in hooks | `${PLUGIN_ROOT}`, `${PLUGIN_DATA}` in MCP args, cwd, env; the Claude names too |
| Load for one session | `--plugin-dir` | no flag; see below | a plugin folder in the workspace's `.agents/plugins/` |

### Findings

1. **Codex, `-c` is not enough.** `-c marketplaces.<m>...` declares a marketplace for one run without writing
   `config.toml`, but `-c plugins."<p>@<m>".enabled=true` does not make a plugin load, with or without its files in
   the cache.
2. **Codex, a profile file is.** With the plugin in `$CODEX_HOME/plugins/cache/<m>/<p>/<v>/` and
   `[plugins."<p>@<m>"] enabled = true` in `$CODEX_HOME/<name>.config.toml`, `codex -p <name>` loads it exactly as a
   real install does (checked with `codex debug prompt-input`, which prints the model's input without calling it).
   `config.toml` is not created or changed. No `[marketplaces]` entry is needed, and one that points at a missing
   folder is ignored, so the remote's Git marketplaces are never fetched.
3. **Codex, no surprise installs.** A marketplace declared with `-c` whose plugin has `INSTALLED_BY_DEFAULT` did not
   install anything. A marketplace file in the working directory was not picked up.
4. **Antigravity, workspace plugins load.** A plugin folder in the workspace's `.agents/plugins/` shows its skills in
   an `agy acp` session; the same workspace without it does not. Nothing under `~/.gemini/config` changed. It loaded
   in an untrusted workspace too.
5. **Antigravity, plugin MCP servers not checked.** The test machine was not signed in, and Antigravity starts plugin
   MCP servers only for a signed-in user.
6. **Antigravity knows Claude plugins.** The binary reads `.agents/plugins.json`, `~/.gemini/config/plugins`,
   `${CLAUDE_PLUGIN_ROOT}` and `~/.claude/plugins/installed_plugins.json` (for `agy plugin import claude`).

### Proposed design

The remote host stays the source of truth, read with its own CLI where it has one (`codex plugin list --json`,
`agy plugin list --json` in the project), so the harness needs no TOML parser and no guess at Antigravity's state file.

- **Antigravity:** copy each enabled remote plugin (global and workspace) into the mirror's `.agents/plugins/<name>/`.
  Session-scoped by construction, nothing written to `~/.gemini`. Rewrite `mcp_config.json` stdio servers to run over
  SSH with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` set to the remote paths, and `hooks.json` to run on the remote host
  as the project's hooks already do.
- **Codex:** copy each enabled remote plugin into `~/.codex/plugins/cache/<prefix><m>/<p>/<v>/` under a marketplace
  name of the harness's own, so the user's installs are never overwritten, and list it in a per-mirror profile file,
  `~/.codex/remote-coding-<mirror>.config.toml`, passed with `-p`. Rewrite stdio MCP servers the same way.
- **Approval:** when every server and hook of a plugin runs on the remote host, and local shell and file tools are
  already off in these sessions, nothing from the plugin runs on the client, so approval could be skipped for Codex and
  Antigravity. Claude keeps it: Claude plugins can bring mods, which run on the client.

Costs and open points:

- Codex writes: the cache folders and one profile file in `~/.codex`. `config.toml` stays untouched.
- `remote-coding-agent --provider codex -- -p <yours>` would clash with the harness's profile: Codex takes one `-p`.
- Antigravity plugin MCP servers need a test with a signed-in client.

### Antigravity: done 2026-12-19

- The remote helper's `list-mcp ... agy` adds `agyPlugins`: the remote's global plugins from `agy plugin list --json`
  (or, without the CLI, the folders in `~/.gemini/config/plugins`) with their on or off state, and the workspace plugins in
  `<root>/.agents/plugins`.
- `.agents/plugins` is mirrored with the rest of `.agents/`. Enabled global plugins are copied next to them, unless a
  workspace plugin has the same folder name. Names with separators or dot names are refused and reported.
- Each mirrored plugin's `mcp_config.json` and `mcp.json` stdio servers run over SSH, wrapped like Claude's own-files
  servers: `${PLUGIN_ROOT}`, `${PLUGIN_DATA}` and the Claude names become the remote paths and are set as variables, and
  the data folder is created first. A relative `cwd` is taken from the plugin root; no `cwd` means the project.
  `localhost` URL servers get a tunnel. `hooks.json` (native or Agent Plugins format) runs on the remote host in the
  project, with the same variables exported.
- No approval step and no store: the copies are rewritten on each sync, and nothing from them runs on the client.

Still open:

- `PLUGIN_DATA` is a guess, `~/.gemini/config/plugin_data/<name>` on the remote host; Antigravity's own location is not
  documented.
- Plugin MCP servers are untested in a real session (they need a signed-in client).
- The client's own global Antigravity plugins still load and run locally; which copy wins when one has the same name as a
  mirrored plugin is not known.
- `.agents/plugins.json` is not handled.

### Codex: done 2026-12-19

- The remote helper's `list-mcp ... codex` adds `codexPlugins`: the installed and enabled plugins `codex plugin list --json`
  reports in the project, each with its cache folder (`<CODEX_HOME>/plugins/cache/<m>/<p>/<version>`, or the newest
  folder there when that version is gone) and a data folder. Plugins with `source: "remote"` are left out: OpenAI hosts
  them and Codex installs them per account, so the client has its own.
- Each one is fetched fresh on every start into `<CODEX_HOME>/plugins/cache/remote-coding-<host>-<m>/<p>/<version>/`,
  rewritten in a staging folder and swapped in. MCP servers in `.mcp.json`, `mcp.json` and the file the manifest names
  run over SSH as for Antigravity; hooks in `hooks/hooks.json` (or the manifest's file) run on the remote host in the
  project with `PLUGIN_ROOT`, `PLUGIN_DATA` and the Claude names exported.
- `<CODEX_HOME>/remote-coding-<host>-<hash of the mirror>.config.toml` turns the copies on and goes to Codex as `-p`.
  With no plugins it is removed and no `-p` is passed. A `-p` or `--profile` of the user's wins, with a notice.
- No approval step, as agreed: nothing from the plugins runs on the client.

Still open:

- `PLUGIN_DATA` is a guess, `<CODEX_HOME>/plugins/data/<name>-<marketplace>` on the remote host. The binary names a
  `plugins/data` root; the folder name under it is not confirmed.
- Not yet tried in a real Codex session against a real host. Codex requires an Agent Plugins (`mcp.json`) stdio
  command to be a bare executable name, which `ssh` is; a `REMOTE_CODING_SSH` with a path in it may be refused there.
- The client's own plugins still load next to the copies; one installed on both sides shows up twice.
- A plugin whose files changed on the remote is copied again on the next start; a running session keeps the files it
  loaded until then.
