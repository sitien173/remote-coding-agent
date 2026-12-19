import { expect, test } from "claude-code/testing";
import { fsTouch, gitActions, isReadOnly, readTargets, relative } from "./activity";
import { stamp } from "./register";

const STATUS = {
  host: "ngosi",
  path: "~/projects/refract",
  tmuxSession: "refract",
  branch: "main",
  dirty: 2,
  ahead: 1,
  behind: 0,
  worktree: "fix-ui",
  tmux: "zsh,server",
};

const LISTING = [
  "@@ROOT /srv/app",
  "@@HOME /home/k",
  "@@HEAD aaa",
  "@@GIT",
  " M src/app.ts",
  "?? notes.md",
  "@@LINES",
  "3\t1\tsrc/app.ts",
  "4\t0\tnotes.md",
  "@@DIR ",
  "f\t10\t1700000000.5\tnotes.md",
  "d\t4096\t1700000000.5\tsrc",
  "d\t4096\t1700000000.5\t.cache",
  "f\t5\t1700000000.5\tREADME.md",
  "i\t.cache",
].join("\n");

const ABOVE = {
  plugin: "remote-status",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const;
const PANE = {
  plugin: "remote-status",
  component: "Pane",
  requestId: "remote-files",
  props: {
    title: "Remote files",
    isFocused: false,
    bodyColumns: 60,
    placement: "dock",
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const;

/** The model's shell commands and their answers; the mod's own listing calls answer with listing(). */
type Bash = { listing?: (command: string) => string; run?: (command: string) => { text: string; isError?: boolean } };

// biome-ignore lint/suspicious/noExplicitAny: the test harness's hook registrar
function remoteSession(on: any, bash: Bash = {}) {
  const listing = bash.listing ?? (() => LISTING);
  on("session.start", (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("fs.read", (_: unknown, e: { path: string }) => {
    expect(e.path).toMatch(/[\\/]mirror[\\/]x\.status\.json$/);
    return { value: JSON.stringify(STATUS) };
  });
  on("clock.every", () => ({ value: undefined }));
  on("clock.after", () => ({ value: { cancel: () => {} } }));
  on("command.register", () => ({ value: { command: "files" } }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("tool.call", (_: unknown, e: { tool: string; dirs?: string[]; command?: string }) => {
    if (e.tool === "mcp__remote__context") {
      const files = [{ label: "CLAUDE.md", path: "/srv/app/CLAUDE.md", kind: "project" }];
      let markdown = "Use pnpm.";
      for (const dir of e.dirs ?? []) {
        files.push({ label: `${dir}/CLAUDE.md`, path: `/srv/app/${dir}/CLAUDE.md`, kind: "project" });
        markdown += "\nsub rules";
      }
      return { result: { content: [{ type: "text", text: JSON.stringify({ files, markdown }) }] } };
    }
    if (e.tool.startsWith("mcp__fs__")) return { result: { content: [{ type: "text", text: "contents" }] } };
    expect(e.tool).toBe("mcp__remote__bash");
    const command = e.command ?? "";
    if (command.startsWith("printf '@@ROOT")) return { result: { content: [{ type: "text", text: listing(command) }] } };
    const out = bash.run?.(command) ?? { text: "" };
    return { result: { content: [{ type: "text", text: out.text }], isError: out.isError ?? false } };
  });
}

/** The pane's Text elements once the remote listing has arrived and check passes on them. */
// biome-ignore lint/suspicious/noExplicitAny: the test harness's engine handle
async function paneWhen($: any, check: (texts: { text: string; props: Record<string, unknown> }[]) => boolean) {
  let texts: { text: string; props: Record<string, unknown> }[] = [];
  for (let i = 0; i < 100; i++) {
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" });
    texts = await ui.findAll({ type: "Text" });
    await ui.unmount();
    if (check(texts)) return texts;
  }
  throw new Error(`the pane never got there: ${texts.map((t) => t.text).join(" | ")}`);
}

const SRC = "@@DIR src\nf\t20\t1700000000\tapp.ts\nf\t5\t1700000000\tutil.ts";

test("the row shows host, path, branch, changes, worktree and tmux windows", async ($, on) => {
  remoteSession(on);
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount({ ...ABOVE, surface });
    expect((await ui.find({ type: "Text", text: /ngosi/ }))?.text).toBe("ngosi:~/projects/refract");
    expect((await ui.find({ type: "Text", text: /main/ }))?.text).toBe("⎇ main ↑1");
    expect((await ui.find({ type: "Text", text: /●/ }))?.text).toBe("●2");
    expect((await ui.find({ type: "Text", text: /worktree/ }))?.text).toBe("worktree fix-ui");
    expect((await ui.find({ type: "Text", text: /tmux/ }))?.text).toBe("tmux refract: zsh,server");
    await ui.unmount();
  }
});

test("the pane lists the remote root, folders first, with git marks", async ($, on) => {
  remoteSession(on);
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  // The listing arrives from a refresh that session.start does not wait for.
  let texts: string[] = [];
  for (let i = 0; i < 50 && !texts.includes("src/"); i++) {
    const ui = await $.ui.mount({ ...PANE, surface: "terminal" });
    texts = (await ui.findAll({ type: "Text" })).map((t) => t.text);
    await ui.unmount();
  }
  const src = texts.indexOf("src/");
  const notes = texts.findIndex((t) => t.endsWith("notes.md"));
  expect(src).toBeGreaterThan(-1);
  expect(notes).toBeGreaterThan(src);
  expect(texts[src + 1]).toBe(" ●");
  expect(texts[notes + 1]).toBe("U");
  expect(texts).toContain(".cache/");
});

test("outside a claude-remote session the row stays away", async ($, on) => {
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("fs.read", () => {
    throw new Error("ENOENT");
  });
  on("clock.every", () => ({ value: undefined }));
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>engine</Text>;
  });
  await $.session.start({ cwd: "/plain", surface: "terminal", isInteractive: true });
  const ui = await $.ui.mount({ ...ABOVE, surface: "terminal" });
  expect((await ui.find({ type: "Text" }))?.text).toBe("engine");
  await ui.unmount();
});

test("/remote-context rewrites the CLAUDE.md snapshot, and off empties it", async ($, on) => {
  remoteSession(on);
  const written: { path: string; text: string }[] = [];
  on("fs.write", (_: unknown, e: { path: string; text: string }) => {
    written.push({ path: e.path, text: e.text });
    return { value: undefined };
  });
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  const run = (args: string) =>
    $.command.run({
      command: "remote-context",
      args,
      origin: { kind: "composer" },
      presentation: { isFullscreen: false, columns: 100 },
    });

  const loaded = await run("");
  expect(loaded.text).toBe("Saved 1 instruction file to the snapshot: CLAUDE.md. Claude reads them after /compact or /clear.");
  expect(written.at(-1)?.path).toMatch(/[\\/]mirror[\\/]x\.instructions[\\/]CLAUDE\.md$/);
  expect(written.at(-1)?.text).toBe("Use pnpm.");

  const sub = await run("server/");
  expect(sub.text).toContain("server/CLAUDE.md");
  expect(written.at(-1)?.text).toBe("Use pnpm.\nsub rules");

  await run("off");
  expect(written.at(-1)?.text).toBe("");
  const ui = await $.ui.mount({ ...ABOVE, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /context/ }))?.text).toBe("context off");
  await ui.unmount();
});

test("changed files show their line counts, and the pane header the branch and changes", async ($, on) => {
  remoteSession(on);
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  const texts = await paneWhen($, (t) => t.some((x) => x.text === "src/"));
  const notes = texts.findIndex((t) => t.text === "notes.md");
  expect(texts[notes + 1]?.text).toBe("U");
  expect(texts[notes + 2]?.text).toBe("+4");
  expect(texts.some((t) => t.text === "⎇ main ↑1")).toBe(true);
  expect(texts.some((t) => t.text === "●2")).toBe(true);
  // The total of every changed file sits at the top right: src/app.ts +3 -1 and notes.md +4.
  const total = texts.findIndex((t) => t.text === "+7");
  expect(texts[total + 1]?.text).toBe("-1");
  expect(total).toBeLessThan(texts.findIndex((t) => t.text === "src/"));
});

test("each row shows its modified time, under a Modified header", async ($, on) => {
  remoteSession(on);
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  const texts = await paneWhen($, (t) => t.some((x) => x.text === "src/"));
  expect(texts.some((t) => t.text.trim() === "Modified")).toBe(true);
  const notes = texts.findIndex((t) => t.text === "notes.md");
  const after = texts.slice(notes).find((t) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t.text));
  expect(after?.text).toBe(stamp(1_700_000_000_500));
  const src = texts.findIndex((t) => t.text === "src/");
  expect(texts.slice(src, notes).some((t) => t.text === stamp(1_700_000_000_500))).toBe(true);
});

test("a narrow pane leaves the modified time out", async ($, on) => {
  remoteSession(on);
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  let texts: { text: string }[] = [];
  for (let i = 0; i < 100 && !texts.some((x) => x.text === "src/"); i++) {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 }, surface: "terminal" });
    texts = await ui.findAll({ type: "Text" });
    await ui.unmount();
  }
  expect(texts.some((t) => t.text === "src/")).toBe(true);
  expect(texts.some((t) => t.text === stamp(1_700_000_000_500))).toBe(false);
});

