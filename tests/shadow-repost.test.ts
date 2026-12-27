import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { claim, propose, reopen, report } from "../src/hub/tasks";
import type { Ticket } from "../src/types";
import { alertComments, config, fakeIo, fakeTracker, root, ticket, useTempRoot, greenCheck, listsFiles } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1: Ticket = { ...ticket(1), externalId: "acme/web#1", labels: [] };

test("shadow: the hub gate does not comment a new head with an unchanged verdict again, but comments a changed one, and the same verdict again for a new PR", async () => {
  let facts: any = {
    state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1,
    statusCheckRollup: [greenCheck], labels: [], number: 7, url: "https://github.com/acme/web/pull/7", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40),
  };
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1);
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: facts.url });
  const files = { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 }) };
  const { io } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) }
    : listsFiles(a) ? files
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "shadow" }] });
  const run = () => gate(db, () => T0, cfg, io, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket: t1 } : undefined));
  await run();
  facts = { ...facts, headRefOid: "b".repeat(40), statusCheckRollup: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }] };
  await run();
  facts = { ...facts, statusCheckRollup: [greenCheck] };
  await run();
  await run();
  facts = { ...facts, headRefOid: "c".repeat(40), isDraft: true };
  await run();
  facts = { ...facts, headRefOid: "e".repeat(40) };
  await run();
  const said = () => f.calls.map((x) => x.replace(/\n\ntender-hub: .*$/s, ""));
  expect([said(), alertComments(db, T0)]).toEqual([["comment gh-1 would auto-merge: small change"], ["T-1: https://github.com/acme/web/pull/7 was not auto-merged: PR is a draft"]]);
  // A replaced PR comes from a new attempt, as after an owner's reopen of the blocked task.
  db.run("UPDATE tasks SET state = 'blocked', block_cause = 'pr_unmergeable' WHERE id = 1");
  reopen(db, T0, 1, 1);
  facts = { ...facts, url: "https://github.com/acme/web/pull/8", number: 8, isDraft: false, headRefOid: "d".repeat(40) };
  const again = claim(db, T0, 1, 1);
  report(db, T0, 1, { taskId: 1, attemptId: again.attemptId, fence: again.fence, outcome: "in_review", pr: facts.url });
  await run();
  await run();
  expect(said().slice(1)).toEqual(["comment gh-1 would auto-merge: small change"]);
});
