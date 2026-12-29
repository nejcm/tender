import { forgeOf } from "../src/forges";
import { expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import { gate } from "../src/hub/gate";
import { adapterIdentity, BLOCKER_READ_MS, linkPr } from "../src/hub/intake";
import { drain, fromHub, notifyOwners, trackerWrite } from "../src/hub/outbox";
import type { Area } from "../src/hub/areas";
import { queue } from "../src/hub/queue";
import { cancel, claim, claimNext, findTask, follow, linkRef, park, propose, reopen, report, unpark } from "../src/hub/tasks";
import { holds, why } from "../src/hub/why";
import { task } from "../src/node/cli";
import { NODE_DB } from "../src/node/client";
import { deliverEvent } from "../src/node/deliver";
import { pull, register } from "../src/node/registry";
import { PLANNER } from "../src/protocol";
import type { Ticket } from "../src/types";
import { alertComments, config, FAKE_TOKEN, fakeIo, fakeTracker, gateRig, prView, repoFiles, root, ticket, useTempRoot, nodeStore, greenCheck, listsFiles } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/7";
const red = { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" };
const facts = (over: object = {}) => ({ number: 7, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [greenCheck], labels: [], ...over });
// The hub marker on a gate comment, so intake never reads it back as a human's.
const MARK = "\n\ntender-hub: T-1 gate:1";
const refusal = (why: string) => `T-1: ${PR} was not auto-merged: ${why}`;
const t1 = (labels: string[] = []): Ticket => ({ ...ticket(1), externalId: "acme/web#1", labels });
const assessment = JSON.stringify({ confidence: "high", critical: false, reviewed: true, reviewer: "gpt-5", reason: "small fix, tests pass" });

const setup = (autoMerge = "all", merge?: string, labels: string[] = [], area?: Area, repo: object = {}) => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1, { area });
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR, merge });
  const gh = { pr: facts(), files: [{ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }], merged: false, refuse: false, noFetch: false, base: [] as object[], pid: "" };
  const f = fakeTracker({ inReview: [t1(labels)], views: { "gh-1": { labels } } });
  const { io, cmds, logs } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? (gh.refuse ? { code: 1, err: "GraphQL: merge refused" } : void (gh.merged = true))
    : listsFiles(a) ? { out: gh.files.map((x) => JSON.stringify(x)).join("\n") }
    : a[1] === "api" && a[2] === "graphql" ? { out: JSON.stringify(gh.base) }
    : a[1] === "api" && a[2]!.includes("/comments") ? { out: "[]" }
    : a[0] === "bash" && a[2]!.includes("patch-id") ? { out: gh.pid && `${gh.pid} ${"0".repeat(40)}\n` }
    : a.includes("fetch") && gh.noFetch ? { code: 1, err: "cannot lock ref" }
    : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge, ...repo }] });
  const route = (system: string, externalId: string) => (system === "github" && externalId === "acme/web#1" ? { tracker: f.tr, ticket: t1() } : undefined);
  const round = (r = route) => gate(db, () => T0, cfg, io, r);
  const state = () => db.query<{ state: string }, []>("SELECT state FROM tasks WHERE id = 1").get()!.state;
  const steps = () => db.query<{ kind: string; data: string }, []>("SELECT kind, data FROM events WHERE kind IN ('task.verifying', 'task.done', 'task.bounced') ORDER BY id").all().map((e) => [e.kind, JSON.parse(e.data).reason]);
  const rereport = () => {
    const g = claim(db, T0, 1, 1);
    report(db, T0, 1, { taskId: 1, attemptId: g.attemptId, fence: g.fence, outcome: "in_review", pr: PR, merge });
  };
  return { db, gh, f, io, cmds, logs, round, state, steps, rereport, alerts: () => alertComments(db, T0), merges: () => cmds.filter((x) => x.startsWith("gh pr merge")) };
};

const drainAlerts = async (h: ReturnType<typeof setup>) => {
  notifyOwners(h.db, T0);
  await drain(h.db, () => T0, () => ({ tracker: h.f.tr, ticket: t1() }), () => {});
};

test("green checks and a passing merge decision move a task in_review → verifying → done, through the one tracker done", async () => {
  const h = setup();
  expect(await h.round()).toBe(2);
  expect(h.state()).toBe("done");
  expect(h.steps()).toEqual([["task.verifying", "autoMerge all"], ["task.done", "merged"]]);
  expect(h.merges()).toEqual([`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]);
  expect(h.f.calls).toEqual([`comment gh-1 auto-merged ${PR}: autoMerge all${MARK}`, "done gh-1"]);
  expect(await h.round()).toBe(0);
  expect(h.f.calls).toHaveLength(2);
});

const answer = (h: ReturnType<typeof setup>, over: (a: string[]) => { code?: number; out?: string; err?: string } | undefined) => {
  const run = h.io.run;
  h.io.run = async (argv, ...rest) => {
    const o = over(argv);
    return o ? { code: 0, out: "", err: "", ...o } : run(argv, ...rest);
  };
};

test("the merge gate judges the files of the head it judged, not what the PR's number lists now", async () => {
  const h = setup();
  h.gh.files = [{ filename: "package.json", status: "modified", additions: 10, deletions: 5 }];
  answer(h, (a) => (a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) } : undefined));
  await h.round();
  expect([h.state(), h.merges()]).toEqual(["in_review", []]);
  expect([h.f.calls, h.alerts()]).toEqual([[], [refusal("touches critical path package.json")]]);
  expect(h.cmds.filter((c) => c.includes("/compare/") && c.includes("--jq"))).toEqual([expect.stringContaining(`gh api repos/acme/web/compare/${"f".repeat(40)}...${"a".repeat(40)} --jq .files[]`)]);
});

test("a PR with more files than the compare lists is held, in every mode", async () => {
  const h = setup();
  h.gh.pr = facts({ changedFiles: 301 });
  h.gh.files = Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}.ts`, status: "modified", additions: 1, deletions: 0 }));
  await h.round();
  expect([h.state(), h.merges()]).toEqual(["in_review", []]);
  expect(h.alerts()[0]).toContain("not auto-merged: file list has 300 of 301 files");
});

test("the ticket is read again right before the merge: a new hold label, a closed ticket or a failed read stops it", async () => {
  const reads = (h: ReturnType<typeof setup>, late: () => object, from = 2) => {
    let n = 0;
    const view = h.f.tr.view;
    h.f.tr.view = async (t) => ({ ...(await view(t)), ...(++n >= from && late()) });
    return () => n;
  };
  const lates: (() => object)[] = [
    () => ({ labels: ["no-automerge"] }),
    () => ({ open: false }),
    () => {
      throw new Error("HTTP 502");
    },
  ];
  for (const late of lates) {
    const h = setup();
    const n = reads(h, late);
    await h.round();
    expect([n(), h.state(), h.merges()]).toEqual([2, "in_review", []]);

    // A base branch with a merge queue refuses the first command, so the ticket is read once more before the second.
    const q = setup();
    const m = reads(q, late, 3);
    const sent: string[] = [];
    answer(q, (a) => (a[1] === "pr" && a[2] === "merge" ? (sent.push(a.includes("--delete-branch") ? "delete" : "queue"), { code: 1, err: "X Cannot use `-d` or `--delete-branch` when merge queue enabled" }) : undefined));
    await q.round();
    expect([m(), q.state() === "done", sent]).toEqual([3, false, ["delete"]]);
  }

  const same = setup();
  const n = reads(same, () => ({}));
  await same.round();
  expect([n(), same.state()]).toEqual([2, "done"]);
  const held = setup();
  held.gh.pr = facts({ labels: [{ name: "no-automerge" }] });
  const once = reads(held, () => ({}));
  await held.round();
  expect([once(), held.merges()]).toEqual([1, []]);
});

test("a gate round stopped before its next task merges nothing", async () => {
  const h = setup();
  expect(await gate(h.db, () => T0, config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] }), h.io, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: h.f.tr, ticket: t1() } : undefined), () => true)).toBe(0);
  expect([h.state(), h.merges()]).toEqual(["in_review", []]);
});

test("a task with no ticket is judged on its own agent/T-<n> branch and reaches done with no tracker write", async () => {
  const h = setup();
  h.db.run("DELETE FROM external_refs");
  await h.round();
  expect([h.state(), h.merges(), h.logs.at(-1)]).toEqual(["in_review", [], `merge T-1: ${PR} is not this attempt's PR`]);
  h.gh.pr = facts({ headRefName: "agent/T-1" });
  expect(await h.round()).toBe(2);
  expect([h.state(), h.steps(), h.f.calls]).toEqual(["done", [["task.verifying", "autoMerge all"], ["task.done", "merged"]], []]);
});

test("a paused task with no ticket is held for a human, not merged, until a human unparks it", async () => {
  const h = setup();
  h.db.run("DELETE FROM external_refs");
  h.gh.pr = facts({ headRefName: "agent/T-1" });
  park(h.db, T0, 1, 1);
  await h.round();
  expect([h.state(), h.merges()]).toEqual(["in_review", []]);
  unpark(h.db, T0, 1, 1);
  await h.round();
  expect([h.state(), h.merges().length]).toEqual(["done", 1]);
});

