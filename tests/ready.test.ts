import { expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pr } from "../src/forges/forge";
import { prReady } from "../src/review/merge";
import { reviewLimit, startLimits } from "../src/ui/status";
import { github } from "../src/trackers/github";
import { IN_REVIEW_FILE } from "../src/session/windows";
import { linear } from "../src/trackers/linear";
import type { Ticket } from "../src/types";
import { readyHead } from "../src/hub/outbox";
import { config, fakeIo, gateRig, hubTracker as fakeTracker, gh, lin, noPr, prView, src, ticket, two, useTempRoot, withLinearKey, hubPass as pass, tenderFixture } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";

test("prReady: open, not a draft, mergeable, green checks and no changes requested", () => {
  const green = { name: "test", state: "success" } as const;
  const pr = (over: Partial<Pr> = {}): Pr => ({ number: 7, url: URL, state: "open", draft: false, fork: false, base: "main", baseSha: "f", headSha: "a", mergeable: "yes", mergeState: "clean", additions: 1, deletions: 0, changedFiles: 1, checks: [green], labels: [], talk: [], ...over });
  expect(prReady(pr())).toBe(true);
  expect(prReady(pr({ checks: [] }))).toBe(true);
  expect(prReady(pr({ checks: [{ ...green, state: "neutral" }] }))).toBe(true);
  for (const over of [{ state: "closed" }, { draft: true }, { mergeable: "unknown" }, { mergeable: "no" }, { review: "changes" }, { checks: [green, { ...green, state: "pending" }] }, { checks: [{ ...green, state: "failed" }] }, { checks: undefined }] as Partial<Pr>[])
    expect(prReady(pr(over))).toBe(false);
});

test("ready to merge: the hub's verdict reaches the tracker once per head; a draft moves it back", async () => {
  const d = gateRig({ readyToMerge: true });
  await d.round();
  await d.round();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
  d.gh.pr = prView({ headRefOid: "b", isDraft: true });
  await d.round();
  await d.round();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is a draft: ${URL}`]);
  d.gh.pr = prView({ headRefOid: "b" });
  await d.round();
  expect(d.f.calls.at(-1)).toBe(`ready gh-1 ready to merge: ${URL}`);
  expect(d.db.query("SELECT op FROM outbox WHERE done_at IS NULL").all()).toEqual([]);
});

test("ready to merge: the hub's last move says the ticket is in Ready to merge", async () => {
  const d = gateRig({ readyToMerge: true });
  await d.round();
  expect(readyHead(d.db, 1)).toBe("a");
  d.gh.pr = prView({ isDraft: true });
  await d.round();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is a draft: ${URL}`]);
  expect(readyHead(d.db, 1)).toBeNull();
});

test("ready to merge: new commits on a clean PR move it back, then the new head moves it again", async () => {
  const d = gateRig({ readyToMerge: true });
  await d.round();
  d.gh.pr = prView({ headRefOid: "b" });
  await d.round();
  await d.round();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new commits: ${URL}`, `ready gh-1 ready to merge: ${URL}`]);
  expect(readyHead(d.db, 1)).toBe("b");
});

test("ready to merge: held back by each unmet condition; new feedback moves it back as it opens a round", async () => {
  for (const over of [{ isDraft: true }, { mergeable: "CONFLICTING" }, { reviewDecision: "CHANGES_REQUESTED" }, { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] }]) {
    const d = gateRig({ readyToMerge: true });
    d.gh.pr = prView(over);
    await d.round();
    expect(d.f.calls).toEqual([]);
  }
  const d = gateRig({ readyToMerge: true });
  await d.round();
  d.gh.pr = prView({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - 600_000).toISOString() }] });
  await d.round();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new feedback: ${URL}`]);
});