test("a file Claude reads lights purple, and its folder opens to show it", async ($, on) => {
  remoteSession(on, { listing: (c) => (c.includes("'src'") ? `${LISTING}\n${SRC}` : LISTING) });
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  await paneWhen($, (t) => t.some((x) => x.text === "src/"));
  await $.tool.call({ tool: "mcp__fs__read_text_file", path: "/srv/app/src/util.ts" });
  const texts = await paneWhen($, (t) => t.some((x) => x.text === "util.ts" && x.props.color === "autoAccept"));
  // The folder opened, its line counts show, and the file Claude did not read stays plain.
  const app = texts.find((t) => t.text === "app.ts");
  expect(app?.props.color).toBeUndefined();
  expect(texts.some((t) => t.text === "+3")).toBe(true);
});

test("a commit Claude runs lights the committed files green and shows at the bottom", async ($, on) => {
  let head = "aaa";
  remoteSession(on, {
    listing: (c) => {
      const base = LISTING.replace("@@HEAD aaa", `@@HEAD ${head}`).replace(" M src/app.ts\n", "").replace("3\t1\tsrc/app.ts\n", "");
      const committed = c.includes("@@COMMITTED") && head !== "aaa" ? "\n@@COMMITTED\nsrc/app.ts" : "";
      const before = head === "aaa" ? LISTING : base;
      return `${before}${committed}${c.includes("'src'") ? `\n${SRC}` : ""}`;
    },
    run: (command) => {
      if (command.includes("git commit")) head = "bbb";
      return { text: "[main bbb] Fix the app" };
    },
  });
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  await paneWhen($, (t) => t.some((x) => x.text === "src/"));
  await $.tool.call({ tool: "mcp__remote__bash", command: "git add src/app.ts && git commit -m 'Fix the app'" });
  const texts = await paneWhen($, (t) => t.some((x) => x.text === "app.ts" && x.props.color === "success"));
  expect(texts.some((t) => t.text === "git add · git commit")).toBe(true);
  expect(texts.some((t) => t.text === "✓")).toBe(true);
  expect(texts.find((t) => t.text.startsWith("⎇ main"))?.props.color).toBe("success");
});

