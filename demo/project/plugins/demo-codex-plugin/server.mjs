// A dependency-free stdio MCP server for the demo plugins: one tool, plugin_info. It reports the host it runs on and
// the plugin folders it was given, and writes a file into PLUGIN_DATA to show that folder exists and is writable.
// Usage: node server.mjs <name> <codeword>
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [name = "demo_plugin", codeword = "?"] = process.argv.slice(2);
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const tool = {
  name: "plugin_info",
  description: `Report where the ${name} plugin's MCP server runs`,
  inputSchema: { type: "object", properties: {} },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return; // notifications
  if (method === "initialize") {
    send({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [tool] } });
  } else if (method === "tools/call") {
    const data = process.env.PLUGIN_DATA ?? "";
    let wrote = "no PLUGIN_DATA";
    try {
      if (data) {
        mkdirSync(data, { recursive: true });
        writeFileSync(join(data, "last-call.txt"), new Date().toISOString());
        wrote = "wrote last-call.txt";
      }
    } catch (e) {
      wrote = `cannot write: ${e.message}`;
    }
    const text = [
      `Plugin MCP codeword: ${codeword}.`,
      `host ${hostname()}, pid ${process.pid}, cwd ${process.cwd()}`,
      `PLUGIN_ROOT ${process.env.PLUGIN_ROOT ?? "(unset)"}`,
      `PLUGIN_DATA ${data || "(unset)"} (${wrote})`,
    ].join("\n");
    send({ id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
