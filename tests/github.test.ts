import { expect, test } from "bun:test";
import { github, githubUserId } from "../src/trackers/github";
import { linear, linearTicket } from "../src/trackers/linear";
import { Kept, labelPriority } from "../src/util";
import { openPr, PR_BODY_MAX, PR_TITLE_MAX, prText } from "../src/session/publish";
import { BadPr } from "../src/forges/forge";
import { findPr, githubForge, prFeed } from "../src/forges/github";
import { spawnRun } from "../src/run";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, fakeIo, root, gh, hubMirror, lin, phase, src, ticket, useTempRoot, web, windowsOut, withLinearKey, prBranch, prRows, hostLogin } from "./helpers";

useTempRoot();

test("github adapter: claim, park, parked and closed edit and read the issue", async () => {
  const l = gh();
  const { io, cmds } = fakeIo((a) => (a[1] === "issue" && a[2] === "view" ? { out: '{"state":"CLOSED"}' } : undefined));
  const tr = github(l, io, ["acme/web"]);
  await tr.claim({ ...ticket(7), repo: "acme/web" }, "box");
  expect(cmds).toContain("gh issue edit 7 --repo acme/web --add-label in-progress --add-assignee @me");
  expect(cmds).toContain("gh issue comment 7 --repo acme/web --body tender: picked up on box");
  await tr.claim({ ...ticket(7), repo: "acme/web" });
  expect(cmds.at(-1)).toBe("gh issue comment 7 --repo acme/web --body tender: picked up");
  await tr.park({ ...ticket(7), repo: "acme/web" });
  expect(cmds.at(-1)).toBe("gh issue edit 7 --repo acme/web --add-label needs-human");
  const { io: io2, cmds: cmds2 } = fakeIo(() => ({ out: JSON.stringify({ labels: [{ name: "NEEDS-HUMAN" }] }) }));
  expect(await github(l, io2, ["acme/web"]).parked({ ...ticket(7), repo: "acme/web" })).toBe(true);
  expect(cmds2).toEqual(["gh issue view 7 --repo acme/web --json labels"]);
  expect(await tr.closed("gh-7", "acme/web")).toBe("done");
  expect(cmds).toContain("gh issue view 7 --repo acme/web --json state,stateReason");
  await expect(tr.closed("ENG-1", "acme/web")).rejects.toThrow();
});

test("github adapter: closed as not planned or duplicate is canceled, as completed is done, open is neither", async () => {
  const l = gh();
  for (const [state, stateReason, want] of [["CLOSED", "NOT_PLANNED", "canceled"], ["CLOSED", "DUPLICATE", "canceled"], ["CLOSED", "COMPLETED", "done"], ["CLOSED", "", "done"], ["OPEN", "REOPENED", undefined]]) {
    const { io } = fakeIo(() => ({ out: JSON.stringify({ state, stateReason }) }));
    expect(await github(l, io, ["acme/web"]).closed("gh-7", "acme/web")).toBe(want as any);
  }
});

test("github adapter: an issue is deleted only when the REST lookup answers 410; a transfer reads its real state; any other failure throws", async () => {
  const l = gh();
  let err = "GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)";
  let api: { code: number; out: string; err: string } = { code: 1, out: '{"message":"Not Found","status":"404"}', err: "gh: Not Found (HTTP 404)" };
  const calls: string[][] = [];
  const { io } = fakeIo();
  io.run = async (a: string[]) => (calls.push(a), a[1] === "api" ? api : { code: 1, out: "", err });
  const tr = github(l, io, ["acme/web"]);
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
  const tr = github(l, io, ["acme/web"]);
  await tr.claim({ ...ticket(7), repo: "acme/web" }, "box");
  expect(cmds).toEqual(["gh issue edit 7 --repo acme/web --add-label in-progress --add-assignee @me", "gh issue comment 7 --repo acme/web --body tender: picked up on box"]);
  expect(logs).toContain("gh-7: picked-up comment failed: gh issue comment: boom");
  failEdit = true;
  await expect(tr.claim({ ...ticket(7), repo: "acme/web" })).rejects.toThrow("gh issue edit: boom");
});

