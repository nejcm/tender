import { expect, test } from "bun:test";
import type { Pr } from "../src/forges/forge";
import { prReady } from "../src/review/merge";
import { reviewLimit } from "../src/ui/status";
import { github } from "../src/trackers/github";
import { linear } from "../src/trackers/linear";
import type { Ticket } from "../src/types";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readyHead } from "../src/hub/outbox";
import { config, fakeIo, hubTracker as fakeTracker, gh, lin, noPr, root, src, ticket, two, useTempRoot, windowsOut, withLinearKey, worktree, hubPass as pass, tenderFixture } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";

test("prReady: open, not a draft, mergeable, green checks and no changes requested", () => {
  const green = { name: "test", state: "success" } as const;
  const pr = (over: Partial<Pr> = {}): Pr => ({ number: 7, url: URL, state: "open", draft: false, fork: false, base: "main", baseSha: "f", headSha: "a", mergeable: "yes", mergeState: "clean", additions: 1, deletions: 0, changedFiles: 1, checks: [green], labels: [], talk: [], ...over });
  expect(prReady(pr())).toBe(true);
  expect(prReady(pr({ checks: [] }))).toBe(true);
  expect(prReady(pr({ checks: [{ ...green, state: "neutral" }] }))).toBe(true);
  for (const over of [{ state: "closed" }, { draft: true }, { mergeable: "unknown" }, { mergeable: "no" }, { review: "changes" }, { checks: [green, { ...green, state: "pending" }] }, { checks: [{ ...green, state: "failed" }] }] as Partial<Pr>[])
    expect(prReady(pr(over))).toBe(false);
  expect(() => prReady(pr({ checks: undefined }))).toThrow("PR checks unread");
});

const view = (over: object = {}) => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }], labels: [], headRefOid: "a", reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});
// One In Review ticket with no session window, its PR viewed as `s.pr`.
const readyRig = (readyToMerge: boolean) => {
  worktree("gh-1");
  const f = fakeTracker({ inReview: [{ ...ticket(1), repo: "acme/web" }], readyToMerge });
  const s = { pr: view() };
  const { io } = fakeIo((a) =>
    a[1] === "list-windows" ? windowsOut([])
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(s.pr) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off" }] });
  return { f, s, run: () => pass(cfg, io, () => f.tr, tenderFixture(), async () => "idle") };
};

test("ready to merge: the runner's verdict reaches the tracker through the hub once per head; a draft moves it back", async () => {
  const d = readyRig(true);
  await d.run();
  await d.run();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
  d.s.pr = view({ headRefOid: "b", isDraft: true });
  await d.run();
  await d.run();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is a draft: ${URL}`]);
  d.s.pr = view({ headRefOid: "b" });
  await d.run();
  expect(d.f.calls.at(-1)).toBe(`ready gh-1 ready to merge: ${URL}`);
  expect(d.f.db.query("SELECT op FROM outbox WHERE done_at IS NULL").all()).toEqual([]);
});

test("ready to merge: the hub's last move, not runner state, says the ticket is in Ready to merge", async () => {
  const d = readyRig(true);
  await d.run();
  expect(existsSync(join(root, "acme/web/gh-1.ready"))).toBe(false);
  expect(readyHead(d.f.db, 1)).toBe("a");
  d.s.pr = view({ isDraft: true });
  await d.run();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is a draft: ${URL}`]);
  expect(readyHead(d.f.db, 1)).toBeNull();
});