test("task new --ticket ties the task to its issue, which the gate comments on and closes once its PR merges; --ref only links it", async () => {
  for (const flag of ["--ticket", "--ref", "both"]) {
    const db = memoryDb();
    const f = fakeTracker({});
    const api = hub(db, () => T0, [], () => {}, { route: (system, id) => (system === "github" && id === "acme/web#20" ? { tracker: f.tr, ticket: { ...ticket(20), externalId: id } } : undefined) });
    const node = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
    writeFileSync(node.tokenFile, `${ownerToken(db, T0, "nejc")}\n`);
    await task({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, node, "new", ["acme/web", "Add a shout() util"], flag === "both" ? { "--ticket": "20", "--ref": "github:acme/web#20" } : { [flag]: flag === "--ticket" ? "20" : "github:acme/web#20" });
    expect(db.query<{ kind: string }, []>("SELECT kind FROM external_refs").all().map((r) => r.kind)).toEqual([flag === "--ref" ? "other" : "ticket"]);
    const c = claim(db, T0, 1, 1);
    // The session's own PR on its developer branch, as the hub links it, opened by its linked human.
    linkExternal(db, T0, 1, 1, "github", "101", "owner");
    report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR, branch: "dev-shout" });
    let merged = false;
    const { io } = fakeIo((a) =>
      a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts({ headRefName: "dev-shout", ...(merged && { state: "MERGED", mergedAt: new Date(T0).toISOString() }) })) }
      : a[1] === "pr" && a[2] === "merge" ? void (merged = true)
      : listsFiles(a) ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) }
      : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
      : a[1] === "api" && a[2] === "repos/acme/web/pulls/7" ? { out: "101\n" }
      : undefined);
    await gate(db, () => T0, config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] }), io, (system, id) => (system === "github" && id === "acme/web#20" ? { tracker: f.tr, ticket: { ...ticket(20), externalId: id } } : undefined));
    expect([flag, merged, db.query<{ state: string }, []>("SELECT state FROM tasks").get()!.state]).toEqual([flag, true, "done"]);
    expect(f.calls).toEqual(flag !== "--ref" ? [`comment gh-20 auto-merged ${PR}: autoMerge all${MARK}`, "done gh-20"] : []);
  }
});

test("a failing decision bounces the task once per head with a reason its session receives, and its red check opens a feedback round", async () => {
  const h = setup();
  h.gh.pr = facts({ statusCheckRollup: [greenCheck, red] });
  expect(await h.round()).toBe(2);
  expect(h.state()).toBe("open");
  h.rereport();
  await h.round();
  expect(h.state()).toBe("in_review");
  expect(h.steps()).toEqual([["task.bounced", "1 check(s) failed"]]);
  expect([h.f.calls, h.alerts()]).toEqual([[], [refusal("1 check(s) failed")]]);
  expect(h.merges()).toEqual([]);

  const agent = authenticate(h.db, T0, redeem(h.db, T0, newAgent(h.db, T0, "worker")).token);
  const node = nodeStore(join(root, NODE_DB));
  register(node, T0, { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "default" });
  node.run("UPDATE sessions SET task = 'T-1'");
  for (const e of feed(h.db, agent, 0).events) await deliverEvent(node, {}, e, () => {});
  expect(pull(node, "claude", "s1")).toEqual([`<hub-message from="gate" trust="external" task="T-1" kind="gate">not merged: 1 check(s) failed (${PR})</hub-message>`]);
});

test("a check red on both the PR and its base branch's head is held as base noise, never bounced; once green on the base it counts", async () => {
  const h = setup();
  const lint = { __typename: "StatusContext", context: "ci/lint", state: "FAILURE" };
  h.gh.pr = facts({ statusCheckRollup: [{ ...greenCheck, name: "build" }, { ...red, name: "test" }, lint] });
  h.gh.base = [{ ...greenCheck, name: "build" }, { ...red, name: "test" }, lint];
  expect(await h.round()).toBe(0);
  await h.round();
  expect([h.state(), h.steps(), h.merges()]).toEqual(["in_review", [], []]);
  expect(h.f.calls).toEqual([`comment gh-1 not auto-merged: base noise: test, ci/lint also failed on main${MARK}`]);
  expect(h.cmds.find((c) => c.startsWith("gh api graphql"))).toContain("-f b=refs/heads/main");
  h.gh.base = [{ ...greenCheck, name: "test" }, lint];
  await h.round();
  expect([h.state(), h.steps()]).toEqual(["open", [["task.bounced", "1 check(s) failed"]]]);
});

test("base noise holds a medium change on a protected branch whose only check is that noise", async () => {
  const h = setup("intelligent", assessment);
  h.gh.pr = facts({ additions: 200, mergeStateStatus: "BLOCKED", statusCheckRollup: [{ ...red, name: "test" }, { ...red, name: "test" }] });
  h.gh.files = [{ filename: "src/a.ts", status: "modified", additions: 200, deletions: 5 }];
  h.gh.base = [{ ...red, name: "test" }];
  await h.round();
  expect([h.state(), h.steps(), h.merges()]).toEqual(["in_review", [], []]);
  expect(h.f.calls).toEqual([`comment gh-1 not auto-merged: base noise: test also failed on main${MARK}`]);
});

test("an attempt's first refusal is one ticket comment, the owner's alert, even with the tracker down; a later one is a verdict comment", async () => {
  const h = setup();
  h.gh.files = [{ filename: "package.json", status: "modified", additions: 10, deletions: 5 }];
  h.f.tr.comment = async () => Promise.reject(new Error("tracker down"));
  await h.round();
  await h.round();
  expect(h.alerts()).toEqual([refusal("touches critical path package.json")]);
  expect(h.logs.filter((l) => l.includes("tracker down"))).toEqual([]);
  h.gh.pr = facts({ headRefOid: "b".repeat(40) });
  h.gh.files = [{ filename: "bun.lock", status: "modified", additions: 10, deletions: 5 }];
  h.f.tr.comment = async (_t, body) => void h.f.calls.push(body);
  await h.round();
  expect([h.alerts().length, h.f.calls]).toEqual([1, [`not auto-merged: touches critical path bun.lock${MARK}`]]);
});

test("a refusal equal to the last one commented is not commented again by a new attempt or head, but still bounces; a changed one is", async () => {
  const h = setup();
  const refused = async (head: string, over: object) => {
    if (h.state() === "open") h.rereport();
    h.gh.pr = facts({ headRefOid: head.repeat(40), ...over });
    await h.round();
    return [h.steps().length, h.alerts().length + h.f.calls.length];
  };
  const [failed, draft] = [{ statusCheckRollup: [greenCheck, red] }, { isDraft: true }];
  expect([await refused("b", failed), await refused("c", failed), await refused("d", draft), await refused("e", failed)]).toEqual([[1, 1], [2, 1], [3, 2], [4, 3]]);
});

const personHolds: [string, object, object, string][] = [
  ["a no-automerge label", { labels: [{ name: "No-AutoMerge" }] }, {}, "labelled no-automerge"],
  ["trust set to off", {}, { trust: [{ paths: ["src/**"], autoMerge: "off" }] }, "trust sets src/a.ts to off"],
  ["autoMerge off, lifted for other paths only,", {}, { autoMerge: "off", trust: [{ paths: ["docs/**"], autoMerge: "all" }] }, "autoMerge is off"],
];
for (const [what, over, repo, why] of personHolds) {
  test(`${what} is said in the Ready to merge note, not in a comment of its own, but on a tracker without that status it is`, async () => {
    repoFiles["config.yaml"] = JSON.stringify({ autoMerge: "all", ...repo });
    const said: string[][] = [];
    for (const status of [true, false]) {
      const h = setup();
      if (status) h.f.tr.toReadyToMerge = async (_t, note) => void h.f.calls.push(note);
      h.gh.pr = facts(over);
      await h.round();
      await h.round();
      await drainAlerts(h);
      expect([h.steps(), h.merges()]).toEqual([[["task.bounced", why]], []]);
      said.push(h.f.calls.map((c) => c.split("\n")[0]!));
      for (const f of ["gh-1.merge", "gh-1.said"]) rmSync(join(root, "acme/web", f), { force: true });
    }
    expect(said).toEqual([[`ready to merge: ${PR}; not auto-merged: ${why}`], [expect.stringContaining(refusal(why))]]);
  });
}

for (const [what, over, repo, why] of personHolds.slice(0, 2))
  test(`shadow says ${what} in a comment of its own, also beside the Ready to merge note`, async () => {
    repoFiles["config.yaml"] = JSON.stringify({ autoMerge: "shadow", ...repo });
    const h = setup();
    h.f.tr.toReadyToMerge = async (_t, note) => void h.f.calls.push(note);
    h.gh.pr = facts(over);
    await h.round();
    await drainAlerts(h);
    expect(h.f.calls.map((c) => c.split("\n")[0]!).sort()).toEqual([expect.stringContaining(refusal(why)), `ready to merge: ${PR}`]);
  });

test("a refusal that comes back after the Ready to merge note said another hold is commented again", async () => {
  const h = setup();
  h.f.tr.toReadyToMerge = async () => {};
  const said = async (head: string, over: object) => {
    h.gh.pr = facts({ headRefOid: head.repeat(40), ...over });
    await h.round();
    return h.alerts().length + h.f.calls.length;
  };
  const label = { labels: [{ name: "no-automerge" }] };
  expect([await said("b", { isDraft: true }), await said("c", label), await said("d", { isDraft: true })]).toEqual([1, 1, 2]);
});

test("a refusal with no owner to alert is still commented on the ticket", async () => {
  const h = setup();
  h.db.run("UPDATE tasks SET claimed_by = NULL WHERE id = 1");
  h.gh.pr = facts({ statusCheckRollup: [greenCheck, red] });
  await h.round();
  expect([h.f.calls, h.alerts()]).toEqual([[`comment gh-1 not auto-merged: 1 check(s) failed${MARK}`], []]);
});

test("a rebase that keeps the PR's patch-id keeps its decision; a changed patch-id decides again", async () => {
  const h = setup();
  const rebased = (head: string) => facts({ statusCheckRollup: [greenCheck, red], headRefOid: head.repeat(40), baseRefOid: "e".repeat(40) });
  h.gh.pid = "p1";
  h.gh.pr = facts({ statusCheckRollup: [greenCheck, red] });
  await h.round();
  h.rereport();
  h.gh.pr = rebased("b");
  await h.round();
  await h.round();
  expect(h.steps()).toEqual([["task.bounced", "1 check(s) failed"]]);
  expect(h.alerts()).toHaveLength(1);
  h.gh.pid = "p2";
  h.gh.pr = rebased("c");
  h.rereport();
  await h.round();
  expect(h.steps()).toEqual([["task.bounced", "1 check(s) failed"], ["task.bounced", "1 check(s) failed"]]);
  expect([h.f.calls, h.alerts()]).toEqual([[], [refusal("1 check(s) failed")]]);
  expect(h.db.query("SELECT subject_id, json_extract(data, '$.task') AS task, json_extract(data, '$.reason') AS reason FROM events WHERE kind = 'alert.gate_failed'").all()).toEqual([{ subject_id: 1, task: "T-1", reason: "1 check(s) failed" }]);
  const ranges = h.cmds.filter((c) => c.includes("patch-id")).map((c) => c.split(" ").find((w) => w.includes("/compare/")));
  expect(ranges).toEqual([`repos/acme/web/compare/${"f".repeat(40)}...${"a".repeat(40)}`, ...["b", "c"].map((x) => `repos/acme/web/compare/${"e".repeat(40)}...${x.repeat(40)}`)]);
});