test("github adapter: status moves resolve once the label edit lands, whatever their comment does", async () => {
  let failEdit = false;
  const { io, logs } = fakeIo((a) => (a[2] === "comment" || (failEdit && a[2] === "edit") ? { code: 1 } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  const t = { ...ticket(7), repo: "acme/web" };
  await tr.toReview(t, "PR: u");
  await tr.toReadyToMerge!(t, "ready to merge: u");
  expect(logs.filter((m) => m.startsWith("gh-7: status comment failed"))).toHaveLength(2);
  failEdit = true;
  await expect(tr.toReview(t, "PR: u")).rejects.toThrow("gh issue edit: boom");
  await expect(tr.toReadyToMerge!(t, "ready to merge: u")).rejects.toThrow("gh issue edit: boom");
});

test("github adapter: phases become sub-issues that are never picked up as work", async () => {
  const c = config();
  const issues: { number: number; title: string; body: string; url: string; labels: string[]; open: boolean; parent?: string }[] = [{ number: 1, title: "t", body: "", url: "u", labels: ["agent", "in-progress"], open: true }];
  let prs = prRows();
  let stuck = false;
  const { io, cmds, logs } = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(["acme/web/gh-1"]);
    if (prBranch(a)) return prs;
    const v = (k: string) => a.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1);
    if (a[2] === "graphql" && v("query")!.startsWith("mutation")) {
      issues.push({ number: issues.length + 1, title: v("title")!, body: "", url: "u", labels: [], open: true, parent: v("parent")!.slice(2) });
      return { out: `${issues.length}\n` };
    }
    if (a[2] === "graphql") return { out: JSON.stringify({ id: "R_1", issue: { id: `I_${v("number")}` } }) };
    if (a[1] === "api") return { out: JSON.stringify(issues.filter((x) => a[2] === `repos/acme/web/issues/${x.parent}/sub_issues?per_page=100`)) };
    const i = issues.find((x) => String(x.number) === a[3]);
    if (a[2] === "edit") {
      if (stuck && a.includes("--remove-label")) return { code: 1, err: "HTTP 502" };
      if (a.includes("--add-label")) i!.labels.push(a[a.indexOf("--add-label") + 1]!);
      i!.labels = i!.labels.filter((x) => !a.includes("--remove-label") || x !== a[a.indexOf("--remove-label") + 1]);
    }
    if (a[2] === "close") i!.open = false;
    if (a[2] === "list") {
      const want = a.flatMap((x, k) => (a[k - 1] === "--label" ? [x] : []));
      return { out: JSON.stringify(issues.filter((x) => x.open && want.every((w) => x.labels.includes(w))).map((x) => ({ ...x, labels: x.labels.map((name) => ({ name })) }))) };
    }
  });
  const tr = github(gh(c), io, ["acme/web"]);
  const phases = (final?: true) => ({ phases: [phase("a", "in-progress"), phase("b", "done")], ...(final && { final }) });
  const t = { ...ticket(1), repo: "acme/web", labels: ["agent", "in-progress"] };
  const post = hubMirror(tr, t, "github", "acme/web#1");
  await post(phases());
  expect(issues.slice(1).map((x) => [x.parent, x.title])).toEqual([["1", "gh-1: Do a"], ["1", "gh-1: Do b"]]);
  expect(cmds.find((x) => x.includes("createIssue"))).toEndWith("-f repo=R_1 -f parent=I_1 -f title=gh-1: Do a -f body=b\n\ntender-phase: a --jq .data.createIssue.issue.number");
  expect(cmds).toContain("gh issue edit 2 --repo acme/web --add-label in-progress");
  expect(cmds).toContain("gh issue edit 3 --repo acme/web --add-label in-progress");
  expect(issues[1]!.labels).toEqual(["in-progress"]);
  let at = cmds.length;
  await post(phases());
  expect(cmds.slice(at).filter((x) => /issue (create|edit|close|comment)|createIssue/.test(x))).toEqual([]);
  at = cmds.length;
  await post(phases(true));
  expect(cmds.slice(at).filter((x) => /issue (create|edit|close)|createIssue/.test(x))).toEqual(["gh issue close 3 --repo acme/web", "gh issue edit 3 --repo acme/web --remove-label in-progress"]);
  expect(issues[2]!.labels).toEqual([]);
  stuck = true;
  await tr.setPhase!(t, "2", "done");
  expect([issues[1]!.open, issues[1]!.labels]).toEqual([false, ["in-progress"]]);
  expect(logs.at(-1)).toMatch(/^gh-1: in-progress label not removed from #2: .*HTTP 502/s);
});

test("priority: Linear field and GitHub priority:* labels map to one rank", () => {
  expect([0, 1, 2, 3, 4, undefined, null, 9].map((priority) => linearTicket({ identifier: "ENG-1", priority }).priority)).toEqual([undefined, 1, 2, 3, 4, undefined, undefined, undefined]);
  expect(labelPriority(["bug", "Priority:HIGH"])).toBe(2);
  expect(labelPriority(["priority:low", "priority:urgent"])).toBe(1);
  expect(labelPriority(["priority:medium"])).toBe(3);
  for (const l of [[], ["priority:p0"], ["p1"], ["prio:high"], ["priority: high"], ["priority:highest"]]) expect(labelPriority(l)).toBeUndefined();
});

test("trackers: done closes the GitHub issue, moves the Linear ticket to the first done state", async () => {
  const s = gh();
  const g = fakeIo();
  await github(s, g.io, ["acme/web"]).done(ticket(3));
  expect(g.cmds).toEqual(["gh issue close 3 --repo acme/web"]);
  const bodies: any[] = [];
  const f = (async (_u: string, init: any) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    return Response.json({ data: b.query.includes("workflowStates") ? { workflowStates: { nodes: [{ id: "s-done", name: "Done", team: { id: "t" } }] } } : { issueUpdate: { success: true } } });
  }) as any;
  const l = lin(config({ hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }));
  await withLinearKey(() => linear(l, { ...fakeIo().io, fetch: f }).done({ ...ticket(1), ref: "uuid-1" }));
  expect(bodies.at(-1).variables).toEqual({ id: "uuid-1", i: { stateId: "s-done" } });
});

