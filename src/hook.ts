#!/usr/bin/env node
// Runs one of the remote project's Antigravity hooks on the remote host, with the hook input on stdin. remote-coding-agent --provider agy writes
// `node hook.ts <payload>` into the mirrored .agents/hooks.json: agy runs hooks with sh -c, or cmd /c on Windows, and a
// base64url payload needs no quoting in either.
import { spawn } from "node:child_process";
import { login, q, sshArgv } from "./remote.ts";

const { host, cwd, script } = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString("utf8")) as {
  host: string;
  cwd: string;
  script: string;
};
const [cmd, ...args] = sshArgv(host);
const child = spawn(cmd, [...args, `cd ${q(cwd)} && ${login(script)}`], { stdio: "inherit" });
child.on("error", (e) => {
  console.error(`remote-coding-agent --provider agy: cannot run a hook on ${host}: ${e.message}`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