test("a merge that fails leaves the task verifying; the next round's refusal sends it back to in_review", async () => {
  const h = setup();
  h.gh.refuse = true;
  await h.round();
  expect([h.state(), h.f.calls]).toEqual(["verifying", []]);
  h.gh.pr = facts({ headRefOid: "b".repeat(40), mergeable: "CONFLICTING" });
  await h.round();
  expect(h.state()).toBe("in_review");
  expect(h.steps()).toEqual([["task.verifying", "autoMerge all"], ["task.bounced", "PR has merge conflicts"]]);
});

test("a verdict comment that quotes the agent's reason pings no one and carries no marker or bidi control", async () => {
  const h = setup("intelligent", JSON.stringify({ confidence: "low", critical: false, reason: "ask @acme/ops \u202eabout tender-intake: errs:a" }));
  await h.round();
  await drainAlerts(h);
  expect(h.f.calls).toEqual([expect.stringMatching(/^comment gh-1 T-1: \S+ was not auto-merged: agent confidence is low: ask @\u200bacme\/ops about tender_intake: errs:a\n\ntender-hub: T-1 alert:\d+$/)]);
  h.gh.pr = facts({ headRefOid: "b".repeat(40), isDraft: true });
  await h.round();
  h.gh.pr = facts({ headRefOid: "c".repeat(40) });
  await h.round();
  expect(h.f.calls.slice(2)).toEqual([`comment gh-1 not auto-merged: agent confidence is low: ask @\u200bacme/ops about tender_intake: errs:a${MARK}`]);
});

test("the merge file reported with the PR is what the gate judges a medium change by", async () => {
  const medium = { additions: 200, deletions: 100, changedFiles: 8 };
  const files = Array.from({ length: 8 }, (_, i) => ({ filename: `src/${i}.ts`, status: "added", additions: 30, deletions: 0 }));
  const without = setup("intelligent");
  [without.gh.pr, without.gh.files] = [facts(medium), files];
  await without.round();
  expect(without.steps()).toEqual([["task.bounced", "medium change without a valid .tender/run/merge.json"]]);
  const reported = setup("intelligent", assessment);
  [reported.gh.pr, reported.gh.files] = [facts(medium), files];
  await reported.round();
  expect(reported.state()).toBe("done");
});

test("a PR merged by hand closes the task even with auto-merge off; a parked or no-automerge ticket is never merged", async () => {
  const off = setup("off");
  await off.round();
  expect([off.state(), off.f.calls]).toEqual(["in_review", []]);
  off.gh.merged = true;
  await off.round();
  expect([off.state(), off.f.calls]).toEqual(["done", ["done gh-1"]]);

  const parked = setup("all", undefined, ["needs-human"]);
  await parked.round();
  expect([parked.state(), parked.f.calls, parked.merges()]).toEqual(["in_review", [], []]);
  const opted = setup("all", undefined, ["no-automerge"]);
  await opted.round();
  expect([opted.state(), opted.steps(), opted.merges()]).toEqual(["in_review", [["task.bounced", "labelled no-automerge"]], []]);
});

test("a PR merged by hand from Ready to merge reaches done through the hub, parked or not", async () => {
  for (const labels of [[], ["needs-human"]]) {
    const h = setup("off", undefined, labels);
    h.f.tr.toReadyToMerge = async (t) => void h.f.calls.push(`ready ${t.id}`);
    const { attempt_id, fence } = h.db.query<{ attempt_id: number; fence: number }, []>("SELECT attempt_id, fence FROM tasks WHERE id = 1").get()!;
    trackerWrite(h.db, T0, 1, { taskId: 1, attemptId: attempt_id, fence, op: "to_ready", note: `ready to merge: ${PR}`, head: "a" });
    await drain(h.db, () => T0, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: h.f.tr, ticket: t1(labels) } : undefined), () => {});
    await h.round();
    expect([h.state(), h.f.calls]).toEqual(["in_review", ["ready gh-1"]]);
    h.gh.merged = true;
    await h.round();
    expect([h.state(), h.f.calls, h.merges()]).toEqual(["done", ["ready gh-1", "done gh-1"], []]);
  }
});