test("github adapter: comments parsed from gh issue view, author is the login", async () => {
  const out = { comments: [{ id: "IC_1", body: "tender: picked up", createdAt: "2026-01-01T10:00:00Z", author: { login: "op" } }, { id: "IC_2", body: "yes", createdAt: "2026-01-01T11:00:00Z", author: null }] };
  const { io, cmds } = fakeIo((a) => (a[2] === "view" ? { out: JSON.stringify(out) } : undefined));
  expect(await github(gh(), io, []).comments(ticket(7), 0)).toEqual([
    { id: "IC_1", body: "tender: picked up", createdAt: "2026-01-01T10:00:00Z", author: "op" },
    { id: "IC_2", body: "yes", createdAt: "2026-01-01T11:00:00Z", author: undefined },
  ]);
  expect(cmds).toEqual(["gh issue view 7 --repo acme/web --json comments"]);
});

test("github adapter: tickets assigned only to others carry them; unassigned or with the gh user among them do not; the user is read once", async () => {
  const issue = (number: number, ...logins: string[]) => JSON.stringify({ number, title: "t", body: "", html_url: "u", state: "open", updated_at: "2026-01-01T00:00:00Z", labels: ["agent"], assignees: logins });
  const { io, cmds } = fakeIo((a) => (a[1] === "api" && a[2] === "user" ? { out: "me\n" } : a[1] === "api" ? { out: [issue(1), issue(2, "Me"), issue(3, "alice"), issue(4, "alice", "me")].join("\n") } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  expect((await tr.changes!()).tickets.map((t) => [t.id, t.otherAssignee, t.state])).toEqual([["gh-1", undefined, "ready"], ["gh-2", undefined, "ready"], ["gh-3", "alice", "open"], ["gh-4", undefined, "ready"]]);
  await tr.changes!();
  expect(cmds.filter((x) => x.startsWith("gh api user"))).toEqual(["gh api user --jq .login"]);
});

test("github adapter: an issue type adds a type:<name> label unless one is there, on a poll and a view", async () => {
  const issue = (number: number, type: string | null, ...labels: string[]) => JSON.stringify({ number, title: "t", body: "", html_url: `https://github.com/acme/web/issues/${number}`, state: "open", updated_at: "2026-01-01T00:00:00Z", labels, assignees: [], type });
  const { io, cmds } = fakeIo((a) => (a[1] === "api" && a[2] === "user" ? { out: "me\n" } : a[1] === "api" ? { out: [issue(1, "Bug", "agent"), issue(2, "Bug", "Type:bug"), issue(3, null)].join("\n") } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  expect((await tr.changes!()).tickets.map((t) => t.labels)).toEqual([["agent", "type:bug"], ["Type:bug"], []]);
  expect(cmds.find((x) => x.startsWith("gh api --paginate"))).toContain("type: .type.name");
  const viewed = fakeIo((a) => (a[2] === "repos/acme/web/issues/1" ? { out: issue(1, "Bug", "agent") } : undefined));
  expect((await github(gh(), viewed.io, ["acme/web"]).view(ticket(1))).labels).toEqual(["agent", "type:bug"]);
});

test("github adapter: a ticket's creator is its numeric user id on a poll, a webhook and a view, which reads REST and refuses a transferred issue", async () => {
  const rest = (number: number, o: object = {}) => JSON.stringify({ number, title: "t", body: "b", html_url: `https://github.com/acme/web/issues/${number}`, state: "open", updated_at: "2026-01-01T00:00:00Z", labels: ["agent"], assignees: [], type: "Bug", user_id: 7001, ...o });
  const { io, cmds } = fakeIo((a) => {
    if (a[1] === "api" && a[2] === "user") return { out: "me\n" };
    if (a[2] === "--paginate") return { out: a[3]!.includes("/comments") ? "" : rest(1) };
    if (a[2] === "repos/acme/web/issues/1") return { out: rest(1) };
    if (a[2] === "repos/acme/web/issues/2") return { out: rest(2, { state: "closed", user_id: null }) };
    if (a[2] === "repos/acme/web/issues/3") return { out: rest(9, { html_url: "https://github.com/acme/other/issues/9" }) };
    if (a[2] === "repos/acme/web/issues/4") return { out: rest(4, { html_url: "https://github.com/acme/web/pull/4" }) };
  });
  const tr = github(gh(), io, ["acme/web"]);
  expect((await tr.changes!()).tickets.map((t) => t.authorId)).toEqual(["7001"]);
  expect(cmds.find((x) => x.startsWith("gh api --paginate"))).toContain("user_id: .user.id");
  expect(await tr.view(ticket(1))).toEqual({ title: "t", body: "b", labels: ["agent", "type:bug"], open: true, authorId: "7001" });
  expect(cmds.at(-1)).toStartWith("gh api repos/acme/web/issues/1 --jq {number,");
  expect(await tr.view(ticket(2))).toMatchObject({ open: false, authorId: undefined });
  await expect(tr.view(ticket(3))).rejects.toThrow("moved to another repo");
  await expect(tr.view(ticket(4))).rejects.toThrow("acme/web#4 is a pull request, not an issue");
  expect(cmds.some((c) => c.startsWith("gh issue view"))).toBe(false);
  const req = new Request("http://hub", { method: "POST", headers: { "x-github-event": "issues" }, body: JSON.stringify({ action: "edited", repository: { full_name: "acme/web" }, issue: { number: 1 } }) });
  expect((await (await tr.webhook!(req)).changes()).tickets.map((t) => t.authorId)).toEqual(["7001"]);
});

test("github adapter: a webhook for a deleted issue, or one moved out of reach, changes nothing; any other failed read still fails it", async () => {
  const errs: Record<string, string> = { "4": "gh: Not Found (HTTP 404)\n", "5": "gh: This issue was deleted (HTTP 410)\n", "6": "gh: Server Error (HTTP 502)\n" };
  const { io } = fakeIo((a) => (a[1] === "api" ? { code: 1, err: errs[a[2]!.split("/").at(-1)!] } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  const hook = async (event: string, number: number) => (await tr.webhook!(new Request("http://hub", { method: "POST", headers: { "x-github-event": event }, body: JSON.stringify({ action: event === "issues" ? "deleted" : "created", repository: { full_name: "acme/web" }, issue: { number }, comment: { id: 1, body: "hi" } }) }))).changes();
  for (const n of [4, 5]) for (const e of ["issues", "issue_comment"]) expect(await hook(e, n)).toEqual({ tickets: [], comments: [] });
  await expect(hook("issues", 6)).rejects.toThrow("HTTP 502");
  await expect(tr.view(ticket(5))).rejects.toThrow("HTTP 410");
});

test("github adapter: blockers are read fresh; open, cross-repo and closed read right; truncated or malformed throws", async () => {
  const node = (number: number, state: string, repo = "acme/web") => ({ id: `I_${number}`, number, state, title: "b", url: `https://github.com/${repo}/issues/${number}` });
  const blocked: Record<string, unknown> = {
    1: { nodes: [node(5, "OPEN"), node(6, "CLOSED"), node(7, "OPEN", "acme/api")], totalCount: 3 },
    2: { nodes: [node(6, "CLOSED")], totalCount: 1 },
    4: { nodes: [node(5, "OPEN")], totalCount: 60 },
    8: { nodes: [null], totalCount: 1 },
    9: { totalCount: 0 },
    10: { nodes: [{ id: "", number: 0, state: "", title: "", url: "" }], totalCount: 1 },
    11: { nodes: [node(5, "OPEN")], totalCount: null },
  };
  const { io, cmds } = fakeIo((a) => (a[1] === "issue" && a[2] === "view" ? { out: JSON.stringify(a[3] === "3" ? {} : { blockedBy: blocked[a[3]!] }) } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  const t = (n: number) => ({ ...ticket(n), repo: "acme/web" });
  expect(await tr.blockers(t(1))).toEqual(["https://github.com/acme/web/issues/5", "https://github.com/acme/api/issues/7"]);
  expect(await tr.blockers(t(2))).toEqual([]);
  await expect(tr.blockers(t(3))).rejects.toThrow("gh-3: blocker list truncated or malformed");
  for (const n of [4, 8, 9, 10, 11]) await expect(tr.blockers(t(n))).rejects.toThrow("blocker list truncated or malformed");
  expect(cmds[0]).toBe("gh issue view 1 --repo acme/web --json blockedBy");
});

test("github adapter: intake files with labels, finds a marker only in a body that holds it, reopens without the ready label", async () => {
  const m = "tender-intake: acme/web:errs:a";
  const found = [{ url: "https://github.com/acme/web/issues/1", body: "mentions tender intake acme web errs a" }, { url: "https://github.com/acme/web/issues/4", body: `x\n${m}bc` }, { url: "https://github.com/acme/web/issues/5", body: `quoted ${m} inline` }, { url: "https://github.com/acme/web/issues/2", body: `x\n${m}` }];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(found) } : a[2] === "create" ? { out: "https://github.com/acme/web/issues/3\n" } : a[2] === "user" ? { out: "tender\n" } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  expect(await tr.findMarker({ repo: "acme/web" }, m)).toBe("https://github.com/acme/web/issues/2");
  expect(cmds[0]).toBe(`gh issue list --repo acme/web --state all --limit 100 --search "${m}" in:body --json url,body,author`);
  expect(await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["agent", "host:box"])).toBe("https://github.com/acme/web/issues/3");
  expect(cmds.at(-1)).toBe("gh issue create --repo acme/web --label agent --label host:box --title T --body B");
  await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["sentry"]);
  expect(cmds.at(-1)).toBe("gh issue create --repo acme/web --label sentry --title T --body B");
  const noLabel = fakeIo((a) => (a[2] === "create" ? { code: 1, err: "could not add label: 'sentry' not found" } : undefined));
  await expect(github(gh(), noLabel.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["sentry"])).rejects.toThrow("'sentry' not found");
  expect(noLabel.cmds.slice(-2)).toEqual(["gh label create --repo acme/web -- sentry", "gh issue create --repo acme/web --label sentry --title T --body B"]);
  let created = false;
  const missing = fakeIo((a) => (a[1] === "label" ? ((created = true), a.at(-1) === "agent" ? { code: 1, err: "label with name \"agent\" already exists" } : undefined) : a[2] === "create" ? (created ? { out: "https://github.com/acme/web/issues/9\n" } : { code: 1, err: "could not add label: 'sentry' not found" }) : undefined));
  expect(await github(gh(), missing.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["agent", "sentry"])).toBe("https://github.com/acme/web/issues/9");
  expect(missing.cmds.filter((c) => c.startsWith("gh label"))).toEqual(["gh label create --repo acme/web -- agent", "gh label create --repo acme/web -- sentry"]);
  expect(missing.logs.some((m) => m.startsWith("label agent not created"))).toBe(false);
  const forbidden = fakeIo((a) => (a[1] === "label" ? { code: 1, err: "HTTP 403: Must have admin rights" } : a[2] === "create" ? { code: 1, err: "could not add label: '-urgent' not found" } : undefined));
  await expect(github(gh(), forbidden.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["-urgent"])).rejects.toThrow("'-urgent' not found");
  expect(forbidden.cmds).toContain("gh label create --repo acme/web -- -urgent");
  expect(forbidden.logs.some((m) => m.startsWith("label -urgent not created on acme/web: ") && m.includes("403"))).toBe(true);
  const denied = fakeIo((a) => (a[2] === "create" ? { code: 1, err: "HTTP 403: Resource not accessible by integration" } : undefined));
  await expect(github(gh(), denied.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["sentry"])).rejects.toThrow("403");
  expect(denied.cmds.some((c) => c.startsWith("gh label"))).toBe(false);
  let made = false;
  const unlabelled = fakeIo((a) => (a[1] === "label" ? void (made = true) : a[2] === "edit" && !made ? { code: 1, err: "failed to update https://github.com/acme/web/issues/3: 'agent' not found\nfailed to update 1 issue" } : undefined));
  await github(gh(), unlabelled.io, ["acme/web"]).addLabels({ ...ticket(3), repo: "acme/web" }, ["agent"]);
  expect(unlabelled.cmds).toEqual(["gh issue edit 3 --repo acme/web --add-label agent", "gh label create --repo acme/web -- agent", "gh issue edit 3 --repo acme/web --add-label agent"]);
  const stillMissing = fakeIo((a) => (a[2] === "edit" ? { code: 1, err: "failed to update https://github.com/acme/web/issues/3: 'agent' not found" } : undefined));
  await expect(github(gh(), stillMissing.io, ["acme/web"]).addLabels({ ...ticket(3), repo: "acme/web" }, ["agent"])).rejects.toThrow("'agent' not found");
  expect(stillMissing.cmds.filter((c) => c.startsWith("gh issue edit"))).toHaveLength(2);
  const editDenied = fakeIo((a) => (a[2] === "edit" ? { code: 1, err: "failed to update https://github.com/acme/web/issues/3: GraphQL: Resource not accessible by integration" } : undefined));
  await expect(github(gh(), editDenied.io, ["acme/web"]).addLabels({ ...ticket(3), repo: "acme/web" }, ["agent"])).rejects.toThrow("not accessible");
  expect(editDenied.cmds.some((c) => c.startsWith("gh label"))).toBe(false);
  await tr.reopen({ ...ticket(3), repo: "acme/web" });
  expect(cmds.slice(-2)).toEqual(["gh issue edit 3 --repo acme/web --remove-label agent", "gh issue reopen 3 --repo acme/web"]);
  const failing = fakeIo((a) => (a[2] === "edit" ? { code: 1 } : undefined));
  await expect(github(gh(), failing.io, ["acme/web"]).reopen({ ...ticket(3), repo: "acme/web" })).rejects.toThrow();
  expect(failing.cmds.some((c) => c.includes("reopen"))).toBe(false);
  const many = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ url: `u${i}`, body: `${m}${i}` }))) } : a[2] === "user" ? { out: "tender\n" } : undefined));
  await expect(github(gh(), many.io, ["acme/web"]).findMarker({ repo: "acme/web" }, m)).rejects.toThrow("cannot rule out a duplicate");
});

