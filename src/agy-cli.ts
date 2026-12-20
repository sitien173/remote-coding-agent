import { syncAgy } from "./agy.ts";
import { launchAgent, NAME, parseCommandLine, resolveRoot } from "./launch.ts";

/** remote-coding-agent --provider agy: the Antigravity CLI on a remote project, or its sync subcommand. */
export async function runAgy(argv: string[], usage: string): Promise<void> {
  const { host, dir, syncOnly, extra, yolo, print } = parseCommandLine(argv, usage, [
    "AGY_REMOTE_HOST",
    "REMOTE_CODING_HOST",
    "CLAUDE_REMOTE_HOST",
  ]);

  try {
    const root = await resolveRoot(host, dir);
    const { mirror, settings, forwards, warnings, notices } = await syncAgy({ host, root });
    if (warnings) console.error(`${NAME}: sync skipped some files:\n${warnings}`);
    for (const n of notices) console.error(`${NAME}: ${n}`);
    // In print mode Antigravity denies every tool it would ask about, allow rules or not, so the remote tools need --yolo.
    if (print !== undefined && !yolo && !extra.includes("--dangerously-skip-permissions"))
      console.error(
        `${NAME}: --print without --yolo: Antigravity refuses tools it would ask about, the remote ones too.`,
      );
    if (syncOnly) {
      console.log(`Synced ${host}:${root} into ${mirror}`);
      process.exit(0);
    }
    await launchAgent({
      name: NAME,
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
    console.error(`${NAME}: ${(e as Error).message}`);
    process.exit(1);
  }
}
