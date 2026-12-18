#!/usr/bin/env node
// Stands in for ssh in tests: drops ssh options and the host, then runs the remote command locally with bash.
// CRH_FAKE_HOME, when set, is the "remote" home directory.
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const withValue = new Set(["-o", "-F", "-p", "-i", "-l", "-J"]);
let i = 0;
while (i < args.length && args[i].startsWith("-")) i += withValue.has(args[i]) ? 2 : 1;
const command = args.slice(i + 1).join(" ");
const env = { ...process.env, HOME: process.env.CRH_FAKE_HOME ?? process.env.HOME };
const res = spawnSync("bash", ["-c", command], { stdio: "inherit", env });
process.exit(res.status ?? 1);