test("the gate judges only the PR the attempt reported, on its ticket's own branch in its repo, merged after the attempt started", async () => {
  const linked = setup();
  linkRef(linked.db, T0, 1, 1, { system: "pr", externalId: "https://github.com/acme/web/pull/9", kind: "pr" });
  await linked.round();
  expect([linked.state(), linked.merges()]).toEqual(["done", [`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]]);
  for (const over of [{ headRefName: "feature/x" }, { url: "https://github.com/acme/web/pull/8" }, { isCrossRepository: true }, { state: "MERGED", mergedAt: new Date(T0 - 1).toISOString() }]) {
    const h = setup();
    h.gh.pr = facts(over);
    await h.round();
    expect([h.state(), h.steps(), h.f.calls, h.merges()]).toEqual(["in_review", [], [], []]);
    expect(h.logs).toContain(`merge gh-1: ${PR} is not this attempt's PR`);
  }
});

test("a task canceled mid-round is not merged; a closed ticket is done once its PR merged and canceled otherwise; one in another repo is skipped", async () => {
  const canceled = setup();
  canceled.f.tr.parked = async () => (canceled.db.run("UPDATE tasks SET state = 'canceled'"), false);
  await canceled.round();
  expect([canceled.state(), canceled.steps(), canceled.f.calls, canceled.merges()]).toEqual(["canceled", [], [], []]);

  const closed = setup();
  closed.f.tr.view = async () => ({ title: "", body: "", labels: [], open: false });
  closed.gh.merged = true;
  await closed.round();
  expect([closed.state(), closed.f.calls, closed.merges()]).toEqual(["done", ["done gh-1"], []]);
  const unmerged = setup();
  unmerged.f.tr.view = closed.f.tr.view;
  await unmerged.round();
  expect([unmerged.state(), unmerged.f.calls, unmerged.merges()]).toEqual(["canceled", [], []]);

  const other = setup();
  other.gh.merged = true;
  await other.round(() => ({ tracker: other.f.tr, ticket: { ...t1(), repo: "acme/other" } }));
  expect([other.state(), other.f.calls]).toEqual(["in_review", []]);
  expect(other.logs).toContain("gate T-1: skipped, its ticket is in acme/other");
});

test("a PR closed unmerged on an open ticket blocks its task, out of maxInReview, with one ticket comment", async () => {
  const d = gateRig();
  const next = propose(d.db, d.clock.now, 1, { repo: "acme/web", title: "Next" }).task.id;
  const start = () => claim(d.db, d.clock.now, d.runner, next, { pace: { maxInReview: 1 } });
  expect(start).toThrow(expect.objectContaining({ code: "backpressure" }));
  d.gh.pr = prView({ state: "CLOSED" });
  expect(await d.round()).toBe(1);
  notifyOwners(d.db, d.clock.now);
  await d.round();
  expect(d.task().state).toBe("blocked");
  expect(d.f.calls).toEqual([`comment gh-1 T-1: its PR ${d.url} was closed unmerged, so it is blocked; reopening that PR (restore its branch first if it was deleted) or merging it puts it back in review, \`tender task reopen T-1\` starts it again, or, if the work is abandoned, \`tender task cancel T-1\``]);
  expect(start().attemptId).toBeGreaterThan(0);
});

for (const autoMerge of ["all", "intelligent", "shadow"] as const) {
  test(`a PR closed unmerged on an open ticket under autoMerge ${autoMerge} blocks with one ticket comment and no gate refusal`, async () => {
    const d = gateRig({ autoMerge });
    d.gh.pr = prView({ state: "CLOSED" });
    await d.round();
    notifyOwners(d.db, d.clock.now);
    await d.round();
    expect(d.task().state).toBe("blocked");
    expect(d.f.calls).toEqual([`comment gh-1 T-1: its PR ${d.url} was closed unmerged, so it is blocked; reopening that PR (restore its branch first if it was deleted) or merging it puts it back in review, \`tender task reopen T-1\` starts it again, or, if the work is abandoned, \`tender task cancel T-1\``]);
    expect(d.db.query("SELECT kind FROM events WHERE kind IN ('task.bounced', 'alert.gate_failed')").all()).toEqual([]);
  });
}

test("a blocked worker task whose closed PR is reopened and merged, closing its ticket, during the gate's reads is done, not canceled", async () => {
  const d = gateRig();
  d.gh.pr = prView({ state: "CLOSED" });
  await d.round();
  expect(d.task().state).toBe("blocked");
  Object.defineProperty(d.views, d.t.id, { get: () => ((d.gh.pr = prView({ state: "MERGED", mergedAt: new Date(d.clock.now).toISOString() })), { open: false }) });
  await d.round();
  expect(d.task().state).toBe("done");
});

for (const autoMerge of ["off", "all"] as const)
  test(`a PR merged into another base blocks its task with the reason, once, and is never taken as done: autoMerge ${autoMerge}`, async () => {
    const d = gateRig({ autoMerge });
    const events = () => d.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;
    d.gh.pr = prView({ state: "CLOSED" });
    await d.round();
    d.gh.pr = prView({ baseRefName: "release", isDraft: true });
    await d.round();
    expect(d.task().state).toBe("in_review");
    notifyOwners(d.db, d.clock.now);
    await d.round();
    d.f.calls.length = 0;
    d.gh.pr = prView({ state: "MERGED", mergedAt: new Date(d.clock.now).toISOString(), baseRefName: "release" });
    expect(await d.round()).toBe(1);
    notifyOwners(d.db, d.clock.now);
    await d.round();
    const idle = events();
    await d.round();
    expect([d.task().state, events()]).toEqual(["blocked", idle]);
    expect(d.f.calls).toEqual([`comment gh-1 T-1: its PR ${d.url} was merged into release, not main, so it is blocked; \`tender task cancel T-1\` if that finishes the work, or \`tender task reopen T-1\` for a new PR`]);
    d.views[d.t.id] = { open: false };
    await d.round();
    expect(d.task().state).toBe("canceled");
  });

for (const open of [true, false])
  test(`a merged PR whose base branch cannot be read changes nothing until it is read: ticket ${open ? "open" : "closed"}`, async () => {
    for (const was of ["in_review", "blocked"]) {
      const d = gateRig();
      if (was === "blocked") (d.gh.pr = prView({ state: "CLOSED" })), await d.round();
      d.views[d.t.id] = { open };
      const merged = { state: "MERGED", mergedAt: new Date(d.clock.now).toISOString() };
      for (const baseRefName of [undefined, null]) {
        d.gh.pr = prView({ ...merged, baseRefName });
        await d.round();
        expect([was, d.task().state, d.db.query("SELECT 1 FROM events WHERE kind IN ('task.bounced', 'alert.gate_failed') OR data LIKE '%merged into%'").all()]).toEqual([was, was, []]);
      }
      d.gh.pr = prView(merged);
      await d.round();
      expect(d.task().state).toBe("done");
    }
  });

test("a PR merged straight into another base is blocked with no gate refusal", async () => {
  const d = gateRig({ autoMerge: "all" });
  d.gh.pr = prView({ state: "MERGED", mergedAt: new Date(d.clock.now).toISOString(), baseRefName: "release" });
  await d.round();
  expect([d.task().state, d.f.calls, d.db.query("SELECT kind FROM events WHERE kind IN ('task.bounced', 'alert.gate_failed')").all()]).toEqual(["blocked", [], []]);
});

test("canceling a blocked worker task whose ticket closed with its PR closed counts as a gate step", async () => {
  const d = gateRig();
  d.gh.pr = prView({ state: "CLOSED" });
  await d.round();
  d.views[d.t.id] = { open: false };
  expect(await d.round()).toBe(1);
  expect(d.task().state).toBe("canceled");
});

test("a worker task blocked on its closed PR is back in review once the PR reopens, done once it merges, and canceled if its ticket closes with the PR closed", async () => {
  const d = gateRig();
  const dep = propose(d.db, d.clock.now, 1, { repo: "acme/web", title: "Follow-up", needs: [1] }).task.id;
  const tracker = adapterIdentity(d.db, d.clock.now, "github");
  d.gh.pr = prView({ state: "CLOSED" });
  await d.round();
  expect(d.task().state).toBe("blocked");
  d.gh.pr = prView();
  await d.round();
  expect(d.task().state).toBe("in_review");
  d.gh.pr = prView({ state: "CLOSED" });
  await d.round();
  d.gh.pr = prView({ state: "MERGED", mergedAt: new Date(d.clock.now).toISOString() });
  d.views[d.t.id] = { open: false };
  expect(follow(d.db, d.clock.now, tracker, 1, "closed")).toBe(false);
  await d.round();
  expect(d.task().state).toBe("done");
  expect(claim(d.db, d.clock.now, d.runner, dep).fence).toBe(1);

  const c = gateRig();
  c.gh.pr = prView({ state: "CLOSED" });
  await c.round();
  c.views[c.t.id] = { open: false };
  expect(follow(c.db, c.clock.now, adapterIdentity(c.db, c.clock.now, "github"), 1, "closed")).toBe(false);
  await c.round();
  expect(c.task().state).toBe("canceled");
});

test("a tracker close seen in review is the gate's: done once its PR merged, so a task that needs it is claimable; canceled unmerged, and reopened with its ticket", async () => {
  const h = setup();
  const dep = propose(h.db, T0, 1, { repo: "acme/web", title: "Follow-up", needs: [1] }).task.id;
  const github = adapterIdentity(h.db, T0, "github");
  h.gh.merged = true;
  expect(follow(h.db, T0, github, 1, "closed")).toBe(false);
  await h.round();
  expect(h.state()).toBe("done");
  expect(claim(h.db, T0, 1, dep).fence).toBe(1);

  const u = setup();
  const gh = adapterIdentity(u.db, T0, "github");
  u.f.tr.view = async () => ({ title: "", body: "", labels: [], open: false });
  await u.round();
  expect(u.state()).toBe("canceled");
  expect(follow(u.db, T0, gh, 1, "ready")).toBe(true);
  expect(findTask(u.db, "T-1")!.state).toBe("open");
});

test("a merge file sent again from the reporting attempt is what the gate judges later heads by", async () => {
  const h = setup("intelligent", assessment);
  h.gh.pr = facts({ additions: 200, deletions: 100, changedFiles: 8 });
  h.gh.files = Array.from({ length: 8 }, (_, i) => ({ filename: `src/${i}.ts`, status: "added", additions: 30, deletions: 0 }));
  const hold = { taskId: 1, ...h.db.query<{ attemptId: number; fence: number }, []>("SELECT attempt_id AS attemptId, fence FROM tasks WHERE id = 1").get()! };
  const critical = JSON.stringify({ ...JSON.parse(assessment), critical: true, reason: "touches billing" });
  report(h.db, T0, 1, { ...hold, outcome: "in_review", merge: critical });
  await h.round();
  expect([h.state(), h.merges(), h.steps()]).toEqual(["in_review", [], [["task.bounced", "agent marked it critical: touches billing"]]]);
  expect(() => report(h.db, T0, 1, { ...hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/8" })).toThrow("not https://github.com/acme/web/pull/8");
  report(h.db, T0, 1, { ...hold, outcome: "in_review", pr: PR, merge: assessment });
  await h.round();
  expect(h.state()).toBe("done");
  expect(() => report(h.db, T0, 1, { ...hold, outcome: "in_review", merge: critical })).toThrow("no longer holds");
});

test("a merge file whose reason holds a token reaches the bounce and its tracker comment redacted", async () => {
  const h = setup("intelligent");
  h.gh.pr = facts({ additions: 200, deletions: 100, changedFiles: 8 });
  h.gh.files = Array.from({ length: 8 }, (_, i) => ({ filename: `src/${i}.ts`, status: "added", additions: 30, deletions: 0 }));
  const held = h.db.query<{ attempt_id: number; fence: number }, []>("SELECT attempt_id, fence FROM tasks WHERE id = 1").get()!;
  const owner = ownerToken(h.db, T0, "nejc");
  const merge = JSON.stringify({ ...JSON.parse(assessment), critical: true, reason: `uses ${FAKE_TOKEN}` });
  const res = await hub(h.db, () => T0).fetch(new Request("http://hub/v1/tasks/T-1/report", { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": "k1" }, body: JSON.stringify({ ...held, outcome: "in_review", pr: PR, merge }) }));
  expect(res.status).toBe(200);
  await h.round();
  expect(h.steps()).toEqual([["task.bounced", "agent marked it critical: uses [redacted]"]]);
  expect([h.f.calls, h.alerts()]).toEqual([[], [refusal("agent marked it critical: uses [redacted]")]]);
});

test("a merge file over its reason cap stays unusable however much redaction would shorten it, so a medium change does not merge", async () => {
  const merged = async (reason: string) => {
    const h = setup("intelligent");
    h.gh.pr = facts({ additions: 200, deletions: 100, changedFiles: 8 });
    h.gh.files = Array.from({ length: 8 }, (_, i) => ({ filename: `src/${i}.ts`, status: "added", additions: 30, deletions: 0 }));
    const held = h.db.query<{ attempt_id: number; fence: number }, []>("SELECT attempt_id, fence FROM tasks WHERE id = 1").get()!;
    const merge = JSON.stringify({ ...JSON.parse(assessment), reason });
    const res = await hub(h.db, () => T0).fetch(new Request("http://hub/v1/tasks/T-1/report", { method: "POST", headers: { authorization: `Bearer ${ownerToken(h.db, T0, "nejc")}`, "idempotency-key": "k1" }, body: JSON.stringify({ ...held, outcome: "in_review", pr: PR, merge }) }));
    expect(res.status).toBe(200);
    await h.round();
    expect(JSON.stringify(h.db.query("SELECT data FROM events").all())).not.toContain(FAKE_TOKEN);
    return h.merges().length > 0;
  };
  expect(await merged(`${"a".repeat(250)} ${FAKE_TOKEN}`)).toBe(true);
  expect(await merged(`${"a".repeat(270)} ${FAKE_TOKEN}`)).toBe(false);
  expect(await merged(`first\n${FAKE_TOKEN}`)).toBe(false);
});

test("checks or labels the forge left unread, or a state it does not name, never merge", async () => {
  const unread = async (raw: object | null) => {
    const h = setup();
    for (const f of ["gh-1.merge", "gh-1.said"]) rmSync(join(root, "acme/web", f), { force: true });
    h.gh.pr = raw as any;
    await h.round();
    return [h.state(), h.merges(), [...h.f.calls, ...h.alerts()], h.logs.filter((l) => l.startsWith("gate T-1 failed")).length];
  };
  const { statusCheckRollup: _c, ...noChecks } = facts();
  const { labels: _l, ...noLabels } = facts();
  for (const raw of [facts({ statusCheckRollup: null }), noChecks, facts({ labels: null }), noLabels, null]) expect(await unread(raw)).toEqual(["in_review", [], [], 1]);
  const { state: _s, ...noState } = facts();
  for (const raw of [facts({ state: "open" }), facts({ state: null }), noState]) expect(await unread(raw)).toEqual(["in_review", [], [refusal("PR is UNKNOWN")], 0]);
});

test("a verifying task stays verifying while its checks are pending or its .tender/ fails to load", async () => {
  const h = setup();
  h.gh.refuse = true;
  await h.round();
  h.gh.pr = facts({ statusCheckRollup: [{ ...greenCheck, status: "IN_PROGRESS", conclusion: null }] });
  await h.round();
  h.gh.noFetch = true;
  h.gh.pr = facts();
  await h.round();
  expect([h.state(), h.steps()]).toEqual(["verifying", [["task.verifying", "autoMerge all"]]]);
  expect(h.logs.some((l) => l.includes("cannot lock ref"))).toBe(true);
});

test("a refusal bounces once even when its tracker comment fails and is retried, and never moves a task claimed again mid-round", async () => {
  const h = setup();
  h.gh.pr = facts({ labels: [{ name: "no-automerge" }] });
  await h.round();
  h.gh.pr = facts({ mergeable: "CONFLICTING" });
  const comment = h.f.tr.comment;
  h.f.tr.comment = async () => Promise.reject(new Error("tracker down"));
  await h.round();
  h.f.tr.comment = comment;
  await h.round();
  expect([h.steps().slice(1), h.f.calls, h.alerts()]).toEqual([[["task.bounced", "PR has merge conflicts"]], [`comment gh-1 not auto-merged: PR has merge conflicts${MARK}`], [refusal(h.steps()[0]![1])]]);

  const r = setup();
  r.f.tr.parked = async () => (r.db.run("UPDATE tasks SET attempt_id = attempt_id + 1"), false);
  await r.round();
  expect([r.state(), r.steps(), r.merges()]).toEqual(["in_review", [], []]);
});

test("a verifying task whose ticket a human parks goes back to in_review with the reason", async () => {
  const h = setup();
  h.gh.refuse = true;
  await h.round();
  h.f.tr.parked = async () => true;
  await h.round();
  await h.round();
  expect([h.state(), h.steps()]).toEqual(["in_review", [["task.verifying", "autoMerge all"], ["task.bounced", "held for a human"]]]);
});

const file = (filename: string, previous_filename?: string) => ({ filename, ...(previous_filename && { previous_filename }), status: previous_filename ? "renamed" : "modified", additions: 1, deletions: 1 });

test("a PR touching paths outside its declared area is bounced with those paths, renames' old paths included", async () => {
  const h = setup("all", undefined, [], { paths: ["src/api/**"], mode: "exclusive" });
  h.gh.files = [file("src/api/x.ts"), file("docs/a.md"), file("src/api/y.ts", "lib/y.ts")];
  expect(await h.round()).toBe(1);
  const why = "outside its declared area: docs/a.md, lib/y.ts";
  expect([h.state(), h.steps(), h.f.calls, h.alerts(), h.merges()]).toEqual(["in_review", [["task.bounced", why]], [], [refusal(why)], []]);
  h.gh.pr = facts({ headRefOid: "b".repeat(40), changedFiles: 2 });
  h.gh.files = [file("src/api/x.ts"), file("src/api/z.ts")];
  await h.round();
  expect(h.state()).toBe("done");
});

test("a PR touching another task's active exclusive area is bounced, even while its checks run, until that area is released", async () => {
  const h = setup();
  const other = propose(h.db, T0, 1, { repo: "acme/web", title: "Rework src", refs: [{ system: "github", externalId: "acme/web#77", kind: "ticket" }] }).task.id;
  claim(h.db, T0, 1, other, { area: { paths: ["src/**"], mode: "exclusive" } });
  const shared = propose(h.db, T0, 1, { repo: "acme/web", title: "Read src" }).task.id;
  claim(h.db, T0, 1, shared, { area: { paths: ["src/a.ts"], mode: "shared" } });
  h.gh.pr = facts({ statusCheckRollup: [{ ...greenCheck, status: "IN_PROGRESS", conclusion: null }] });
  h.gh.files = [file("src/a.ts"), file("README.md")];
  await h.round();
  const why = `inside T-${other}'s area: src/a.ts`;
  expect([h.state(), h.steps(), h.merges()]).toEqual(["in_review", [["task.bounced", why]], []]);
  cancel(h.db, T0, 1, other);
  h.gh.pr = facts({ headRefOid: "b".repeat(40), changedFiles: 2 });
  await h.round();
  expect(h.state()).toBe("done");
});

test("the gate re-reads a PR's files before it merges, so a push after the round's first read is judged too", async () => {
  const h = setup("all", undefined, [], { paths: ["src/**"], mode: "exclusive" });
  let reads = 0;
  const files = h.gh.files;
  Object.defineProperty(h.gh, "files", { get: () => (reads++ ? [...files, file("infra/main.tf")] : files) });
  await h.round();
  expect([h.state(), h.steps(), h.merges()]).toEqual(["in_review", [["task.bounced", "outside its declared area: infra/main.tf"]], []]);
});

// Two tasks in review: T-1 on PR 8 and T-2 on the older PR 7, each green and changing `files[n]`, with `over[n]` in its view.
const pair = (files: Record<number, string[]>, over: Record<number, object> = {}, autoMerge = "all") => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const pr = (id: number) => [8, 7, 9][id - 1]!;
  const tickets = [1, 2, 3].map((id) => ({ ...ticket(id), externalId: `acme/web#${id}` }));
  const enter = (id: number) => {
    propose(db, T0, 1, { repo: "acme/web", title: `Fix thing ${id}`, refs: [{ system: "github", externalId: `acme/web#${id}`, kind: "ticket" }] });
    const c = claim(db, T0, 1, id);
    report(db, T0, 1, { taskId: id, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: `https://github.com/acme/web/pull/${pr(id)}` });
  };
  for (const id of [1, 2]) enter(id);
  const merged = new Set<string>();
  const once = new Set<string>();
  const view = (n: string) => ({ ...facts({ number: Number(n), url: `https://github.com/acme/web/pull/${n}`, headRefName: `agent/gh-${"879".indexOf(n) + 1}`, headRefOid: n.repeat(40), changedFiles: files[Number(n)]?.length ?? 1, ...over[Number(n)] }), ...(merged.has(n) && { state: "MERGED", mergedAt: new Date(T0).toISOString() }) });
  // A PR's head SHA is its number repeated, so a compare names its PR too.
  const fileNo = (a: string[]) => Number(/pulls\/(\d+)\/|\.\.\.(\d)/.exec(a.join(" "))!.slice(1).find(Boolean));
  const { io, cmds } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? ("error" in (over[Number(a[3])] ?? {}) ? { code: 1, err: (over[Number(a[3])] as { error: string }).error } : { out: JSON.stringify(view(a[3]!)) })
    : a[1] === "pr" && a[2] === "merge" ? void merged.add(a[3]!)
    : a[1] === "api" && a[2] === "--paginate" && once.delete(/pulls\/(\d+)\//.exec(a[3]!)![1]!) ? { code: 1, err: "HTTP 502" }
    : listsFiles(a) ? (files[fileNo(a)] ? { out: files[fileNo(a)]!.map((f) => JSON.stringify(file(f))).join("\n") } : { code: 1, err: "boom" })
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const f = fakeTracker({ inReview: tickets, readyToMerge: true });
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge }] });
  const route = (system: string, id: string) => tickets.map((t) => ({ tracker: f.tr, ticket: t })).find((x) => system === "github" && x.ticket.externalId === id);
  return {
    db,
    once,
    third: () => enter(3),
    calls: async (n: number) => {
      const from = cmds.length;
      await gate(db, () => T0, cfg, io, route);
      return cmds.slice(from).filter((c) => new RegExp(`pr \\w+ ${n} |pulls/${n}\\b|${n}{40}`).test(c));
    },
    round: () => gate(db, () => T0, cfg, io, route),
    merges: () => cmds.filter((c) => c.startsWith("gh pr merge")).map((c) => c.split(" ")[3]),
    needs: () => db.query("SELECT task_id, needs_task_id FROM task_needs").values(),
    ready: () => db.query<{ note: string }, []>("SELECT json_extract(payload, '$.note') AS note FROM outbox WHERE op = 'to_ready' ORDER BY id").all().map((o) => o.note),
    linked: () => db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.needs'").all().map((e) => JSON.parse(e.data)),
  };
};

test("two PRs in review that change a path in common get one needs link, older PR first, and the newer one merges only after it", async () => {
  const h = pair({ 7: ["src/a.ts", "src/b.ts"], 8: ["src/a.ts", "docs/x.md"] });
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], ["7"]]);
  expect(h.linked()).toEqual([{ by: "gate", needs: "T-2", paths: ["src/a.ts"] }]);
  expect(findTask(h.db, "T-1")!.state).toBe("in_review");
  expect(h.ready()).toEqual(["ready to merge: https://github.com/acme/web/pull/8; auto-merge waits for #2 (T-2) to merge first"]);
  await h.round();
  await h.round();
  expect([h.needs(), h.linked().length, h.merges()]).toEqual([[[1, 2]], 1, ["7", "8"]]);
  expect(findTask(h.db, "T-1")!.state).toBe("done");

  const apart = pair({ 7: ["src/a.ts"], 8: ["src/b.ts"] });
  await apart.round();
  expect([apart.needs(), apart.merges()]).toEqual([[], ["8", "7"]]);
});

test("under shadow, which merges nothing, ready to merge names no auto-merge wait", async () => {
  const h = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"] }, {}, "shadow");
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], []]);
  expect(h.ready().sort()).toEqual([7, 8].map((n) => `ready to merge: https://github.com/acme/web/pull/${n}`));
});

