import { expect, test } from "bun:test";
import { github, githubUserId } from "../src/trackers/github";
import { LINEAR_ISSUES, linear, linearTicket } from "../src/trackers/linear";
import { byPriority, Kept, labelPriority } from "../src/util";
import { makeTracker, openPr, pass, PR_BODY_MAX, PR_TITLE_MAX, prText } from "../src/pass";
import { BadPr } from "../src/forges/forge";
import { findPr, githubForge } from "../src/forges/github";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "../src/trackers";
import { config, fakeIo, root, gh, lin, phase, src, ticket, useTempRoot, web, windowsOut, withLinearKey, writePhases } from "./helpers";

useTempRoot();

test("github adapter: ready requires host label, skips claimed, edits labels", async () => {
  const l = gh();
  const issues = [
    { number: 7, title: "t", body: null, url: "u", labels: [{ name: "agent" }, { name: "priority:High" }] },
    { number: 8, title: "t", body: "", url: "u", labels: [{ name: "agent" }, { name: "in-progress" }] },
    { number: 9, title: "t", body: "", url: "u", labels: [{ name: "agent" }, { name: "in-review" }] },
    { number: 10, title: "t", body: "", url: "u", labels: [{ name: "agent" }, { name: "Needs-Human" }] },
  ];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(issues) } : a[1] === "issue" && a[2] === "view" ? { out: '{"state":"CLOSED"}' } : undefined));
  const tr = github(l, "box", io, false, ["acme/web"]);
  expect((await tr.listReady()).map((t) => [t.id, t.priority])).toEqual([["gh-7", 2]]);
  expect(cmds[0]).toBe("gh repo view acme/web --json nameWithOwner,defaultBranchRef");
  expect(cmds[1]).toContain("--label agent --label host:box");
  expect(cmds[1]).toContain('-label:"needs-human"');
  await tr.claim((await tr.listReady())[0]!);
  expect(cmds).toContain("gh issue edit 7 --repo acme/web --add-label in-progress --add-assignee @me");
  expect(cmds).toContain("gh issue comment 7 --repo acme/web --body tender: picked up on box");
  await tr.park({ ...ticket(7), repo: "acme/web" });
  expect(cmds.at(-1)).toBe("gh issue edit 7 --repo acme/web --add-label needs-human");
  const { io: io2, cmds: cmds2 } = fakeIo(() => ({ out: JSON.stringify({ labels: [{ name: "NEEDS-HUMAN" }] }) }));
  expect(await github(l, "box", io2, false, ["acme/web"]).parked({ ...ticket(7), repo: "acme/web" })).toBe(true);
  expect(cmds2).toEqual(["gh issue view 7 --repo acme/web --json labels"]);
  expect(await tr.closed("gh-7", "acme/web")).toBe("done");
  expect(cmds).toContain("gh issue view 7 --repo acme/web --json state,stateReason");
  await expect(tr.closed("ENG-1", "acme/web")).rejects.toThrow();
});

test("github adapter: closed as not planned or duplicate is canceled, as completed is done, open is neither", async () => {
  const l = gh();
  for (const [state, stateReason, want] of [["CLOSED", "NOT_PLANNED", "canceled"], ["CLOSED", "DUPLICATE", "canceled"], ["CLOSED", "COMPLETED", "done"], ["CLOSED", "", "done"], ["OPEN", "REOPENED", undefined]]) {
    const { io } = fakeIo(() => ({ out: JSON.stringify({ state, stateReason }) }));
    expect(await github(l, "box", io, false, ["acme/web"]).closed("gh-7", "acme/web")).toBe(want as any);
  }
});

test("github adapter: an issue is deleted only when the REST lookup answers 410; a transfer reads its real state; any other failure throws", async () => {
  const l = gh();
  let err = "GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)";
  let api: { code: number; out: string; err: string } = { code: 1, out: '{"message":"Not Found","status":"404"}', err: "gh: Not Found (HTTP 404)" };
  const calls: string[][] = [];
  const { io } = fakeIo();
  io.run = async (a: string[]) => (calls.push(a), a[1] === "api" ? api : { code: 1, out: "", err });
  const tr = github(l, "box", io, false, ["acme/web"]);
  // GitHub also 404s an issue transferred to a repo the caller cannot read.
  await expect(tr.closed("gh-7", "acme/web")).rejects.toThrow("gh api: gh: Not Found (HTTP 404)");
  expect(calls[1].slice(0, 3)).toEqual(["gh", "api", "repos/acme/web/issues/7"]);
  api = { code: 1, out: "", err: "gh: upstream reports (HTTP 410) (HTTP 503)" };
  await expect(tr.closed("gh-7", "acme/web")).rejects.toThrow("gh api: gh: upstream reports (HTTP 410) (HTTP 503)");
  api = { code: 1, out: '{"message":"This issue was deleted","status":"410"}', err: "gh: This issue was deleted (HTTP 410)\n" };
  expect(await tr.closed("gh-7", "acme/web")).toBe("deleted");
  for (const [state, state_reason, want] of [["closed", "not_planned", "canceled"], ["closed", "completed", "done"], ["open", null, undefined]]) {
    api = { code: 0, out: JSON.stringify({ state, state_reason }), err: "" };
    expect(await tr.closed("gh-7", "acme/web")).toBe(want as any);
  }
  api = { code: 1, out: "", err: "gh: Bad credentials (HTTP 401)" };
  await expect(tr.closed("gh-7", "acme/web")).rejects.toThrow("gh api: gh: Bad credentials (HTTP 401)");
  err = "GraphQL: Could not resolve to a Repository with the name 'acme/web'. (repository)";
  await expect(tr.closed("gh-7", "acme/web")).rejects.toThrow("gh issue view: GraphQL: Could not resolve to a Repository");
});