test("ready to merge: new commits on a clean PR move it back, then the new head moves it again", async () => {
  const d = readyRig(true);
  await d.run();
  d.s.pr = view({ headRefOid: "b" });
  await d.run();
  await d.run();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new commits: ${URL}`, `ready gh-1 ready to merge: ${URL}`]);
  expect(readyHead(d.f.db, 1)).toBe("b");
});

// The first to_ready the node sends fails: before the hub reads it, or after the hub queued it with the reply lost.
const failMove = (d: ReturnType<typeof readyRig>, landed: boolean) => {
  let failed = false;
  d.f.wire.cut = async (r, send) => {
    if (failed || !r.url.endsWith("/tracker") || (await r.clone().json()).op !== "to_ready") return send();
    failed = true;
    if (landed) await send();
    throw new Error("connection reset");
  };
};

for (const landed of [false, true])
  test(`ready to merge: a move whose ${landed ? "reply was lost" : "send failed"} is sent again on a clean poll, once`, async () => {
    const d = readyRig(true);
    failMove(d, landed);
    await d.run();
    await d.run();
    await d.run();
    expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
  });

test("ready to merge: a PR changed after a move that never reached the hub sends no move back; one that did moves back once", async () => {
  for (const landed of [false, true]) {
    const d = readyRig(true);
    failMove(d, landed);
    await d.run();
    d.s.pr = view({ isDraft: true });
    await d.run();
    await d.run();
    expect(d.f.calls).toEqual(landed ? [`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is a draft: ${URL}`] : []);
  }
});

test("ready to merge: held back by each unmet condition; a PR closed after the move is viewed from <ID>.pr and moves it back", async () => {
  for (const over of [{ isDraft: true }, { mergeable: "CONFLICTING" }, { reviewDecision: "CHANGES_REQUESTED" }, { statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] }]) {
    const d = readyRig(true);
    d.s.pr = view(over);
    await d.run();
    expect(d.f.calls).toEqual([]);
  }
  const d = readyRig(true);
  await d.run();
  d.s.pr = view({ state: "CLOSED" });
  await d.run();
  expect(d.f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, PR is CLOSED: ${URL}`]);
});

test("ready to merge: a ticket whose tracker has no Ready to merge status queues nothing", async () => {
  const d = readyRig(false);
  await d.run();
  expect(d.f.calls).toEqual([]);
  expect(d.f.db.query("SELECT op FROM outbox WHERE op = 'to_ready'").all()).toEqual([]);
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

test("maxInReview: host-wide and per repo, counting this node's in-review tickets", async () => {
  const run = async (over: object, repoOver: object = {}, inReview: Ticket[] = [ticket(1), ticket(2)]) => {
    const c = { ...two(repoOver), ...over };
    const { tr, calls } = fakeTracker({ ready: [ticket(3), ticket(4, "acme/api")], inReview });
    await pass(c, fakeIo(noPr).io, () => tr, tenderFixture());
    return { claims: calls.filter((x) => x.startsWith("claim")), limit: reviewLimit(c) };
  };
  expect(await run({})).toEqual({ claims: ["claim gh-3", "claim gh-4"], limit: undefined });
  expect(await run({ maxInReview: 2 })).toEqual({ claims: [], limit: "maxInReview reached, no new starts: 2/2 on this host" });
  expect(await run({ maxInReview: 3 })).toMatchObject({ claims: ["claim gh-3", "claim gh-4"], limit: undefined });
  const perRepo = await run({}, {}, [ticket(1, "acme/api"), ticket(2, "acme/api")]);
  expect(perRepo.claims).toEqual(["claim gh-3", "claim gh-4"]);
  const capped = await run({}, { maxInReview: 2 }, [ticket(1, "acme/api"), ticket(2, "acme/api")]);
  expect(capped).toMatchObject({ claims: ["claim gh-3"], limit: "maxInReview reached, no new starts: 2/2 in acme/api" });
  expect(() => config({ runner: { maxInReview: 0 } })).toThrow("maxInReview: positive integer");
  expect(() => config({ repos: [{ name: "acme/web", maxInReview: "2" }] })).toThrow("repos[0] (acme/web).maxInReview: positive integer");
  expect(config({ defaults: { sandbox: "nono", maxInReview: 4 } }).repos["acme/web"]!.maxInReview).toBe(4);
});
