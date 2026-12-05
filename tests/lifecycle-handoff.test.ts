import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { readBlockers } from "../src/hub/intake";
import { cancel, LAUNCH_MARGIN, LEASE, propose, release } from "../src/hub/tasks";
import { handoff, labelHandoff, nodePark } from "../src/session/handoff";
import { resume } from "../src/session/launcher";
import { config, fakeIo, fakeTracker, noPr, root, src, useTempRoot, windowsOut, withLinearKey, worktree } from "./helpers";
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

test("a resume refused by the hub keeps the <ID>.claim marker it did not write", async () => {
  const gone = await handedOff();
  const marker = join(repoDir(gone.a.cfg, "acme/web"), "gh-1.claim");
  writeFileSync(marker, "x");
  cancel(gone.h.db, gone.h.now(), 1, 1);
  await expect(gone.resuming()).rejects.toThrow("hub claim no longer holds");
  expect(existsSync(marker)).toBe(true);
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

test("open labels only through a source on the tracker instance the hub routes to", async () => {
  const jira = (site: string) => src({ name: "jira", tracker: "jira", site, project: "ENG" });
  const h = nodeSetup((sys, id) => (sys === "jira" && id === "ENG-1" ? { tracker: fakeTracker({}).tr, ticket: t1(), label: "hold-a", site: "https://a.atlassian.net" } : undefined));
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  h.db.run("UPDATE external_refs SET system = 'jira', external_id = 'ENG-1' WHERE task_id = 1");
  const urls: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request | string) => (String(r).includes("atlassian") ? (urls.push(String(r)), Response.json({})) : fetch0(r as Request))) as typeof fetch;
  const cfg = { ...a.cfg, sources: [...a.cfg.sources, config({ sources: [jira("https://b.atlassian.net")] }).sources[0]!] };
  const env = { JIRA_EMAIL: process.env.JIRA_EMAIL, JIRA_API_TOKEN: process.env.JIRA_API_TOKEN };
  Object.assign(process.env, { JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt" });
  try {
    await expect(handoff(cfg, a.io, "gh-1", undefined, stores(), undefined, labelHandoff(cfg, a.io, a.w.parkTarget))).rejects.toThrow("not handed off");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(urls.filter((u) => u.includes("atlassian"))).toEqual([]);
  expect(existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"))).toBe(false);
});

test("a stale node gets no park target once another attempt claimed the task; the reviewing attempt still does", async () => {
  const route = (sys: string, id: string) => (sys === "github" && id === "acme/web#1" ? { tracker: fakeTracker({}).tr, ticket: t1(), label: "needs-human" } : undefined);
  const h = nodeSetup(route);
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const aId = a.rows()[0]!;
  const actor = h.db.query<{ claimed_by: number }, []>("SELECT claimed_by FROM tasks WHERE id = 1").get()!.claimed_by;
  release(h.db, h.now(), actor, { taskId: 1, attemptId: aId.attempt_id, fence: aId.fence, reason: "test" });
  await readBlockers(h.db, h.now, route, () => {});
  await h.node("b").run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).toBe("claimed");
  a.cmds.length = 0;
  await expect(handoff(a.cfg, a.io, "gh-1", undefined, stores(), undefined, labelHandoff(a.cfg, a.io, a.w.parkTarget))).rejects.toThrow("not handed off");
  expect([a.cmds.filter((c) => c.includes("--add-label")), existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"))]).toEqual([[], false]);

  const r = nodeSetup(route).node("r");
  await r.run(fakeTracker({ ready: [t1()] }).tr);
  await r.w.report("acme/web", "gh-1", PR);
  r.cmds.length = 0;
  await handoff(r.cfg, r.io, "gh-1", undefined, stores(), undefined, labelHandoff(r.cfg, r.io, r.w.parkTarget));
  expect(r.cmds[0]).toBe("gh issue edit 1 --repo acme/web --add-label needs-human");
});

test("a linear label is not added when the hub's park target is gone by the end of the label lookup", async () => {
  const sent: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_u: string, init: any) => {
    const q: string = JSON.parse(init.body).query;
    sent.push(q.includes("issueAddLabel") ? "add" : "lookup");
    return Response.json({ data: q.includes("issueAddLabel") ? { issueAddLabel: { success: true } } : { issueLabels: { nodes: [{ id: "l1", parent: null }] } } });
  }) as any;
  const cfg = config({ sources: [src({ tracker: "linear", team: "ENG" })] });
  const targets = [{ system: "linear", external_id: "ENG-1", label: "needs-human" }, undefined];
  await withLinearKey(async () => {
    await expect(labelHandoff(cfg, io, async () => targets.shift())("acme/web", "ENG-1")).rejects.toThrow("not handed off");
  });
  expect(sent).toEqual(["lookup"]);
});

test("open labels a jira ticket through the source on the hub's site, whichever source for that project comes first", async () => {
  const sent: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (url: string, init: any) => (sent.push(`${init?.method ?? "GET"} ${new URL(url).host}`), new Response(null, { status: 204 }))) as any;
  const site = (name: string, host: string) => src({ name, tracker: "jira", site: `https://${host}`, project: "ENG" });
  // Config refuses two sites; the router's site filter is built for when refs carry one.
  const cfg = config({ sources: [site("a", "a.atlassian.net")] });
  cfg.sources.push(config({ sources: [site("b", "b.atlassian.net")] }).sources[0]!);
  const env = { JIRA_EMAIL: process.env.JIRA_EMAIL, JIRA_API_TOKEN: process.env.JIRA_API_TOKEN };
  Object.assign(process.env, { JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt" });
  try {
    await labelHandoff(cfg, io, async () => ({ system: "jira", external_id: "ENG-1", label: "needs-human", site: "https://b.atlassian.net" }))("acme/web", "ENG-1");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(sent).toEqual(["PUT b.atlassian.net"]);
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
  expect(g.logs).toContain("merge gh-1: parked or closed during gh pr merge, so not enqueued");
});

test("open on a hub task with no ticket pauses it through the hub on both tracker-write settings; a merge in flight refuses it before anything is handed off", async () => {
  for (const [name, hubWrites, merging] of [["direct", false, false], ["hub", true, false], ["merging", false, true]] as const) {
    const h = nodeSetup();
    propose(h.db, T0, 1, { repo: "acme/web", title: "Native work" });
    const a = h.node(name);
    if (hubWrites) a.cfg.node!.trackerWrites = "hub";
    await a.run(fakeTracker({}).tr);
    if (merging) h.db.run("UPDATE tasks SET merging = ? WHERE id = 2", [PR]);
    const opening = handoff(a.cfg, a.io, "T-2", undefined, stores(), undefined, nodePark(a.cfg, a.io, a.w));
    if (merging) await expect(opening).rejects.toThrow("hub: merging");
    else await opening;
    expect([name, h.db.query("SELECT paused FROM tasks WHERE id = 2").get(), existsSync(join(repoDir(a.cfg, "acme/web"), "T-2.handoff"))]).toEqual([name, { paused: merging ? 0 : 1 }, !merging]);
  }
});