test("a needs link alone counts as a step, and only the attempt's own open PR orders another", async () => {
  const pending = { statusCheckRollup: [{ ...greenCheck, status: "IN_PROGRESS", conclusion: null }] };
  const both = ["src/a.ts"];
  const waiting = pair({ 7: both, 8: both }, { 7: pending, 8: pending });
  expect(await waiting.round()).toBe(1);
  expect(waiting.needs()).toEqual([[1, 2]]);

  for (const old of [{ state: "CLOSED" }, { headRefName: "agent/gh-9" }, { isCrossRepository: true }, { url: "https://github.com/evil/web/pull/7" }]) {
    const h = pair({ 7: both, 8: both }, { 7: { ...old, ...pending } });
    await h.round();
    expect([h.needs(), h.merges()]).toEqual([[], ["8"]]);
  }

  const off = setup("off");
  await off.round();
  expect(off.cmds.filter((c) => c.includes("/files"))).toEqual([]);
});

test("a closed PR that opens again never merges in one round with a PR it overlaps, older first", async () => {
  const both = { 7: ["src/a.ts"], 8: ["src/a.ts"] };
  for (const n of [7, 8]) {
    const over: Record<number, object> = { 7: { isDraft: true }, 8: { isDraft: true }, [n]: { state: "CLOSED" } };
    const h = pair(both, over);
    await h.round();
    expect(findTask(h.db, n === 7 ? "T-2" : "T-1")!.state).toBe("blocked");
    over[7] = over[8] = {};
    await h.round();
    expect([h.needs(), h.merges()]).toEqual([[[1, 2]], ["7"]]);
    await h.round();
    expect(h.merges()).toEqual(["7", "8"]);
  }
});

