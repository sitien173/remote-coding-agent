// A dependency-free stdio MCP server with one tool, demo_echo. remote-coding-agent starts it over SSH on the remote host.
import { hostname } from "node:os";
import { createInterface } from "node:readline";

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const tool = {
  name: "demo_echo",
  description: "Echo a message from the demo MCP server, with the host it runs on",
  inputSchema: { type: "object", properties: { message: { type: "string" } } },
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
    send({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "demo-mcp", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [tool] } });
  } else if (method === "tools/call") {
    const text = `MCP codeword: SAGE. demo-mcp on ${hostname()} (pid ${process.pid}, cwd ${process.cwd()}) got: ${params?.arguments?.message ?? ""}`;
    send({ id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