test("github adapter: a page full of strangers' markers does not hide tender's own ticket", async () => {
  const m = "tender-guardrail: acme/web#7";
  const spam = Array.from({ length: 100 }, (_, i) => ({ url: `https://github.com/acme/web/issues/${i + 2}`, body: m, author: { login: "mallory" } }));
  const lookup = async (mine: object[]) => {
    const { io, cmds } = fakeIo((a) => (a[2] === "user" ? { out: "Tender\n" } : a[2] === "list" ? { out: JSON.stringify(a.some((x) => x.endsWith(" author:tender")) ? mine : spam) } : undefined));
    return { found: await github(gh(), io, ["acme/web"]).markerTickets!({ repo: "acme/web" }, m), cmds };
  };
  const { found, cmds } = await lookup([{ url: "https://github.com/acme/web/issues/1", body: m, author: { login: "Tender" } }]);
  expect(found.filter((t) => t.own).map((t) => t.url)).toEqual(["https://github.com/acme/web/issues/1"]);
  expect(found).toHaveLength(101);
  expect(cmds.at(-1)).toBe(`gh issue list --repo acme/web --state all --limit 100 --search "${m}" in:body author:tender --json url,body,author`);
  expect((await lookup([])).found.some((t) => t.own)).toBe(false);
});

