import { beforeEach, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { authenticate, join as redeem, mintJoinCode } from "../src/hub/auth";
import { readBlockers } from "../src/hub/intake";
import { cancel, exited, LEASE, propose } from "../src/hub/tasks";
import { LAUNCH_MARGIN } from "../src/protocol";
import { handoff, nodePark } from "../src/session/handoff";
import { resume } from "../src/session/launcher";
import { winName } from "../src/session/windows";
import { config, fakeTracker, onPath, root, src, useTempRoot, tenderFixture } from "./helpers";
import { gateSetup, nodeSetup, PR, QUEUE_ERR, T0, t1 } from "./lifecycle";

useTempRoot();
beforeEach(() => void onPath("claude"));

const label = (g: ReturnType<typeof gateSetup>) => g.route("github", "acme/web#1")!.ticket.labels!.push("needs-human");

// TakenOverNeverMergedByGate: `tender runner open` on a node labels the ticket, and the gate holds a labeled PR.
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
    expect(g.logs).toContain("merge gh-1: held, parked or closed during gh pr merge, so not enqueued");
  }
});


const stores = () => ({ claude: join(root, "me/.claude"), codex: join(root, "me/.codex"), antigravity: join(root, "me/.gemini") });

async function handedOff(name = "a") {
  const h = nodeSetup();
  const a = h.node(name);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  writeFileSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"), "claude\n");
  a.live.wins = [];
  const resuming = () => resume(a.cfg, a.io, { key: "acme/web", id: "gh-1" }, tenderFixture(), (open) => a.w.resumed("acme/web", "gh-1", open), () => a.w.seated("acme/web", "gh-1"), () => a.w.reviewing("acme/web", "gh-1"));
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

test("a resume builds its session's tender from the session token it mints first, either way", async () => {
  for (const [first, then] of [["/session-token", ""], ["", "/session-token"]]) {
    const h = nodeSetup();
    const a = h.node(`r${first.length}`);
    a.live.drop = first;
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    const dir = repoDir(a.cfg, "acme/web");
    writeFileSync(join(dir, "gh-1.handoff"), "claude\n");
    a.live.wins = [];
    a.live.drop = then;
    await resume(a.cfg, a.io, { key: "acme/web", id: "gh-1" }, tenderFixture(), (open) => a.w.resumed("acme/web", "gh-1", open), () => a.w.seated("acme/web", "gh-1"));
    const on = existsSync(join(dir, "gh-1.hubtoken"));
    expect(on).toBe(!then);
    expect(readFileSync(join(dir, "gh-1.sh"), "utf8").includes("TENDER_SESSION")).toBe(on);
    expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8").includes("hub for gh-1 only")).toBe(on);
  }
});

test("a resume past a lapsed or swept lease revives the claim and still gives its session the hub token", async () => {
  for (const swept of [false, true]) {
    const { a, h, resuming } = await handedOff(swept ? "swept" : "lapsed");
    h.step(LEASE + 1);
    if (swept) h.sweep();
    expect(h.state()).toBe(swept ? "orphaned" : "working");
    await resuming();
    const dir = repoDir(a.cfg, "acme/web");
    expect([h.state(), a.starts(), existsSync(join(dir, "gh-1.hubtoken"))]).toEqual(["working", 2, true]);
    expect(readFileSync(join(dir, "gh-1.sh"), "utf8")).toContain("TENDER_SESSION");
    expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8")).toContain("hub for gh-1 only");
  }
});

test("a resume racing a forced join ends with a live session token, once the new token mints or renews the claim", async () => {
  for (const when of ["before", "during"] as const) {
    const { a, h } = await handedOff(when);
    const dir = repoDir(a.cfg, "acme/web");
    const rejoin = () => {
      const r = authenticate(h.db, h.now(), a.token, false);
      writeFileSync(join(a.ws, "token"), redeem(h.db, h.now(), mintJoinCode(h.db, h.now(), r.ownerId!, r.identityId, { force: true })).token);
    };
    const asSession = async () => {
      const { token } = JSON.parse(readFileSync(join(dir, "gh-1.hubtoken"), "utf8"));
      return (await h.api.fetch(new Request("http://hub/v1/tasks/T-1", { headers: { authorization: `Bearer ${token}` } }))).status;
    };
    if (when === "before") rejoin();
    await resume(a.cfg, a.io, { key: "acme/web", id: "gh-1" }, tenderFixture(), async (open) => (when === "during" && rejoin(), a.w.resumed("acme/web", "gh-1", open)), () => a.w.seated("acme/web", "gh-1"));
    expect(a.starts()).toBe(2);
    if (when === "during") {
      expect(await asSession()).toBe(401);
      a.live.wins = [winName("acme/web", "gh-1")];
      await a.w.tick();
    }
    expect([when, await asSession()]).toEqual([when, 200]);
  }
});

test("a resume refused for a live window mints nothing and leaves that session's token file alone", async () => {
  const { a, h, resuming } = await handedOff();
  a.live.wins = [winName("acme/web", "gh-1")];
  const file = join(repoDir(a.cfg, "acme/web"), "gh-1.hubtoken");
  const before = [readFileSync(file, "utf8"), h.db.query("SELECT * FROM tokens").all()];
  const mints = a.fetched.length;
  await expect(resuming()).rejects.toThrow("already has a tmux window");
  expect([readFileSync(file, "utf8"), h.db.query("SELECT * FROM tokens").all()]).toEqual(before);
  expect(a.fetched.slice(mints)).toEqual([]);
});

test("a resume refused by the hub keeps the <ID>.claim marker it did not write", async () => {
  const gone = await handedOff();
  const marker = join(repoDir(gone.a.cfg, "acme/web"), "gh-1.claim");
  writeFileSync(marker, "x");
  cancel(gone.h.db, gone.h.now(), 1, 1);
  await expect(gone.resuming()).rejects.toThrow("hub claim no longer holds");
  expect(existsSync(marker)).toBe(true);
});

test("resume of a reported attempt opens no window and gives the clone back for its feedback rounds while the hub still reviews it, even with no free slot", async () => {
  const live = await handedOff();
  await live.a.w.report("acme/web", "gh-1", PR);
  live.a.cfg.maxConcurrent = 0;
  await live.resuming();
  expect([live.a.starts(), existsSync(join(repoDir(live.a.cfg, "acme/web"), "gh-1.handoff"))]).toEqual([1, false]);

  const gone = await handedOff();
  await gone.a.w.report("acme/web", "gh-1", PR);
  cancel(gone.h.db, gone.h.now(), 1, 1);
  await expect(gone.resuming()).rejects.toThrow("hub claim no longer holds");
  expect(gone.a.starts()).toBe(1);
});

test("resume after a report the hub committed but whose answer was lost ends the attempt and opens no window", async () => {
  const { a, h, resuming } = await handedOff();
  a.live.drop = "/report";
  await a.w.report("acme/web", "gh-1", PR).catch(() => {});
  a.live.drop = "";
  expect([h.state(), a.rows()[0]!.state]).toEqual(["in_review", "held"]);
  await resuming();
  expect([a.starts(), a.rows()[0]!.state]).toEqual([1, "ended"]);
});

test("the start check refuses an answer slower than the launch margin, by the monotonic clock or by the wall clock across a suspend", async () => {
  const now = performance.now.bind(performance);
  const late = { mono: () => (performance.now = () => now() + LAUNCH_MARGIN), wall: () => setSystemTime(Date.now() + LAUNCH_MARGIN) };
  for (const clock of ["mono", "wall"] as const) {
    let opened = false;
    const slow = await handedOff(clock);
    const real = slow.a.io.fetch;
    slow.a.io.fetch = (async (r: Request) => {
      const res = await real(r);
      if (r.method === "GET") late[clock]();
      return res;
    }) as typeof fetch;
    try {
      expect(await slow.a.w.held("acme/web", "gh-1", async () => (opened = true))).toBe(false);
    } finally {
      performance.now = now;
      setSystemTime();
    }
    expect(opened).toBe(false);
  }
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

test("a stale node queues no park once another attempt claimed the task; the reviewing attempt still does", async () => {
  const rt = fakeTracker({});
  const route = (sys: string, id: string) => (sys === "github" && id === "acme/web#1" ? { tracker: rt.tr, ticket: t1(), label: "needs-human" } : undefined);
  const h = nodeSetup(route);
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const aId = a.rows()[0]!;
  const actor = h.db.query<{ claimed_by: number }, []>("SELECT claimed_by FROM tasks WHERE id = 1").get()!.claimed_by;
  exited(h.db, h.now(), actor, { taskId: 1, attemptId: aId.attempt_id, fence: aId.fence });
  await readBlockers(h.db, h.now, route, () => {});
  await h.node("b").run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).toBe("working");
  await expect(handoff(a.cfg, a.io, "gh-1", undefined, stores(), undefined, nodePark(a.w))).rejects.toThrow("hub: ");
  expect([h.db.query("SELECT 1 FROM outbox WHERE op = 'park'").all(), existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"))]).toEqual([[], false]);

  const g = nodeSetup(route);
  const r = g.node("r");
  await r.run(fakeTracker({ ready: [t1()] }).tr);
  await r.w.report("acme/web", "gh-1", PR);
  await handoff(r.cfg, r.io, "gh-1", undefined, stores(), undefined, nodePark(r.w));
  expect(g.db.query("SELECT count(*) AS n FROM outbox WHERE op = 'park'").get()).toEqual({ n: 1 });
});

const queuePark = (g: ReturnType<typeof gateSetup>) =>
  g.db.run("INSERT INTO outbox (adapter_id, task_id, op, payload, idempotency_key, requested_by, next_try_at, created_at, attempt_id, fence) SELECT 'github', id, 'park', ?, 'p-1', 1, ?, ?, attempt_id, fence FROM tasks WHERE id = 1", [JSON.stringify({ external_id: "acme/web#1" }), T0, T0]);

test("the gate does not merge a PR whose attempt still has a park queued for its ticket", async () => {
  const g = gateSetup();
  queuePark(g);
  await g.round();
  expect([g.state(), g.merges()]).toEqual(["in_review", []]);
});

test("a park queued during gh pr merge stops the merge-queue retry", async () => {
  const g = gateSetup();
  g.gh.onMerge = (a) => {
    if (!a.includes("--delete-branch")) return;
    queuePark(g);
    return { code: 1, err: QUEUE_ERR };
  };
  await g.round();
  expect(g.merges().length).toBe(1);
  expect(g.logs).toContain("merge gh-1: held, parked or closed during gh pr merge, so not enqueued");
});

test("open on a hub task with no ticket pauses it through the hub; a merge in flight refuses it before anything is handed off", async () => {
  for (const [name, merging] of [["paused", false], ["merging", true]] as const) {
    const h = nodeSetup();
    propose(h.db, T0, 1, { repo: "acme/web", title: "Native work" });
    const a = h.node(name);
    await a.run(fakeTracker({}).tr);
    if (merging) h.db.run("UPDATE tasks SET merging = ? WHERE id = 2", [PR]);
    const opening = handoff(a.cfg, a.io, "T-2", undefined, stores(), undefined, nodePark(a.w));
    if (merging) await expect(opening).rejects.toThrow("hub: merging");
    else await opening;
    expect([name, h.db.query("SELECT paused FROM tasks WHERE id = 2").get(), existsSync(join(repoDir(a.cfg, "acme/web"), "T-2.handoff"))]).toEqual([name, { paused: merging ? 0 : 1 }, !merging]);
  }
});
