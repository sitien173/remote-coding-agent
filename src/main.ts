#!/usr/bin/env node
// remote-coding-agent: one command for every agent. --provider picks Claude Code, Codex or the Antigravity CLI; the
// rest of the command line goes to that provider.
import { runAgy } from "./agy-cli.ts";
import { runClaude } from "./claude-cli.ts";
import { runCodex } from "./codex-cli.ts";
import { NAME, RUN_OPTIONS, splitProvider } from "./launch.ts";

const USAGE = `Usage:
  ${NAME} [--provider claude|codex|agy] [options] [ssh-host] [remote-dir] [-- agent-args...]
                                                    start the agent on a remote project
  ${NAME} [--provider claude|codex|agy] sync [ssh-host] [remote-dir]
                                                    refresh the local context mirror
  ${NAME} plugins status [ssh-host] [remote-dir]   Claude Code: show which plugins load in a session, and why
  ${NAME} plugins trust [ssh-host] [remote-dir]    Claude Code: review and approve the remote host's plugins
  ${NAME} plugins prune                            Claude Code: remove install records of mirrors that are gone

--provider is claude (Claude Code), codex (OpenAI Codex) or agy (Google Antigravity CLI). It defaults to
$REMOTE_CODING_PROVIDER, then claude.
ssh-host is a Host from ~/.ssh/config. It defaults to $REMOTE_CODING_HOST; with --provider codex, $CODEX_REMOTE_HOST
first, and with --provider agy, $AGY_REMOTE_HOST first.
remote-dir starts with /, ~ or . and defaults to the remote home directory.

${RUN_OPTIONS}`;

let chosen: ReturnType<typeof splitProvider>;
try {
  chosen = splitProvider(process.argv.slice(2));
} catch (e) {
  console.error(`${NAME}: ${(e as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
const { provider, argv } = chosen;
if (argv[0] === "plugins" && provider !== "claude") {
  console.error(`${NAME}: plugins is for --provider claude only`);
  process.exit(2);
}
const run = { claude: runClaude, codex: runCodex, agy: runAgy }[provider];
await run(argv, USAGE);