test("github adapter: markerTickets lists exact-line matches with authorship by the gh login; fileTicket runs go after the labels exist", async () => {
  const m = "tender-intake: acme/web:errs:sentry-1";
  const found = [{ url: "https://github.com/acme/web/issues/1", body: `quoted ${m} inline`, author: { login: "Tender" } }, { url: "https://github.com/acme/web/issues/2", body: `x\n${m}`, author: { login: "Tender" } }, { url: "https://github.com/acme/web/issues/3", body: `${m}\n`, author: { login: "mallory" } }];
  const { io, cmds } = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(found) } : a[1] === "api" && a[2] === "user" ? { out: "tender\n" } : undefined));
  const tr = github(gh(), io, ["acme/web"]);
  expect(await tr.markerTickets!({ repo: "acme/web" }, m)).toEqual([
    { url: "https://github.com/acme/web/issues/2", body: `x\n${m}`, own: true },
    { url: "https://github.com/acme/web/issues/3", body: `${m}\n`, own: false },
  ]);
  expect(cmds[0]).toBe(`gh issue list --repo acme/web --state all --limit 100 --search "${m}" in:body --json url,body,author`);
  const many = fakeIo((a) => (a[2] === "list" ? { out: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ url: `u${i}`, body: `${m}${i}` }))) } : a[2] === "user" ? { out: "tender\n" } : undefined));
  await expect(github(gh(), many.io, ["acme/web"]).markerTickets!({ repo: "acme/web" }, m)).rejects.toThrow("cannot rule out a duplicate");
  const order: string[] = [];
  const labels = fakeIo((a) => (order.push(a.slice(0, 3).join(" ")), a[1] === "api" && a[2] === "repos/acme/web/labels/no-automerge" ? { code: 1, err: "HTTP 404" } : a[2] === "create" ? { out: "https://github.com/acme/web/issues/7\n" } : undefined));
  expect(await github(gh(), labels.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["no-automerge"], () => void order.push("go"))).toBe("https://github.com/acme/web/issues/7");
  expect(order).toEqual(["gh api repos/acme/web/labels/no-automerge", "gh label create", "go", "gh issue create"]);
  let went = false;
  const denied = fakeIo((a) => (a[1] === "api" ? { code: 1, err: "HTTP 404" } : a[1] === "label" ? { code: 1, err: "HTTP 403: Must have admin rights" } : undefined));
  await expect(github(gh(), denied.io, ["acme/web"]).fileTicket({ repo: "acme/web" }, "T", "B", ["no-automerge"], () => void (went = true))).rejects.toThrow("403");
  expect(went).toBe(false);
  expect(denied.cmds.some((c) => c.startsWith("gh issue create"))).toBe(false);
});