test("github adapter: claim survives a failed pickup comment, not a failed label edit", async () => {
  const l = gh();
  let failEdit = false;
  const { io, cmds, logs } = fakeIo((a) => (a[2] === "comment" || (failEdit && a[2] === "edit") ? { code: 1 } : undefined));
  const tr = github(l, "box", io, false, ["acme/web"]);
  await tr.claim({ ...ticket(7), repo: "acme/web" });
  expect(cmds).toEqual(["gh issue edit 7 --repo acme/web --add-label in-progress --add-assignee @me", "gh issue comment 7 --repo acme/web --body tender: picked up on box"]);
  expect(logs).toContain("gh-7: picked-up comment failed: gh issue comment: boom");
  failEdit = true;
  await expect(tr.claim({ ...ticket(7), repo: "acme/web" })).rejects.toThrow("gh issue edit: boom");
});

test("github adapter: status moves resolve once the label edit lands, whatever their comment does", async () => {
  let failEdit = false;
  const { io, logs } = fakeIo((a) => (a[2] === "comment" || (failEdit && a[2] === "edit") ? { code: 1 } : undefined));
  const tr = github(gh(), "box", io, false, ["acme/web"]);
  const t = { ...ticket(7), repo: "acme/web" };
  await tr.toReview(t, "PR: u");
  await tr.toReadyToMerge!(t, "ready to merge: u");
  expect(logs.filter((m) => m.startsWith("gh-7: status comment failed"))).toHaveLength(2);
  failEdit = true;
  await expect(tr.toReview(t, "PR: u")).rejects.toThrow("gh issue edit: boom");
  await expect(tr.toReadyToMerge!(t, "ready to merge: u")).rejects.toThrow("gh issue edit: boom");
});

test("github adapter: polls every repo of the source and tags tickets with it", async () => {
  const c = config({ repos: [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/b" }] });
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify([{ number: 12, title: "t", body: "", url: "u", labels: [] }]) } : undefined));
  const tickets = await github(gh(c), "box", io, false, Object.keys(c.repos)).listInProgress();
  expect(tickets.map((t) => `${t.repo}#${t.id}`)).toEqual(["acme/web#gh-12", "acme/api#gh-12"]);
  expect(cmds.filter((x) => x.startsWith("gh issue list")).map((x) => x.split(" ")[4])).toEqual(["acme/web", "acme/api"]);
  await github(gh(c), "box", io, false, []).comment(tickets[1]!, "hi");
  expect(cmds.at(-1)).toBe("gh issue comment 12 --repo acme/api --body tender: hi");
});

test("github adapter: a repo whose listing fails is skipped and logged, the others still listed", async () => {
  const c = config({ repos: [{ name: "acme/web", path: "/a" }, { name: "acme/api", path: "/b" }] });
  const { io, logs } = fakeIo((a) => (a[2] === "list" ? (a[4] === "acme/web" ? { code: 1 } : { out: JSON.stringify([{ number: 12, title: "t", body: "", url: "u", labels: [] }]) }) : undefined));
  const tickets = await github(gh(c), "box", io, false, Object.keys(c.repos)).listInProgress();
  expect(tickets.map((t) => `${t.repo}#${t.id}`)).toEqual(["acme/api#gh-12"]);
  expect(logs).toContain("repo acme/web: issue list failed, skipped: gh issue list: boom");
});

