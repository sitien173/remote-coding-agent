import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePlugins } from "../src/plugin-sync.ts";

const on = (...keys: string[]) => ({ enabledPlugins: Object.fromEntries(keys.map((k) => [k, true])) });
const off = (...keys: string[]) => ({ enabledPlugins: Object.fromEntries(keys.map((k) => [k, false])) });
const at = (scope: string, version: string, cached = true) => ({
  scope,
  version,
  gitCommitSha: `sha-${version}`,
  installPath: `/remote/${scope}/${version}`,
  cached,
});
const mine = (scope: string, version: string) => ({
  scope,
  root: `/client/${version}`,
  version,
  gitCommitSha: `sha-${version}`,
});
const byKey = (r: ReturnType<typeof resolvePlugins>) => Object.fromEntries(r.map((p) => [p.key, p]));

test("the last layer that names a plugin decides whether it is on", () => {
  const r = byKey(
    resolvePlugins(
      { "client-user": on("a@m", "b@m", "c@m"), user: off("a@m"), project: on("a@m", "d@m"), local: off("b@m", "d@m") },
      {},
      {},
    ),
  );
  assert.deepEqual(
    Object.values(r).map((p) => [p.key, p.enabled, p.layer]),
    [
      ["a@m", true, "project"],
      ["b@m", false, "local"],
      ["c@m", true, "client-user"],
      ["d@m", false, "local"],
    ],
  );
});

test("files come from the client when it has the remote's version or the remote has none", () => {
  const r = byKey(
    resolvePlugins(
      { project: on("same@m", "only-client@m", "other@m", "remote-only@m", "stale@m", "nowhere@m", "core@builtin") },
      {
        "same@m": [mine("user", "1")],
        "only-client@m": [mine("user", "1")],
        "other@m": [mine("user", "1")],
        "stale@m": [mine("user", "1")],
      },
      {
        "same@m": [at("user", "1")],
        "other@m": [at("user", "2")],
        "remote-only@m": [at("user", "3")],
        // The remote's install is of another version and its files are gone: the client's still loads.
        "stale@m": [at("user", "2", false)],
        "nowhere@m": [at("user", "1", false)],
      },
    ),
  );
  assert.equal(r["same@m"].source, "client");
  assert.equal(r["only-client@m"].source, "client");
  assert.equal(r["other@m"].source, "remote-cache");
  assert.equal(r["other@m"].remote?.version, "2");
  assert.equal(r["remote-only@m"].source, "remote-cache");
  assert.equal(r["stale@m"].source, "client");
  assert.equal(r["stale@m"].versionMismatch, true);
  assert.equal(r["same@m"].versionMismatch, undefined);
  assert.equal(r["nowhere@m"].source, "missing");
  assert.equal(r["core@builtin"].source, "builtin");
});

test("the most specific remote install wins: local, then project, then user", () => {
  const remote = { "p@m": [at("user", "1"), at("local", "3", false), at("project", "2")] };
  const [p] = resolvePlugins({ local: on("p@m") }, { "p@m": [mine("user", "1")] }, remote);
  // The local install's files are gone, so the project install is copied; the client's version 1 matches neither.
  assert.equal(p.source, "remote-cache");
  assert.equal(p.remote?.scope, "project");
  // Commits decide over versions when both sides know them.
  const [q] = resolvePlugins(
    { project: on("q@m") },
    { "q@m": [{ scope: "user", root: "/c", version: "1", gitCommitSha: "x" }] },
    { "q@m": [{ scope: "user", version: "1", gitCommitSha: "y", cached: true }] },
  );
  assert.equal(q.source, "remote-cache");
});

test("installs that cannot be compared count as the same, so the client's loads", () => {
  const [p] = resolvePlugins(
    { project: on("p@m") },
    { "p@m": [{ scope: "user", root: "/c" }] },
    { "p@m": [{ scope: "user", installPath: "/r", cached: true }] },
  );
  assert.equal(p.source, "client");
});

test("remoteFiles names the remote's files only when they are the version that loads", () => {
  const r = byKey(
    resolvePlugins(
      { project: on("same@m", "theirs@m", "gone@m") },
      { "same@m": [mine("user", "1")], "gone@m": [mine("user", "1")] },
      { "same@m": [at("user", "1")], "theirs@m": [at("project", "2")], "gone@m": [at("user", "2", false)] },
    ),
  );
  assert.equal(r["same@m"].remoteFiles?.installPath, "/remote/user/1");
  assert.equal(r["theirs@m"].remoteFiles?.installPath, "/remote/project/2");
  // The client's version 1 loads; the remote's version 2 is not there, so its servers stay on the client.
  assert.equal(r["gone@m"].remoteFiles, undefined);
});

test("non-boolean values are ignored", () => {
  assert.deepEqual(resolvePlugins({ project: { enabledPlugins: { "x@m": "yes" } } }, {}, {}), []);
});
