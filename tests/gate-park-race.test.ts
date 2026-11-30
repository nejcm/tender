import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { claim, propose, report } from "../src/hub/tasks";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/7";
const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = { number: 7, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [ok], labels: [] };
const t1: Ticket = { ...ticket(1), externalId: "acme/web#1", labels: [] };

const inReview = () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1, false);
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR });
  return db;
};
const files = { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) };
const cfg = () => config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "shadow" }] });
const route = (tr: ReturnType<typeof fakeTracker>["tr"]) => (system: string, id: string) => (system === "github" && id === "acme/web#1" ? { tracker: tr, ticket: t1 } : undefined);

test("a ticket parked after the gate read its labels gets no stale shadow verdict that round", async () => {
  const db = inReview();
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  // `tender open` adds the label while the gate awaits GitHub, after its first label read.
  let reads = 0;
  f.tr.parked = async () => reads++ > 0;
  const { io } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) }
    : a[1] === "api" && a[2] === "--paginate" ? files
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  await gate(db, () => T0, cfg(), io, route(f.tr));
  expect(f.calls).toEqual([]);
  expect(reads).toBeGreaterThan(1);
});

test("a ticket parked while the gate looks up a fresh head's patch-id gets no stale shadow verdict", async () => {
  const db = inReview();
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  let parked = false;
  f.tr.parked = async () => parked;
  const { io } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) }
    : a[1] === "api" && a[2] === "--paginate" ? files
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : a[0] === "bash" && a[2]!.includes("patch-id") ? ((parked = true), { out: `${"9".repeat(40)} ${"0".repeat(40)}\n` })
    : undefined);
  await gate(db, () => T0, cfg(), io, route(f.tr));
  expect([parked, f.calls]).toEqual([true, []]);
});