test("findPr asks for the repo's own branch and skips fork PRs, closed PRs and PRs merged before the run started", async () => {
  const pr = (n: number, state: string, o: object = {}) => ({ html_url: `https://github.com/acme/web/pull/${n}`, state, merged_at: null as string | null, head: { repo: { full_name: "acme/web" } as object | null }, base: { repo: { full_name: "acme/web" } }, ...o });
  const old = { merged_at: new Date(Date.now() - 86_400_000).toISOString() };
  const prs = [pr(5, "open", { head: { repo: null } }), pr(4, "open", { head: { repo: { full_name: "acme/web-fork" } } }), pr(3, "closed"), pr(2, "closed", old), pr(1, "closed", old)];
  const { io, cmds } = fakeIo(() => ({ out: JSON.stringify(prs) }));
  expect(await findPr("acme/web", "gh-1", io, root)).toBe(pr(2, "closed").html_url);
  // The owner in the query keeps other accounts' branches of that name out of the page.
  expect(cmds).toEqual(["gh api repos/acme/web/pulls?head=acme:agent%2Fgh-1&state=all&per_page=100"]);
  writeFileSync(join(root, "gh-1.source"), "github");
  expect(await findPr("acme/web", "gh-1", io, root)).toBeUndefined();
  const later = fakeIo(() => ({ out: JSON.stringify([pr(4, "closed", { merged_at: new Date(Date.now() + 60_000).toISOString() })]) }));
  expect(await findPr("acme/web", "gh-1", later.io, root)).toBe(pr(4, "closed").html_url);
});

const prMd = (text: string, id = "gh-1") => {
  mkdirSync(join(root, "acme/web", id, ".tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web", id, ".tender/run/pr.md"), text);
  hostLogin(join(root, "acme/web", id));
};
const PULL = "https://github.com/acme/web/pull/7";
const prIo = (over: (a: string[]) => { code?: number; out?: string; err?: string } | undefined = () => undefined, dry = false) =>
  fakeIo((a) => {
    const hit = over(a);
    if (hit) return hit;
    if (a[3] === "ls-remote") return { out: `${"b".repeat(40)}\trefs/heads/agent/gh-1\n` };
    if (a[1] === "api" && a[4] === "repos/acme/web/pulls") return { out: JSON.stringify({ number: 7, html_url: PULL }) };
    if (a[1] === "api" && a[2] === "repos/acme/web/labels/tender") return { code: 1, err: "gh: Not Found (HTTP 404)" };
    if (prBranch(a)) return prRows();
  }, dry);