test("github adapter: defaultHost takes unlabelled tickets, not other hosts'", async () => {
  const l = gh();
  const lbl = (...n: string[]) => n.map((name) => ({ name }));
  const issues = [
    { number: 1, title: "t", body: "", url: "u", labels: lbl("agent") },
    { number: 2, title: "t", body: "", url: "u", labels: lbl("agent", "host:BOX") },
    { number: 3, title: "t", body: "", url: "u", labels: lbl("agent", "host:vm") },
  ];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(issues) } : undefined));
  expect((await github(l, "box", io, true, ["acme/web"]).listReady()).map((t) => t.id)).toEqual(["gh-1", "gh-2"]);
  expect(cmds[1]).not.toContain("host:");
  expect(cmds[1]).toContain('--search -label:"in-progress" -label:"in-review"');
});

test("github adapter: in-progress list needs the agent label (defaultHost)", async () => {
  const l = gh();
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: "[]" } : undefined));
  await github(l, "box", io, true, ["acme/web"]).listInProgress();
  expect(cmds[1]).toContain("--label agent --label in-progress");
});

test("github adapter: phases become sub-issues that are never picked up as work", async () => {
  const c = config({ defaultHost: true });
  const issues: { number: number; title: string; body: string; url: string; labels: string[]; open: boolean; parent?: string }[] = [{ number: 1, title: "t", body: "", url: "u", labels: ["agent", "in-progress"], open: true }];
  let prs = "[]";
  const { io, cmds } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(["acme/web/gh-1"]);
    if (a[1] === "pr") return { out: prs };
    const v = (k: string) => a.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1);
    if (a[2] === "graphql" && v("query")!.startsWith("mutation")) {
      issues.push({ number: issues.length + 1, title: v("title")!, body: "", url: "u", labels: [], open: true, parent: v("parent")!.slice(2) });
      return { out: `${issues.length}\n` };
    }
    if (a[2] === "graphql") return { out: JSON.stringify({ id: "R_1", issue: { id: `I_${v("number")}` } }) };
    if (a[1] === "api") return { out: JSON.stringify(issues.filter((x) => a[2] === `repos/acme/web/issues/${x.parent}/sub_issues?per_page=100`)) };
    const i = issues.find((x) => String(x.number) === a[3]);
    if (a[2] === "edit") {
      i!.labels.push(a[a.indexOf("--add-label") + 1]!);
      i!.labels = i!.labels.filter((x) => !a.includes("--remove-label") || x !== a[a.indexOf("--remove-label") + 1]);
    }
    if (a[2] === "close") i!.open = false;
    if (a[2] === "list") {
      const want = a.flatMap((x, k) => (a[k - 1] === "--label" ? [x] : []));
      return { out: JSON.stringify(issues.filter((x) => x.open && want.every((w) => x.labels.includes(w))).map((x) => ({ ...x, labels: x.labels.map((name) => ({ name })) }))) };
    }
  });
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "done")]);
  await pass(c, io, makeTracker, "/tender");
  expect(issues.slice(1).map((x) => [x.parent, x.title])).toEqual([["1", "gh-1: Do a"], ["1", "gh-1: Do b"]]);
  expect(cmds.find((x) => x.includes("createIssue"))).toEndWith("-f repo=R_1 -f parent=I_1 -f title=gh-1: Do a -f body=b\n\ntender-phase: a --jq .data.createIssue.issue.number");
  expect(cmds).toContain("gh issue edit 2 --repo acme/web --add-label in-progress");
  expect(cmds).toContain("gh issue edit 3 --repo acme/web --add-label in-progress");
  expect(issues[1]!.labels).toEqual(["in-progress"]);
  const before = cmds.length;
  await pass(c, io, makeTracker, "/tender");
  const second = cmds.slice(before);
  expect(second.filter((x) => /issue (create|edit|close|comment)|createIssue|new-window/.test(x))).toEqual([]);
  const tr = github(gh(c), "box", io, true, ["acme/web"]);
  expect((await tr.listInProgress()).map((t) => t.id)).toEqual(["gh-1"]);
  expect(await tr.listReady()).toEqual([]);
  prs = '[{"url":"https://pr/1","state":"OPEN"}]';
  const at = cmds.length;
  await pass(c, io, makeTracker, "/tender");
  expect(cmds.slice(at).filter((x) => /issue (create|edit|close)|createIssue/.test(x))).toEqual(["gh issue close 3 --repo acme/web", "gh issue edit 1 --repo acme/web --add-label in-review --remove-label in-progress"]);
  expect((await tr.listInReview()).map((t) => t.id)).toEqual(["gh-1"]);
});

test("priority: Linear field and GitHub priority:* labels map to one rank", () => {
  expect(LINEAR_ISSUES).toContain(" priority ");
  expect([0, 1, 2, 3, 4, undefined, null, 9].map((priority) => linearTicket({ identifier: "ENG-1", priority }).priority)).toEqual([undefined, 1, 2, 3, 4, undefined, undefined, undefined]);
  expect(labelPriority(["bug", "Priority:HIGH"])).toBe(2);
  expect(labelPriority(["priority:low", "priority:urgent"])).toBe(1);
  expect(labelPriority(["priority:medium"])).toBe(3);
  for (const l of [[], ["priority:p0"], ["p1"], ["prio:high"], ["priority: high"], ["priority:highest"]]) expect(labelPriority(l)).toBeUndefined();
});

