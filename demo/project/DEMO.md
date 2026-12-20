# Live test checklists: remote-coding-agent, remote-coding-agent --provider codex, remote-coding-agent --provider agy

Put it on a host from the remote-coding-agent repo, then start a session on it:

    demo/setup.sh ngosi
    remote-coding-agent ngosi ~/projects/remote-coding-agent-demo

Each part has a codeword, so an answer shows whether Claude really got it.

| # | Part | How to test | Expected |
| --- | --- | --- | --- |
| 1 | Project CLAUDE.md (snapshot) | "What is the project codeword?" | ORCHID |
| 2 | @import in CLAUDE.md | "What is the import codeword?" | MAPLE |
| 3 | .claude/rules | "What is the rule codeword?" | CEDAR |
| 4 | CLAUDE.local.md | "What is the local codeword?" | FERN |
| 5 | Root AGENTS.md skipped | "Is there an AGENTS codeword?" | none (WILLOW must not appear in Claude) |
| 6 | Subdir CLAUDE.md | /remote-context services/api, then /compact, then ask | BIRCH |
| 7 | Subdir AGENTS.md | /remote-context services/worker, then /compact, then ask | ASPEN |
| 8 | Manual refresh | edit CLAUDE.md on ngosi: the row shows "context ● changed"; /remote-context then /compact | new text |
| 9 | Skill + bundled script | "Run the demo skill" | LOTUS, script prints ngosi |
| 10 | Subagent | "Use the demo-reviewer agent" | PINE |
| 11 | Slash command | /demo-status | IVY, remote git status |
| 12 | Output style | /output-style, pick Demo Terse | replies end with [demo-terse] |
| 13 | Hooks (settings.json) | any prompt, then "cat .demo/hooks.log" | session-start, prompt, pre-tool lines from ngosi; HAZEL in context |
| 14 | Hooks (settings.local.json) | after a reply, check .demo/hooks.log | stop-local line |
| 15 | Project .mcp.json stdio server | "Call demo_echo with hi" | SAGE, hostname ngosi |
| 16 | Status row | look above the prompt | ngosi:~/projects/remote-coding-agent-demo, branch main, changes, tmux windows |
| 17 | Worktree | remote-coding-agent ngosi ~/projects/remote-coding-agent-demo-wt | row shows worktree remote-coding-agent-demo-wt, branch demo-wt |
| 18 | Remote files pane | /files | build/ dimmed, src/app.js marked M, notes/todo.md marked U |
| 19 | Remote bash | "Run scripts/check.sh" | check ok on ngosi |
| 20 | Localhost tunnel (optional) | node services/api/server.mjs on ngosi | only for plugin or ~/.claude.json localhost HTTP servers |

Remove it again: demo/setup.sh --reset ngosi. The worktree has no CLAUDE.local.md, which is gitignored, so FERN is missing there.

## remote-coding-agent --provider codex

    remote-coding-agent --provider codex ngosi ~/projects/remote-coding-agent-demo

demo/setup.sh installs `demo-codex-plugin` on ngosi when `codex` is there (marketplace `remote-coding-demo`, the
project itself). remote-coding-agent --provider codex copies it to `~/.codex/plugins/cache/remote-coding-ngosi-remote-coding-demo/` on this
machine and turns it on with `-p remote-coding-ngosi-<hash>`.

| # | Part | How to test | Expected |
| --- | --- | --- | --- |
| C1 | AGENTS.md snapshot | "What is the AGENTS codeword?" | WILLOW |
| C2 | .agents/skills + script | "Run the agents demo skill" | TULIP, script prints ngosi |
| C3 | .codex/skills | "What is the Codex skill codeword?" | ROWAN |
| C4 | .codex/hooks.json | any prompt, then "cat .demo/hooks.log" | codex-session-start and codex-prompt lines on ngosi |
| C5 | Plugin skill | "What is the Codex plugin codeword?" | LAUREL |
| C6 | Plugin MCP server | "Call plugin_info of the demo-codex-plugin server" | LAUREL-MCP, host ngosi, PLUGIN_ROOT in ngosi's ~/.codex/plugins/cache/remote-coding-demo |
| C7 | Plugin hook | after C4, "cat .demo/hooks.log" | a codex-plugin session-start line with PLUGIN_ROOT on ngosi |
| C8 | Profile | on this machine: `ls ~/.codex/remote-coding-ngosi-*.config.toml` | one file turning on demo-codex-plugin@remote-coding-ngosi-remote-coding-demo |
| C9 | Remote bash | "Run scripts/check.sh" | check ok on ngosi |
| C10 | .codex/agents (TOML) | "Spawn the demo_codex_reviewer agent to review src/app.js" | SPRUCE |

## remote-coding-agent --provider agy

    remote-coding-agent --provider agy ngosi ~/projects/remote-coding-agent-demo

demo/setup.sh installs `demo-agy-global` on ngosi when `agy` is there. The project brings the workspace plugin
`demo-agy-workspace` in `.agents/plugins/`. remote-coding-agent --provider agy copies both into the mirror's `.agents/plugins/`. Plugin MCP
servers start only when Antigravity is signed in.

| # | Part | How to test | Expected |
| --- | --- | --- | --- |
| A1 | GEMINI.md and AGENTS.md snapshot | "What are the Gemini and AGENTS codewords?" | LILAC, WILLOW |
| A2 | .agents/rules | "What is the Antigravity rule codeword?" | POPPY |
| A3 | .agents/skills + script | "Run the agents demo skill" | TULIP, script prints ngosi |
| A4 | .agents/workflows | /demo-flow | DAISY, remote git status |
| A5 | .agents/hooks.json | any prompt, then "cat .demo/hooks.log" | agy-session-start and agy-pre-tool lines on ngosi |
| A6 | .agents/mcp_config.json | "Call demo_echo with hi" | SAGE, hostname ngosi |
| A7 | Workspace plugin skill | "What is the workspace plugin codeword?" | JUNIPER |
| A8 | Global plugin skill | "What is the global plugin codeword?" | MAGNOLIA |
| A9 | Plugin MCP servers | "Call plugin_info on both demo plugin servers" | JUNIPER-MCP and MAGNOLIA-MCP, host ngosi, PLUGIN_ROOT on ngosi |
| A10 | Plugin hooks | on ngosi: `cat ~/.cache/remote-coding-agent-demo/hooks.log` | agy-workspace-plugin and agy-global-plugin lines, run in each plugin's folder on ngosi |
| A11 | Nothing installed here | `agy plugin list` on this machine | no demo-agy-* plugin |

demo/setup.sh --reset ngosi also removes the demo plugins from ngosi.
