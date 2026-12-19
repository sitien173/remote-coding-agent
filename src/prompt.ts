import { posix } from "node:path";
import { setting } from "./remote.ts";

/** How an agent names the harness's MCP tools. */
export interface ToolNames {
  bash: string;
  context: string;
  /** The filesystem server's tool prefix, such as mcp__fs__. */
  fs: string;
  sync: string;
}

/**
 * The session guidance for Codex and Antigravity: where the project is, which tools reach it, and how to run long jobs.
 * Codex gets it as developer_instructions; Antigravity reads it from a GEMINI.md in the mirror.
 */
export function remotePrompt(o: {
  agent: string;
  host: string;
  root: string;
  mirror: string;
  home: string;
  names: ToolNames;
  /** One sentence on which local tools are off and how. */
  localTools: string;
  /** The instruction files the snapshot holds, for the Context section. */
  docs: string;
  /** What the mirror holds. */
  mirrored: string;
}): string {
  const { host, root, mirror, home, names: n } = o;
  const s = posix.basename(root) || "work";
  const userEnv = setting("ENV");
  return `# Remote harness

This session works on a project on another machine. The local machine only holds ${o.agent}, its login and the SSH keys.

## Where work happens

- The project lives on SSH host ${host} at ${root}.
- ${o.localTools} Use the ${n.fs}* tools for file work and ${n.bash} for shell commands. Both run on ${host}.
- ${n.fs}* is the filesystem MCP server on ${host}. It allows ${root}, ${home || "the remote home"} and /tmp. Use absolute paths. ${n.fs}read_media_file shows remote images.
- The local working directory ${mirror} only mirrors ${o.mirrored}. Do not edit it; the next sync overwrites it.
- A path under ${mirror}, such as a skill's SKILL.md or one of its scripts, is the same relative path under ${root}. Read a skill with ${n.fs}read_text_file at that remote path and run its scripts with ${n.bash}.

## Remote shell

- Each ${n.bash} call is a fresh bash shell in ${root}. cd and exported variables do not persist. Chain commands with && or use absolute paths.${
    userEnv
      ? `\n- Its environment comes from the user's shell startup files (\`${userEnv}\`), loaded once at session start. It holds API keys and tokens. Never print the whole environment (env, printenv, set, export -p) or the value of a secret variable; check whether one is set with [ -n "$NAME" ].`
      : ""
  }
- Search with rg through ${n.bash}, or with ${n.fs}search_files.
- Put scratch files in /tmp on ${host}.
- The default and maximum timeout is 60 minutes. A timeout or cancel stops the command and everything it started.

## Long jobs and dev servers

Run dev servers, watchers and jobs that may take longer than 60 minutes in a tmux window on ${host}, not in the foreground of ${n.bash}. The window outlives the call, the session and SSH drops, and the user can watch it with \`ssh ${host} -t tmux attach -t ${s}\`. If tmux is missing, use \`nohup <command> > /tmp/<name>.log 2>&1 &\` and read the log.

- Use ${s} as the session name and give each window a short, unique name, for example server.
- Start a window. -e "PATH=$PATH" is required, because the tmux server may not have the login PATH. The trailing part keeps the window open with the exit code after the command ends:
  \`\`\`bash
  S=${s}; tmux has-session -t $S 2>/dev/null || tmux new-session -d -s $S -c "$PWD"
  tmux new-window -d -t $S -n server -c "$PWD" -e "PATH=$PATH" 'npm run dev; echo "[exit $?]"; exec bash'
  \`\`\`
- Read the output: tmux capture-pane -p -t ${s}:server -S -200. Use -S - for the whole history, which keeps the last 2000 lines. For longer output, also tee the command into /tmp/${s}-<window>.log.
- Stop it: tmux send-keys -t ${s}:server C-c, then tmux kill-window -t ${s}:server when done.
- List windows with tmux list-windows -t ${s}. Only stop or kill windows you started; the user may run their own tmux sessions there.

## Context changes

- The project's instructions (${o.docs}, read on ${host}) are loaded from a snapshot taken at session start. ${n.context} reads the current files without changing the snapshot.
- After instruction files, skills, hooks or MCP config change on ${host}, call ${n.sync}. It refreshes the mirror and the snapshot; the changes apply in a new session, so tell the user to start one.
- Project hooks and stdio MCP servers run on ${host}.`;
}
