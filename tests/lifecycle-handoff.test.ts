import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { cancel, LAUNCH_MARGIN, LEASE } from "../src/hub/tasks";
import { handoff, labelHandoff } from "../src/session/handoff";
import { resume } from "../src/session/launcher";
import { config, fakeIo, fakeTracker, noPr, root, src, useTempRoot, windowsOut, worktree } from "./helpers";
import { gateSetup, nodeSetup, PR, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();

const label = (g: ReturnType<typeof gateSetup>) => g.route("github", "acme/web#1")!.ticket.labels!.push("needs-human");

// TakenOverNeverMergedByGate: `tender open` on a node labels the ticket, and the gate holds a labeled PR.
test("a hand-off before the gate approves is not merged", async () => {
  const g = gateSetup(["needs-human"]);
  await g.round();
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);
});

test("a hand-off while the task is verifying sends it back to in_review with no second merge", async () => {
  const g = gateSetup();
  g.gh.onMerge = () => ({ code: 1, err: "GraphQL: merge refused" });
  await g.round();
  expect(g.state()).toBe("verifying");
  g.gh.onMerge = undefined;
  label(g);
  await g.round();
  expect([g.state(), g.merges().length]).toEqual(["in_review", 1]);
});

test("a cancel or park during gh pr merge enqueues nothing on a merge-queue branch", async () => {
  for (const stop of ["cancel", "handoff"] as const) {
    const g = gateSetup();
    g.gh.onMerge = (a) => {
      if (!a.includes("--delete-branch")) return;
      if (stop === "cancel") cancel(g.db, T0, 1, 1);
      else label(g);
      return { code: 1, err: QUEUE_ERR };
    };
    await g.round();
    expect(g.merges()).toEqual([`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]);
    expect(g.logs).toContain("merge gh-1: parked or closed during gh pr merge, so not enqueued");
  }
});


const stores = () => ({ claude: join(root, "me/.claude"), codex: join(root, "me/.codex") });

test("open on a node adds the needs-human label before the hand-off; a failed label write leaves no marker and the session running", async () => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
  const marker = join(root, "acme/web/gh-1.handoff");
  for (const fails of [true, false]) {
    const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[1] === "issue" && fails ? { code: 1, err: "HTTP 502" } : noPr(a)));
    const opening = handoff(config(), io, "gh-1", undefined, stores(), undefined, labelHandoff(config(), io, async () => ({ system: "github", external_id: "acme/web#1", label: "needs-human" })));
    if (fails) {
      await expect(opening).rejects.toThrow("could not add the hub gate's label to acme/web/gh-1");
      expect([existsSync(marker), cmds.some((c) => c.startsWith("systemctl") || c.startsWith("tmux kill"))]).toEqual([false, false]);
    } else {
      await opening;
      expect(cmds[0]).toBe("gh issue edit 1 --repo acme/web --add-label needs-human");
      expect(existsSync(marker)).toBe(true);
    }
  }
});

async function handedOff(name = "a") {
  const h = nodeSetup();
  const a = h.node(name);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  writeFileSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"), "claude\n");
  a.live.wins = [];
  const resuming = () => resume(a.cfg, a.io, { key: "acme/web", id: "gh-1" }, "/tender", (open) => a.w.resumed("acme/web", "gh-1", open));
  return { h, a, resuming, marked: () => existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff")) };
}

test("resume on a node opens the window past the start's claim check, and none once the hub canceled the attempt", async () => {
  const ok = await handedOff();
  await ok.resuming();
  expect([ok.a.starts(), ok.marked()]).toEqual([2, false]);

  const gone = await handedOff();
  cancel(gone.h.db, gone.h.now(), 1, 1);
  await expect(gone.resuming()).rejects.toThrow("hub claim no longer holds");
  expect([gone.a.starts(), gone.marked(), gone.a.rows()[0]!.state]).toEqual([1, true, "lost"]);
});

test("open writes the label the hub's gate reads to the ticket the hub routes, whatever the node's own source says", async () => {
  const h = nodeSetup((sys, id) => (sys === "github" && id === "acme/web#1" ? { tracker: fakeTracker({}).tr, ticket: t1(), label: "hold-a" } : undefined));
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.cmds.length = 0;
  await handoff(a.cfg, a.io, "gh-1", undefined, stores(), undefined, labelHandoff(a.cfg, a.io, a.w.parkTarget));
  expect(a.cmds[0]).toBe("gh issue edit 1 --repo acme/web --add-label hold-a");

  const none = nodeSetup();
  const b = none.node("b");
  await b.run(fakeTracker({ ready: [t1()] }).tr);
  await expect(handoff(b.cfg, b.io, "gh-1", undefined, stores(), undefined, labelHandoff(b.cfg, b.io, b.w.parkTarget))).rejects.toThrow("not handed off");
  expect(existsSync(join(repoDir(b.cfg, "acme/web"), "gh-1.handoff"))).toBe(false);
});

test("resume of a reported attempt opens a window only while the hub still reviews that attempt", async () => {
  const live = await handedOff();
  await live.a.w.report("acme/web", "gh-1", PR);
  await live.resuming();
  expect(live.a.starts()).toBe(2);

  const gone = await handedOff();
  await gone.a.w.report("acme/web", "gh-1", PR);
  cancel(gone.h.db, gone.h.now(), 1, 1);
  await expect(gone.resuming()).rejects.toThrow("hub claim no longer holds");
  expect(gone.a.starts()).toBe(1);
});

test("resume after a report the hub committed but whose answer was lost launches and keeps the attempt", async () => {
  const { a, h, resuming } = await handedOff();
  a.live.drop = "/report";
  await a.w.report("acme/web", "gh-1", PR).catch(() => {});
  a.live.drop = "";
  expect([h.state(), a.rows()[0]!.state]).toEqual(["in_review", "held"]);
  await resuming();
  expect([a.starts(), a.rows()[0]!.state]).toEqual([2, "ended"]);
});

test("the start check refuses an answer slower than the launch margin", async () => {
  let opened = false;

  const slow = await handedOff();
  const real = slow.a.io.fetch;
  const now = Date.now;
  slow.a.io.fetch = (async (r: Request) => {
    const res = await real(r);
    if (r.method === "GET") Date.now = () => now() + LAUNCH_MARGIN;
    return res;
  }) as typeof fetch;
  try {
    expect(await slow.a.w.held("acme/web", "gh-1", async () => (opened = true))).toBe(false);
  } finally {
    Date.now = now;
  }
  expect(opened).toBe(false);
});

test("a lease too short to launch on is renewed and the start goes on, with no exit sent", async () => {
  const { a, h } = await handedOff();
  h.step(LEASE - 1000);
  let opened = false;
  expect(await a.w.held("acme/web", "gh-1", async () => (opened = true))).toBe(true);
  expect([opened, h.count("task.exited"), a.rows()[0]!.state]).toEqual([true, 0, "held"]);
});

test("resume opens no window for a task in review without a PR reported by this attempt, a planner's included", async () => {
  for (const kind of ["task", "plan"]) {
    const { a, h, resuming } = await handedOff(kind);
    h.db.run(`UPDATE tasks SET state = 'in_review', lease_expires_at = NULL${kind === "plan" ? ", kind = 'plan'" : ""}`);
    await expect(resuming()).rejects.toThrow("hub claim no longer holds");
    expect(a.starts()).toBe(1);
  }
});