test("a failed git command shows a cross, and a read-only command lists nothing", async ($, on) => {
  const listings: string[] = [];
  remoteSession(on, {
    listing: (c) => {
      listings.push(c);
      return LISTING;
    },
    run: (command) => (command.startsWith("git push") ? { text: "rejected\n[exit 1]", isError: true } : { text: "README.md:1:hi" }),
  });
  await $.session.start({ cwd: "/mirror/x", surface: "terminal", isInteractive: true });
  await paneWhen($, (t) => t.some((x) => x.text === "src/"));
  const before = listings.length;
  await $.tool.call({ tool: "mcp__remote__bash", command: "rg -n hi" });
  const read = await paneWhen($, (t) => t.some((x) => x.text === "README.md" && x.props.color === "autoAccept"));
  expect(read.length).toBeGreaterThan(0);
  expect(listings.length).toBe(before);
  await $.tool.call({ tool: "mcp__remote__bash", command: "git push origin main" });
  const texts = await paneWhen($, (t) => t.some((x) => x.text === "✗"));
  expect(texts.some((t) => t.text === "git push")).toBe(true);
});

test("activity helpers read shell commands and tool paths", async () => {
  expect(gitActions("git -C sub status && GIT_EDITOR=true git commit -m 'a; b' | cat; gh pr create --fill")).toEqual([
    "git status",
    "git commit",
    "gh pr create",
  ]);
  expect(isReadOnly("cat a.ts | head -n 5")).toBe(true);
  expect(isReadOnly("rg foo 2>/dev/null")).toBe(true);
  expect(isReadOnly("git status --short && git log -1")).toBe(true);
  expect(isReadOnly("echo x > a.ts")).toBe(false);
  expect(isReadOnly("sed -i s/a/b/ a.ts")).toBe(false);
  expect(isReadOnly("git branch new")).toBe(false);
  expect(isReadOnly("pnpm test")).toBe(false);
  expect(readTargets("sed -n 1,20p src/a.ts && head -n 5 b.md", "")).toEqual(["src/a.ts", "b.md"]);
  expect(readTargets("rg -n foo", "src/a.ts:3:foo\nsrc/b.ts:9:foo")).toEqual(["src/a.ts", "src/b.ts"]);
  expect(readTargets("cat *.ts $HOME/x", "")).toEqual([]);
  const at = { root: "/srv/app", home: "/home/k", mirror: "C:\\Users\\k\\.remote-coding-agent-cli\\app" };
  expect(relative("/srv/app/src/a.ts", at)).toBe("src/a.ts");
  expect(relative("./src/../b.ts", at)).toBe("b.ts");
  expect(relative("C:\\Users\\k\\.remote-coding-agent-cli\\app\\CLAUDE.md", at)).toBe("CLAUDE.md");
  expect(relative("/etc/hosts", at)).toBeUndefined();
  expect(relative("../other", at)).toBeUndefined();
  expect(fsTouch("mcp__fs__edit_file", { path: "/a", dryRun: true })).toEqual({ tone: "read", paths: ["/a"] });
  expect(fsTouch("mcp__fs__move_file", { source: "/a", destination: "/b" })).toEqual({ tone: "write", paths: ["/a", "/b"] });
  expect(fsTouch("mcp__fs__list_directory", { path: "/a" })).toBeUndefined();
});
