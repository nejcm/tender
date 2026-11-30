import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pass, readReady } from "../src/pass";
import type { State } from "../src/session/state";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();

const URL = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = (over: object = {}) => ({
  number: 7, url: URL, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [ok], labels: [], headRefOid: "a", reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});
const nit = () => facts({ comments: [{ id: "c1", author: { login: "op" }, body: "nit", createdAt: new Date(Date.now() - 600_000).toISOString() }] });
const yes = async () => true;
const no = async () => false;
const ready = () => readReady(join(root, "acme/web/gh-1.ready"));

// A session whose window, pane, state and parking each test can change between polls.
const rig = (t = ticket(1)) => {
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
  writeFileSync(join(root, "acme/web/gh-1.prompt.md"), "Original task\n");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  const f = fakeTracker({ inReview: [t], readyToMerge: true });
  const s = { parked: no as () => Promise<boolean>, pr: facts(), open: true, pane: true, state: "idle" as State };
  f.tr.parked = () => s.parked();
  const { io, cmds, logs } = fakeIo((a) =>
    a[1] === "list-panes" ? { out: s.pane ? `%5 0 ${join(root, "acme/web/gh-1")}.sh\n` : "" }
    : a[1] === "list-windows" ? windowsOut(s.open ? ["acme/web/gh-1"] : [], Math.floor(Date.now() / 1000) - 600)
    : a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: URL, state: "OPEN" }]) }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(s.pr) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off", feedbackAuthors: ["op"] }] });
  const run = () => pass(cfg, io, () => f.tr, "/tender", async () => s.state);
  return { t, s, f, cmds, logs, run };
};
const promoted = [`ready gh-1 ready to merge: ${URL}`];
const demoted = [...promoted, `review gh-1 back in review, new feedback: ${URL}`];

test("back to review: feedback delivered by a relaunch just before a park still demotes once unparked", async () => {
  const { s, f, cmds, run } = rig();
  // A codex relaunch needs the host's auth.json; claude needs nothing here.
  writeFileSync(join(root, "acme/web/gh-1.agent"), "claude");
  await run();
  s.open = false;
  s.pr = nit();
  s.parked = yes;
  await run();
  expect(cmds.filter((c) => c.startsWith("tmux new-window"))).toHaveLength(1);
  expect(ready()?.step).toBe("owed");
  s.parked = no;
  await run();
  expect(f.calls).toEqual(demoted);
});

test("back to review: a round delivered after a capped cursor restarts still demotes once unparked", async () => {
  const { s, f, cmds, run } = rig();
  await run();
  writeFileSync(join(root, "acme/web/gh-1.feedback"), JSON.stringify({ seenAt: 0, ciShas: [], rounds: 3, capped: true }));
  s.pr = nit();
  // Unparked for the restart's own read, parked once the round is delivered.
  s.parked = async () => !JSON.parse(readFileSync(join(root, "acme/web/gh-1.feedback"), "utf8")).capped;
  await run();
  expect(cmds.some((c) => c.includes("paste-buffer"))).toBe(true);
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.feedback"), "utf8")).rounds).toBe(1);
  expect(ready()?.step).toBe("owed");
  s.parked = no;
  await run();
  expect(f.calls).toEqual(demoted);
});

for (const [name, block] of [
  ["busy", (s: ReturnType<typeof rig>["s"]) => void (s.state = "working")],
  ["paneless", (s: ReturnType<typeof rig>["s"]) => void (s.pane = false)],
] as const)
  test(`back to review: feedback a ${name} session did not take during a park is judged afresh after it`, async () => {
    const { s, f, cmds, run } = rig();
    await run();
    s.pr = nit();
    s.parked = yes;
    block(s);
    await run();
    expect(cmds.some((c) => c.includes("paste-buffer"))).toBe(false);
    expect(ready()).toEqual({ head: "a", step: "moved" });
    s.pr = facts();
    s.parked = no;
    s.state = "idle";
    s.pane = true;
    await run();
    expect(f.calls).toEqual(promoted);
  });

test("ready to merge: a failed parking read does not promote, and the next poll does once unparked", async () => {
  const { t, s, f, run } = rig();
  s.parked = async () => { throw new Error("gh down"); };
  await run();
  expect(f.calls).toEqual([]);
  expect(t.readyToMerge).toBeFalsy();
  expect(ready()).toBeUndefined();
  s.parked = no;
  await run();
  expect(f.calls).toEqual(promoted);
});

test("back to review: an owed move back is kept unchanged through several parked polls and made on unpark", async () => {
  const { s, f, logs, run } = rig();
  const writes = () => logs.filter((l) => l === `write ${join(root, "acme/web/gh-1.ready")}`).length;
  await run();
  s.pr = nit();
  s.parked = yes;
  await run();
  const owed = writes();
  await run();
  await run();
  expect(writes()).toBe(owed);
  expect(ready()).toEqual({ head: "a", step: "owed" });
  s.parked = no;
  await run();
  expect(f.calls).toEqual(demoted);
  expect(ready()).toBeUndefined();
});

// Accepted: a labelled ticket never reaches syncReady, so a human's round trip during the park is unseen and the owed move back stands.
test("back to review: a human's move to In Review and back while labelled still demotes after unpark at the same head", async () => {
  const t = ticket(1);
  const { s, f, run } = rig(t);
  await run();
  s.pr = nit();
  s.parked = yes;
  await run();
  t.labels = ["needs-human"];
  t.readyToMerge = undefined;
  await run();
  t.readyToMerge = true;
  await run();
  expect(ready()).toEqual({ head: "a", step: "owed" });
  t.labels = [];
  s.parked = no;
  await run();
  expect(f.calls).toEqual(demoted);
});
