import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonCache, canonical, prFeed } from "../src/forges/github";
import { toFile, toPr as mapPr } from "../src/forges/github/pr";
import { forgeOf } from "../src/forges";
import { prItems } from "../src/hub/feedback";
import { FAKE_TOKEN, fakeIo, hostLogin } from "./helpers";

const toPr = (raw: unknown) => mapPr(raw)!;
const states = (rollup: unknown) => toPr({ statusCheckRollup: rollup }).checks!.map((c) => c.state);

test("checks: a CheckRun reads status and conclusion, SKIPPED and NEUTRAL are neutral", () => {
  const run = (status: string, conclusion?: string | null) => ({ __typename: "CheckRun", name: "test", status, conclusion });
  expect(states([run("COMPLETED", "SUCCESS"), run("COMPLETED", "NEUTRAL"), run("COMPLETED", "SKIPPED"), run("COMPLETED", "FAILURE"), run("COMPLETED", "CANCELLED"), run("COMPLETED", ""), run("IN_PROGRESS", null), run("QUEUED")])).toEqual(["success", "neutral", "neutral", "failed", "failed", "failed", "pending", "pending"]);
});

test("checks: a StatusContext reads state, EXPECTED is pending", () => {
  const ctx = (state: string) => ({ __typename: "StatusContext", context: "ci/legacy", state });
  expect(states([ctx("SUCCESS"), ctx("PENDING"), ctx("EXPECTED"), ctx("ERROR"), ctx("FAILURE")])).toEqual(["success", "pending", "pending", "failed", "failed"]);
  expect(states([{ state: "SUCCESS", status: "IN_PROGRESS" }])).toEqual(["success"]);
});