test("priority: sort is stable with no priority last", () => {
  const t = (n: number, priority?: number) => ({ ...ticket(n), priority });
  expect([t(1), t(2, 4), t(3, 1), t(4), t(5, 4), t(6, 1)].sort(byPriority).map((x) => x.id)).toEqual(["gh-3", "gh-6", "gh-2", "gh-5", "gh-1", "gh-4"]);
});

test("trackers: done closes the GitHub issue, moves the Linear ticket to the first done state", async () => {
  const s = gh();
  const g = fakeIo();
  await github(s, "box", g.io, false, ["acme/web"]).done(ticket(3));
  expect(g.cmds).toEqual(["gh issue close 3 --repo acme/web"]);
  const bodies: any[] = [];
  const f = (async (_u: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    return Response.json({ data: b.query.includes("workflowStates") ? { workflowStates: { nodes: [{ id: "s-done", name: "Done", team: { id: "t" } }] } } : { issueUpdate: { success: true } } });
  }) as any;
  const l = lin(config({ sources: [src({ tracker: "linear", team: "ENG" })] }));
  await withLinearKey(() => linear(l, "box", { ...fakeIo().io, fetch: f }).done({ ...ticket(1), ref: "uuid-1" }));
  expect(bodies.at(-1).variables).toEqual({ id: "uuid-1", i: { stateId: "s-done" } });
});

test("github adapter: comments parsed from gh issue view, author is the login", async () => {
  const out = { comments: [{ id: "IC_1", body: "tender: picked up", createdAt: "2026-01-01T10:00:00Z", author: { login: "op" } }, { id: "IC_2", body: "yes", createdAt: "2026-01-01T11:00:00Z", author: null }] };
  const { io, cmds } = fakeIo((a) => (a[2] === "view" ? { out: JSON.stringify(out) } : undefined));
  expect(await github(gh(), "box", io, false, []).comments(ticket(7), 0)).toEqual([
    { id: "IC_1", body: "tender: picked up", createdAt: "2026-01-01T10:00:00Z", author: "op" },
    { id: "IC_2", body: "yes", createdAt: "2026-01-01T11:00:00Z", author: undefined },
  ]);
  expect(cmds).toEqual(["gh issue view 7 --repo acme/web --json comments"]);
});

test("github adapter: tickets assigned only to others carry them; unassigned or with the gh user among them do not; the user is read once", async () => {
  const issue = (number: number, ...logins: string[]) => ({ number, title: "t", body: "", url: "u", labels: [{ name: "agent" }], assignees: logins.map((login) => ({ login })) });
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify([issue(1), issue(2, "Me"), issue(3, "alice"), issue(4, "alice", "me")]) } : a[1] === "api" ? { out: "me\n" } : undefined));
  const tr = github(gh(), "box", io, false, ["acme/web"]);
  expect((await tr.listReady()).map((t) => [t.id, t.otherAssignee])).toEqual([["gh-1", undefined], ["gh-2", undefined], ["gh-3", "alice"], ["gh-4", undefined]]);
  await tr.listInProgress();
  expect(cmds.filter((x) => x.startsWith("gh api user"))).toEqual(["gh api user --jq .login"]);
  expect(cmds.find((x) => x.startsWith("gh issue list"))).toContain("--json number,title,body,url,labels,assignees");
  const { io: noUser } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify([issue(3, "alice")]) } : undefined));
  await expect(github(gh(), "box", noUser, false, ["acme/web"]).listReady()).rejects.toThrow("gh api user: no login");
});

test("github adapter: an issue type adds a type:<name> label unless one is there", async () => {
  const issue = (number: number, issueType: unknown, ...labels: string[]) => ({ number, title: "t", body: "", url: "u", labels: ["agent", ...labels].map((name) => ({ name })), assignees: [], issueType });
  const { io } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify([issue(1, { name: "Bug" }), issue(2, null), issue(3, { name: "Bug" }, "Type:Bug")]) } : undefined));
  expect((await github(gh(), "box", io, false, ["acme/web"]).listReady()).map((t) => t.labels)).toEqual([["agent", "type:bug"], ["agent"], ["agent", "Type:Bug"]]);
});

