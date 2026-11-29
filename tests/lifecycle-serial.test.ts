import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { handoff } from "../src/session/handoff";
import { resume } from "../src/session/launcher";
import { handOff, handedOver, resumeHold } from "../src/hub/tasks";
import { config, fakeIo, fakeTracker, noPr, root, useTempRoot, windowsOut, worktree } from "./helpers";
import { gateSetup, nodeSetup, T0, t1 } from "./lifecycle";

useTempRoot();

const stores = () => ({ claude: join(root, "me/.claude"), codex: join(root, "me/.codex") });
const tmux = (wins: string[]) => fakeIo((a) => (a[1] === "list-windows" ? windowsOut(wins) : noPr(a)));
const locked = () => Bun.spawnSync(["flock", "-n", join(config().workspaceRoot, ".pass.lock"), "true"]).exitCode !== 0;
const clone = () => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
  writeFileSync(join(root, "acme/web/gh-1.prompt.md"), "Original task\n");
};
const target = { key: "acme/web", id: "gh-1" };
const opened = (cmds: string[]) => cmds.some((c) => c.includes("new-window"));

test("open records the hand-off on the hub inside the pass lock and reports the hub's answer", async () => {
  clone();
  let held = false;
  const h = await handoff(config(), tmux(["acme/web/gh-1"]).io, "gh-1", undefined, stores(), undefined, async () => ((held = locked()), false));
  expect([held, h.parked]).toEqual([true, false]);
});

test("resume asks the hub inside the pass lock first and opens no window when it refuses", async () => {
  clone();
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "claude\n");
  const { io, cmds } = tmux([]);
  let held = false;
  await expect(resume(config(), io, target, "/tender", async () => ((held = locked()), opened(cmds) || false))).rejects.toThrow("not resumed");
  expect([held, opened(cmds), existsSync(join(root, "acme/web/gh-1.handoff"))]).toEqual([true, false, true]);
});

test("a recovery resume with no marker here runs under the pass lock and opens nothing", async () => {
  clone();
  const { io, cmds } = tmux([]);
  let held = false;
  expect(await resume(config(), io, target, "/tender", async () => (held = locked()))).toBe(false);
  expect([held, opened(cmds)]).toEqual([true, false]);
});

test("the hub assigns each hand-off a stamp above any it has resumed, and a resend of a resumed stamp is not a hold", () => {
  const g = gateSetup();
  expect(handOff(g.db, T0, 1, g.hold)).toEqual({ handed_off: true, stamp: 1 });
  expect(resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 })).toEqual({ handed_off: false });
  expect(handOff(g.db, T0, 1, { ...g.hold, stamp: 1 })).toEqual({ handed_off: false, stamp: 1 });
  expect(handOff(g.db, T0, 1, g.hold)).toEqual({ handed_off: true, stamp: 2 });
  expect(handedOver(g.db, 1)).toBe(true);
});

async function marked() {
  const h = nodeSetup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const marker = join(repoDir(a.cfg, "acme/web"), "gh-1.handoff");
  writeFileSync(marker, "claude\n");
  return { h, a, marker };
}
const answering = (a: Awaited<ReturnType<typeof marked>>["a"], body: object) => {
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.startsWith("/v1/tasks/") ? Response.json(body) : real(r))) as typeof fetch;
};

test("the node stores the hub's stamp in the marker and resumes with it", async () => {
  const { h, a, marker } = await marked();
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("claude\n1\n");
  expect(await a.w.resume("acme/web", "gh-1")).toBe(true);
  expect(handedOver(h.db, 1)).toBe(false);
});

test("the node takes only an explicit answer from the hub as a hand-off or a resume", async () => {
  for (const body of [{}, { outbox_id: 3 }, { handed_off: true }]) {
    const { a } = await marked();
    answering(a, body);
    expect(await a.w.handoff("acme/web", "gh-1")).toBe(false);
  }
  for (const body of [{ holds: true }, { outbox_id: 3 }]) {
    const { a, marker } = await marked();
    if ("outbox_id" in body) writeFileSync(marker, "claude\n1\n");
    else rmSync(marker);
    answering(a, body);
    expect(await a.w.resume("acme/web", "gh-1")).toBe(false);
  }
});