const dirOf = () => join(root, "acme/web");
const t1 = () => ({ ...ticket(1), repo: "acme/web", hub: { system: "github", phases: true, filing: 5, closes: "Closes #1" } });

test("openPr: posts the sanitized PR file with tender's footer, records it, labels it, and opens it once per file version", async () => {
  const c = config();
  prMd("# feat: add thing\r\n\r\nDid it, cc @alice.\n");
  writeFileSync(join(dirOf(), "gh-1.agent"), JSON.stringify({ name: "claude", model: "claude-opus-5-5" }));
  const { io, cmds } = prIo();
  expect(await openPr(web(c), t1(), io, dirOf())).toBe(PULL);
  const post = cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))!;
  expect(post).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: add thing -f head=agent/gh-1 -f base=main -f body=Did it, cc @​alice.\n\n---\nTicket: https://x/1\nCloses #1`);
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
  prMd("x".repeat(65 * 1024));
  await expect(openPr(web(c), t1(), empty.io, dirOf())).rejects.toThrow(/^pr\.md: must be a regular file under 64 KiB$/);
  prMd("fix: x\n");
  const exists = prIo((a) => {
    if (a[4] === "repos/acme/web/pulls") return { code: 1, out: '{"message":"Validation Failed","errors":[{"message":"A pull request already exists for acme:agent/gh-1."}]}', err: "gh: Validation Failed (HTTP 422)" };
    if (prBranch(a)) return prRows(PULL);
  });
  expect(await openPr(web(c), t1(), exists.io, dirOf())).toBe(PULL);
  expect(exists.cmds).toContain("gh api -X POST repos/acme/web/issues/7/labels -f labels[]=tender");
  rmSync(join(dirOf(), "gh-1.prfile"));
  const noCommits = prIo((a) => (a[4] === "repos/acme/web/pulls" ? { code: 1, err: "gh: Validation Failed: No commits between main and agent/gh-1 (HTTP 422)" } : undefined));
  await expect(openPr(web(c), t1(), noCommits.io, dirOf())).rejects.toBeInstanceOf(BadPr);
  const bare = prIo((a) => (a[4] === "repos/acme/web/pulls" ? { code: 1, out: '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"No commits between main and agent/gh-1"},null]}', err: "gh: Validation Failed (HTTP 422)" } : undefined));
  await expect(openPr(web(c), t1(), bare.io, dirOf())).rejects.toThrow("pr.md: gh api pulls: gh: Validation Failed (HTTP 422): No commits between main and agent/gh-1");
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