test("github adapter: blockers come from the listing, or a fresh read for an unlisted ticket; open, cross-repo and closed read right; truncated or malformed throws", async () => {
  const node = (number: number, state: string, repo = "acme/web") => ({ id: `I_${number}`, number, state, title: "b", url: `https://github.com/${repo}/issues/${number}` });
  const issue = (number: number, blockedBy?: unknown) => ({ number, title: "t", body: "", url: "u", labels: [{ name: "agent" }], assignees: [], ...(blockedBy !== undefined && { blockedBy }) });
  const issues = [
    issue(1, { nodes: [node(5, "OPEN"), node(6, "CLOSED"), node(7, "OPEN", "acme/api")], totalCount: 3 }),
    issue(2, { nodes: [node(6, "CLOSED")], totalCount: 1 }),
    issue(3),
    issue(4, { nodes: [node(5, "OPEN")], totalCount: 60 }),
    issue(8, { nodes: [null], totalCount: 1 }),
    issue(9, { totalCount: 0 }),
    issue(10, { nodes: [{ id: "", number: 0, state: "", title: "", url: "" }], totalCount: 1 }),
    issue(11, { nodes: [node(5, "OPEN")], totalCount: null }),
  ];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(issues) } : a[1] === "issue" && a[2] === "view" ? { out: JSON.stringify(a[3] === "1" ? { blockedBy: issues[0]!.blockedBy } : {}) } : undefined));
  const tr = github(gh(), "box", io, false, ["acme/web"]);
  const ready = await tr.listReady();
  expect(cmds.find((x) => x.startsWith("gh issue list"))).toEndWith("--json number,title,body,url,labels,assignees,issueType,blockedBy");
  const n = cmds.length;
  expect(await tr.blockers(ready[0]!)).toEqual(["https://github.com/acme/web/issues/5", "https://github.com/acme/api/issues/7"]);
  expect(await tr.blockers(ready[1]!)).toEqual([]);
  expect(await tr.blockers(ready[2]!)).toEqual([]);
  for (const t of ready.slice(3)) await expect(tr.blockers(t)).rejects.toThrow("blocker list truncated or malformed");
  expect(cmds).toHaveLength(n);
  expect(await tr.blockers({ ...ready[0]! })).toEqual(["https://github.com/acme/web/issues/5", "https://github.com/acme/api/issues/7"]);
  await expect(tr.blockers({ ...ready[2]! })).rejects.toThrow("gh-3: blocker list truncated or malformed");
  expect(cmds.slice(n)).toEqual(["gh issue view 1 --repo acme/web --json blockedBy", "gh issue view 3 --repo acme/web --json blockedBy"]);
});

test("github adapter: intake files with labels, finds a marker only in a body that holds it, reopens without the ready label", async () => {
  const m = "tender-intake: acme/web:errs:a";
  const found = [{ url: "https://github.com/acme/web/issues/1", body: "mentions tender intake acme web errs a" }, { url: "https://github.com/acme/web/issues/4", body: `x\n${m}bc` }, { url: "https://github.com/acme/web/issues/5", body: `quoted ${m} inline` }, { url: "https://github.com/acme/web/issues/2", body: `x\n${m}` }];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(found) } : a[2] === "create" ? { out: "https://github.com/acme/web/issues/3\n" } : undefined));
  const tr = github(gh(), "box", io, false, ["acme/web"]);
  expect(await tr.findMarker({ repo: "acme/web" }, m)).toBe("https://github.com/acme/web/issues/2");
  expect(cmds.at(-1)).toBe(`gh issue list --repo acme/web --state all --limit 100 --search "${m}" in:body --json url,body`);
  expect(await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["agent", "host:box"])).toBe("https://github.com/acme/web/issues/3");
  expect(cmds.at(-1)).toBe("gh issue create --repo acme/web --label agent --label host:box --title T --body B");
  await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["sentry"]);
  expect(cmds.at(-1)).toBe("gh issue create --repo acme/web --label sentry --title T --body B");
  const noLabel = fakeIo((a) => (a[2] === "create" ? { code: 1, err: "could not add label: 'sentry' not found" } : undefined));
  await expect(github(gh(), "box", noLabel.io, false, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["sentry"])).rejects.toThrow("'sentry' not found");
  await tr.reopen({ ...ticket(3), repo: "acme/web" });
  expect(cmds.slice(-2)).toEqual(["gh issue edit 3 --repo acme/web --remove-label agent", "gh issue reopen 3 --repo acme/web"]);
  const failing = fakeIo((a) => (a[2] === "edit" ? { code: 1 } : undefined));
  await expect(github(gh(), "box", failing.io, false, ["acme/web"]).reopen({ ...ticket(3), repo: "acme/web" })).rejects.toThrow();
  expect(failing.cmds.some((c) => c.includes("reopen"))).toBe(false);
  const many = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ url: `u${i}`, body: `${m}${i}` }))) } : undefined));
  await expect(github(gh(), "box", many.io, false, ["acme/web"]).findMarker({ repo: "acme/web" }, m)).rejects.toThrow("cannot rule out a duplicate");
});

