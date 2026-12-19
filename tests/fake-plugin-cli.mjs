#!/usr/bin/env node
// Stands in for the remote host's agy or codex in tests: `<cli> plugin list --json` prints the file named by the
// environment variable given as the first argument (CRH_FAKE_AGY_LIST, CRH_FAKE_CODEX_LIST), or an empty list.
import { readFileSync } from "node:fs";

const [listVar, ...args] = process.argv.slice(2);
if (args.join(" ") !== "plugin list --json") process.exit(2);
try {
  process.stdout.write(readFileSync(process.env[listVar] ?? "", "utf8"));
} catch {
  process.stdout.write("[]");
}
