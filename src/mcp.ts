#!/usr/bin/env node
// The local half of the harness: tools that must run on the client, such as refreshing the local context mirror.
// bash runs in remote-server.mjs on the remote host.
import type { Remote } from "./remote.ts";
import { reply, serve } from "./remote-server.mjs";
import { syncContext } from "./sync.ts";

const host = process.env.CLAUDE_REMOTE_HOST;
const root = process.env.CLAUDE_REMOTE_ROOT;
if (!host || !root) throw new Error("CLAUDE_REMOTE_HOST and CLAUDE_REMOTE_ROOT must be set");
const r: Remote = { host, root };

serve(
  { name: "claude-remote-local", version: "0.2.0" },
  {
    sync_context: {
      description:
        "Copy the remote project's .claude/ skills, agents, commands, hooks and settings, and its .mcp.json, into the local context mirror again. Call it after they change on the remote host. Instruction files (CLAUDE.md, AGENTS.md, rules) are not synced: the user refreshes them with /remote-context.",
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const { mirror, warnings } = await syncContext(r);
        return reply(
          `Synced the remote context into ${mirror}. Ask the user to run /reload-skills, or /reload-plugins for hooks and agents. Changes to .mcp.json need a restart.${warnings ? `\nSkipped:\n${warnings}` : ""}`,
        );
      },
    },
  },
);
