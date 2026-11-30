import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pass } from "../src/pass";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = (over: object = {}) => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [ok], labels: [], headRefOid: "a", reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});

// The listing shows the ticket unparked; `tender open` labels it before the pass's Ready to merge write.
const run = async (readyToMerge: boolean, pr: object) => {
  worktree("gh-1");
  const f = fakeTracker({ inReview: [{ ...ticket(1), readyToMerge }], readyToMerge: true });
  f.tr.parked = async () => true;
  const { io } = fakeIo((a) =>
    a[1] === "list-windows" ? windowsOut([])
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(pr) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  await pass(config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off" }] }), io, () => f.tr, "/tender", async () => "idle");
  return f.calls;
};

test("ready to merge: a ticket parked after the listing is not promoted", async () => {
  expect(await run(false, facts())).toEqual([]);
});

test("back to review: a ticket parked after the listing is not moved back", async () => {
  expect(await run(true, facts({ isDraft: true }))).toEqual([]);
});

// A live, idle session whose PR collects feedback from `op`.
const rig = (t: ReturnType<typeof ticket>) => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  const f = fakeTracker({ inReview: [t], readyToMerge: true });
  const s = { parked: async () => false, pr: facts() };
  f.tr.parked = () => s.parked();
  const { io, cmds } = fakeIo((a) =>
    a[1] === "list-panes" ? { out: `%5 0 ${join(root, "acme/web/gh-1")}.sh\n` }
    : a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"], Math.floor(Date.now() / 1000) - 600)
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(s.pr) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off", feedbackAuthors: ["op"] }] });
  const run = () => pass(cfg, io, () => f.tr, "/tender", async () => "idle");
  return { s, f, cmds, run };
};
const nit = (ago = 600_000, over: object = {}) => facts({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - ago).toISOString() }], ...over });
const yes = async () => true;
const no = async () => false;

test("back to review: feedback delivered just before a park still demotes once unparked", async () => {
  const { s, f, cmds, run } = rig(ticket(1));
  await run();
  s.pr = nit();
  s.parked = yes;
  await run();
  expect(cmds.some((c) => c.includes("paste-buffer"))).toBe(true);
  s.parked = no;
  await run();
  expect(f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new feedback: ${URL}`]);
});

test("back to review: a failed parking read after delivered feedback still demotes next poll", async () => {
  const { s, f, run } = rig(ticket(1));
  await run();
  s.pr = nit();
  s.parked = async () => { throw new Error("gh down"); };
  await run();
  s.parked = no;
  await run();
  expect(f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new feedback: ${URL}`]);
});

test("back to review: feedback still in its wait during a park is judged afresh after it", async () => {
  const { s, f, cmds, run } = rig(ticket(1));
  await run();
  s.pr = nit(0);
  s.parked = yes;
  await run();
  expect(cmds.some((c) => c.includes("paste-buffer"))).toBe(false);
  s.pr = facts();
  s.parked = no;
  await run();
  expect(f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
});

test("back to review: owed feedback then a new head demotes for the new commits", async () => {
  const { s, f, run } = rig(ticket(1));
  await run();
  s.pr = nit();
  s.parked = yes;
  await run();
  s.pr = nit(600_000, { headRefOid: "b" });
  s.parked = no;
  await run();
  expect(f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`, `review gh-1 back in review, new commits: ${URL}`]);
});

test("back to review: a reason that held only during a park is not kept for after it", async () => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.ready"), "a");
  const t = { ...ticket(1), readyToMerge: true };
  const f = fakeTracker({ inReview: [t], readyToMerge: true });
  let parked = true;
  f.tr.parked = async () => parked;
  let pr = facts({ isDraft: true });
  const { io } = fakeIo((a) =>
    a[1] === "list-windows" ? windowsOut([])
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(pr) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  const run = () => pass(config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off" }] }), io, () => f.tr, "/tender", async () => "idle");
  await run();
  parked = false;
  pr = facts();
  await run();
  expect(f.calls).toEqual([]);
  expect(t.readyToMerge).toBe(true);
});

test("ready to merge: a human's move back during a park after feedback is held at that head", async () => {
  const t = ticket(1);
  const { s, f, run } = rig(t);
  await run();
  s.pr = nit();
  s.parked = yes;
  await run();
  t.readyToMerge = undefined;
  s.parked = no;
  await run();
  await run();
  expect(f.calls).toEqual([`ready gh-1 ready to merge: ${URL}`]);
});
