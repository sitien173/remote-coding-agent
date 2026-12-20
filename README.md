# remote-coding-agent

Run a local coding agent against a project on a remote machine over SSH. One command, `remote-coding-agent`, with `--provider` choosing the agent:

| `--provider` | Agent |
| --- | --- |
| `claude` (default) | Claude Code |
| `codex` | OpenAI Codex; see [Codex and Antigravity](#codex-and-antigravity) |
| `agy` | Google Antigravity CLI; see [Codex and Antigravity](#codex-and-antigravity) |

`--provider` goes anywhere before `--`. Without it, the provider is `$REMOTE_CODING_PROVIDER`, or else `claude`. Most of this README describes the Claude Code provider; the other two share its SSH harness and remote tools.

Earlier versions had three commands. They map to the new one like this: `claude-remote …` is `remote-coding-agent …`, `codex-remote …` is `remote-coding-agent --provider codex …`, and `agy-remote …` is `remote-coding-agent --provider agy …`.

Claude Code and your Claude login stay on the client. The remote machine needs no Claude install, no login and no credentials. It only needs to accept your existing SSH key.

## How it works

For Claude Code, `remote-coding-agent [host] [dir]` does four things:

1. Resolves `dir` on `host`. `host` is any `Host` from your `~/.ssh/config` and defaults to `$REMOTE_CODING_HOST`.
2. Copies the project's Claude context into a local mirror under `~/.remote-coding-agent/`: `.mcp.json`, and from `.claude/` only `settings.json`, `settings.local.json`, `skills`, `agents`, `commands`, `output-styles` and `hooks`. History, caches, worktrees and credentials stay remote. Symlinks are followed, and broken ones are skipped with a warning. Instruction files are not mirrored; they go into a snapshot (see [Remote instructions](#remote-instructions)).
3. Rewrites the mirrored context so it acts on the remote machine:
   - Every command hook in `.claude/settings.json` and `.claude/settings.local.json` runs over SSH in the remote project, with hook input on stdin and `CLAUDE_PROJECT_DIR` set to the remote path.
   - Every stdio server in `.mcp.json` starts over SSH in the remote project. HTTP and SSE servers keep their URL.
   - User-scope and local-scope MCP servers from the remote `~/.claude.json` load too, with Claude Code's precedence: local over the project's `.mcp.json` over user. A stdio server starts by name through `remote-server.mjs` on the remote host, which reads its command and env there and expands `${VAR}` with the remote environment, so neither reaches the client. HTTP and SSE servers keep their URL and headers; a `localhost` URL gets an SSH tunnel.
   - For each installed plugin that is enabled in your user settings or the project settings, stdio MCP servers start over SSH in the remote project. The harness loads a rewritten copy of the plugin with `--plugin-dir`, which Claude Code uses in place of the installed one. A server that runs the plugin's own files through `${CLAUDE_PLUGIN_ROOT}` or `${CLAUDE_PLUGIN_DATA}` runs on the remote host too when the remote has the same version of the plugin installed: the placeholders, and the `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` variables, point at the remote's install and data directory. When the remote does not have it, the server stays on the client and `remote-coding-agent` names it at launch.
   - Plugin HTTP MCP servers on `localhost` or `127.0.0.1` reach the same port on the remote host through an SSH tunnel that lives as long as the session, also when the URL comes from a plugin option (`${user_config.…}`): the value is read as Claude Code applies it in the mirror, from the user, project and local `pluginConfigs` under the id the plugin loads with (`<name>@inline` for a rewritten copy), or else the manifest's default.
   - Plugins load in Claude Code's scope order: client user, remote user, project, local. A plugin's files come from the client's install (user scope, or project or local scope in the mirror) when it has the remote's version, or the remote has none. Otherwise they are copied from the remote host's plugin cache into `~/.remote-coding-agent/plugins/<marketplace>/<plugin>/<commit>`, once per commit, and load with `--plugin-dir` as `<plugin>@inline`. Such a plugin has its own data directory and saved options, apart from an installed copy.
   - A plugin from the remote host loads only after you approve it, because plugins run code on the client: `remote-coding-agent` names the waiting plugins at launch, and `remote-coding-agent plugins trust <host> <dir>` shows each one's commit, scope and marketplace source and asks. A new commit, or a marketplace of the same name from another source, asks again. Approvals are in `~/.remote-coding-agent/plugin-trust.json`.
   - A plugin that the remote settings turn on, but that runs from neither the client's install nor an approved copy, is turned off for the session, because Claude Code would otherwise install it at the client's user scope without asking whenever the client knows its marketplace. `remote-coding-agent` names the missing ones at launch.
   - Plugins with language servers (`lspServers` in `plugin.json`, or a `.lsp.json`) are turned off: they would run on the client against the mirror, which holds no code. Other plugins follow your settings.
4. Starts `claude` in the mirror with:
   - a local stdio MCP server named `remote`, whose tools run over SSH;
   - the local `Bash`, `PowerShell`, `Read`, `Edit`, `Write`, `Glob`, `Grep` and `NotebookEdit` tools disabled;
   - all `mcp__remote__*` tools allowed without permission prompts;
   - a short system prompt that maps the mirror to the remote path.

Claude Code then loads skills, agents, commands, hooks, plugins and MCP servers from the mirror the same way it loads any project. Your user-level `~/.claude` on the client still applies.

The remote user's level is mirrored too, unless the session is in the remote home directory, where the project mirror already holds it:

- `~/.claude/skills`, `agents`, `commands` and `hooks` go to a second mirror that Claude Code loads with `--add-dir`. Hook scripts are there for reference; hooks run on the remote host.
- `~/.claude/output-styles` go into the project mirror, because Claude Code does not load output styles from an `--add-dir` directory. A project style of the same name wins.
- Where the project and the user mirror both have a skill, agent or command of the same name, the project's keeps the plain name and the user's stays listed too, prefixed with the user mirror's folder name.
- `enabledPlugins`, `outputStyle` and hooks from the remote `~/.claude/settings.json` go to a generated `--settings` file. Hooks run on the remote host. `enabledPlugins` and `outputStyle` are merged in Claude Code's order: client user, remote user, project, project local.

### Remote tools

| Server | Tools | How it runs |
| --- | --- | --- |
| `fs` | The official [filesystem MCP server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem) `@modelcontextprotocol/server-filesystem@2.4.3`: `read_text_file`, `read_media_file`, `read_multiple_files`, `write_file`, `edit_file`, `list_directory`, `directory_tree`, `search_files`, `move_file`, `get_file_info` and more | On the remote host over one SSH session for the whole Claude session, so a call costs no SSH handshake. Allowed directories: the project, the remote home and `/tmp`. Uses a global `mcp-server-filesystem` when installed, otherwise `npx`. |
| `remote` | `bash`: a fresh `bash -c` per call in the project, with the login environment (PATH from nvm, `~/.local/bin`) or the one `REMOTE_CODING_ENV` names, stdout and stderr merged, stdin empty, output clipped to the first and last 15000 bytes, default and maximum timeout 60 minutes. A timeout or cancel stops the command's whole process group. | On the remote host over one SSH session, like `fs`: `src/remote-server.mjs`, a dependency-free MCP server, is copied to `~/.cache/remote-coding-agent/` on the remote host (named by content hash, sent only when changed) and started in a login shell. A call costs about 35 ms instead of a new SSH connection plus a login shell. The generated MCP config sets its `timeout` to 61 minutes, so Claude Code does not abort a long call first. |
| `remote` | `context`: reads the remote instruction files as Claude Code would load them, without changing the snapshot. | In the same server as `bash`. |
| `harness` | `sync_context`: copies the remote `.claude/` context and `.mcp.json` into the mirror again. | Locally, because it writes the local mirror. |

Searching uses `rg`, `grep` or `find` through `bash`, or `search_files`.

## Status row

Above the prompt, the `remote-status` mod in `mod/` shows the remote host and path, the git branch with commits ahead and behind and the number of changed files, the linked worktree when the project is in one, and the windows of the project's tmux session:

```
⇄ ngosi:~/projects/refract  ⎇ main ↑1  ●2  worktree fix-ui  tmux refract: zsh,server
```

`remote-coding-agent` loads the mod with `--plugin-dir`, so plain `claude` sessions never see it, and your own status line stays as it is. One SSH connection for the session checks the remote every 5 seconds and writes `~/.remote-coding-agent/<mirror>.status.json`; the mod reads that file every 2 seconds. `offline` means that connection has ended. Mods need a Claude Code version that supports them; older versions ignore it. Test the mod with `claude plugin test mod`.

## Remote instructions

At launch, `remote-coding-agent` reads the instruction files on the remote host, as Claude Code would load them for the project, and writes them to one local snapshot, `~/.remote-coding-agent/<mirror>.instructions/CLAUDE.md`. Claude Code loads the snapshot with `--add-dir` and `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`. Its header, ahead of the remote files, tells Claude that every tool, command, script and path those files name exists on the remote host only, to run them through `mcp__remote__bash` and the `mcp__fs__*` tools, and never on the local machine. Where a named tool is also an MCP server or tool in the session, Claude calls that instead of the command.

```text
Launch   remote-coding-agent <host> <dir>
 cli.ts ──► syncContext
             ├─ pull: .claude/ skills, agents, commands, hooks,
             │        settings, .mcp.json          (SSH, tar → mirror)
             └─ prepareHost                         (one SSH round trip)
                  node server-<hash>.mjs list-mcp <root>
                  └─► MCP servers + instructions markdown
 cli.ts ──► write <mirror>.instructions/CLAUDE.md
        ──► spawn claude --add-dir <that dir>
                         CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1
 Claude Code ──► reads the snapshot at the first message (once)

Refresh  /remote-context [dir|off|on]
 mod ──► mcp__remote__context              (open SSH session, ~40 ms)
     ──► $.fs.write <mirror>.instructions/CLAUDE.md
 Claude Code ──► re-reads it at /compact or /clear (not before)

Hint     every 5 s the status watcher checksums the remote files
 ──► <mirror>.status.json ──► the mod compares it with the snapshot
 ──► context ● changed: /remote-context
```

The snapshot holds the files in this order:

1. The remote user's `~/.claude/CLAUDE.md`.
2. The remote user's `~/.claude/rules/**/*.md`, sorted.
3. The project's `CLAUDE.md` and `.claude/CLAUDE.md`; only when neither exists, `AGENTS.md`, or else `.claude/AGENTS.md`.
4. The project's `CLAUDE.local.md`.
5. The project's `.claude/rules/**/*.md`, sorted.
6. With `/remote-context <dir>`: for each directory from the root down to `<dir>`, its `CLAUDE.md` (or `AGENTS.md` when it has none), then `CLAUDE.local.md`.

A file reached twice, such as through a symlink, appears once. `@imports` are inlined on the remote host, five levels deep, outside code fences, with `~/` meaning the remote home. A `<dir>` outside the project is ignored. In Claude Code the snapshot is one instruction file beside any local ones, such as managed policy files.

The snapshot changes only when you ask:

| Command | Effect |
| --- | --- |
| `/remote-context` | Reads the remote files again and rewrites the snapshot. |
| `/remote-context <dir>` | Adds the `CLAUDE.md` files of a subdirectory and the directories above it. |
| `/remote-context off` | Empties the snapshot. `/remote-context on` reloads it. |

Claude Code reads the snapshot once per conversation, so a rewrite applies at the next `/compact` or `/clear`, or in a new session. When the remote files change after the snapshot, the status row shows `context ● changed: /remote-context`.

Why a file and not a prompt hook: Claude Code's built-in security plugin skips a user mod's `prompt.compose` and `prompt.context` hooks, so a mod cannot add instructions to the prompt itself. Instruction files are the supported route.

## Remote files pane

In `remote-coding-agent` sessions the same mod opens a **Remote files** pane (or run `/files`) with the remote project's tree: folders first, git-ignored entries dimmed, `M`, `A`, `D` and `U` marks from `git status` with the lines added and deleted on each changed file, and `●` on folders with changes. The header shows the branch with commits ahead and behind and the number of changed files. Press a folder to expand or collapse it; the header has **Refresh** and **Collapse**. It lists through `mcp__remote__bash` over the session's open connection, one call for all expanded folders, and refreshes after each turn and when the branch or the number of changes moves. Those calls do not appear in the conversation. It is a small tree, not a file manager: there is no preview or search.

Press a file to open it in a local app: the default app for its type, or the editor `REMOTE_CODING_EDITOR` names. The pane copies the file into `~/.remote-coding-agent/<mirror>.open/`, keeping its path, through `mcp__remote__bash` in chunks of 18 KB, and the row shows `opening…` meanwhile. When you save the copy, the mod notices within two seconds and writes it back over the remote file, keeping the file's mode, then lights it orange in the pane. It checks first that the remote file is still as it was copied. If it is not, because Claude or something else changed it, the save is not sent and a message says so: save again to overwrite the remote version, or press the file to copy the remote version, which keeps your edits beside it as `<file>.mine`. Files up to 3 MB open. Saves are watched until the session ends.

The pane also shows Claude's work. Files Claude reads light purple: through `mcp__fs__*`, readers such as `cat`, `head` or `sed -n` in `mcp__remote__bash`, and the files `rg` or `grep -n` output names. Files it writes light orange, and the files a commit it makes touches light green, for six seconds. Collapsed folders open to show them. For a shell command that may write, one listing after it compares git status and line counts with the ones before, so a write shows when git sees it; a write to an ignored file, or outside a git repo, does not light. The git and gh commands Claude runs show at the bottom of the pane with `…` while they run, then `✓` or `✗`, and a commit, push, pull or checkout lights the branch in the header.

## Requirements

- **Client:** Node.js 22.18 or later, an OpenSSH `ssh` client, `tar`, and Claude Code with `claude` on `PATH`.
- **Remote:** a POSIX shell, `bash`, `tar`, and Node.js 18 or later on the login `PATH`, for the `bash` and filesystem servers. `npm i -g @modelcontextprotocol/server-filesystem@2.4.3` makes the filesystem server start faster than `npx`.
- **SSH:** key or agent login that needs no password prompt. Every connection uses `BatchMode=yes`.

## Install

```bash
git clone <this repository>
cd remote-coding-agent
pnpm install
pnpm add -g link:.
```

Node runs the TypeScript sources directly, so there is no build step. Node does not strip types from files under `node_modules`, so install from a clone with `pnpm add -g link:.` (pnpm 11 has no `pnpm link --global` without a folder), or run `node src/main.ts`. A registry install does not work. The global `remote-coding-agent` runs the clone's sources, so a `git pull` updates it; `pnpm remove -g remote-coding-agent` uninstalls it.

Installs from before the rename may have left `claude-remote`, `codex-remote` and `agy-remote` in pnpm's global bin folder (`pnpm bin -g`), with `.CMD` and `.ps1` copies on Windows. pnpm does not track them, so delete them by hand.

## Usage

```bash
remote-coding-agent devbox ~/projects/api              # interactive session
remote-coding-agent devbox ~/projects/api -- --model opus -c
remote-coding-agent devbox ~/projects/api -- -p "run the tests"
remote-coding-agent --print "run the tests" devbox ~/projects/api   # one turn, then exit (every provider)
remote-coding-agent --yolo devbox ~/projects/api       # no permission prompts (every provider)
remote-coding-agent sync devbox ~/projects/api         # refresh the mirror only
remote-coding-agent plugins status devbox ~/projects/api  # which plugins load, which settings decided, and why
remote-coding-agent plugins trust devbox ~/projects/api   # review and approve the remote host's plugins
remote-coding-agent plugins prune                         # remove install records of mirrors that are gone
```

Arguments after `--` go to `claude` unchanged. With `REMOTE_CODING_HOST` set, the host can be left out: `remote-coding-agent ~/projects/api`. A first argument that starts with `/`, `~` or `.` is the directory, so pass a relative directory as `./dir` or `~/dir`. `remote-dir` defaults to the remote home directory.

### Non-interactive runs, --yolo and trust

Every provider takes the same options before `--`:

| Option | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| `--print <prompt>`, `-p <prompt>` | `claude -p <prompt>` | `codex exec <prompt>` | `agy -p <prompt>` |
| `--yolo` or `REMOTE_CODING_YOLO=1` | `--dangerously-skip-permissions`, without its warning dialog; remote plugins that wait for approval load for this session (named at launch, not recorded as approved) | `--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust` | `--dangerously-skip-permissions` |

`--print` exits with the agent's exit code, so scripts and CI can use it. With `remote-coding-agent --provider agy --print`, add `--yolo`: in print mode Antigravity refuses every tool it would ask about, the harness's remote tools too.

The mirror is trusted on every start, so no trust prompt appears: the Claude Code provider sets `hasTrustDialogAccepted` for the mirror directory in `~/.claude.json` (that one entry), `--provider codex` trusts it in its profile file, and `--provider agy` in its session settings.

`--yolo` turns off the prompts that would stop a command before it runs: anything the model or a plugin asks for runs. Use it with a remote host and project you trust. The harness's own limits stay: Claude Code and Codex still have no local shell or file tools. Antigravity's `--dangerously-skip-permissions` may also approve the local commands and writes its session rules deny; this is not tested.

### Reloading context

When `.claude/` or `.mcp.json` change on the remote machine (for instruction files, see [Remote instructions](#remote-instructions)):

1. Ask Claude to call `mcp__harness__sync_context`, or run `remote-coding-agent sync <host> <dir>` in another terminal.
2. Run `/reload-skills` for skills, or `/reload-plugins` for hooks, agents and plugins.
3. Restart the session for `.mcp.json` and `~/.claude.json` MCP server changes.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `REMOTE_CODING_HOST` | none | Default SSH host when the command line names none. |
| `REMOTE_CODING_PROVIDER` | `claude` | The provider when the command line has no `--provider`: `claude`, `codex` or `agy`. |
| `REMOTE_CODING_SSH` | `ssh` | SSH command, with extra options if needed, such as `ssh -F ~/.ssh/work`. Split on whitespace. |
| `REMOTE_CODING_HOME` | `~/.remote-coding-agent` | Where mirrors and generated MCP configs live. |
| `REMOTE_CODING_CLAUDE` | `claude` | Claude Code executable. |
| `REMOTE_CODING_EDITOR` | the default app | The editor that files pressed in the Remote files pane open in, such as `code` or `subl -n`, with the file's path added. Split on whitespace; quotes group. It must return once the window is open, so a terminal editor such as `vim` does not work. |
| `REMOTE_CODING_ENV` | none | A remote shell command whose environment `bash` commands run with, loaded once per session. `NO_TMUX=1 zsh -ic` uses an interactive zsh, so `~/.zshrc` applies; `NO_TMUX` stands for whatever your `~/.zshrc` checks to skip auto-starting tmux. The command gets one argument, a script to run. Output from startup files is ignored. If it fails, `bash` uses the login environment and the first call says why. MCP servers from `.mcp.json`, `~/.claude.json` and plugins start in it too, as they would under a Claude Code started from that shell; their startup files' output is sent to `/dev/null`. Hooks and the `fs` server keep the faster login environment. |

Each variable but `REMOTE_CODING_EDITOR` is also read under its earlier `CLAUDE_REMOTE_` name, such as `CLAUDE_REMOTE_ENV`, when the `REMOTE_CODING_` one is unset, so existing shell setups keep working. Mirrors now live in `~/.remote-coding-agent`. The directories of earlier names, `~/.remote-coding-agent-cli`, `~/.remote-coding-tool-cli` and `~/.claude-remote`, are no longer used and can be deleted; plugin approvals from either earlier `plugin-trust.json` are copied over on first use. On remote hosts, `~/.cache/remote-coding-agent-cli` and `~/.cache/remote-coding-tool-cli` can be deleted too. Plugins installed while in an old mirror leave records in Claude Code's `installed_plugins.json`; `remote-coding-agent plugins prune` lists them, and those of mirrors that are gone, and removes them after asking, keeping a copy of the file.

On Linux and macOS clients, connections reuse one SSH master connection for 10 minutes through `ControlMaster`. Windows OpenSSH does not support this, so each tool call opens a new connection.

## Security

Plugins copied from the remote host run on the client: their hooks, MCP servers that use the plugin's own files, and mods. None loads before you approve its exact commit with `remote-coding-agent plugins trust`, except under `--yolo`, which loads the waiting ones for that session and names them at launch.

There is no command policy. Claude can run any command the SSH account can run on the remote machine. Use an account without root or sudo rights, on machines you control.

With `REMOTE_CODING_ENV`, every command Claude runs inherits what your shell startup files export, often API keys and tokens. A command that prints its environment puts them into the conversation. The server tells Claude not to print them, but that is an instruction, not a control.

## Limitations

- `bash` does not keep `cd` or exported variables between calls.
- `bash` uses the environment from session start. Changes to `~/.profile`, `~/.zshrc` or nvm take effect after `/mcp` reconnects `remote`, or in a new session.
- If the SSH connection drops, the `remote` and `fs` servers fail. Reconnect them with `/mcp`.
- `CLAUDE.md` files in subdirectories load only through `/remote-context <dir>`, not when Claude works in that directory.
- Plugins installed from marketplaces live on the client, so their hooks and mods run on the client. A Windows client needs the tools those hooks call, such as `python3`.
- No code intelligence from LSP plugins: they are off in remote sessions.
- The mirror is read-only by convention. Local edits to it are lost on the next sync.
- In Git Bash on Windows, an absolute remote path such as `/srv/app` is converted to a Windows path before Node sees it. Use `~/...`, run from PowerShell or cmd, or set `MSYS_NO_PATHCONV=1`. A `~/...` path that the local shell expanded is mapped back to the remote home.

## Codex and Antigravity

`--provider codex` and `--provider agy` take the same arguments as the Claude Code provider and give the agent the same remote tools: `remote` (`bash`, `context`), `fs` (the filesystem MCP server) and a local `harness` server with `sync_context`, all over SSH as described in [Remote tools](#remote-tools).

```bash
remote-coding-agent --provider codex devbox ~/projects/api                     # interactive Codex
remote-coding-agent --provider codex devbox ~/projects/api -- exec "run the tests"
remote-coding-agent --provider agy devbox ~/projects/api                       # interactive Antigravity CLI
remote-coding-agent --provider agy devbox ~/projects/api -- -p "run the tests"
remote-coding-agent --provider codex sync devbox ~/projects/api                # refresh the mirror only
```

| | `--provider codex` | `--provider agy` |
| --- | --- | --- |
| Mirror | `~/.remote-coding-agent/codex/<host+path>` | `~/.remote-coding-agent/agy/<host+path>` |
| Mirrored from the project | `.agents/skills`, `.codex/skills`, `.codex/hooks.json`, `.codex/agents` (with the remote's `~/.codex/agents`, registered as roles with `-c agents.<name>.config_file`, since Codex loads project agents only in a trusted project; an agent with MCP servers of its own is left out) | `.agents/skills`, `rules`, `workflows`, `hooks.json`, `mcp_config.json`, `plugins` |
| Remote MCP servers | The harness's only. Codex keeps its servers in TOML, which the remote helper does not read. | The project's `.agents/mcp_config.json` and the remote `~/.gemini/config/mcp_config.json`; stdio servers start over SSH, `localhost` URLs get a tunnel. |
| Hooks | Run on the remote host in the project. | Run on the remote host in `.agents/`, through `src/hook.ts`. |
| Plugins | The remote host's enabled Codex plugins (`codex plugin list --json` in the project there), except the ones OpenAI hosts, copied into `~/.codex/plugins/cache/remote-coding-<host>-<marketplace>/` and turned on by a profile file, `~/.codex/remote-coding-<host>-<hash>.config.toml`, passed with `-p`. Their stdio MCP servers and hooks run on the remote host with `PLUGIN_ROOT` and `PLUGIN_DATA` set to the remote folders. `config.toml` is not changed. A `-p` of your own wins, and then the remote's plugins stay off. | The project's `.agents/plugins/` and the remote host's enabled global plugins (`agy plugin list --json` there), copied into the mirror's `.agents/plugins/` for this session. Their stdio MCP servers and hooks run on the remote host with `PLUGIN_ROOT` and `PLUGIN_DATA` set to the remote folders; `localhost` URLs get a tunnel. Nothing is installed in `~/.gemini`. |
| Local tools | `--disable shell_tool` and `view_image`. Codex 0.147 has no switch for `apply_patch`, so it stays; the session guidance tells Codex not to use it, because it would only edit the mirror. | Session permission rules deny `command(*)` and `write_file(*)`; the harness's MCP tools are allowed. |
| Session guidance | `-c developer_instructions=...` | `GEMINI.md` in the mirror |
| Instruction snapshot (`AGENTS.md` in the mirror) | `~/.codex/AGENTS.override.md` or `AGENTS.md`, then `AGENTS.override.md` or `AGENTS.md` in each directory from the repository root down | `~/.gemini/GEMINI.md`, then `GEMINI.md` and `AGENTS.md` in each directory from the repository root down |
| Tool names | `mcp__remote__bash`, `mcp__fs__*`, `mcp__harness__sync_context` | `mcp_remote_bash`, `mcp_fs_*`, `mcp_harness_sync_context` (registered eagerly) |

Nothing is written to `~/.codex/config.toml` or `~/.gemini/antigravity-cli/settings.json`: Codex gets every setting as `-c` overrides, and Antigravity gets a `--settings` file that trusts the mirror for this session and adds the permission rules to your own. `remote-coding-agent --provider codex -- exec` adds `--skip-git-repo-check`, because the mirror is not a repository.

Not carried over from the Claude Code provider: the status row, the Remote files pane and `/remote-context`, which are Claude Code mods. The instruction snapshot is rewritten at launch and by `sync_context`, and applies in a new session. Antigravity's built-in tools cannot be removed, only denied: the model still sees `run_command` and `write_file`, and a call to them fails.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_REMOTE_HOST`, `AGY_REMOTE_HOST` | `REMOTE_CODING_HOST` | Default SSH host. |
| `CODEX_REMOTE_CODEX`, `AGY_REMOTE_AGY` | `codex`, `agy` | The agent executable. On the remote host, `CODEX_REMOTE_CODEX` and `AGY_REMOTE_AGY` name the `codex` and `agy` that list its plugins. |
| `AGY_REMOTE_CONFIG_DIR` | `~/.gemini/antigravity-cli` | Where `agy` keeps the `settings.json` whose permissions and trusted workspaces the session keeps. |

`REMOTE_CODING_SSH`, `REMOTE_CODING_HOME` and `REMOTE_CODING_ENV` apply to every provider.

## Live demo

`demo/project` is a small project in which every Claude Code part that remote-coding-agent handles carries a codeword: CLAUDE.md with an `@import`, rules, `CLAUDE.local.md`, AGENTS.md at the root (must not load) and in a subdirectory, a subdirectory CLAUDE.md, a skill with a script, an agent, a command, an output style, hooks in `settings.json` and `settings.local.json`, and a stdio MCP server in `.mcp.json`. `demo/setup.sh` puts it on a host as a git repository with a changed file, an untracked file, a linked worktree and a tmux session, so the status row and the files pane have something to show:

```bash
pnpm demo ngosi                                   # or: bash demo/setup.sh ngosi [dir under the remote home]
remote-coding-agent ngosi ~/projects/remote-coding-agent-demo
pnpm demo --reset ngosi                           # removes the project, its -wt worktree and its tmux session
```

`demo/project/DEMO.md` lists each part, how to test it and the expected answer. Working on this repository with Claude Code loads the demo's codeword files too when Claude reads files under `demo/project`; that is harmless.

## Development

```bash
pnpm run verify   # tsc, biome, node --test
```

Tests use `tests/fake-ssh.mjs`, which runs the "remote" command locally with bash, so no SSH server is needed.

CI (`.github/workflows/ci.yml`) runs `check`, `lint` and `test` on Ubuntu and Windows with Node 22 and 24 for every push to `main` and every pull request.

## Releasing

Pushing a tag `vX.Y.Z` runs `.github/workflows/release.yml`: it runs CI, checks that the tag matches the `version` in `package.json`, and creates a GitHub release with generated notes and `.tar.gz` and `.zip` source archives plus `SHA256SUMS.txt`. A tag with a suffix, such as `v0.2.0-rc.1`, makes a prerelease.

```bash
npm version 0.2.0 -m "Release %s"   # bumps package.json, commits and tags v0.2.0
git push --follow-tags
```

A release archive installs like a clone: extract it, then `pnpm install` and `pnpm add -g link:.` in that folder.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
