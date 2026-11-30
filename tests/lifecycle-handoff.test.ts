import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { cancel } from "../src/hub/tasks";
import { handoff, labelHandoff } from "../src/session/handoff";
import { resume } from "../src/session/launcher";
import { config, fakeIo, fakeTracker, noPr, root, useTempRoot, windowsOut, worktree } from "./helpers";
import { gateSetup, nodeSetup, QUEUE_ERR, T0, t1 } from "./lifecycle";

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
    const opening = handoff(config(), io, "gh-1", undefined, stores(), undefined, labelHandoff(config(), io));
    if (fails) {
      await expect(opening).rejects.toThrow("could not add the needs-human label to acme/web/gh-1");
      expect([existsSync(marker), cmds.some((c) => c.startsWith("systemctl") || c.startsWith("tmux kill"))]).toEqual([false, false]);
    } else {
      await opening;
      expect(cmds[0]).toBe("gh issue edit 1 --repo acme/web --add-label needs-human");
      expect(existsSync(marker)).toBe(true);
    }
  }
});

async function handedOff() {
  const h = nodeSetup();
  const a = h.node("a");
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
