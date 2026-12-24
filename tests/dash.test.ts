import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RGBA, StyledText, TextAttributes as A, TextRenderable, type Selection } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { attachCmd, bindWheel, cleanSelection, copy, copySelection, copyTicket, exclusive, installed, openable, syncLines, watch } from "../src/ui/dash";
import { action, animates, reduce, refreshed, reselect, settled, type View, wheelScroll } from "../src/ui/dash/state";
import { FRAME_MIN, screen, type Model } from "../src/ui/dash/view";
import { palette, type Line } from "../src/ui/spans";
import { boardTask, IN_NONO, statusRow as row } from "./helpers";

const v = (over: Partial<View> = {}): View => ({ sel: 0, pane: "list", max: false, tree: true, help: false, back: 0, ...over });

test("keys map to actions; unknown, ctrl and meta combos do nothing", () => {
  const k = (name: string, o = {}) => action({ name, ...o });
  expect([k("j"), k("down"), k("k"), k("up"), k("g"), k("g", { shift: true }), k("return"), k("tab"), k("escape"), k("a"), k("o"), k("r"), k("?"), k("q")]).toEqual([
    "down", "down", "up", "up", "first", "last", "focus", "tab", "back", "attach", "open", "refresh", "help", "quit",
  ]);
  expect([k("x"), k("toString"), k("__proto__"), k("j", { ctrl: true }), k("c", { ctrl: true }), k("q", { meta: true })]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  expect([k("t"), k("left"), k("right")]).toEqual(["tree", "left", "right"]);
});

test("tree toggle flips only in the maximised view and persists across restoring", () => {
  expect(reduce(v(), "tree", 3)).toEqual(v());
  const max = reduce(v(), "focus", 3);
  expect(max).toEqual(v({ max: true, pane: "tail", tree: true }));
  const hidden = reduce(max, "tree", 3);
  expect(hidden).toEqual(v({ max: true, pane: "tail", tree: false }));
  expect(reduce(hidden, "tree", 3)).toEqual(max);
  expect(reduce(hidden, "focus", 3)).toEqual(v({ tree: false }));
});

test("reduce clamps selection, resets the scroll on a move, and toggles panes, maximise and help", () => {
  expect(reduce(v(), "up", 3).sel).toBe(0);
  expect(reduce(v({ sel: 2 }), "down", 3).sel).toBe(2);
  expect(reduce(v(), "last", 3).sel).toBe(2);
  expect(reduce(v({ sel: 2, back: 4 }), "first", 3)).toEqual(v({ sel: 0 }));
  expect(reduce(v(), "down", 0).sel).toBe(0);
  expect(reduce(v(), "focus", 3)).toEqual(v({ max: true, pane: "tail" }));
  expect(reduce(v({ max: true, pane: "tail" }), "focus", 3)).toEqual(v());
  expect(reduce(v(), "tab", 3)).toEqual(v({ pane: "tail" }));
  expect(reduce(v({ pane: "tail", max: true }), "tab", 3)).toEqual(v());
  expect(reduce(v({ help: true }), "help", 3).help).toBe(false);
  expect(reduce(v({ help: true, max: true }), "back", 3)).toEqual(v({ max: true }));
  expect(reduce(v({ max: true, pane: "tail" }), "back", 3)).toEqual(v());
  expect(reduce(v(), "quit", 3)).toEqual(v());
});

test("tab and the side arrows loop over active, history and transcript, and up and down cross between the lists", () => {
  const go = (from: View, a: "tab" | "prev" | "left" | "right" | "up" | "down", n = 3, past: number | undefined = 4) => reduce(from, a, n, 9, 0, undefined, undefined, past);
  const hist = v({ sel: 1, pane: "history", from: "history", hist: 2 });
  for (const [next, prev] of [["tab", "prev"], ["right", "left"]] as const) {
    expect(go(v({ sel: 1, hist: 2 }), next)).toEqual(hist);
    expect(go(hist, next)).toEqual(v({ sel: 1, hist: 2, pane: "tail" }));
    expect(go(v({ sel: 1, pane: "tail" }), next)).toEqual(v({ sel: 1 }));
    expect(go(v({ sel: 1 }), prev)).toEqual(v({ sel: 1, pane: "tail" }));
    expect(go(v({ sel: 1, hist: 2, pane: "tail" }), prev)).toEqual(hist);
    expect(go(hist, prev)).toEqual(v({ sel: 1, hist: 2 }));
    expect(go(hist, next, 0)).toEqual({ ...hist, pane: "tail" });
    expect(reduce(v(), next, 3)).toEqual(v({ pane: "tail" }));
    expect(reduce(v({ pane: "tail" }), next, 3)).toEqual(v());
  }
  expect(reduce(v({ max: true, pane: "tail" }), "right", 3)).toEqual(v({ max: true, pane: "tail" }));
  expect(reduce(v({ max: true, pane: "tail" }), "left", 3)).toEqual(v());

  const top = v({ sel: 2, hist: 0, pane: "history", from: "history" });
  expect(go(v({ sel: 2, hist: 3 }), "down")).toEqual(top);
  expect(go(top, "up")).toEqual(v({ sel: 2, hist: 0 }));
  expect(go(v({ sel: 2 }), "down", 3, 0)).toEqual(v({ sel: 2 }));
  expect(go(top, "up", 0)).toEqual(top);
});

test("movement scrolls the transcript within its range while it has focus", () => {
  const t = v({ pane: "tail", sel: 1 });
  expect(reduce(t, "up", 3, 5)).toEqual({ ...t, back: 1 });
  expect(reduce({ ...t, back: 5 }, "up", 3, 5).back).toBe(5);
  expect(reduce(t, "down", 3, 5).back).toBe(0);
  expect(reduce(t, "first", 3, 5).back).toBe(5);
  expect(reduce({ ...t, back: 3 }, "last", 3, 5).back).toBe(0);
  expect(reduce(t, "up", 3, 0).back).toBe(0);
});

test("i opens the intake view, j/k move its rule, esc or i leave it", () => {
  expect(action({ name: "i" })).toBe("intake");
  const open = reduce(v({ tree: false }), "intake", 3);
  expect(open).toEqual(v({ tree: false, intake: { sel: 0 } }));
  expect(reduce(open, "down", 3, 0, 2).intake).toEqual({ sel: 1 });
  expect(reduce({ ...open, intake: { sel: 1 } }, "down", 3, 0, 2).intake).toEqual({ sel: 1 });
  expect(reduce(open, "last", 3, 0, 0).intake).toEqual({ sel: 0 });
  expect(reduce(open, "down", 3).sel).toBe(0);
  expect(reduce(open, "back", 3)).toEqual(v({ tree: false }));
  expect(reduce({ ...open, help: true }, "back", 3)).toEqual(open);
  expect(reduce(open, "intake", 3)).toEqual(v({ tree: false }));
  expect(reduce(open, "tree", 3)).toEqual(open);
  expect(reduce(open, "focus", 3, 4, 2)).toEqual(open);
  const e = "acme/web:errs";
  const detail = reduce({ ...open, help: true }, "focus", 3, 4, 2, e);
  expect(detail).toEqual({ ...open, intake: { sel: 0, detail: 0, of: e } });
  expect(reduce(detail, "down", 3, 4, 2, e).intake?.detail).toBe(1);
  expect(reduce({ ...detail, intake: { sel: 0, detail: 4, of: e } }, "down", 3, 4, 2, e).intake?.detail).toBe(4);
  expect(reduce(detail, "up", 3, 4, 2, e).intake?.detail).toBe(0);
  expect(reduce(detail, "last", 3, 4, 2, e).intake?.detail).toBe(4);
  expect(reduce(detail, "back", 3, 4, 2, e)).toEqual(open);
  expect(reduce(detail, "focus", 3, 4, 2, e)).toEqual(open);
});

test("an intake detail closes once its rule's error clears or another rule is selected, so j/k select again", () => {
  const detail: View = v({ intake: { sel: 0, detail: 2, of: "acme/web:errs" } });
  expect(settled(detail, undefined)).toEqual(v({ intake: { sel: 0 } }));
  expect(settled(detail, "acme/web:deps")).toEqual(v({ intake: { sel: 0 } }));
  expect(settled(detail, "acme/web:errs")).toBe(detail);
  expect(reduce(detail, "down", 3, 4, 2).intake).toEqual({ sel: 1 });
  expect(reduce(v({ intake: { sel: 7 } }), "up", 3, 0, 3).intake).toEqual({ sel: 1 });
});

test("reselect follows the ticket across refreshes, else clamps", () => {
  const rs = [row({ id: "A" }), row({ id: "B" }), row({ id: "C" })];
  expect(reselect("acme/web/C", rs, 0)).toBe(2);
  expect(reselect("acme/web/Z", rs, 7)).toBe(2);
  expect(reselect(undefined, [], 3)).toBe(0);
});

test("refresh keeps the selected ticket's scroll and tree flag, and resets scroll when it changes", () => {
  const rs = [row({ id: "A" }), row({ id: "B" }), row({ id: "C" })];
  const gone = refreshed(v({ sel: 1, back: 3, tree: false }), rs, [rs[0]!, rs[2]!]);
  expect(gone.rs.map((r) => r.id)).toEqual(["A", "C"]);
  expect(gone.view).toEqual(v({ sel: 1, back: 0, tree: false }));
  expect(refreshed(v({ sel: 1, back: 3, tree: false }), rs, [row({ id: "0" }), ...rs]).view).toEqual(v({ sel: 2, back: 3, tree: false }));
});

test("attach targets the window id, switches inside tmux and suspends outside", () => {
  expect(attachCmd("tender", "@3", false)).toEqual({ argv: ["tmux", "select-window", "-t", "@3", ";", "attach-session", "-t", "=tender"], suspend: true });
  expect(attachCmd("tender", "@3", true)).toEqual({ argv: ["tmux", "select-window", "-t", "@3", ";", "switch-client", "-t", "=tender"], suspend: false });
  for (const w of [null, "", "acme/web/PER-1", "@3; kill-server", "@3\n", "=tender:@3"]) expect(attachCmd("tender", w, false)).toBeUndefined();
});

test("only GitHub PR links are opened", () => {
  expect(openable("https://github.com/acme/web/pull/4")).toBe(true);
  for (const u of [null, "", "http://github.com/acme/web/pull/4", "https://github.com.evil/acme/web/pull/4", "https://github.com/acme/web/pull/4?x", "--help", "file:///etc/passwd", "https://github.com/acme/web/pull/4\n"]) expect(openable(u)).toBe(false);
});

test("exclusive skips overlapping runs and recovers after errors", async () => {
  let n = 0;
  let release = () => {};
  const run = exclusive(() => (n++, new Promise<void>((r) => (release = r))));
  const first = run();
  expect(await run()).toBe(false);
  release();
  expect(await first).toBe(true);
  const failing = exclusive(async () => {
    throw new Error("x");
  });
  await expect(failing()).rejects.toThrow("x");
  await expect(failing()).rejects.toThrow("x");
  expect(n).toBe(1);
});

test("watch picks the dashboard only on a TTY without --plain, and falls back when it fails", async () => {
  const calls: string[] = [];
  const o = (plain: boolean, tty: boolean, fail = false) => ({
    plain,
    tty,
    dash: async () => {
      calls.push("dash");
      if (fail) throw new Error("no native lib\x1b[2J");
    },
    fallback: async () => void calls.push("plain"),
    warn: (m: string) => void calls.push(m),
  });
  await watch(o(false, true));
  await watch(o(true, true));
  await watch(o(false, false));
  await watch(o(false, true, true));
  expect(calls).toEqual(["dash", "plain", "plain", "dash", "tender: dashboard unavailable (no native lib), using plain output", "plain"]);
});

test.skipIf(IN_NONO || !Bun.which("tmux"))("dashboard starts, moves and quits cleanly in a tmux pty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tenderd-"));
  const repo = join(import.meta.dir, "..");
  const tmux = (...a: string[]) => Bun.spawnSync(["tmux", "-L", `tendertest-${process.pid}`, ...a], { env: { ...process.env, TMUX: "" } });
  const out = () => {
    try {
      return readFileSync(join(dir, "out"), "utf8");
    } catch {
      return "";
    }
  };
  try {
    for (const id of ["PER-1", "PER-2"]) {
      const run = join(dir, "ws/acme/web", id, ".tender/run");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(dir, "ws/acme/web", `${id}.agent`), "claude");
      writeFileSync(join(run, "phases.json"), JSON.stringify([{ key: "verify", title: "Verify behavior", status: "in-progress" }, { key: "review", title: "Review result", status: "todo" }]));
    }
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "tender.json"), JSON.stringify({ host: "box", workspaceRoot: join(dir, "ws"), defaults: { sandbox: "nono" }, repos: ["acme/web"], hub: { sources: [{ name: "gh", tracker: "github" }] }, runner: { tmuxSession: "tendertest-none" } }));
    const cmd = `NO_COLOR= HOME=${dir} PATH=${dir}/bin:$PATH ${process.execPath} ${join(repo, "tender.ts")} watch --config ${dir}/tender.json; echo EXIT=$? > ${dir}/out; stty -a >> ${dir}/out; sleep 30`;
    expect(tmux("new-session", "-d", "-x", "80", "-y", "24", cmd).exitCode).toBe(0);
    const pane = () => tmux("capture-pane", "-p").stdout.toString();
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(50);
      return ok();
    };
    const ready = /\d\d:\d\d:\d\d( · every|\s*$)/m;
    expect(await until(() => ready.test(pane()))).toBe(true);
    expect(pane().split("\n")[0]).toContain("⇄ 0");
    expect(pane()).toMatch(/▌. PER-1\s+process gone\s+acme\/web/);
    tmux("send-keys", "j");
    expect(await until(() => /▌. PER-2\s+process gone\s+acme\/web/.test(pane()))).toBe(true);
    expect(pane()).toMatch(/│ . PER-1\s+process gone\s+acme\/web/);
    tmux("send-keys", "t");
    await Bun.sleep(150);
    expect(pane()).toMatch(/▌. PER-2\s+process gone\s+acme\/web/);
    expect(pane().split("\n").at(-1)).not.toContain("t tree");
    tmux("send-keys", "Enter");
    expect(await until(() => pane().includes("t tree") && pane().includes("Verify behavior") && pane().includes("◐ Active"))).toBe(true);
    expect(pane()).toContain("PER-2");
    expect(pane()).toContain("Review result");
    expect(pane()).not.toContain("PHASES");
    tmux("send-keys", "t");
    expect(await until(() => pane().includes("PHASES") && !pane().includes("◐ Active"))).toBe(true);
    expect(pane()).toContain("Verify behavior");
    tmux("send-keys", "t");
    expect(await until(() => pane().includes("◐ Active") && !pane().includes("PHASES"))).toBe(true);
    tmux("send-keys", "Escape");
    expect(await until(() => /▌. PER-2\s+process gone\s+acme\/web/.test(pane()))).toBe(true);
    const restored = async (status: string) => {
      expect(await until(() => out().includes("icanon"))).toBe(true);
      expect(out()).toStartWith(status);
      expect(out()).toMatch(/[\s;]icanon[\s;]/);
      expect(out()).toMatch(/[\s;]echo[\s;]/);
      expect(tmux("display", "-p", "#{alternate_on}").stdout.toString().trim()).toBe("0");
    };
    tmux("send-keys", "q");
    await restored("EXIT=0");
    rmSync(join(dir, "out"));
    tmux("respawn-pane", "-k", cmd);
    expect(await until(() => ready.test(pane()))).toBe(true);
    const pid = Bun.spawnSync(["pgrep", "-f", `^${process.execPath} ${join(repo, "tender.ts")} watch --config ${dir}/`]).stdout.toString().trim();
    expect(pid).toMatch(/^\d+$/);
    process.kill(Number(pid), "SIGTERM");
    await restored("EXIT=143");

    // Attached: a stub tmux reports PER-1's window and its "attach" just sleeps; SIGTERM must not wait for it.
    writeFileSync(join(dir, "bin/tmux"), `#!/bin/sh\n[ "$1" = list-windows ] && { echo "@1 1700000000 acme/web/PER-1"; exit 0; }\nexec sleep 31.7\n`, { mode: 0o755 });
    rmSync(join(dir, "out"));
    tmux("respawn-pane", "-k", `env -u TMUX ${cmd}`);
    expect(await until(() => /PER-1 +acme\/web +claude +\? unknown/.test(pane()))).toBe(true);
    const sleeping = () => Bun.spawnSync(["pgrep", "-f", "^sleep 31.7$"]).stdout.toString().trim();
    tmux("send-keys", "a");
    expect(await until(() => sleeping() !== "")).toBe(true);
    const attached = Bun.spawnSync(["pgrep", "-f", `^${process.execPath} ${join(repo, "tender.ts")} watch --config ${dir}/`]).stdout.toString().trim();
    const t0 = Date.now();
    process.kill(Number(attached), "SIGTERM");
    await restored("EXIT=143");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(sleeping()).toBe("");
  } finally {
    const sock = tmux("display", "-p", "#{socket_path}").stdout.toString().trim();
    tmux("kill-server");
    if (sock) rmSync(sock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("installed walks up to a hoisted node_modules without resolving the package", () => {
  const dir = mkdtempSync(join(tmpdir(), "tenderd-"));
  try {
    mkdirSync(join(dir, "a/node_modules/@opentui/core"), { recursive: true });
    mkdirSync(join(dir, "a/b/c"), { recursive: true });
    mkdirSync(join(dir, "x/node_modules/@opentui/core/package.json"), { recursive: true });
    writeFileSync(join(dir, "a/node_modules/@opentui/core/package.json"), "{}");
    expect(installed(join(dir, "a/b/c"))).toBe(true);
    expect(installed(join(dir, "x"))).toBe(false);
    expect(installed()).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the frame clock runs only for a live ticket with phases in a focused maximised view with the tree shown, and never with TENDER_MOTION=off", () => {
  const max = v({ max: true, tree: true });
  expect(animates(max, row(), true, {})).toBe(true);
  expect(animates(max, row({ state: "waiting" }), true, {})).toBe(true);
  expect(animates(max, row({ state: "question" }), true, {})).toBe(true);
  expect(animates(max, row({ state: "idle" }), true, {})).toBe(false);
  expect(animates(max, row({ state: "unknown" }), true, {})).toBe(false);
  expect(animates(max, row({ phases: null }), true, {})).toBe(false);
  expect(animates(max, row({ phases: { done: 0, total: 0, items: [] } }), true, {})).toBe(false);
  expect(animates(max, undefined, true, {})).toBe(false);
  expect(animates(max, row(), true, { TENDER_MOTION: "off" })).toBe(false);
  expect(animates(max, row(), false, {})).toBe(false);
  expect(animates({ ...max, help: true }, row(), true, {})).toBe(false);
  expect(animates({ ...max, tree: false }, row(), true, {})).toBe(false);
  expect(animates({ ...max, team: { sel: 0 } }, row(), true, {})).toBe(false);
  expect(animates({ ...max, intake: { sel: 0 } }, row(), true, {})).toBe(false);
  expect(animates(v(), row(), true, {})).toBe(false);
});

test("copy calls copyToClipboardOSC52 and flashes the count or unsupported message, skipping empty strings", () => {
  const seen: string[] = [];
  const said: string[] = [];
  const fake = (ok: boolean) => ({
    copyToClipboardOSC52: (t: string) => {
      seen.push(t);
      return ok;
    },
  });
  expect(copy(fake(true), "hello", (m) => said.push(m))).toBe(true);
  expect(copy(fake(true), "x", (m) => said.push(m))).toBe(true);
  expect(copy(fake(false), "hello", (m) => said.push(m))).toBe(false);
  expect(
    copy(
      {
        copyToClipboardOSC52: () => {
          throw new Error("InvalidPhase");
        },
      },
      "hello",
      (m) => said.push(m),
    ),
  ).toBe(false);
  expect(copy(fake(true), "", (m) => said.push(m))).toBe(false);
  expect(seen).toEqual(["hello", "x", "hello"]);
  expect(said).toEqual(["copied 5 chars", "copied 1 char", "copy not supported by this terminal", "copy failed"]);
});

test("copyTicket copies ID, PR URL, branch and worktree via copy and flashes when missing or unsupported", () => {
  const seen: string[] = [];
  const said: string[] = [];
  let allow = true;
  const fake = { copyToClipboardOSC52: (t: string) => (seen.push(t), allow) };
  const say = (m: string) => void said.push(m);
  const r = row({ id: "PER-1", pr: "https://github.com/acme/web/pull/4" });
  const wt = "/home/u/ws/acme/web/PER-1";

  expect(copyTicket(fake, "copyId", r, wt, say)).toBe(true);
  expect(copyTicket(fake, "copyPr", r, wt, say)).toBe(true);
  expect(copyTicket(fake, "copyBranch", r, wt, say)).toBe(true);
  expect(copyTicket(fake, "copyWorktree", r, wt, say)).toBe(true);
  expect(copyTicket(fake, "copyPr", row({ id: "PER-2", pr: null }), wt, say)).toBe(false);
  expect(copyTicket(fake, "copyWorktree", r, "", say)).toBe(false);
  expect(copyTicket(fake, "copyId", undefined, "", say)).toBe(false);
  allow = false;
  expect(copyTicket(fake, "copyId", r, wt, say)).toBe(false);

  expect(seen).toEqual(["PER-1", "https://github.com/acme/web/pull/4", "agent/PER-1", wt, "PER-1"]);
  expect(said).toEqual([
    "copied 5 chars",
    "copied 34 chars",
    "copied 11 chars",
    `copied ${wt.length} chars`,
    "no PR for this ticket",
    "no worktree for this ticket",
    "no ticket selected",
    "copy not supported by this terminal",
  ]);
});

test("cleanSelection strips box side borders and padding while preserving wrapped indentation", () => {
  expect(cleanSelection("First transcript line   ")).toBe("First transcript line");
  expect(cleanSelection("│ 11:58:01 say    hello world   │")).toBe("11:58:01 say    hello world");
  expect(cleanSelection("table │ a │ b │", { left0: false, rightLast: false })).toBe("table │ a │ b │");
  expect(cleanSelection("│ table │ a │ b │", { left0: true, rightLast: false })).toBe("table │ a │ b │");
  expect(cleanSelection("table │ a │ b │   │", { left0: false, rightLast: true })).toBe("table │ a │ b │");
  expect(
    cleanSelection(
      [
        "First line with URL https://example.com   │",
        "│ 11:58:02 Bash   git status              │",
        "│                 wrapped continuation    │",
        "│                                         │",
        "│ 11:58:03 say    after blank             │",
        "│                                         │",
      ].join("\n"),
    ),
  ).toBe(["First line with URL https://example.com", "11:58:02 Bash   git status", "                wrapped continuation", "", "11:58:03 say    after blank"].join("\n"));
  expect(cleanSelection("│   │\n│   │")).toBe("");
  const page = ["say    first   │   ", "    │ 11:58:02 Bash   ls   │   ", "    │                 more │   ", "    │ 11:58:03 say    a │ b"].join("\n");
  expect(cleanSelection(page, { left0: false, rightLast: false }, 4, 3)).toBe("say    first\n11:58:02 Bash   ls\n                more\n11:58:03 say    a │ b");
  expect(cleanSelection("  │ from inside the margin │", undefined, 4)).toBe("from inside the margin");
  expect(cleanSelection("    ├─ ✓ Phase\n       indented", undefined, 4)).toBe("├─ ✓ Phase\n   indented");
  expect(cleanSelection("        wrapped\n      a │ b │  \n    next", { left0: true, rightLast: true, skip: 0, pad: 4 }, 4, 4)).toBe("        wrapped\n  a │ b │\nnext");
});

test("copySelection copies finished non-empty selections only in the maximised view", () => {
  const seen: string[] = [];
  const said: string[] = [];
  const fake = { copyToClipboardOSC52: (t: string) => (seen.push(t), true) };
  const sel = (text: string, isDragging = false) => ({ isDragging, getSelectedText: () => text });
  const max = v({ max: true, pane: "tail" });

  expect(copySelection(fake, max, sel("│ hello │"), (m) => said.push(m))).toBe(true);
  expect(copySelection(fake, max, sel("hello", true), (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, max, sel("│   │"), (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, max, null, (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, v(), sel("hello"), (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, { ...max, help: true }, sel("hello"), (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, { ...max, team: { sel: 0 } }, sel("hello"), (m) => said.push(m))).toBe(false);
  expect(copySelection(fake, { ...max, intake: { sel: 0 } }, sel("hello"), (m) => said.push(m))).toBe(false);
  expect(seen).toEqual(["hello"]);
  expect(said).toEqual(["copied 5 chars"]);
});

test("mouse drag over rendered transcript rows copies in maximised view, freezes mid-drag redraws, and ignores list layout", async () => {
  const P = palette();
  const baseEvents = [
    "11:58:01 say    First transcript line https://example.com/a",
    "11:58:02 Bash   git status --short",
    "11:58:03 say    table │ a │ b │",
  ];
  const makeModel = (max: boolean, events = baseEvents): Model => ({
    rs: [row({ id: "PER-1" }), row({ id: "PER-2", state: "idle" })],
    sel: 0,
    pane: max ? "tail" : "list",
    max,
    tree: true,
    help: false,
    back: 0,
    host: "box",
    at: "12:00:00",
    every: 2,
    msg: "",
    events,
    empty: "no transcript yet",
    ctx: { now: Date.UTC(2026, 0, 1, 12, 0), home: "/home/u", wt: "/home/u/ws/acme/web/PER-1" },
  });
  const styled = (l: Line) =>
    new StyledText(
      l.map((x) => ({
        __isChunk: true as const,
        text: x.t,
        fg: x.fg ? RGBA.fromHex(x.fg) : undefined,
        bg: x.bg ? RGBA.fromHex(x.bg) : undefined,
        attributes: (x.b ? A.BOLD : 0) | (x.d ? A.DIM : 0) | (x.u ? A.UNDERLINE : 0) | (x.r ? A.INVERSE : 0),
      })),
    );

  const run = async (width: number, height: number, max: boolean, events = baseEvents, drags?: (rows: string[]) => [number, number, number, number][]) => {
    const { renderer, mockMouse, renderOnce, captureCharFrame, dispose } = await createTestRenderer({ width, height });
    try {
      renderer.root.flexDirection = "column";
      const pool: TextRenderable[] = [];
      const shown = new WeakMap<object, string>();
      const addLine = (i: number) => {
        const t = new TextRenderable(renderer, { id: `line-${i}`, content: "", height: 1, flexShrink: 0, wrapMode: "none", fg: RGBA.defaultForeground() });
        renderer.root.add(t);
        return t;
      };
      const drawModel = (evs = events) => syncLines(renderer, pool, shown, screen(makeModel(max, evs), width, height, P).lines, addLine, styled);
      expect(drawModel()).toBe(true);
      await renderOnce();
      const rows = captureCharFrame().split("\n");
      const r1 = rows.findIndex((r) => r.includes("11:58:01"));
      const r2 = rows.findIndex((r) => r.includes("11:58:02"));
      const r3 = rows.findIndex((r) => r.includes("11:58:03"));
      const copied: string[] = [];
      const said: string[] = [];
      let allow = true;
      const clip = { copyToClipboardOSC52: (t: string) => (copied.push(t), allow), width: renderer.width };
      const view = v({ max, pane: max ? "tail" : "list" });
      renderer.on("selection", (sel: Selection) => void copySelection(clip, view, sel, (m) => said.push(m), screen(makeModel(max, events), width, height, P).tailRect.h >= FRAME_MIN));

      if (drags) {
        for (const d of drags(rows)) {
          renderer.clearSelection();
          await mockMouse.drag(...d);
          await renderOnce();
        }
        return { copied, said };
      }

      const x0 = rows[r1]!.indexOf("First");
      await mockMouse.drag(x0, r1, x0 + "First transcript line".length - 1, r1);
      await renderOnce();

      renderer.clearSelection();
      const x1 = rows[r1]!.indexOf("11:58:01");
      const x2 = rows[r2]!.indexOf("--short") + "--short".length - 1;
      await mockMouse.drag(x1, r1, x2, r2);
      await renderOnce();

      renderer.clearSelection();
      const xt = rows[r3]!.indexOf("table");
      await mockMouse.drag(xt, r3, xt + "table │ a │ b │".length - 1, r3);
      await renderOnce();

      renderer.clearSelection();
      await mockMouse.pressDown(x1, r1);
      await mockMouse.moveTo(x2, r2);
      const later = [...baseEvents, ...Array.from({ length: 12 }, (_, i) => `11:59:${String(i).padStart(2, "0")} say    NEW EVENT ${i}`)];
      expect(drawModel(later)).toBe(false);
      await mockMouse.release(x2, r2);
      await renderOnce();
      expect(drawModel(later)).toBe(true);
      await renderOnce();
      expect(captureCharFrame()).toContain("NEW EVENT 11");

      renderer.clearSelection();
      allow = false;
      const updated = captureCharFrame().split("\n");
      const rNew = updated.findIndex((r) => r.includes("NEW EVENT 11"));
      const xn = updated[rNew]!.indexOf("NEW");
      await mockMouse.drag(xn, rNew, xn + 2, rNew);
      await renderOnce();

      renderer.clearSelection();
      await mockMouse.click(xn, rNew);
      await renderOnce();

      return { copied, said };
    } finally {
      await dispose();
    }
  };

  for (const [w, h] of [[80, 24], [140, 36], [220, 55]] as const) {
    const maxRes = await run(w, h, true);
    expect(maxRes.copied).toEqual([
      "First transcript line",
      "11:58:01 say    First transcript line https://example.com/a\n11:58:02 Bash   git status --short",
      "table │ a │ b │",
      "11:58:01 say    First transcript line https://example.com/a\n11:58:02 Bash   git status --short",
      "NEW",
    ]);
    expect(maxRes.said).toEqual(["copied 21 chars", "copied 94 chars", "copied 15 chars", "copied 94 chars", "copy not supported by this terminal"]);
  }

  // A 6-row terminal draws the transcript without its frame, so nothing there is a border.
  for (const w of [80, 140, 300]) {
    const at = (rows: string[], what: string) => rows.findIndex((r) => r.includes(what));
    const table = await run(w, 6, true, ["11:58:02 say    table │ a │ b │", "11:58:03 say    after"], (rows) => [[0, at(rows, "table"), w - 1, at(rows, "after")]]);
    expect(table.copied[0]!.split("\n").map((l) => l.trim())).toEqual(["11:58:02 say    table │ a │ b │", "11:58:03 say    after"]);
    const left = Math.floor((w - Math.min(w, 132)) / 2);
    const full = `11:58:02 say    ${"x".repeat(Math.min(w, 132) - 17)}│`;
    const edge = await run(w, 6, true, [full, "11:58:03 say    after"], (rows) => [
      [left, at(rows, "xxx"), left + Math.min(w, 132) - 1, at(rows, "xxx")],
      [0, at(rows, "xxx"), w - 1, at(rows, "after")],
    ]);
    expect(edge.copied).toEqual([full, `${full}\n11:58:03 say    after`]);
    const wrapped = await run(w, 6, true, [`11:58:03 say    ${"word ".repeat(40)}LAST`], (rows) => [[left, at(rows, "LAST"), w - 1, at(rows, "LAST")]]);
    expect(wrapped.copied[0]).toMatch(/^ {16,}word .*LAST$/);
  }

  const wideRes = await run(120, 40, false);
  expect(wideRes.copied).toEqual([]);
  expect(wideRes.said).toEqual([]);
});

test("wheelScroll hit-tests tree rows vs transcript rows and works through OpenTUI mockMouse.scroll", async () => {
  const P = palette({});
  const many = row({
    phases: {
      done: 12,
      total: 20,
      items: Array.from({ length: 20 }, (_, i) => ({
        key: `p${i + 1}`,
        title: `Phase ${i + 1}: step`,
        status: i < 12 ? "done" : i === 12 ? "in-progress" : "todo",
        startedAt: null,
        endedAt: null,
      })),
    },
  });
  const evs = Array.from({ length: 60 }, (_, i) => `11:58:${String(i % 60).padStart(2, "0")} say    Event ${i}`);
  const makeModel = (view: View): Model => ({
    ...view,
    rs: [many, ...Array.from({ length: 5 }, (_, i) => boardTask({ id: `gh-${i}` }))],
    history: { items: Array.from({ length: 60 }, (_, i) => boardTask({ id: `gh-${100 + i}`, state: "done", finished_at: 0 })), total: 60 },
    host: "devbox",
    at: "12:00:00",
    every: 2,
    msg: "",
    events: evs,
    empty: "no transcript yet",
    ctx: { now: 0, wt: "/ws/acme/web/PER-1", home: "/home/u" },
  });

  const width = 160;
  const height = 45;
  const { renderer, mockMouse, renderOnce, captureCharFrame, dispose } = await createTestRenderer({ width, height });
  try {
    renderer.root.flexDirection = "column";
    const pool: TextRenderable[] = [];
    const shown = new WeakMap<object, string>();
    const addLine = (i: number) => {
      const t = new TextRenderable(renderer, { id: `line-${i}`, content: "", height: 1, flexShrink: 0, wrapMode: "none", fg: RGBA.defaultForeground() });
      renderer.root.add(t);
      return t;
    };
    const styled = (l: Line) =>
      new StyledText(
        l.map((x) => ({
          __isChunk: true as const,
          text: x.t,
          fg: x.fg ? RGBA.fromHex(x.fg) : undefined,
          bg: x.bg ? RGBA.fromHex(x.bg) : undefined,
          attributes: (x.b ? A.BOLD : 0) | (x.d ? A.DIM : 0) | (x.u ? A.UNDERLINE : 0) | (x.r ? A.INVERSE : 0),
        })),
      );

    let view = v({ max: true, pane: "tail", tree: true });
    let active = true;
    let out = screen(makeModel(view), width, height, P);
    const areaOf = () => ({
      treeY: out.treeY,
      treeH: out.treeH,
      treeOffset: out.treeOffset,
      maxTreeScroll: out.maxTreeScroll,
      tailRect: out.tailRect,
      maxBack: out.maxBack,
      lists: out.lists,
    });
    const paint = () => {
      out = screen(makeModel(view), width, height, P);
      syncLines(renderer, pool, shown, out.lines, addLine, styled);
    };
    bindWheel(renderer.root, () => ({ view, area: areaOf(), active }), (next) => ((view = next), paint()));

    paint();
    await renderOnce();
    expect(out.treeH).toBe(18);
    expect(out.treeOffset).toBe(25);
    expect(out.maxTreeScroll).toBe(29);
    expect(captureCharFrame()).toContain("pgup/dn scroll tree");

    await mockMouse.scroll(40, 5, "up");
    await renderOnce();
    expect(view.treeScroll).toBe(22);
    expect(view.back).toBe(0);

    await mockMouse.scroll(40, 5, "down");
    await renderOnce();
    expect(view.treeScroll).toBe(25);

    await mockMouse.scroll(40, out.tailRect.y + 2, "up");
    await renderOnce();
    expect(view.treeScroll).toBe(25);
    expect(view.back).toBe(3);

    view = { ...view, back: 2, unseen: 5 };
    await mockMouse.scroll(40, out.tailRect.y + 2, "down");
    await renderOnce();
    expect(view.back).toBe(0);
    expect(view.unseen).toBeUndefined();

    await mockMouse.scroll(40, out.treeY - 1, "up");
    await mockMouse.scroll(40, out.treeY + out.treeH, "up");
    await renderOnce();
    expect(view.treeScroll).toBe(25);
    expect(view.back).toBe(0);

    view = { ...view, help: true };
    paint();
    await renderOnce();
    await mockMouse.scroll(40, 5, "up");
    await mockMouse.scroll(40, out.tailRect.y + 2, "up");
    await renderOnce();
    expect(view.treeScroll).toBe(25);
    expect(view.back).toBe(0);

    view = v({ max: false, pane: "list", tree: true });
    paint();
    await renderOnce();
    expect(out.tailRect.x).toBeGreaterThan(0);
    await mockMouse.scroll(out.tailRect.x + 5, out.tailRect.y + 2, "up");
    await renderOnce();
    expect(view.back).toBe(0);

    const [top, bottom] = out.lists;
    await mockMouse.scroll(5, bottom!.y + 2, "down");
    await mockMouse.scroll(5, bottom!.y + 2, "down");
    expect(view).toMatchObject({ sel: 0, hist: 2, pane: "history", from: "history" });
    await renderOnce();
    expect(captureCharFrame()).toContain("▌✓ gh-102");
    await mockMouse.scroll(5, top!.y + 2, "down");
    expect(view).toMatchObject({ sel: 1, hist: 2, pane: "list" });
    expect(view.from).toBeUndefined();
    await mockMouse.scroll(5, bottom!.y + 2, "up");
    expect(view).toMatchObject({ sel: 1, hist: 1, pane: "history" });
    view = { ...view, filter: { text: "", editing: true } };
    await mockMouse.scroll(5, top!.y + 2, "down");
    expect(view).toMatchObject({ sel: 1, hist: 1, pane: "history" });

    view = v({ max: false, pane: "list" });
    for (const unsplit of [screen({ ...makeModel(view), history: undefined }, width, height, P), screen(makeModel(view), 100, height, P)]) {
      out = unsplit;
      await mockMouse.scroll(5, 3, "down");
      expect(view.sel).toBe(0);
    }

    view = v({ max: true, pane: "tail", tree: true });
    active = false;
    paint();
    await renderOnce();
    await mockMouse.scroll(40, 5, "up");
    await renderOnce();
    expect(view.treeScroll).toBeUndefined();
  } finally {
    await dispose();
  }
});