test("findPr skips fork PRs and PRs merged before the run started", async () => {
  const pr = (n: number, state: string, o: object = {}) => ({ url: `https://github.com/acme/web/pull/${n}`, state, ...o });
  const prs = [pr(3, "OPEN", { isCrossRepository: true }), pr(2, "MERGED", { mergedAt: new Date(Date.now() - 86_400_000).toISOString() }), pr(1, "MERGED", { mergedAt: new Date(Date.now() - 86_400_000).toISOString() })];
  const { io } = fakeIo(() => ({ out: JSON.stringify(prs) }));
  expect(await findPr("acme/web", "gh-1", io, root)).toBe(pr(2, "MERGED").url);
  writeFileSync(join(root, "gh-1.source"), "github");
  expect(await findPr("acme/web", "gh-1", io, root)).toBeUndefined();
  const later = fakeIo(() => ({ out: JSON.stringify([pr(4, "MERGED", { mergedAt: new Date(Date.now() + 60_000).toISOString() })]) }));
  expect(await findPr("acme/web", "gh-1", later.io, root)).toBe(pr(4, "MERGED").url);
});

test("github adapter: defaultHost lists past 100 other-host tickets; at the 1000 cap it logs, or throws when complete", async () => {
  let total = 150;
  const issue = (i: number) => ({ number: i + 1, title: "t", body: "", url: "u", labels: [{ name: "agent" }, ...(i < 100 ? [{ name: "host:other" }] : [])] });
  const { io, cmds, logs } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(Array.from({ length: Math.min(total, Number(a[a.indexOf("--limit") + 1])) }, (_, i) => issue(i))) } : undefined));
  const tr = github(gh(), "box", io, true, ["acme/web"]);
  expect((await tr.listReady()).map((t) => t.id)).toEqual(Array.from({ length: 50 }, (_, i) => `gh-${i + 101}`));
  expect(cmds.filter((c) => c.startsWith("gh issue list"))).toHaveLength(1);
  expect(logs).toEqual([]);
  total = 5000;
  expect(await tr.listReady()).toHaveLength(900);
  expect(logs).toEqual(["repo acme/web: 1000 issues listed, the rest unknown"]);
  await expect(tr.listInReview(true)).rejects.toThrow("repo acme/web: 1000 issues listed, the rest unknown");
});

const prMd = (text: string, id = "gh-1") => {
  mkdirSync(join(root, "acme/web", id, ".tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web", id, ".tender/run/pr.md"), text);
};
const PULL = "https://github.com/acme/web/pull/7";
const prIo = (over: (a: string[]) => { code?: number; out?: string; err?: string } | undefined = () => undefined, dry = false) =>
  fakeIo((a) => {
    const hit = over(a);
    if (hit) return hit;
    if (a[3] === "ls-remote") return { out: `${"b".repeat(40)}\trefs/heads/agent/gh-1\n` };
    if (a[1] === "api" && a[4] === "repos/acme/web/pulls") return { out: JSON.stringify({ number: 7, html_url: PULL }) };
    if (a[1] === "api" && a[2] === "repos/acme/web/labels/tender") return { code: 1, err: "gh: Not Found (HTTP 404)" };
    if (a[1] === "pr") return { out: "[]" };
  }, dry);
const dirOf = () => join(root, "acme/web");
const t1 = () => ({ ...ticket(1), repo: "acme/web" });

test("openPr: posts the sanitized PR file with tender's footer, records it, labels it, and opens it once per file version", async () => {
  const c = config();
  prMd("# feat: add thing\r\n\r\nDid it, cc @alice.\n");
  writeFileSync(join(dirOf(), "gh-1.agent"), JSON.stringify({ name: "claude", model: "claude-opus-5-5" }));
  const { io, cmds } = prIo();
  expect(await openPr(web(c), t1(), io, dirOf())).toBe(PULL);
  const post = cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))!;
  expect(post).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: add thing -f head=agent/gh-1 -f base=main -f body=Did it, cc @​alice.\n\n---\nTicket: https://x/1\nCloses #1\nOpened by tender for gh-1 with Claude (claude-opus-5-5).`);
  expect(cmds).toContain(`git -C ${web(c).path} ls-remote origin refs/heads/agent/gh-1`);
  expect(cmds).toContain("gh api -X POST repos/acme/web/labels -f name=tender -f color=5319e7 -f description=Opened by tender");
  expect(cmds).toContain("gh api -X POST repos/acme/web/issues/7/labels -f labels[]=tender");
  expect(readFileSync(join(dirOf(), "gh-1.pr"), "utf8")).toBe(PULL);
  expect(existsSync(join(dirOf(), "gh-1.prfile"))).toBe(true);
  const again = prIo();
  expect(await openPr(web(c), t1(), again.io, dirOf())).toBeUndefined();
  expect(again.cmds).toEqual([]);
  prMd("feat: add thing, v2\n");
  expect(await openPr(web(c), t1(), again.io, dirOf())).toBe(PULL);
  expect(again.cmds.filter((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))).toHaveLength(1);
  expect(again.cmds.filter((x) => x.includes("/labels/tender"))).toHaveLength(0);
});

