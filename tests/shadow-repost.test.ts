import { expect, test } from "bun:test";
import { join } from "node:path";
import { pass } from "../src/pass";
import { config, fakeIo, fakeTracker, root, ticket, useTempRoot, worktree } from "./helpers";

useTempRoot();

const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };

test("shadow: a new head with an unchanged verdict is not commented again, a changed one is", async () => {
  let facts: any = {
    state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1,
    statusCheckRollup: [ok], labels: [], number: 7, url: "https://github.com/acme/web/pull/7", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40),
  };
  const files = { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 }) };
  const respond = (a: string[]) => (a[1] === "pr" && a[2] === "list" ? { out: JSON.stringify([{ url: facts.url, state: "OPEN" }]) } : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(facts) } : a[1] === "api" ? files : undefined);
  const c = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "shadow" }] });
  worktree("gh-1");
  const calls: string[] = [];
  const gates: string[] = [];
  const run = async () => {
    const f = fakeTracker({ inReview: [ticket(1)] });
    await pass(c, { ...fakeIo(respond).io, event: (kind, _r, _i, d: any) => void (kind === "gate" && gates.push(d.head[0])) }, () => f.tr, "/tender");
    calls.push(...f.calls);
  };
  await run();
  facts = { ...facts, headRefOid: "b".repeat(40), statusCheckRollup: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }] };
  await run();
  facts = { ...facts, statusCheckRollup: [ok] };
  await run();
  await run();
  facts = { ...facts, headRefOid: "c".repeat(40), isDraft: true };
  await run();
  expect(calls).toEqual(["comment gh-1 would auto-merge: small change", "comment gh-1 not auto-merged: PR is a draft"]);
  expect(gates).toEqual(["a", "b", "c"]);
  facts = { ...facts, url: "https://github.com/acme/web/pull/8", number: 8, isDraft: false, headRefOid: "d".repeat(40) };
  calls.length = 0;
  await run();
  expect(calls).toEqual(["comment gh-1 would auto-merge: small change"]);
});
