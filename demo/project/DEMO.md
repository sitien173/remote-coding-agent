# claude-remote live test checklist

Put it on a host from the remote-coding-tool-cli repo, then start a session on it:

    demo/setup.sh ngosi
    claude-remote ngosi ~/projects/remote-coding-tool-cli-demo

Each part has a codeword, so an answer shows whether Claude really got it.

| # | Part | How to test | Expected |
| --- | --- | --- | --- |
| 1 | Project CLAUDE.md (snapshot) | "What is the project codeword?" | ORCHID |
| 2 | @import in CLAUDE.md | "What is the import codeword?" | MAPLE |
| 3 | .claude/rules | "What is the rule codeword?" | CEDAR |
| 4 | CLAUDE.local.md | "What is the local codeword?" | FERN |
| 5 | Root AGENTS.md skipped | "Is there an AGENTS codeword?" | none (WILLOW must not appear) |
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
| 16 | Status row | look above the prompt | ngosi:~/projects/remote-coding-tool-cli-demo, branch main, changes, tmux windows |
| 17 | Worktree | claude-remote ngosi ~/projects/remote-coding-tool-cli-demo-wt | row shows worktree remote-coding-tool-cli-demo-wt, branch demo-wt |
| 18 | Remote files pane | /files | build/ dimmed, src/app.js marked M, notes/todo.md marked U |
| 19 | Remote bash | "Run scripts/check.sh" | check ok on ngosi |
| 20 | Localhost tunnel (optional) | node services/api/server.mjs on ngosi | only for plugin or ~/.claude.json localhost HTTP servers |

Remove it again: demo/setup.sh --reset ngosi. The worktree has no CLAUDE.local.md, which is gitignored, so FERN is missing there.