test("checks: a null or missing rollup stays unread, never zero checks; name, run and url from either kind", () => {
  expect(states([])).toEqual([]);
  expect(toPr({ statusCheckRollup: null }).checks).toBeUndefined();
  expect(toPr({}).checks).toBeUndefined();
  const [a, b, c] = toPr({ statusCheckRollup: [
    { name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/web/actions/runs/42/job/1" },
    { context: "ci/legacy", state: "ERROR", targetUrl: "https://ci.example/7" },
    { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
  ] }).checks!;
  expect(a).toEqual({ name: "test", state: "failed", run: "42", url: "https://github.com/acme/web/actions/runs/42/job/1" });
  expect(b).toEqual({ name: "ci/legacy", state: "failed", run: undefined, url: "https://ci.example/7" });
  expect(c).toEqual({ name: "lint", state: "success", run: undefined, url: undefined });
});

test("mergeable, merge state and review: only the values core reads", () => {
  expect(["MERGEABLE", "CONFLICTING", "UNKNOWN", undefined].map((mergeable) => toPr({ mergeable }).mergeable)).toEqual(["yes", "no", "unknown", "unknown"]);
  expect(["CLEAN", "BLOCKED", "DIRTY", "BEHIND", "UNSTABLE", undefined, null].map((mergeStateStatus) => toPr({ mergeStateStatus }).mergeState)).toEqual(["clean", "blocked", "dirty", "other", "other", undefined, undefined]);
  expect(["CHANGES_REQUESTED", "REVIEW_REQUIRED", "APPROVED", "", undefined].map((reviewDecision) => toPr({ reviewDecision }).review)).toEqual(["changes", "required", undefined, undefined, undefined]);
});

test("a view: every field it fetched, state lowercased, labels by name, refs and fork flag renamed; a null read stays null", () => {
  const raw = { number: 7, url: "u", state: "MERGED", isDraft: true, isCrossRepository: true, title: "Fix", author: { login: "op" }, body: "b0", baseRefName: "main", baseRefOid: "b", headRefName: "agent/gh-1", headRefOid: "h", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [], labels: [{ name: "No-AutoMerge" }], additions: 1, deletions: 2, changedFiles: 3, createdAt: "t0", updatedAt: "t1", mergedAt: "t2", files: [], reviews: [] };
  expect(toPr(raw)).toEqual({ number: 7, url: "u", state: "merged", draft: true, fork: true, title: "Fix", author: "op", body: "b0", base: "main", baseSha: "b", head: "agent/gh-1", headSha: "h", mergeable: "yes", mergeState: "clean", review: "changes", checks: [], labels: ["No-AutoMerge"], additions: 1, deletions: 2, changedFiles: 3, createdAt: "t0", updatedAt: "t1", mergedAt: "t2", files: [], talk: [] });
  expect(toPr({ ...raw, isDraft: false, isCrossRepository: false })).toMatchObject({ draft: false, fork: false });
  expect(toPr({ number: 7 }).talk).toBeUndefined();
  expect(mapPr(null)).toBeNull();
});

test("state: only OPEN, MERGED and CLOSED are named; anything else is unknown", () => {
  expect(["OPEN", "MERGED", "CLOSED", "open", "DRAFT", "", null, undefined].map((state) => toPr({ state }).state)).toEqual(["open", "merged", "closed", "unknown", "unknown", "unknown", "unknown", "unknown"]);
});

test("labels: a null or missing list stays unread, never no labels", () => {
  expect([[], null, undefined].map((labels) => toPr({ labels }).labels)).toEqual([[], undefined, undefined]);
});

test("files: REST keeps a rename's old path; GraphQL's path and changeType map to the same shape", () => {
  expect(toFile({ filename: "b.ts", previous_filename: "a.ts", status: "renamed", additions: 0, deletions: 0 })).toEqual({ filename: "b.ts", previous: "a.ts", status: "renamed", additions: 0, deletions: 0 });
  expect(toFile({ filename: "b.ts", previous_filename: null, status: "modified", additions: 1, deletions: 0 }).previous).toBeUndefined();
  expect(["RENAMED", "DELETED", "ADDED", undefined].map((changeType) => toFile({ path: "x", changeType, additions: 1, deletions: 0 }).status as string | undefined)).toEqual(["renamed", "removed", "added", undefined]);
  expect(toPr({ files: null }).files).toBeUndefined();
  expect(toPr({ files: [{ path: "x", additions: 1, deletions: 0 }] }).files![0]!.filename).toBe("x");
});

test("talk: reviews with a body (approvals and dismissed reviews excluded) or requesting changes, then every comment; feedback reads them as before", () => {
  const pr = toPr({
    reviews: [
      { id: 1, author: { login: "op" }, body: "  fix it  ", state: "COMMENTED", submittedAt: "t1" },
      { id: 2, author: { login: "op" }, body: "", state: "APPROVED", submittedAt: "t2" },
      { id: 3, author: { login: "op" }, body: " ", state: "CHANGES_REQUESTED", submittedAt: "t3" },
      { id: 4, author: { login: "op" }, state: "CHANGES_REQUESTED" },
      { id: 5, author: { login: "op" }, body: "LGTM, thanks", state: "APPROVED", submittedAt: "t4" },
      { id: 6, author: { login: "op" }, body: "LGTM", state: "DISMISSED", submittedAt: "t4" },
    ],
    comments: [{ id: "c1", author: { login: "bob" }, body: " hi ", createdAt: "t5" }, { id: "c2" }],
  });
  expect(prItems(pr, [])).toEqual([
    { id: "1", body: "fix it", createdAt: "t1", author: "op" },
    { id: "3", body: "(changes requested)", createdAt: "t3", author: "op" },
    { id: "4", body: "(changes requested)", createdAt: "", author: "op" },
    { id: "c1", body: " hi ", createdAt: "t5", author: "bob" },
    { id: "c2", body: "", createdAt: "", author: undefined },
  ]);
  expect(toPr({ reviews: [] }).talk).toEqual([]);
});

test("the PR feed logs a repo's failed lookup or issues page once, until a success clears it", async () => {
  let lookup = "gh auth login";
  let page = "";
  const fake = fakeIo((a) => (a[1] === "repo" && lookup ? { code: 1, err: lookup } : a[1] === "api" && page ? { code: 1, err: page } : undefined));
  const feed = prFeed(fake.io, ["acme/quiet"]);
  const polls = async (n: number, each = () => {}) => {
    fake.logs.length = 0;
    for (let i = 0; i < n; i++) each(), await feed.changes!(undefined);
    return fake.logs.filter((l) => l.startsWith("repo acme/quiet:"));
  };
  const errs = ["HTTP 502", "timeout"];
  expect(await polls(4, () => void (lookup = errs.reverse()[0]!))).toEqual(["repo acme/quiet: lookup failed, skipped: gh repo view: timeout"]);
  lookup = "";
  canonCache.delete("acme/quiet");
  expect(await polls(2)).toEqual([]);
  canonCache.delete("acme/quiet");
  lookup = "gh auth login";
  expect(await polls(2)).toEqual(["repo acme/quiet: lookup failed, skipped: gh repo view: gh auth login"]);
  lookup = "";
  canonCache.delete("acme/quiet");
  page = "HTTP 500";
  expect(await polls(3)).toEqual(["repo acme/quiet: changes skipped: gh api --paginate: HTTP 500"]);
  page = "";
  expect(await polls(1)).toEqual([]);
  page = "HTTP 500";
  expect(await polls(2)).toHaveLength(1);
});

test("canonical: a failed lookup is bounded in time and cached a minute, and a fresh one that fails drops the cached name", async () => {
  let fail = false;
  const secs: (number | undefined)[] = [];
  const fake = fakeIo((a) => (a[2] === "view" && fail ? { code: 1, err: "HTTP 502" } : undefined));
  const run = fake.io.run;
  fake.io.run = (argv, cwd, s, o) => (secs.push(s), run(argv, cwd, s, o));
  const views = () => fake.cmds.filter((c) => c.startsWith("gh repo view")).length;
  expect(await canonical(fake.io, "acme/canon")).toBe("acme/canon");
  fail = true;
  expect(await canonical(fake.io, "acme/canon", true)).toBeUndefined();
  expect(await canonical(fake.io, "acme/canon")).toBeUndefined();
  expect(views()).toBe(2);
  fail = false;
  expect(await canonical(fake.io, "acme/canon")).toBeUndefined();
  try {
    setSystemTime(Date.now() + 60_000);
    expect(await canonical(fake.io, "acme/canon")).toBe("acme/canon");
  } finally {
    setSystemTime();
  }
  expect([views(), secs.every((s) => s !== undefined && s <= 30)]).toEqual([3, true]);
  canonCache.delete("acme/canon");
});

test("base failures: every page of the base head's checks, and a head with no rollup has none", async () => {
  const run = (name: string, conclusion: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion });
  let out = [JSON.stringify([run("a", "SUCCESS"), run("b", "FAILURE")]), JSON.stringify([run("c", "FAILURE"), { __typename: "StatusContext", context: "ci/d", state: "ERROR" }])].join("\n") + "\n";
  const { io, cmds } = fakeIo((a) => (a[2] === "graphql" ? { out } : undefined));
  expect(await forgeOf().baseFailures(io, "acme/web", "main")).toEqual(new Set(["b", "c", "ci/d"]));
  expect(cmds[0]).toStartWith("gh api graphql --paginate -f query=");
  expect(cmds[0]).toContain("after:$endCursor){pageInfo{hasNextPage endCursor}");
  out = "null\n";
  expect(await forgeOf().baseFailures(io, "acme/web", "main")).toEqual(new Set());
});

test("replaced heads: what force-pushes took off a merged PR, without those GitHub deleted; none for an open or unreadable one", async () => {
  const events = { nodes: [{ beforeCommit: { oid: "a1" } }, { beforeCommit: null }, { beforeCommit: { oid: "b2" } }] };
  let out = JSON.stringify({ state: "MERGED", timelineItems: events });
  const { io, cmds } = fakeIo((a) => (a[2] === "graphql" ? { out } : undefined));
  expect(await forgeOf().replacedHeads(io, "acme/web", "7")).toEqual(["a1", "b2"]);
  expect(cmds[0]).toContain("-f o=acme -f n=web -F p=7 --jq .data.repository.pullRequest");
  out = JSON.stringify({ state: "OPEN", timelineItems: events });
  expect(await forgeOf().replacedHeads(io, "acme/web", "7")).toEqual([]);
  out = "null";
  expect(await forgeOf().replacedHeads(io, "acme/web", "7")).toEqual([]);
});

test("pushes: the head and time of each push GitHub logged for a branch, newest first", async () => {
  const { io, cmds } = fakeIo(() => ({ out: JSON.stringify([{ before: "a1", after: "b2", ref: "refs/heads/agent/gh-1", timestamp: "2026-12-27T10:00:00Z", activity_type: "force_push" }]) }));
  expect(await forgeOf().pushes(io, "acme/web", "agent/gh-1")).toEqual([{ sha: "b2", at: Date.UTC(2026, 11, 27, 10) }]);
  expect(cmds).toEqual(["gh api repos/acme/web/activity?ref=refs%2Fheads%2Fagent%2Fgh-1&direction=desc&per_page=100"]);
});

test("gitAuth: tender's own git drops a host credential helper and asks gh, which reads GH_TOKEN or the machine login", () => {
  const dir = mkdtempSync(join(tmpdir(), "tender-gitauth-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\n[ "$*" = "auth git-credential get" ] && printf 'username=x-access-token\\npassword=from-gh\\n'\n`, { mode: 0o755 });
    writeFileSync(join(dir, ".gitconfig"), `[credential]\n\thelper = "!f() { printf 'username=u\\\\npassword=from-host\\\\n'; }; f"\n`);
    const fill = (args: string[]) => Bun.spawnSync(["git", ...args, "credential", "fill"], { env: { HOME: dir, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, stdin: Buffer.from("protocol=https\nhost=github.com\n") }).stdout.toString();
    expect(fill([])).toContain("password=from-host\n");
    expect(fill(forgeOf().gitAuth)).toContain("password=from-gh\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every forge write redacts its text: PR open, PR comment, PR close comment and issue body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-"));
  const text = `see ${FAKE_TOKEN} here`;
  const { io, cmds } = fakeIo((a) => (a[1] === "api" && a[2] === "-X" ? { out: JSON.stringify({ html_url: "https://github.com/acme/web/pull/7" }) } : undefined));
  try {
    const f = forgeOf();
    hostLogin(join(dir, "gh-1"));
    await f.openPr(io, dir, { repo: "acme/web", id: "gh-1", base: "main", title: text, body: text });
    await f.comment(io, "acme/web", "7", text);
    await f.closePr(io, "acme/web", 7, text, 60);
    await f.editIssueBody(io, "acme/web", "9", text);
    expect(cmds).toHaveLength(4);
    expect(cmds.join("\n")).not.toContain(FAKE_TOKEN);
    expect(cmds.filter((c) => c.includes("see [redacted] here"))).toHaveLength(4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
