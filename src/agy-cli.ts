#!/usr/bin/env node
import { syncAgy } from "./agy.ts";
import { launchAgent, parseCommandLine, resolveRoot } from "./launch.ts";

const USAGE = `Usage:
  agy-remote [ssh-host] [remote-dir] [-- agy-args...]   start the Antigravity CLI on a remote project
  agy-remote sync [ssh-host] [remote-dir]               refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $AGY_REMOTE_HOST, then $REMOTE_CODING_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.`;

const { host, dir, syncOnly, extra } = parseCommandLine(process.argv.slice(2), USAGE, [
  "AGY_REMOTE_HOST",
  "REMOTE_CODING_HOST",
  "CLAUDE_REMOTE_HOST",
]);

try {
  const root = await resolveRoot(host, dir);
  const { mirror, settings, forwards, warnings, notices } = await syncAgy({ host, root });
  if (warnings) console.error(`agy-remote: sync skipped some files:\n${warnings}`);
  for (const n of notices) console.error(`agy-remote: ${n}`);
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  await launchAgent({
    name: "agy-remote",
    command: process.env.AGY_REMOTE_AGY ?? "agy",
    args: ["--settings", settings, ...extra],
    cwd: mirror,
    host,
    forwards,
  });
} catch (e) {
  console.error(`agy-remote: ${(e as Error).message}`);
  process.exit(1);
}
