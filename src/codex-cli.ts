#!/usr/bin/env node
import { codexArgs, codexPrompt, hasProfile, syncCodex } from "./codex.ts";
import { launchAgent, parseCommandLine, RUN_OPTIONS, resolveRoot } from "./launch.ts";

const USAGE = `Usage:
  codex-remote [options] [ssh-host] [remote-dir] [-- codex-args...]   start Codex on a remote project
  codex-remote sync [ssh-host] [remote-dir]                 refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $CODEX_REMOTE_HOST, then $REMOTE_CODING_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.

${RUN_OPTIONS}`;

const { host, dir, syncOnly, extra, yolo, print } = parseCommandLine(process.argv.slice(2), USAGE, [
  "CODEX_REMOTE_HOST",
  "REMOTE_CODING_HOST",
  "CLAUDE_REMOTE_HOST",
]);

try {
  const root = await resolveRoot(host, dir);
  const { mirror, home, servers, warnings, notices, profile, agents, forwards } = await syncCodex({ host, root });
  if (warnings) console.error(`codex-remote: sync skipped some files:\n${warnings}`);
  for (const n of notices) console.error(`codex-remote: ${n}`);
  if (profile && hasProfile(extra))
    console.error(
      `codex-remote: your -p replaces profile ${profile}, so the mirror is not trusted and the remote's plugins are not turned on.`,
    );
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  await launchAgent({
    name: "codex-remote",
    command: process.env.CODEX_REMOTE_CODEX ?? "codex",
    args: codexArgs(servers, codexPrompt(host, root, mirror, home), extra, { profile, agents, yolo, print }),
    cwd: mirror,
    host,
    forwards,
  });
} catch (e) {
  console.error(`codex-remote: ${(e as Error).message}`);
  process.exit(1);
}