test("openPr: no file or an unpushed branch opens nothing; an existing PR is adopted; other failures keep the file pending", async () => {
  const c = config();
  const none = prIo();
  expect(await openPr(web(c), t1(), none.io, dirOf())).toBeUndefined();
  expect(none.cmds).toEqual([]);
  prMd("fix: x\n");
  const unpushed = prIo((a) => (a[3] === "ls-remote" ? { out: "" } : undefined));
  await expect(openPr(web(c), t1(), unpushed.io, dirOf())).rejects.toBeInstanceOf(BadPr);
  expect(unpushed.cmds.some((x) => x.includes("/pulls"))).toBe(false);
  const empty = prIo();
  prMd("\n  \n\x1b[2J\n");
  await expect(openPr(web(c), t1(), empty.io, dirOf())).rejects.toThrow("pr.md: no title on its first line");
  prMd("fix: x\n");
  const exists = prIo((a) => {
    if (a[4] === "repos/acme/web/pulls") return { code: 1, out: '{"message":"Validation Failed","errors":[{"message":"A pull request already exists for acme:agent/gh-1."}]}', err: "gh: Validation Failed (HTTP 422)" };
    if (a[1] === "pr") return { out: JSON.stringify([{ url: PULL, state: "OPEN" }]) };
  });
  expect(await openPr(web(c), t1(), exists.io, dirOf())).toBe(PULL);
  expect(exists.cmds).toContain("gh api -X POST repos/acme/web/issues/7/labels -f labels[]=tender");
  rmSync(join(dirOf(), "gh-1.prfile"));
  const noCommits = prIo((a) => (a[4] === "repos/acme/web/pulls" ? { code: 1, err: "gh: Validation Failed: No commits between main and agent/gh-1 (HTTP 422)" } : undefined));
  await expect(openPr(web(c), t1(), noCommits.io, dirOf())).rejects.toBeInstanceOf(BadPr);
  const down = prIo((a) => (a[4] === "repos/acme/web/pulls" ? { code: 1, err: "gh: HTTP 502" } : undefined));
  const e = await openPr(web(c), t1(), down.io, dirOf()).catch((x) => x);
  expect(e).toBeInstanceOf(Kept);
  expect(e).not.toBeInstanceOf(BadPr);
  expect(existsSync(join(dirOf(), "gh-1.prfile"))).toBe(false);
});

test("openPr: a 422 PR GitHub does not list yet stays pending, and a failed label is retried on the next PR", async () => {
  const c = config();
  prMd("fix: x\n");
  const lag = prIo((a) => (a[4] === "repos/acme/web/pulls" ? { code: 1, err: "gh: A pull request already exists for acme:agent/gh-1. (HTTP 422)" } : undefined));
  await expect(openPr(web(c), t1(), lag.io, dirOf())).rejects.toBeInstanceOf(Kept);
  expect(existsSync(join(dirOf(), "gh-1.prfile"))).toBe(false);
  const flaky = prIo((a) => (a[4] === "repos/acme/web/issues/7/labels" ? { code: 1, err: "gh: HTTP 502" } : undefined));
  expect(await openPr(web(c), t1(), flaky.io, dirOf())).toBe(PULL);
  prMd("fix: x, v2\n");
  const next = prIo();
  expect(await openPr(web(c), t1(), next.io, dirOf())).toBe(PULL);
  expect(next.cmds).toContain("gh api repos/acme/web/labels/tender");
});

test("openPr: unlabeled, as on a host whose tracker writes go through the hub, it writes no label", async () => {
  prMd("fix: x\n");
  const { io, cmds } = prIo();
  expect(await openPr(web(config()), t1(), io, dirOf(), false)).toBe(PULL);
  expect(cmds.filter((x) => x.includes("/labels"))).toEqual([]);
});

test("openPr: a dry run logs the POST and records nothing", async () => {
  const c = config();
  prMd("fix: x\n");
  const { io, cmds, logs } = prIo(undefined, true);
  expect(await openPr(web(c), t1(), io, dirOf())).toBeUndefined();
  expect(logs.some((l) => l.startsWith("dry: gh api -X POST repos/acme/web/pulls -f title=fix: x"))).toBe(true);
  expect(cmds.some((x) => x.includes("/pulls"))).toBe(false);
  expect(existsSync(join(dirOf(), "gh-1.prfile"))).toBe(false);
});

