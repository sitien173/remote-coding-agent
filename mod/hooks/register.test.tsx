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

const ABOVE = { plugin: "remote-status", component: "AbovePrompt", props: { hasSurvey: false } } as const;

test("the row shows host, path, branch, changes, worktree and tmux windows", async ($, on) => {
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("fs.read", (_, e) => {
    expect(e.path).toMatch(/[\\/]mirror[\\/]x\.status\.json$/);
    return { value: JSON.stringify(STATUS) };
  });
  on("clock.every", () => ({ value: {} }));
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

test("outside a claude-remote session the row stays away", async ($, on) => {
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("fs.read", () => {
    throw new Error("ENOENT");
  });
  on("clock.every", () => ({ value: {} }));
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>engine</Text>;
  });
  await $.session.start({ cwd: "/plain", surface: "terminal", isInteractive: true });
  const ui = await $.ui.mount({ ...ABOVE, surface: "terminal" });
  expect((await ui.find({ type: "Text" }))?.text).toBe("engine");
  await ui.unmount();
});
