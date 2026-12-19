#!/usr/bin/env node
import { codexArgs, codexPrompt, syncCodex } from "./codex.ts";
import { launchAgent, parseCommandLine, resolveRoot } from "./launch.ts";

const USAGE = `Usage:
  codex-remote [ssh-host] [remote-dir] [-- codex-args...]   start Codex on a remote project
  codex-remote sync [ssh-host] [remote-dir]                 refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $CODEX_REMOTE_HOST, then $REMOTE_CODING_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.`;

const { host, dir, syncOnly, extra } = parseCommandLine(process.argv.slice(2), USAGE, [
  "CODEX_REMOTE_HOST",
  "REMOTE_CODING_HOST",
  "CLAUDE_REMOTE_HOST",
]);

try {
  const root = await resolveRoot(host, dir);
  const { mirror, home, servers, warnings } = await syncCodex({ host, root });
  if (warnings) console.error(`codex-remote: sync skipped some files:\n${warnings}`);
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  await launchAgent({
    name: "codex-remote",
    command: process.env.CODEX_REMOTE_CODEX ?? "codex",
    args: codexArgs(servers, codexPrompt(host, root, mirror, home), extra),
    cwd: mirror,
    host,
    forwards: [],
  });
} catch (e) {
  console.error(`codex-remote: ${(e as Error).message}`);
  process.exit(1);
}
