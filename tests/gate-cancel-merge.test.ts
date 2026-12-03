import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { notifyOwners } from "../src/hub/outbox";
import { cancel, claim, propose, report } from "../src/hub/tasks";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = { number: 7, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [ok], labels: [] };
const t1: Ticket = { ...ticket(1), externalId: "acme/web#1", labels: [] };

// A human cancels while `gh pr merge` runs; `how` is what the merge call answers once GitHub has merged (or queued) the PR.
const round = async (how: "ok" | "gh fails" | "comment fails" | "queued") => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1, false);
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR });
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  if (how === "comment fails") f.tr.comment = async () => Promise.reject(new Error("tracker down"));
  const gh = { state: "OPEN" };
  const { io, logs } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" && gh.state === "null" && a.at(-1) === "state" ? { out: "null" }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify({ ...facts, state: gh.state, mergedAt: gh.state === "MERGED" ? new Date(T0).toISOString() : null }) }
    : a[1] === "pr" && a[2] === "merge" ? ((gh.state = how === "queued" ? "OPEN" : "MERGED"), cancel(db, T0, 1, 1), how === "gh fails" ? { code: 1, err: "gh: timeout" } : undefined)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  const go = (now: number) => gate(db, () => now, cfg, io, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket: t1 } : undefined));
  await go(T0);
  const alerts = () => db.query<{ subject_id: number; data: string }, []>("SELECT subject_id, data FROM events WHERE kind = 'alert.merged_after_cancel'").all().map((e) => [e.subject_id, JSON.parse(e.data)]);
  return { db, f, gh, go, alerts, logs, state: () => db.query<{ state: string }, []>("SELECT state FROM tasks WHERE id = 1").get()!.state };
};

test("a human cancel that lands while the gate's gh pr merge runs keeps the task canceled and alerts that human that the PR merged", async () => {
  const h = await round("ok");
  expect([h.state(), h.f.calls.filter((x) => x.startsWith("done")), h.alerts()]).toEqual(["canceled", [], [[1, { task: "T-1", pr: PR }]]]);
  expect(notifyOwners(h.db, T0)).toBe(1);
  const body = h.db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE op = 'comment' ORDER BY id DESC LIMIT 1").get()!.payload;
  expect(JSON.parse(body).body).toBe(`T-1: it was canceled while verifying, and its PR ${PR} has since merged`);
  await h.go(T0 + 1);
  expect(h.alerts()).toHaveLength(1);
});

test("the alert still comes when gh pr merge fails after GitHub merged, or the auto-merged comment fails", async () => {
  for (const how of ["gh fails", "comment fails"] as const) expect([how, (await round(how)).alerts()]).toEqual([how, [[1, { task: "T-1", pr: PR }]]]);
});

test("a queued PR that merges after the cancel alerts on a later round, and one still open a day later is no longer looked at", async () => {
  const h = await round("queued");
  expect(h.alerts()).toEqual([]);
  h.gh.state = "MERGED";
  await h.go(T0 + 60_000);
  expect(h.alerts()).toEqual([[1, { task: "T-1", pr: PR }]]);

  const late = await round("queued");
  late.gh.state = "MERGED";
  await late.go(T0 + 86_400_000 + 1);
  expect(late.alerts()).toEqual([]);
});

test("a canceled task's PR whose state reads as null is skipped without an unread log, and alerts once it reads merged", async () => {
  const h = await round("queued");
  h.gh.state = "null";
  await h.go(T0 + 60_000);
  expect([h.alerts(), h.logs.filter((l) => l.includes("unread"))]).toEqual([[], []]);
  h.gh.state = "MERGED";
  await h.go(T0 + 120_000);
  expect(h.alerts()).toEqual([[1, { task: "T-1", pr: PR }]]);
});
