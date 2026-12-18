import { expect, test } from "claude-code/testing";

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
  "@@GIT",
  " M src/app.ts",
  "?? notes.md",
  "@@DIR ",
  "f\t10\tnotes.md",
  "d\t4096\tsrc",
  "d\t4096\t.cache",
  "f\t5\tREADME.md",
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

// biome-ignore lint/suspicious/noExplicitAny: the test harness's hook registrar
function remoteSession(on: any, listing = LISTING) {
  on("session.start", (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("fs.read", (_: unknown, e: { path: string }) => {
    expect(e.path).toMatch(/[\\/]mirror[\\/]x\.status\.json$/);
    return { value: JSON.stringify(STATUS) };
  });
  on("clock.every", () => ({ value: undefined }));
  on("command.register", () => ({ value: { command: "files" } }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("tool.call", (_: unknown, e: { tool: string }) => {
    expect(e.tool).toBe("mcp__remote__bash");
    return { result: { content: [{ type: "text", text: listing }] } };
  });
}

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
