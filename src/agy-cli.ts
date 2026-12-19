#!/usr/bin/env node
import { syncAgy } from "./agy.ts";
import { launchAgent, parseCommandLine, RUN_OPTIONS, resolveRoot } from "./launch.ts";

const USAGE = `Usage:
  agy-remote [options] [ssh-host] [remote-dir] [-- agy-args...]   start the Antigravity CLI on a remote project
  agy-remote sync [ssh-host] [remote-dir]               refresh the local context mirror

ssh-host is a Host from ~/.ssh/config. It defaults to $AGY_REMOTE_HOST, then $REMOTE_CODING_HOST.
remote-dir starts with /, ~ or . and defaults to the remote home directory.

${RUN_OPTIONS}`;

const { host, dir, syncOnly, extra, yolo, print } = parseCommandLine(process.argv.slice(2), USAGE, [
  "AGY_REMOTE_HOST",
  "REMOTE_CODING_HOST",
  "CLAUDE_REMOTE_HOST",
]);

try {
  const root = await resolveRoot(host, dir);
  const { mirror, settings, forwards, warnings, notices } = await syncAgy({ host, root });
  if (warnings) console.error(`agy-remote: sync skipped some files:\n${warnings}`);
  for (const n of notices) console.error(`agy-remote: ${n}`);
  // In print mode Antigravity denies every tool it would ask about, allow rules or not, so the remote tools need --yolo.
  if (print !== undefined && !yolo && !extra.includes("--dangerously-skip-permissions"))
    console.error(
      "agy-remote: --print without --yolo: Antigravity refuses tools it would ask about, the remote ones too.",
    );
  if (syncOnly) {
    console.log(`Synced ${host}:${root} into ${mirror}`);
    process.exit(0);
  }
  await launchAgent({
    name: "agy-remote",
    command: process.env.AGY_REMOTE_AGY ?? "agy",
    args: [
      ...["--settings", settings],
      ...(yolo ? ["--dangerously-skip-permissions"] : []),
      ...extra,
      ...(print === undefined ? [] : ["-p", print]),
    ],
    cwd: mirror,
    host,
    forwards,
  });
} catch (e) {
  console.error(`agy-remote: ${(e as Error).message}`);
  process.exit(1);
}
