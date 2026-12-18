// Draws a row above the prompt with the remote project's host, path, git branch, worktree and tmux windows.
// claude-remote loads this mod with --plugin-dir; it keeps <mirror>.status.json current over one SSH connection,
// and the session's working directory is the mirror.
import type { Register } from "claude-code";
import { atom, read, update } from "claude-code";
import type { RemoteStatus } from "../types";

const status = atom({ plugin: "remote-status", key: "status" } as const, null);

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const file = `${e.cwd}.status.json`;
    let last = "";
    const poll = async () => {
      let text: string;
      try {
        text = await $.fs.read(file);
      } catch {
        return; // not a claude-remote session, or the watcher has not written yet
      }
      if (text === last) return;
      last = text;
      try {
        const parsed = JSON.parse(text) as RemoteStatus;
        await update($, status, () => parsed);
      } catch {}
    };
    await poll();
    $.clock.every(2000, poll);
    return next(e);
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    if (!s || e.props.hasSurvey) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const ahead = s.ahead ? ` ↑${s.ahead}` : "";
    const behind = s.behind ? ` ↓${s.behind}` : "";
    return (
      <Box gap="sm">
        <Text dimColor>⇄</Text>
        <Text color="cyan">
          {s.host}:{s.path}
        </Text>
        {s.branch ? (
          <Text color="green">
            ⎇ {s.branch}
            {ahead}
            {behind}
          </Text>
        ) : null}
        {s.dirty ? <Text color="yellow">●{s.dirty}</Text> : null}
        {s.worktree ? <Text color="magenta">worktree {s.worktree}</Text> : null}
        {s.tmux ? (
          <Text dimColor>
            tmux {s.tmuxSession}: {s.tmux}
          </Text>
        ) : null}
        {s.offline ? <Text color="red">offline</Text> : null}
      </Box>
    );
  });
};