// Two linked PRs, then the older (PR 7, T-2) is closed after `before` and the newer one's checks pass.
const PENDING = { statusCheckRollup: [{ ...greenCheck, status: "IN_PROGRESS", conclusion: null }] };
const OLDER = "https://github.com/acme/web/pull/7";
const closing = async (before: (h: ReturnType<typeof pair>, over: Record<number, object>) => unknown = () => {}) => {
  const over: Record<number, object> = { 7: PENDING, 8: PENDING };
  const h = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"], 9: ["src/a.ts"] }, over);
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], []]);
  await before(h, over);
  over[7] = { state: "CLOSED" };
  over[8] = {};
  return { h, over, events: () => h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n };
};

const session = (h: ReturnType<typeof pair>) => h.db.run("UPDATE attempts SET session = 1 WHERE task_id = 2");
const intake = (h: ReturnType<typeof pair>, state: "open" | "closed", draft = false) => linkPr(h.db, T0, 1, { repo: "acme/web", url: OLDER, state, branch: "agent/gh-2", draft, onBase: true }, () => {});
const intakeCloses = (h: ReturnType<typeof pair>) => (session(h), expect(intake(h, "closed")).toBe(true));
const closes: Record<string, Parameters<typeof closing>[0]> = {
  "in review": undefined,
  verifying: (h) => h.db.run("UPDATE tasks SET state = 'verifying' WHERE id = 2"),
  "in an unclaimed feedback round": async (h, over) => {
    over[7] = { statusCheckRollup: [greenCheck, red] };
    await h.round();
    expect(findTask(h.db, "T-2")!.state).toBe("open");
  },
  "in a claimed feedback round": async (h, over) => {
    over[7] = { statusCheckRollup: [greenCheck, red] };
    await h.round();
    claim(h.db, T0, 1, 2);
  },
  "a session's, in review": session,
  "a session's, blocked by intake first": intakeCloses,
  "a session's, blocked by intake and reopened by its owner first": (h) => (intakeCloses(h), reopen(h.db, T0, 1, 2)),
};
for (const [how, before] of Object.entries(closes))
  test(`a link the gate made stops holding the newer PR once the older one is closed: ${how}`, async () => {
    const { h, over } = await closing(before);
    over[8] = PENDING;
    // The release alone is a step, so the hub wakes a claim it freed.
    if (how.endsWith("first")) expect(await h.round()).toBe(1);
    over[8] = {};
    await h.round();
    expect([h.needs(), h.merges()]).toEqual([[], ["8"]]);
  });

for (const [how, before] of [["a worker's", undefined], ["a session's, once intake sees it", intakeCloses]] as const)
  test(`the wait comes back when the closed older PR is reopened before the newer one merged, and idle rounds add no events: ${how}`, async () => {
    const { h, over, events } = await closing(before);
    over[8] = PENDING;
    await h.round();
    expect(h.needs()).toEqual([]);
    const idle = events();
    await h.round();
    expect([await h.round(), events()]).toEqual([0, idle]);
    over[7] = PENDING;
    over[8] = {};
    if (before) expect(intake(h, "open")).toBe(true);
    await h.round();
    expect([h.needs(), h.linked().length, h.merges()]).toEqual([[[1, 2]], 2, []]);
    const back = events();
    await h.round();
    expect([events(), h.merges()]).toEqual([back, []]);
  });

test("an older PR read as closed that opens again within the round waits for the next one", async () => {
  const { h, over } = await closing();
  let views = 0;
  // The fake reads `over[7]` twice a view.
  Object.defineProperty(over, 7, { get: () => (views++ < 2 ? { state: "CLOSED" } : {}) });
  await h.round();
  expect(h.merges()).toEqual(["8"]);
  await h.round();
  expect(h.merges()).toEqual(["8", "7"]);
});

test("an older task the gate does not judge is read once a round, only while its link stands and both tasks are unfinished", async () => {
  const blocked = async () => {
    const c = await closing((h) => (session(h), intake(h, "open", true)));
    c.over[7] = { isDraft: true };
    c.over[8] = PENDING;
    expect(await c.h.calls(7)).toEqual([expect.stringMatching(/^gh pr view 7 /)]);
    return c;
  };
  const { h, over } = await blocked();
  over[7] = { state: "CLOSED" };
  expect((await h.calls(7)).length).toBe(1);
  expect([h.needs(), await h.calls(7)]).toEqual([[], []]);
  for (const id of [1, 2]) {
    const c = await blocked();
    cancel(c.h.db, T0, 1, id);
    expect([c.h.needs(), await c.h.calls(7)]).toEqual([[[1, 2]], []]);
  }
});

test("an older task the gate does not judge holds and links no third PR, readable or not", async () => {
  const older = { draft: { isDraft: true }, unread: { error: "HTTP 502" } };
  for (const [how, view] of Object.entries(older)) {
    const { h, over } = await closing((h) => (session(h), intake(h, "open", true)));
    over[7] = view;
    over[8] = { error: "GraphQL: Could not resolve to a PullRequest with the number of 8." };
    h.third();
    await h.round();
    expect([how, h.needs(), h.merges()]).toEqual([how, [[1, 2]], ["9"]]);
  }
});

test("a released newer PR's feedback round can be claimed", async () => {
  const { h, over } = await closing();
  over[8] = { statusCheckRollup: [greenCheck, red] };
  await h.round();
  expect(claim(h.db, T0, 1, 1).task.state).toBe("claimed");
});

test("a declared dependency still holds the newer PR after the older one is closed", async () => {
  const over: Record<number, object> = { 7: { state: "CLOSED" } };
  const h = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"] }, over);
  h.db.run("INSERT INTO task_needs VALUES (1, 2)");
  await h.round();
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], []]);
  const unjudged = pair({ 7: ["src/a.ts"], 8: ["src/b.ts"] });
  unjudged.db.run("INSERT INTO task_needs VALUES (1, 2)");
  intakeCloses(unjudged);
  expect([await unjudged.calls(7), unjudged.needs(), unjudged.merges()]).toEqual([[], [[1, 2]], []]);
});

test("a declared dependency stays when its task also has a link the gate made", async () => {
  const over: Record<number, object> = { 8: { isDraft: true } };
  const h = pair({ 7: ["src/b.ts"], 8: ["src/a.ts"], 9: ["src/a.ts"] }, over);
  h.third();
  h.db.run("INSERT INTO task_needs VALUES (3, 2)");
  over[7] = { state: "CLOSED" };
  await h.round();
  await h.round();
  expect([h.needs().sort(), h.merges()]).toEqual([[[3, 1], [3, 2]], []]);
});

test("a link the gate made holds while the older PR is anything but read as closed", async () => {
  const held: [object, ((h: ReturnType<typeof pair>) => unknown)?][] = [
    [{ isDraft: true }],
    [{ isDraft: true }, (h) => (session(h), intake(h, "open", true))],
    [{ labels: [{ name: "no-automerge" }] }],
    [{ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }],
    [{ statusCheckRollup: [greenCheck, red] }],
    [{ state: "MERGED", mergedAt: "2020-01-01T00:00:00Z" }],
    [{ state: "SOMETHING" }],
    [{ state: "CLOSED", headRefName: "agent/gh-9" }],
    [{ error: "HTTP 502" }],
    [{ error: "GraphQL: Could not resolve to a PullRequest with the number of 7." }],
  ];
  for (const [older, before] of held) {
    const { h, over } = await closing(before);
    over[7] = older;
    await h.round();
    await h.round();
    expect([older, h.needs(), h.merges()]).toEqual([older, [[1, 2]], []]);
  }
});

test("a PR reaching review while an older overlapping one is in a feedback round needs it, and the round stays claimable", async () => {
  const files = { 7: ["src/a.ts"], 8: ["src/b.ts"] };
  const over: Record<number, object> = { 7: { statusCheckRollup: [greenCheck, red] }, 8: { isDraft: true } };
  const h = pair(files, over);
  await h.round();
  expect(findTask(h.db, "T-2")!.state).toBe("open");
  files[8] = ["src/a.ts"];
  over[8] = {};
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], []]);
  expect(claim(h.db, T0, 1, 2).task.state).toBe("claimed");
});

test("a newer PR waits while the older one's file list is unread, without a lasting link", async () => {
  const files: Record<number, string[]> = { 8: ["src/a.ts"] };
  const h = pair(files);
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[], []]);
  files[7] = ["src/b.ts"];
  await h.round();
  expect(h.merges().sort()).toEqual(["7", "8"]);
});

test("the newer PR waits too when its own file list is unread as the round starts", async () => {
  const h = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"] });
  h.once.add("8");
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[], ["7"]]);

  // An older PR that is closed cannot overlap anything.
  const closed = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"] }, { 7: { state: "CLOSED" } });
  closed.once.add("8");
  await closed.round();
  expect(closed.merges()).toEqual(["8"]);
});

test("a newer PR waits while the older one cannot be viewed, but not behind a PR number that does not exist", async () => {
  const both = { 7: ["src/a.ts"], 8: ["src/a.ts"] };
  const down = pair(both, { 7: { error: "HTTP 502" } });
  await down.round();
  expect(down.merges()).toEqual([]);
  const gone = pair(both, { 7: { error: "GraphQL: Could not resolve to a PullRequest with the number of 7." } });
  await gone.round();
  expect(gone.merges()).toEqual(["8"]);
});

test("an unread PR holds no newer one that its own task already needs, so neither waits on the other", async () => {
  const h = pair({ 7: ["src/a.ts"], 8: ["src/a.ts"] }, { 7: { error: "HTTP 502" } });
  h.db.run("INSERT INTO task_needs VALUES (2, 1)");
  await h.round();
  expect(h.merges()).toEqual(["8"]);
});

test("PR number 0 names no PR, so it is never read as one that could hold others", () => {
  expect(forgeOf("acme/web").prNumber("acme/web", "https://github.com/acme/web/pull/0")).toBeUndefined();
});