test("openPr: attribution controls the Opened by tender footer, and a hub-only task with no footer lines emits no bare ---", async () => {
  prMd("# feat: add thing\n\nDid it.\n");
  writeFileSync(join(dirOf(), "gh-1.agent"), JSON.stringify({ name: "claude", model: "claude-opus-5-5" }));
  const on = prIo();
  const cOn = config({ repos: [{ name: "acme/web", attribution: true }] });
  expect(await openPr(web(cOn), t1(), on.io, dirOf())).toBe(PULL);
  expect(on.cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: add thing -f head=agent/gh-1 -f base=main -f body=Did it.\n\n---\nTicket: https://x/1\nCloses #1\nOpened by tender for gh-1 with Claude (claude-opus-5-5).`);

  rmSync(join(dirOf(), "gh-1.prfile"));
  const hubTask = { ...ticket(1), id: "T-4", ref: "T-4", url: "", repo: "acme/web" };
  prMd("# feat: hub only\n\nJust the body.\n", "T-4");
  const off = prIo((a) => (a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\trefs/heads/agent/T-4\n` } : undefined));
  expect(await openPr(web(config()), hubTask, off.io, dirOf())).toBe(PULL);
  expect(off.cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: hub only -f head=agent/T-4 -f base=main -f body=Just the body.`);

  rmSync(join(dirOf(), "T-4.prfile"));
  prMd("# feat: title only\n", "T-4");
  const empty = prIo((a) => (a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\trefs/heads/agent/T-4\n` } : undefined));
  expect(await openPr(web(config()), hubTask, empty.io, dirOf())).toBe(PULL);
  expect(empty.cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: title only -f head=agent/T-4 -f base=main -f body=`);

  rmSync(join(dirOf(), "T-4.prfile"));
  const hubOn = prIo((a) => (a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\trefs/heads/agent/T-4\n` } : undefined));
  expect(await openPr(web(cOn), hubTask, hubOn.io, dirOf())).toBe(PULL);
  expect(hubOn.cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))).toBe(`gh api -X POST repos/acme/web/pulls -f title=feat: title only -f head=agent/T-4 -f base=main -f body=---\nOpened by tender for T-4.`);
});

test("openPr: the closing line is the hub's, from the ticket's own tracker; a runner reads no adapter for it", async () => {
  const c = config();
  prMd("# fix: it\n", "ENG-4");
  for (const closes of ["Fixes ENG-4", undefined]) {
    rmSync(join(dirOf(), "ENG-4.prfile"), { force: true });
    const { io, cmds } = prIo();
    await openPr(web(c), { ...t1(), id: "ENG-4", ref: "ENG-4", hub: { system: "plug-only-on-the-hub", phases: false, filing: 0, ...(closes && { closes }) } }, io, dirOf());
    const post = cmds.find((x) => x.startsWith("gh api -X POST repos/acme/web/pulls"))!;
    expect(post.split("\n").includes("Fixes ENG-4")).toBe(!!closes);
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

test("github adapter: createPhase and createTicket send one request after go, with a read before it, so a login or network failure is retried", async () => {
  const seen: string[] = [];
  const { io } = fakeIo((a) => {
    const mutation = a.some((x) => x.startsWith("query=mutation"));
    seen.push(a[2] === "graphql" ? (mutation ? "mutation" : "ids") : a.join(" "));
    if (a[2] === "graphql") return { out: mutation ? "12\n" : JSON.stringify({ id: "R_1", issue: { id: "I_1" } }) };
    return { out: a[2] === "-X" ? "https://github.com/acme/web/issues/9\n" : "acme/web\n" };
  });
  const tr = github(gh(), io, ["acme/web"]);
  const t = { ...ticket(1), repo: "acme/web" };
  expect(await tr.createPhase(t, "P", "B", () => seen.push("go"))).toBe("12");
  expect(await tr.createTicket(t, "T", "B", () => seen.push("go"))).toBe("https://github.com/acme/web/issues/9");
  expect(seen).toEqual(["ids", "go", "mutation", "gh api repos/acme/web --jq .full_name", "go", "gh api -X POST repos/acme/web/issues -f title=T -f body=B --jq .html_url"]);
});

test("github adapter: listRecent reads open and recently closed issues in two calls, without pull requests or the source ticket", async () => {
  const issue = (n: number, o: object = {}) => ({ number: n, title: `T${n}`, body: `B${n}`, html_url: `https://github.com/acme/web/issues/${n}`, state: "open", labels: [{ name: "bug" }], ...o });
  const { io, cmds } = fakeIo((a) => (a[2]!.includes("state=open") ? { out: JSON.stringify([issue(1), issue(2, { pull_request: {} }), issue(3)]) } : { out: JSON.stringify([issue(4, { state: "closed", state_reason: "not_planned" })]) }));
  const got = await github(gh(), io, ["acme/web"]).listRecent!(ticket(1));
  expect(got.map((i) => [i.externalId, i.open, i.reason, i.labels])).toEqual([["acme/web#3", true, undefined, ["bug"]], ["acme/web#4", false, "not_planned", ["bug"]]]);
  expect(cmds).toHaveLength(2);
  expect(cmds[0]).toStartWith("gh api repos/acme/web/issues?state=open&per_page=100&sort=updated&direction=desc");
  expect(cmds[1]).toContain("state=closed&since=");
});

test("phases are the parent's sub-issues in its own repo only", async () => {
  const sub = (number: number, repo: string) => ({ number, title: `T${number}`, body: "", repository_url: `https://api.github.com/repos/${repo}` });
  const { io } = fakeIo((a) => (a[1] === "api" ? { out: JSON.stringify([sub(4, "other/repo"), sub(5, "Acme/Web")]) } : undefined));
  expect(await github(gh(), io, ["acme/web"]).listPhases({ ...ticket(1), repo: "acme/web" })).toEqual([{ ref: "5", title: "T5", body: "" }]);
});

test("github changes: failed only when no repo could be read, for the tracker and the PR feed alike", async () => {
  const down = new Set<string>();
  const l = gh();
  const { io } = fakeIo((a) => (a[1] === "api" && [...down].some((r) => a.join(" ").includes(`repos/${r}/`)) ? { code: 1, err: "HTTP 502" } : undefined));
  const repos = ["acme/web", "acme/api"];
  for (const read of [() => github(l, io, repos).changes!(), () => prFeed(io, repos).changes!()]) {
    down.clear();
    expect(await read()).not.toHaveProperty("failed");
    down.add("acme/web");
    expect(await read()).not.toHaveProperty("failed");
    down.add("acme/api");
    expect(await read()).toMatchObject({ cursor: "", failed: true });
  }
});

test("a comment too long for one argument reaches gh whole, on stdin; a short one stays an argument", async () => {
  const got = join(root, "got");
  const { io, logs } = fakeIo();
  // The real spawn, which has the kernel's limit, with a script for gh.
  io.run = (argv, ...rest) => spawnRun(["sh", "-c", `{ printf '%s\\n' "$*"; cat; } >"${got}"`, ...argv], ...rest);
  const long = "語".repeat(50_000);
  const seen = () => readFileSync(got, "utf8");
  await github(gh(), io, ["acme/web"]).comment(ticket(1), long);
  expect(seen() === `issue comment 1 --repo acme/web --body-file -\ntender: ${long}`).toBe(true);
  await githubForge.comment(io, "acme/web", "7", long);
  expect(seen() === `pr comment 7 --repo acme/web --body-file -\n${long}`).toBe(true);
  await github(gh(), io, ["acme/web"]).comment(ticket(1), "hi");
  expect(seen()).toBe("issue comment 1 --repo acme/web --body tender: hi\n");
  expect(logs.length).toBe(3);
});
