#!/usr/bin/env node
// The local half of the harness: tools that must run on the client, such as refreshing the local context mirror.
// bash runs in remote-server.mjs on the remote host. REMOTE_CODING_AGENT names the agent the mirror is for.
import { syncAgy } from "./agy.ts";
import { syncCodex } from "./codex.ts";
import type { Remote } from "./remote.ts";
import { agentOf, reply, serve } from "./remote-server.mjs";
import { syncContext } from "./sync.ts";

const host = process.env.REMOTE_CODING_HOST;
const root = process.env.REMOTE_CODING_ROOT;
if (!host || !root) throw new Error("REMOTE_CODING_HOST and REMOTE_CODING_ROOT must be set");
const r: Remote = { host, root };
const agent = agentOf(process.env.REMOTE_CODING_AGENT);

const tools = {
  claude: {
    description:
      "Copy the remote project's .claude/ skills, agents, commands, hooks and settings, and its .mcp.json, into the local context mirror again. Call it after they change on the remote host. Instruction files (CLAUDE.md, AGENTS.md, rules) are not synced: the user refreshes them with /remote-context.",
    run: async () => {
      const { mirror, warnings } = await syncContext(r);
      return `Synced the remote context into ${mirror}. Ask the user to run /reload-skills, or /reload-plugins for hooks and agents. Changes to .mcp.json need a restart.${warnings ? `\nSkipped:\n${warnings}` : ""}`;
    },
  },
  codex: {
    description:
      "Copy the remote project's .agents/skills, .codex/skills and .codex/hooks.json into the local mirror again, and rewrite the AGENTS.md snapshot of the remote instruction files. Call it after they change on the remote host. The changes apply in a new Codex session.",
    run: async () => {
      const { mirror, warnings } = await syncCodex(r);
      return `Synced the remote context into ${mirror}. Skills, hooks and the AGENTS.md snapshot apply in a new session: ask the user to start one (/new, or restart remote-coding-agent --provider codex).${warnings ? `\nSkipped:\n${warnings}` : ""}`;
    },
  },
  agy: {
    description:
      "Copy the remote project's .agents/ skills, rules, workflows, hooks and MCP config into the local mirror again, and rewrite the AGENTS.md snapshot of the remote instruction files. Call it after they change on the remote host. The changes apply in a new session.",
    run: async () => {
      const { mirror, warnings } = await syncAgy(r);
      return `Synced the remote context into ${mirror}. The changes apply in a new session: ask the user to start one (/new, or restart remote-coding-agent --provider agy).${warnings ? `\nSkipped:\n${warnings}` : ""}`;
    },
  },
}[agent];

serve(
  { name: `${agent}-remote-local`, version: "0.2.0" },
  {
    sync_context: {
      description: tools.description,
      inputSchema: { type: "object", properties: {} },
      run: async () => reply(await tools.run()),
    },
  },
);