test("a feedback round starts while the gate's link still orders its PR after an older one, and the merge order stays", async () => {
  const { h, over } = await closing();
  over[7] = PENDING;
  over[8] = { statusCheckRollup: [greenCheck, red] };
  await h.round();
  const t = () => findTask(h.db, "T-1")!;
  const blocks = () => holds(h.db, T0, t(), { pace: {}, ticketHold: () => undefined });
  expect([t().state, h.needs(), blocks()]).toEqual(["open", [[1, 2]], []]);
  h.db.run("INSERT INTO task_needs VALUES (1, 3)");
  propose(h.db, T0, 1, { repo: "acme/web", title: "Declared first" });
  expect(blocks()).toEqual([{ code: "needs_open", text: "T-1 needs T-3 (open) to be done, failed or canceled first" }]);
  expect(() => claim(h.db, T0, 1, 1)).toThrow("T-1 needs a task that is not done, failed or canceled");
  cancel(h.db, T0, 1, 3);
  const g = claimNext(h.db, T0, 1, { repos: ["*"] })!;
  expect(g.task.id).toBe(1);
  over[8] = {};
  report(h.db, T0, 1, { taskId: 1, attemptId: g.attemptId, fence: g.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/8" });
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2], [1, 3]], []]);
  over[7] = {};
  await h.round();
  await h.round();
  expect(h.merges()).toEqual(["7", "8"]);
});

test("a link the gate made neither shortens the wait the queue shows nor raises need_closed at the claim", async () => {
  const { h, over } = await closing();
  over[7] = PENDING;
  over[8] = { statusCheckRollup: [greenCheck, red] };
  await h.round();
  expect([findTask(h.db, "T-1")!.state, h.needs()]).toEqual(["open", [[1, 2]]]);
  h.db.run("UPDATE tasks SET updated_at = ? WHERE id = 2", [T0 + 3_600_000]);
  const waits = queue(h.db, T0 + 7_200_000, { identityId: 1, scopes: { repos: ["*"] } as never }, { pace: () => ({}), ticketHold: () => undefined });
  expect(waits.repos["acme/web"]).toEqual({ ready: 1, oldest_ready_ms: 7_200_000 });
  cancel(h.db, T0, 1, 2);
  claim(h.db, T0, 1, 1);
  expect(h.db.query("SELECT 1 FROM events WHERE kind = 'alert.need_closed'").all()).toEqual([]);
});