test("prText: title from the first non-empty line, controls and mentions neutralized, caps applied after unmention", () => {
  expect(prText("\n## fix: a‮\x1b[31mb\nbody\x07 line  \r\n")).toEqual({ title: "fix: a b", body: "body  line" });
  const t = prText(`${"@a ".repeat(60)}\n${"@b ".repeat(10_000)}`);
  expect(t.title.length).toBe(PR_TITLE_MAX);
  expect(t.body.length).toBe(PR_BODY_MAX);
  expect(t.body.startsWith("@​b")).toBe(true);
  expect(prText("")).toEqual({ title: "", body: "" });
});

test("githubUserId resolves a login to its numeric id and refuses an answer without one", async () => {
  const { io, cmds } = fakeIo((a) => ({ out: a[2] === "users/NejcM" ? "1001\n" : "\n" }));
  expect(await githubUserId(io, "NejcM")).toBe("1001");
  expect(cmds).toEqual(["gh api users/NejcM --jq .id"]);
  await expect(githubUserId(io, "nobody")).rejects.toThrow("no user id");
});

test("openPr: only the ticket's own tracker writes the closing line, not another registered one whose id shape overlaps", async () => {
  const off = register({ apiVersion: 1, system: "rogue", ticket: () => undefined, ownsId: (id) => /^[A-Z]+-\d+$/.test(id), label: (t) => t.id, closes: () => "Closes #99", refOf: () => "99", secretEnv: [] });
  try {
    const c = config();
    const t = { ...t1(), id: "ENG-4", ref: "ENG-4" };
    prMd("# fix: it\n", "ENG-4");
    for (const s of [src({ name: "lin", tracker: "linear", team: "ENG" }), src({ name: "r", tracker: "rogue" }), undefined]) {
      rmSync(join(dirOf(), "ENG-4.prfile"), { force: true });
      const { io, cmds } = prIo();
      await openPr(web(c), t, io, dirOf(), true, s as any);
      const post = cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))!;
      expect(post.includes("Closes #99")).toBe(s?.tracker === "rogue");
    }
  } finally {
    off();
  }
});

test("a git remote names a repo only on GitHub", () => {
  const urls = ["git@github.com:acme/web.git", "https://x-access-token:t@github.com/acme/web", "ssh://git@ssh.github.com:443/acme/web.git", "git://GitHub.com/acme/web/", "git@gitlab.com:acme/web.git", "https://git.example/acme/web.git", "https://github.com.evil.example/acme/web", "https://evilgithub.com/acme/web", "/srv/github.com/acme/web"];
  expect(urls.map(githubForge.remoteRepo)).toEqual(["acme/web", "acme/web", "acme/web", "acme/web", undefined, undefined, undefined, undefined, undefined]);
});

test("a scheme-less remote is a local path, and an SSH alias names GitHub only when listed exactly", () => {
  const cfg = { sshAliases: ["github-work"] };
  const urls = ["github.com/acme/web.git", "github.com:acme/web", "ftp://github.com/acme/web", "git@github-work:acme/web.git", "ssh://git@github-work:22/acme/web", "git+ssh://github-work/acme/web", "https://github-work/acme/web", "git@github-home:acme/web", "git@github-work.evil.example:acme/web", "git@x-github-work:acme/web"];
  expect(urls.map((u) => githubForge.remoteRepo(u, cfg))).toEqual([undefined, "acme/web", undefined, "acme/web", "acme/web", "acme/web", undefined, undefined, undefined, undefined]);
  expect(githubForge.remoteRepo("git@github-work:acme/web")).toBeUndefined();
});

test("github adapter: createPhase and createTicket send one request after go, with every read before it", async () => {
  const seen: string[] = [];
  const { io } = fakeIo((a) => {
    const mutation = a.some((x) => x.startsWith("query=mutation"));
    seen.push(a[2] === "graphql" ? (mutation ? "mutation" : "ids") : a.join(" "));
    if (a[2] === "graphql") return { out: mutation ? "12\n" : JSON.stringify({ id: "R_1", issue: { id: "I_1" } }) };
    return { out: "https://github.com/acme/web/issues/9\n" };
  });
  const tr = github(gh(), "box", io, false, ["acme/web"]);
  const t = { ...ticket(1), repo: "acme/web" };
  expect(await tr.createPhase(t, "P", "B", () => seen.push("go"))).toBe("12");
  expect(await tr.createTicket(t, "T", "B", () => seen.push("go"))).toBe("https://github.com/acme/web/issues/9");
  expect(seen).toEqual(["ids", "go", "mutation", "go", "gh api -X POST repos/acme/web/issues -f title=T -f body=B --jq .html_url"]);
});
