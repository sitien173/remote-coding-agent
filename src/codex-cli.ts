import { codexArgs, codexPrompt, hasProfile, syncCodex } from "./codex.ts";
import { launchAgent, NAME, parseCommandLine, resolveRoot } from "./launch.ts";

/** remote-coding-agent --provider codex: Codex on a remote project, or its sync subcommand. */
export async function runCodex(argv: string[], usage: string): Promise<void> {
  const { host, dir, syncOnly, extra, yolo, print } = parseCommandLine(argv, usage, [
    "CODEX_REMOTE_HOST",
    "REMOTE_CODING_HOST",
    "CLAUDE_REMOTE_HOST",
  ]);

  try {
    const root = await resolveRoot(host, dir);
    const { mirror, home, servers, warnings, notices, profile, agents, forwards } = await syncCodex({ host, root });
    if (warnings) console.error(`${NAME}: sync skipped some files:\n${warnings}`);
    for (const n of notices) console.error(`${NAME}: ${n}`);
    if (profile && hasProfile(extra))
      console.error(
        `${NAME}: your -p replaces profile ${profile}, so the mirror is not trusted and the remote's plugins are not turned on.`,
      );
    if (syncOnly) {
      console.log(`Synced ${host}:${root} into ${mirror}`);
      process.exit(0);
    }
    await launchAgent({
      name: NAME,
      command: process.env.CODEX_REMOTE_CODEX ?? "codex",
      args: codexArgs(servers, codexPrompt(host, root, mirror, home), extra, { profile, agents, yolo, print }),
      cwd: mirror,
      host,
      forwards,
    });
  } catch (e) {
    console.error(`${NAME}: ${(e as Error).message}`);
    process.exit(1);
  }
}