test("a PR in a feedback round gets no link as the newer one, so its round stays claimable until it is back in review", async () => {
  const files = { 7: ["src/b.ts"], 8: ["src/a.ts"] };
  const over: Record<number, object> = { 7: { isDraft: true }, 8: { statusCheckRollup: [greenCheck, red] } };
  const h = pair(files, over);
  await h.round();
  expect(findTask(h.db, "T-1")!.state).toBe("open");
  files[7] = ["src/a.ts"];
  await h.round();
  expect(h.needs()).toEqual([]);
  const g = claim(h.db, T0, 1, 1);
  over[8] = {};
  report(h.db, T0, 1, { taskId: 1, attemptId: g.attemptId, fence: g.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/8" });
  await h.round();
  expect([h.needs(), h.merges()]).toEqual([[[1, 2]], []]);
});

test("no route lets an agent, node or adapter token set a task to verifying or done", async () => {
  const done = { outcome: "done", op: "done", state: "done", reason: "done", kind: "done", body: "done", note: "done", url: "https://x/done", event_id: 1, repo: "acme/web", title: "done", system: "done", external_id: "done", merge: assessment };
  for (const kind of ["agent", "node", "adapter"] as const) {
    const probe = hub(memoryDb()).routes.filter((r) => r.method === "POST");
    expect(probe.length).toBeGreaterThan(10);
    for (const r of probe) {
      const db = memoryDb();
      const api = hub(db, () => T0);
      const owner = ownerToken(db, T0, "nejc");
      const token = kind === "agent" ? redeem(db, T0, newAgent(db, T0, "a")).token : ownerToken(db, T0, "x");
      if (kind !== "agent") db.run("UPDATE identities SET kind = ? WHERE id = ?", [kind, authenticate(db, T0, token).identityId]);
      propose(db, T0, 1, { repo: "acme/web", title: "Fix", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
      const send = async (path: string, body: object, bearer = token) =>
        (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).text().then((t) => JSON.parse(t || "{}"));
      const held = await send("/v1/tasks/T-1/claim", {});
      const body: Record<string, unknown> = { ...done, attempt_id: held.attempt_id, fence: held.fence };
      let res = await send(r.path.replace(":id", "T-1"), body);
      // A route refuses a body whole for a key it does not take, so those go until its own checks are reached.
      for (let m; (m = /^"(\w+)" is not a key of this body/.exec(res.message)); res = await send(r.path.replace(":id", "T-1"), body)) delete body[m[1]!];
      if (r.path.endsWith("/report")) expect(res.error).toBe("bad_outcome");
      if (r.path.endsWith("/tracker")) expect(res.error).toBe("bad_request");
      await send("/v1/tasks/T-1/reopen", {}, owner);
      expect(db.query<{ state: string }, []>("SELECT state FROM tasks").all().map((t) => t.state)).not.toContainAnyValues(["verifying", "done"]);
      expect(db.query("SELECT 1 FROM events WHERE kind IN ('task.verifying', 'task.done')").all()).toEqual([]);
    }
  }
});

test("a reported PR must be an https URL", async () => {
  const db = memoryDb();
  const api = hub(db, () => T0);
  const token = ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix" });
  const send = async (path: string, body: object) => (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).json();
  const held = await send("/v1/tasks/T-1/claim", {});
  expect(await send("/v1/tasks/T-1/report", { attempt_id: held.attempt_id, fence: held.fence, outcome: "in_review", pr: `${PR}\nforged log line` })).toMatchObject({ error: "bad_request", message: "pr must be an https URL" });
});

test("a reported head must be a commit SHA, and is kept on the report's event", async () => {
  const db = memoryDb();
  const api = hub(db, () => T0);
  const token = ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix" });
  const send = async (path: string, body: object) => (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).json();
  const held = await send("/v1/tasks/T-1/claim", {});
  const done = { attempt_id: held.attempt_id, fence: held.fence, outcome: "in_review", pr: PR };
  for (const head of ["main", "a".repeat(39), "A".repeat(40), `${"a".repeat(40)}\n`]) expect([head, await send("/v1/tasks/T-1/report", { ...done, head })]).toEqual([head, expect.objectContaining({ error: "bad_request", message: "head must be a commit SHA" })]);
  const heads = () => db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.in_review' ORDER BY id").all().map((e) => JSON.parse(e.data).head);
  await send("/v1/tasks/T-1/report", { ...done, head: "a".repeat(40) });
  await send("/v1/tasks/T-1/report", { ...done, head: "b".repeat(40) });
  await send("/v1/tasks/T-1/report", done);
  expect(heads()).toEqual(["a".repeat(40), "b".repeat(40), "b".repeat(40)]);
});

test("Tracker.done has one call site outside the adapters: the gate's", () => {
  const top = join(import.meta.dir, "..");
  const files = ["tender.ts", ...readdirSync(join(top, "src"), { recursive: true, encoding: "utf8" }).map((f) => join("src", f))].filter((f) => f.endsWith(".ts") && !f.startsWith("src/trackers/"));
  const sites = files.flatMap((f) => [...readFileSync(join(top, f), "utf8").matchAll(/[\w.]+\.done\(/g)].map((m) => `${relative(".", f)}: ${m[0]}`));
  // The others are a feed waiter, not a tracker.
  expect(sites.sort()).toEqual(["src/hub/api.ts: w.done(", "src/hub/api.ts: w.done(", "src/hub/gate.ts: tr.done("]);
});

test("a gate comment carries the hub marker, so intake never reads it back as a tracker comment", async () => {
  const h = setup();
  h.gh.pr = facts({ statusCheckRollup: [{ ...red, name: "test" }] });
  h.gh.base = [{ ...red, name: "test" }];
  await h.round();
  const body = h.f.calls[0]!.slice("comment gh-1 ".length);
  expect(fromHub(body)).toBe(true);
});

test("a task whose ticket route throws is skipped with a log and keeps its ref; the round judges the other tasks", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  const c = claim(h.db, T0, 1, 2);
  report(h.db, T0, 1, { taskId: 2, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/8" });
  const route = (system: string, externalId: string) => {
    if (externalId === "acme/web#2") throw new Error("plugin ticket() failed");
    return system === "github" && externalId === "acme/web#1" ? { tracker: h.f.tr, ticket: t1() } : undefined;
  };
  expect(await h.round(route)).toBe(2);
  expect([h.state(), findTask(h.db, "T-2")!.state]).toEqual(["done", "in_review"]);
  expect(h.logs).toContain("gate T-2: skipped, its ticket github:acme/web#2 failed to route: plugin ticket() failed");
  expect(h.db.query("SELECT system, external_id FROM external_refs WHERE task_id = 2 AND kind = 'ticket'").all()).toEqual([{ system: "github", external_id: "acme/web#2" }]);
});

// A tracker with a Ready to merge status; the gate's moves wait in the outbox.
const readyMoves = (h: ReturnType<typeof setup>) => void ((h.f.tr as { toReadyToMerge?: unknown }).toReadyToMerge = async () => {});
const queued = (h: ReturnType<typeof setup>) => h.db.query<{ op: string }, []>("SELECT op FROM outbox WHERE op IN ('to_ready', 'to_review')").all().map((r) => r.op);

test("Ready to merge: a check held as base noise is still red, so the PR is not promoted", async () => {
  const h = setup();
  readyMoves(h);
  h.gh.pr = facts({ statusCheckRollup: [{ ...red, name: "test" }] });
  h.gh.base = [{ ...red, name: "test" }];
  await h.round();
  expect(queued(h)).toEqual([]);
});

test("a refused PR whose checks the forge leaves unread is judged without an error, and neither gains nor loses Ready to merge", async () => {
  for (const over of [{ isDraft: true }, { labels: [{ name: "no-automerge" }] }]) {
    const h = setup();
    readyMoves(h);
    h.gh.pr = facts({ ...over, statusCheckRollup: null });
    await h.round();
    expect([h.logs.filter((l) => l.includes("unread")), queued(h)]).toEqual([[], []]);
  }
  const h = setup();
  readyMoves(h);
  h.gh.pr = facts({ labels: [{ name: "no-automerge" }] });
  await h.round();
  const promoted = queued(h);
  expect(promoted).toHaveLength(1);
  h.gh.pr = facts({ labels: [{ name: "no-automerge" }], statusCheckRollup: null });
  await h.round();
  expect([h.logs.filter((l) => l.includes("unread")), queued(h)]).toEqual([[], promoted]);
});

test("Ready to merge: review required holds nothing back when trust turns auto-merge off for every changed file", async () => {
  repoFiles["config.yaml"] = 'trust:\n  - { paths: ["src/**"], autoMerge: off }\n';
  const h = setup();
  readyMoves(h);
  h.gh.pr = facts({ reviewDecision: "REVIEW_REQUIRED" });
  await h.round();
  expect(queued(h)).toEqual(["to_ready"]);
});

test("auto-merge waits for allowlisted feedback on a green PR, debouncing or not, and opens a round instead", async () => {
  const comment = (ago: number) => facts({ comments: [{ id: "c1", author: { login: "op" }, body: "rename foo", createdAt: new Date(T0 - ago).toISOString() }], reviews: [] });
  const h = setup("all", undefined, [], undefined, { feedbackAuthors: ["op"] });
  h.gh.pr = comment(30_000);
  await h.round();
  expect([h.state(), h.merges(), h.logs.filter((l) => l.includes("failed"))]).toEqual(["in_review", [], []]);
  h.gh.pr = comment(600_000);
  const events: [string, unknown][] = [];
  h.io.event = (kind, _repo, _ticket, data) => void events.push([kind, data]);
  expect(await h.round()).toBe(1);
  expect([h.state(), h.merges(), events.filter(([k]) => k === "feedback-round")]).toEqual(["open", [], [["feedback-round", { pr: PR, task: "T-1", comments: ["c1"] }]]]);
});

test("a verifying task is not merged again over new feedback: it goes back to review, and the next round opens a round", async () => {
  const comment = facts({ comments: [{ id: "c1", author: { login: "op" }, body: "rename foo", createdAt: new Date(T0 - 600_000).toISOString() }], reviews: [] });
  const h = setup("all", undefined, [], undefined, { feedbackAuthors: ["op"] });
  h.db.run("UPDATE tasks SET state = 'verifying'");
  h.gh.pr = comment;
  await h.round();
  expect([h.state(), h.merges()]).toEqual(["in_review", []]);
  await h.round();
  expect([h.state(), h.merges()]).toEqual(["open", []]);
});

// Runs `round` with the gate's limit for one read cut to 5 ms.
const impatient = async (round: () => Promise<unknown>) => {
  const real = globalThis.setTimeout;
  const cut = spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms: number) => real(f, ms === BLOCKER_READ_MS ? 5 : ms)) as never);
  try {
    await round();
  } finally {
    cut.mockRestore();
  }
};

test("a tracker that does not answer costs the round one wait, not one for each of its tickets", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 2", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  const c = claim(h.db, T0, 1, 2);
  report(h.db, T0, 1, { taskId: 2, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR.replace("7", "8") });
  let views = 0;
  h.f.tr.view = () => (views++, new Promise(() => {}));
  await impatient(() => h.round((system, id) => (system === "github" ? { tracker: h.f.tr, ticket: { ...t1(), externalId: id } } : undefined)));
  expect(views).toBe(1);
  expect(h.logs).toEqual(expect.arrayContaining(["gate T-1 failed: no answer in 15 s", "gate T-2: skipped, github did not answer earlier in this round"]));
  expect(h.merges()).toEqual([]);
});

test("a tracker that falls silent right before the merge holds it, and a parent task whose children are done waits for the next round", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Plan it", kind: PLANNER, refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  claim(h.db, T0, 1, 2);
  propose(h.db, T0, 1, { repo: "acme/web", title: "Part one" });
  h.db.run("UPDATE tasks SET state = 'in_review' WHERE id = 2");
  h.db.run("UPDATE tasks SET state = 'done', parent_id = 2 WHERE id = 3");
  const route = (system: string, id: string) => (system === "github" ? { tracker: h.f.tr, ticket: { ...t1(), externalId: id } } : undefined);
  const view = h.f.tr.view;
  let views = 0;
  h.f.tr.view = (t) => (++views === 2 ? new Promise(() => {}) : view(t));
  await impatient(() => h.round(route));
  expect([views, h.merges(), h.state(), h.f.calls]).toEqual([2, [], "in_review", []]);
  expect(h.logs).toEqual(expect.arrayContaining(["gate T-1 failed: no answer in 15 s", "gate T-2: skipped, github did not answer earlier in this round"]));
  await h.round(route);
  expect(h.db.query("SELECT state FROM tasks WHERE id < 3").values()).toEqual([["done"], ["done"]]);
});

test("a tracker that falls silent on a reopened PR's ticket merges nothing that round, and the next one goes on", async () => {
  const h = setup();
  h.gh.pr = { ...facts(), state: "CLOSED" } as never;
  await h.round();
  expect(h.state()).toBe("blocked");
  h.gh.pr = facts();
  const view = h.f.tr.view;
  let views = 0;
  h.f.tr.view = (t) => (++views === 1 ? new Promise(() => {}) : view(t));
  await impatient(() => h.round());
  expect([views, h.merges()]).toEqual([1, []]);
  await h.round();
  expect([h.merges().length, h.state()]).toEqual([1, "done"]);
});

test("a pause set and lifted while the gate looks is not kept as a label's hold", async () => {
  const h = setup("all");
  // The gate's own record of the pause lifts it, so nothing later in the round sees one.
  h.db.run("CREATE TRIGGER lift AFTER UPDATE OF feedback_cursor ON tasks WHEN new.paused BEGIN UPDATE tasks SET paused = 0 WHERE id = new.id; END");
  let looks = 0;
  answer(h, (a) => (a[1] === "pr" && a[2] === "view" && !looks++ ? (h.db.run("UPDATE tasks SET paused = 1"), undefined) : undefined));
  await h.round(() => ({ tracker: h.f.tr, ticket: t1(), label: "needs-human" }));
  const t = findTask(h.db, "T-1")!;
  expect([t.paused, JSON.parse(t.feedback_cursor!).gate.held]).toEqual([0, "pause"]);
});

test("a store that fails while the gate looks costs that ticket only: both failures are logged and the round goes on", async () => {
  const h = setup("intelligent");
  answer(h, (a) => (a[1] === "pr" && a[2] === "view" ? { code: 1, err: "HTTP 502" } : undefined));
  h.db.run("CREATE TRIGGER full BEFORE UPDATE OF feedback_cursor ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await h.round();
  expect(h.logs.filter((l) => l.startsWith("gate T-1")).slice(-2)).toEqual(["gate T-1 failed: gh pr view: HTTP 502", "gate T-1: its verdict was not stored: disk full"]);
});

test("why quotes the gate's last look at a PR: a pending check, a park, shadow mode, and a failed look", async () => {
  const pending = { statusCheckRollup: [{ ...greenCheck, status: "IN_PROGRESS", conclusion: null }] };
  const said = (h: ReturnType<typeof setup>) => why(h.db, T0, findTask(h.db, "T-1")!, "acme/web", { viewer: 1, pace: {} }).reasons.filter((r) => r.code === "gate").map((r) => r.text.replace(/^the gate's last look, at \S+?(?: on commit \w{12})?: /, ""));
  const h = setup("intelligent");
  h.gh.files = [{ filename: "package.json", status: "modified", additions: 10, deletions: 5 }];
  await h.round();
  expect(said(h)).toEqual(["not auto-merged: touches critical path package.json"]);
  h.gh.files = [{ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }];
  h.gh.pr = facts({ ...pending, headRefOid: "b".repeat(40) });
  await h.round();
  expect(said(h)).toEqual(["not merged yet: checks pending or mergeability unknown"]);
  answer(h, (a) => (a[1] === "pr" && a[2] === "view" ? { code: 1, err: "HTTP 502" } : undefined));
  await h.round();
  expect(said(h)).toEqual([expect.stringMatching(/^its last look failed: .*HTTP 502/)]);

  const shadow = setup("shadow");
  await shadow.round();
  expect(said(shadow)).toEqual(["shadow mode never merges, so a person must (it would auto-merge: small change)"]);
  const off = setup("off");
  await off.round();
  expect(said(off)).toEqual(["autoMerge is off, so a person must merge it"]);
  const parked = setup();
  parked.f.tr.parked = async () => true;
  await parked.round();
  expect(said(parked)).toEqual(["held for a human: no merge and no feedback round until it is unparked"]);

  const both = setup("all", undefined, ["needs-human"]);
  const labelled = (system: string, externalId: string) => (system === "github" && externalId === "acme/web#1" ? { tracker: both.f.tr, ticket: t1(), label: "needs-human" } : undefined);
  both.f.tr.parked = async () => true;
  await both.round(labelled);
  expect(said(both)).toEqual(["held for a human: no merge and no feedback round until the needs-human label is removed"]);
  both.db.run("UPDATE tasks SET paused = 1");
  await both.round(labelled);
  expect(said(both)).toEqual(["held for a human: no merge and no feedback round until it is unparked (`tender task unpark T-1`) and the needs-human label is removed"]);
  both.f.tr.view = async () => ({ title: "", body: "", labels: [], open: true });
  both.f.tr.parked = async () => false;
  await both.round(labelled);
  expect(said(both)).toEqual(["held for a human: no merge and no feedback round until it is unparked (`tender task unpark T-1`)"]);

  const pushed = setup("intelligent");
  pushed.gh.files = [{ filename: "package.json", status: "modified", additions: 10, deletions: 5 }];
  const cursor = () => JSON.parse(pushed.db.query<{ c: string }, []>("SELECT feedback_cursor AS c FROM tasks").get()!.c).gate;
  await pushed.round();
  expect(cursor()).toMatchObject({ at: T0, head: "a".repeat(40) });
  pushed.gh.pr = facts({ headRefOid: "b".repeat(40) });
  await pushed.round();
  expect(cursor().head).toBe("b".repeat(40));
});