test("ready to merge: feedback that parks the ticket moves it back too, on a red head someone else pushed and at the rounds limit", async () => {
  const red = { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }], headRefOid: "b" };
  const foreign = gateRig({ readyToMerge: true });
  await foreign.round();
  foreign.gh.pr = prView(red);
  await foreign.round();
  await foreign.round();
  expect(foreign.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new feedback: ${URL}`, "park gh-1", expect.stringContaining("comment gh-1 PR feedback waiting: ")]);
  expect([readyHead(foreign.db, 1), foreign.t.labels]).toEqual([null, expect.arrayContaining(["needs-human"])]);

  const cap = gateRig({ readyToMerge: true, maxRounds: 1 });
  await cap.round();
  cap.db.run("UPDATE tasks SET feedback_cursor = json_set(feedback_cursor, '$.rounds', 1) WHERE id = 1");
  cap.gh.pr = prView({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - 600_000).toISOString() }] });
  await cap.round();
  expect(cap.f.calls.slice(1)).toEqual([`review gh-1 back in review, new feedback: ${URL}`, "park gh-1", expect.stringContaining("comment gh-1 PR feedback stopped after 1 round on")]);
});

test("ready to merge: a ticket whose tracker has no Ready to merge status queues nothing", async () => {
  const d = gateRig({ readyToMerge: false });
  await d.round();
  expect(d.f.calls).toEqual([]);
  expect(d.db.query("SELECT op FROM outbox WHERE op = 'to_ready'").all()).toEqual([]);
});

test("github: moves to and from Ready to merge swap the labels", async () => {
  const { io, cmds } = fakeIo();
  const tr = github(gh(), io, ["acme/web"]);
  const t = { ...ticket(8), repo: "acme/web" };
  await tr.toReadyToMerge!(t, "ready to merge: x");
  await tr.toReview({ ...t, readyToMerge: true }, "back in review, new commits: x");
  await tr.toReview(t, "PR: x");
  expect(cmds.filter((c) => /issue (edit|comment)/.test(c))).toEqual([
    "gh issue edit 8 --repo acme/web --add-label ready-to-merge --remove-label in-review",
    "gh issue comment 8 --repo acme/web --body tender: ready to merge: x",
    "gh issue edit 8 --repo acme/web --add-label in-review --remove-label ready-to-merge",
    "gh issue comment 8 --repo acme/web --body tender: back in review, new commits: x",
    "gh issue edit 8 --repo acme/web --add-label in-review --remove-label in-progress",
    "gh issue comment 8 --repo acme/web --body tender: PR: x",
  ]);
  const custom = config({ hub: { sources: [src({ readyToMergeLabel: "rtm" })] } });
  expect(gh(custom).readyToMergeLabel).toBe("rtm");
});

test("linear: readyToMerge unset keeps tickets in review; set, it is a state moves go to and back from", async () => {
  const bare = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  expect(linear(bare, fakeIo().io).toReadyToMerge).toBeUndefined();
  expect(() => config({ hub: { sources: [src({ tracker: "linear", team: "ENG", readyToMerge: "" })] } })).toThrow("readyToMerge: non-empty string");
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG", readyToMerge: "Ready to merge" })] } }));
  const bodies: any[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.query.includes("workflowStates")) return Response.json({ data: { workflowStates: { nodes: [{ id: "s-rtm", name: "Ready to merge", team: { id: "team" } }, { id: "s-rev", name: "In Review", team: { id: "team" } }] } } });
    if (b.query.includes("issueUpdate")) return Response.json({ data: { issueUpdate: { success: true } } });
    if (b.query.includes("commentCreate")) return Response.json({ data: { commentCreate: { success: true } } });
  }) as any;
  await withLinearKey(async () => {
    const tr = linear(l, io);
    const t: Ticket = { id: "ENG-1", ref: "u-1", title: "t", body: "", url: "u" };
    await tr.toReadyToMerge!(t, "ready to merge: x");
    await tr.toReview(t, "back in review, new feedback: x");
  });
  expect(bodies.filter((b) => b.query.includes("issueUpdate")).map((b) => b.variables.i.stateId)).toEqual(["s-rtm", "s-rev"]);
});

test("maxInReview: host-wide and per repo, counting this node's in-review tickets and the ones it starts", async () => {
  const run = async (over: object, repoOver: object = {}, inReview: Ticket[] = [ticket(1), ticket(2)]) => {
    const c = { ...two(repoOver), ...over };
    const { tr, calls } = fakeTracker({ ready: [ticket(3), ticket(4, "acme/api")], inReview });
    await pass(c, fakeIo(noPr).io, () => tr, tenderFixture());
    return { claims: calls.filter((x) => x.startsWith("claim")), limit: reviewLimit(c) };
  };
  expect(await run({})).toEqual({ claims: ["claim gh-3", "claim gh-4"], limit: undefined });
  expect(await run({ maxInReview: 2 })).toEqual({ claims: [], limit: "maxInReview reached, no new starts: 2/2 on this host" });
  expect(await run({ maxInReview: 3 })).toEqual({ claims: ["claim gh-3"], limit: undefined });
  expect(await run({ maxInReview: 4 })).toEqual({ claims: ["claim gh-3", "claim gh-4"], limit: undefined });
  const perRepo = await run({}, {}, [ticket(1, "acme/api"), ticket(2, "acme/api")]);
  expect(perRepo.claims).toEqual(["claim gh-3", "claim gh-4"]);
  const capped = await run({}, { maxInReview: 2 }, [ticket(1, "acme/api"), ticket(2, "acme/api")]);
  expect(capped).toMatchObject({ claims: ["claim gh-3"], limit: "maxInReview reached, no new starts: 2/2 in acme/api" });
  expect(() => config({ runner: { maxInReview: 0 } })).toThrow("maxInReview: positive integer");
  expect(() => config({ repos: [{ name: "acme/web", maxInReview: "2" }] })).toThrow("repos[0] (acme/web).maxInReview: positive integer");
  expect(config({ defaults: { sandbox: "nono", maxInReview: 4 } }).repos["acme/web"]!.maxInReview).toBe(4);
});

test("ready to merge: the gate raises a ready-to-merge event once per head, for runner.notify", async () => {
  const d = gateRig({ readyToMerge: true });
  await d.round();
  await d.round();
  expect(d.events.filter((e) => e.startsWith("ready-to-merge"))).toEqual(["ready-to-merge acme/web gh-1"]);
  expect(d.abouts["ready-to-merge"]).toEqual({ title: "Ticket gh-1", url: "https://x/1", pr: d.url });
});

test("merged: the gate's event carries the ticket's title and URL and the PR, for runner.notify", async () => {
  const d = gateRig();
  d.gh.pr = prView({ ...d.gh.pr, state: "MERGED", mergedAt: new Date(d.clock.now).toISOString() });
  await d.round();
  expect(d.abouts.merged).toEqual({ title: "Ticket gh-1", url: "https://x/1", pr: d.url });
});

test("merged: tender's own merge carries the same", async () => {
  const d = gateRig({ autoMerge: "all" });
  await d.round();
  expect(d.cmds.some((c) => c.startsWith("gh pr merge"))).toBe(true);
  expect(d.abouts.merged).toEqual({ title: "Ticket gh-1", url: "https://x/1", pr: d.url });
});

test("ready to merge: the event names the ticket URL a poll stored over the one its route derives", async () => {
  const d = gateRig({ readyToMerge: true });
  d.db.run("UPDATE external_refs SET url = 'https://github.com/acme/web/issues/1' WHERE kind = 'ticket'");
  await d.round();
  expect(d.abouts["ready-to-merge"]).toEqual({ title: "Ticket gh-1", url: "https://github.com/acme/web/issues/1", pr: d.url });
});

test("ready to merge: the move is fenced to the judged attempt, and a hold that lands just before it queues none", async () => {
  const d = gateRig({ readyToMerge: true });
  await d.round();
  const { attempt_id, fence } = d.task();
  expect(d.db.query("SELECT attempt_id, fence FROM outbox WHERE op = 'to_ready'").all()).toEqual([{ attempt_id, fence }]);
  const h = gateRig({ readyToMerge: true });
  const parked0 = h.f.tr.parked;
  let calls = 0;
  h.f.tr.parked = async (t) => (++calls === 2 && h.db.run("UPDATE tasks SET paused = 1"), parked0(t));
  await h.round();
  expect([calls, h.db.query("SELECT op FROM outbox WHERE op = 'to_ready'").all(), h.f.calls]).toEqual([2, [], []]);
});

test("startLimits: the closed start window's next open, then a reached maxInReview; nothing while neither holds", () => {
  const c = config({ runner: { maxInReview: 1, startWindow: { hours: "22:00-07:00", timezone: "Europe/Ljubljana" } } });
  const opens = "new sessions start at 22:00 (Europe/Ljubljana)";
  try {
    setSystemTime(Date.UTC(2026, 11, 23, 12));
    expect([startLimits(c), startLimits(config())]).toEqual([[opens], []]);
    writeFileSync(join(c.workspaceRoot, IN_REVIEW_FILE), JSON.stringify({ "acme/web": 1 }));
    const reached = "maxInReview reached, no new starts: 1/1 on this host";
    expect(startLimits(c)).toEqual([opens, reached]);
    setSystemTime(Date.UTC(2026, 11, 23, 21));
    expect(startLimits(c)).toEqual([reached]);
  } finally {
    setSystemTime();
  }
});
