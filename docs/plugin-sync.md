# Plugin and marketplace sync across scopes

Status: design. Phase 0 tests done on 2026-12-19 with Claude Code 2.1.353 on a Windows client. Claude Code first;
`codex-remote` and `agy-remote` come later.

## Goal

A `claude-remote` session loads the plugins the remote host turns on at each of Claude Code's three scopes (user,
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
   store, `~/.remote-coding-tool-cli/plugins/<marketplace>/<plugin>/<commit or version>`, once.
3. Otherwise not loaded, and named in the launch notice.

Plugins from steps 1 and 2 go through `remotePlugins()` as today (stdio MCP servers over SSH, LSP and conflicting
plugins off) and load with `--plugin-dir`. The `--settings` file sets every enabled plugin that the client has not
installed to `false`, so Claude Code never installs one itself (finding 1).

### Trust

Plugins run code on the client: hooks, MCP servers and mods. A plugin from a marketplace source or at a commit not
approved before does not load; the launch notice names it and the command that approves it. Approvals live in
`~/.remote-coding-tool-cli/plugin-trust.json`, keyed by marketplace source and plugin commit. Without this, anyone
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
4. **Copy files.** Done 2026-12-19: `src/plugin-store.ts` (store, approvals), `claude-remote plugins trust`. Plugins
   whose installs cannot be compared (no commit or version on either side) load from the client. Fill the store from the remote cache, skipping what is already there; apply the trust check.
   `installedPlugins()` takes the extra roots so `remotePlugins()` handles them as it does installed plugins.
5. **Housekeeping.** Done 2026-12-19: `claude-remote plugins status|prune`. Copies in the store that no approval or
   session uses are not removed yet. `claude-remote plugins <host> <dir>`: a per-scope table of what loads and why, and removal of
   install entries whose `projectPath` is a mirror that no longer exists.
6. **Later.** Write-back of `/plugin` changes made in a session to the remote settings; adapters for `codex-remote`
   and `agy-remote` once their plugin models are checked.

## Open questions

- Interactive sessions: does the trust dialog for the mirror offer to install marketplaces and plugins declared in the
  mirrored project settings (B2 in interactive mode)? If so, strip `extraKnownMarketplaces` from the mirrored
  settings files.
- Remote hosts without Claude Code have no plugin cache (step 2). Fetching from the marketplace source on the client
  needs client credentials for private marketplaces; left out until needed.
- Whether `<name>@inline` losing saved options and data matters for the plugins in real use; if it does, a
  session-scoped `CLAUDE_CONFIG_DIR` is the alternative to evaluate, at the cost of the client's login and settings.
