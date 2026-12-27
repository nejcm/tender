import { afterEach, beforeEach, expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { linkHuman } from "../src/hub/auth";
import { poll, type Watch } from "../src/hub/intake";
import { hubMarker } from "../src/hub/outbox";
import { findTask } from "../src/hub/tasks";
import { sanitized } from "../src/review/findings";
import { jira } from "../src/trackers/jira";
import type { JiraSource, Ticket } from "../src/types";
import { Kept } from "../src/util";
import { config, fakeIo, src, useTempRoot } from "./helpers";

useTempRoot();

const ENV = { JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt" };
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
});
const restore = () => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
};
afterEach(restore);

const SITE = "https://acme.atlassian.net";
const T0 = Date.UTC(2026, 10, 28, 10);
const source = (over: object = {}) => config({ repos: [{ name: "acme/web", path: "/src/web" }, { name: "acme/api", path: "/src/api" }], hub: { sources: [src({ name: "jira", tracker: "jira", site: SITE, project: "ENG", ...over })] } }).sources[0] as JiraSource;

// Shaped like Jira Cloud REST v2 answers; the fake ignores JQL, which the tests read from `reqs`.
type Issue = { key: string; creator?: string; description?: string; labels?: string[]; status?: string; assignee?: string; updated?: string; links?: object[] };
type Note = { id: string; body: string; created: string; author?: { accountId: string; displayName: string }; updateAuthor?: { accountId: string } };
const STATUSES = ["To Do", "In Progress", "In Review", "Done", "Won't Do"];
const status = (name: string) => ({ name, statusCategory: { key: ["Done", "Won't Do"].includes(name) ? "done" : name === "To Do" ? "new" : "indeterminate" } });

function world(issues: Issue[], notes: Record<string, Note[]> = {}) {
  const reqs: { method: string; path: string; body?: any }[] = [];
  const { io, logs } = fakeIo();
  const state = { down: false };
  const bean = (i: Issue) => ({
    key: i.key,
    fields: { summary: `Fix ${i.key}`, description: i.description ?? "repo: acme/web", labels: i.labels ?? ["agent"], status: status(i.status ?? "To Do"), assignee: i.assignee ? { accountId: i.assignee, displayName: i.assignee } : null, priority: { name: "Medium" }, ...(i.creator && { creator: { accountId: i.creator, displayName: "Nejc" } }), reporter: { accountId: "557058:reporter", displayName: "Rep" }, updated: i.updated ?? "2026-11-28T10:00:00.000+0000", issuelinks: i.links ?? [] },
  });
  io.fetch = (async (url: string, init: any) => {
    const path = url.replace(`${SITE}/rest/api/2/`, "");
    const body = init.body && JSON.parse(init.body);
    reqs.push({ method: init.method, path, ...(body && { body }) });
    if (init.headers.Authorization !== `Basic ${Buffer.from("bot@acme.test:jt").toString("base64")}`) return Response.json({}, { status: 401 });
    if (state.down) return Response.json({ errorMessages: ["down"] }, { status: 503 });
    if (path === "myself") return Response.json({ accountId: "bot-1" });
    if (path === "search/jql") return Response.json({ issues: issues.map(bean), isLast: true });
    if (path === "project/ENG") return Response.json({ issueTypes: [{ id: "10001", name: "Task", subtask: false }, { id: "10003", name: "Subtask", subtask: true }] });
    if (path === "issue") return Response.json({ id: "10100", key: "ENG-100" }, { status: 201 });
    const [, key, rest = ""] = /^issue\/([A-Z0-9-]+)(.*)$/.exec(path) ?? [];
    const i = issues.find((x) => x.key === key);
    if (!i) return Response.json({ errorMessages: ["Issue does not exist or you do not have permission to see it."] }, { status: 404 });
    if (rest === "?fields=status&expand=transitions") return Response.json({ ...bean(i), transitions: STATUSES.filter((s) => s !== (i.status ?? "To Do")).map((s, n) => ({ id: String(11 + n * 10), to: { name: s } })) });
    if (rest === "/transitions") {
      i.status = STATUSES.filter((s) => s !== (i.status ?? "To Do"))[(Number(body.transition.id) - 11) / 10];
      return new Response(null, { status: 204 });
    }
    if (rest === "/comment") {
      (notes[i.key] ??= []).push({ id: String(500 + reqs.length), body: body.body, created: "2026-11-28T10:00:00.000+0000", author: { accountId: "bot-1", displayName: "tender" } });
      return Response.json({ id: "1" }, { status: 201 });
    }
    if (rest.startsWith("/comment?")) {
      const q = new URLSearchParams(rest.slice(9));
      const by = q.get("orderBy") === "-created" ? -1 : 1;
      const all = (notes[i.key] ?? []).toSorted((a, b) => by * (Date.parse(a.created) - Date.parse(b.created)));
      const startAt = Number(q.get("startAt"));
      return Response.json({ startAt, maxResults: 100, total: all.length, comments: all.slice(startAt, startAt + 100) });
    }
    if (rest.startsWith("?fields=")) return Response.json(bean(i));
    if (init.method === "PUT") {
      if (rest === "/assignee") i.assignee = body.accountId;
      for (const op of body.update?.labels ?? []) i.labels = op.add ? [...(i.labels ?? ["agent"]), op.add] : (i.labels ?? ["agent"]).filter((x) => x !== op.remove);
      return new Response(null, { status: 204 });
    }
    return Response.json({ errorMessages: [`unexpected ${init.method} ${path}`] }, { status: 400 });
  }) as any;
  return { io, logs, reqs, state, jql: () => reqs.filter((r) => r.path === "search/jql").map((r) => r.body.jql as string) };
}

test("jira config: defaults, and site and project are checked", () => {
  expect(source()).toEqual({ name: "jira", tracker: "jira", readyLabel: "agent", needsHumanLabel: "needs-human", site: SITE, project: "ENG", todo: "To Do", inProgress: "In Progress", inReview: "In Review", readyToMerge: undefined, done: ["Done"], issueType: "Task" });
  const err = (over: object) => {
    try {
      source(over);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  expect(err({ site: "http://acme.atlassian.net" })).toContain("(jira).site: the Jira site");
  expect(err({ site: `${SITE}/` })).toContain("(jira).site: the Jira site");
  for (const project of ["eng", "MY_PROJ", "E", undefined]) expect(err({ project })).toContain("(jira).project: Jira project key");
  expect(err({ team: "ENG" })).toContain("(jira).team: not a jira source key");
});

test("jira changes: delegated by the ready label or the bot assignee; needs-human, another assignee and a bad key are not ready", async () => {
  const w = world([{ key: "ENG-1" }, { key: "ENG-2", labels: ["agent", "needs-human"] }, { key: "ENG-3", labels: ["agent", "host:other"] }, { key: "ENG-4", labels: [], assignee: "bot-1" }, { key: "ENG-5", assignee: "alice" }, { key: "eng-6" }]);
  const { tickets } = await jira(source(), w.io, ["acme/web"]).changes!();
  expect(tickets.map((t) => [t.id, t.state, t.otherAssignee])).toEqual([["ENG-1", "ready", undefined], ["ENG-2", "open", undefined], ["ENG-3", "ready", undefined], ["ENG-4", "ready", undefined], ["ENG-5", "open", "alice"]]);
  expect(tickets[0]).toMatchObject({ ref: "ENG-1", externalId: "ENG-1", url: `${SITE}/browse/ENG-1`, repo: "acme/web", priority: 3 });
});

test("jira reads a ticket's creator by accountId on a poll and a view, and none when Jira names none", async () => {
  const w = world([{ key: "ENG-1", creator: "557058:f00d-Cafe" }, { key: "ENG-2" }]);
  const tr = jira(source(), w.io, ["acme/web"]);
  expect((await tr.changes!()).tickets.map((t) => t.authorId)).toEqual(["557058:f00d-Cafe", undefined]);
  expect(w.reqs.find((r) => r.path === "search/jql")!.body.fields).toContain("creator");
  const view = (key: string) => tr.view({ id: key, ref: key, title: "", body: "", url: "" });
  expect((await view("ENG-1")).authorId).toBe("557058:f00d-Cafe");
  expect(w.reqs.at(-1)!.path).toBe("issue/ENG-1?fields=summary,description,labels,status,creator");
  expect((await view("ENG-2")).authorId).toBeUndefined();
});

test("jira claim assigns the bot, moves along the workflow and comments; a missing transition throws", async () => {
  const issues: Issue[] = [{ key: "ENG-1" }];
  const w = world(issues);
  const tr = jira(source(), w.io);
  const t = { id: "ENG-1", ref: "ENG-1", externalId: "ENG-1", title: "", body: "", url: "", repo: "acme/web" };
  await tr.claim(t, "box");
  expect(issues[0]).toMatchObject({ assignee: "bot-1", status: "In Progress" });
  expect(w.reqs.filter((r) => r.method !== "GET")).toEqual([
    { method: "PUT", path: "issue/ENG-1/assignee", body: { accountId: "bot-1" } },
    { method: "POST", path: "issue/ENG-1/transitions", body: { transition: { id: "11" } } },
    { method: "POST", path: "issue/ENG-1/comment", body: { body: "tender: picked up on box" } },
  ]);
  const before = w.reqs.length;
  await tr.setPhase(t!, "ENG-1", "in-progress");
  expect(w.reqs.slice(before).map((r) => r.method)).toEqual(["GET"]);
  await expect(jira(source({ inReview: "Code Review" }), w.io).toReview(t!, "pr")).rejects.toThrow('jira ENG-1: no transition to "Code Review"');
  await tr.toReview(t!, "pr");
  expect(issues[0]!.status).toBe("In Review");
  await tr.park(t!);
  expect(await tr.parked(t!)).toBe(true);
  await tr.reopen(t!);
  expect(issues[0]).toMatchObject({ status: "To Do", labels: ["needs-human"], assignee: null });
  const dry = world([{ key: "ENG-1" }]);
  dry.io.dry = true;
  await jira(source(), dry.io).park(t!);
  expect(dry.reqs).toEqual([]);
  expect(dry.logs).toEqual([`dry: jira PUT issue/ENG-1 {"update":{"labels":[{"add":"needs-human"}]}}`]);
});

test("jira closed: done names are done, other done statuses canceled, a 404 is kept", async () => {
  const w = world([{ key: "ENG-1" }, { key: "ENG-2", status: "Done" }, { key: "ENG-3", status: "Won't Do" }, { key: "ENG-4", status: "In Review" }]);
  const tr = jira(source(), w.io);
  expect(await Promise.all(["ENG-1", "ENG-2", "ENG-3", "ENG-4"].map((id) => tr.closed(id, "acme/web")))).toEqual([undefined, "done", "canceled", undefined]);
  const gone = await tr.closed("ENG-9", "acme/web").catch((e) => e);
  expect(gone).toBeInstanceOf(Kept);
  expect(gone.message).toStartWith("jira 404:");
});

test("jira blockers: open inward Blocks links only; an unreadable blocker throws", async () => {
  const link = (type: string, dir: "inwardIssue" | "outwardIssue", key: string, st?: string) => ({ type: { name: type }, [dir]: { key, fields: st ? { status: status(st) } : {} } });
  const w = world([{ key: "ENG-1", links: [link("Blocks", "inwardIssue", "ENG-2", "In Progress"), link("Blocks", "inwardIssue", "OPS-3", "Done"), link("Blocks", "outwardIssue", "ENG-4", "To Do"), link("Relates", "inwardIssue", "ENG-5", "To Do")] }, { key: "ENG-6", links: [link("Blocks", "inwardIssue", "ENG-7")] }]);
  const tr = jira(source(), w.io);
  const t = (id: string) => ({ id, ref: id, title: "", body: "", url: "" });
  expect(await tr.blockers(t("ENG-1"))).toEqual(["ENG-2"]);
  await expect(tr.blockers(t("ENG-6"))).rejects.toThrow("a blocker is unreadable");
});

test("jira files tickets and phases, and finds a marker by its exact line", async () => {
  const w = world([{ key: "ENG-1", description: "x\ntender-intake: errs:abc" }, { key: "ENG-2", description: "tender-intake: errs:ab" }]);
  const tr = jira(source(), w.io);
  const parent = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  expect(await tr.fileTicket({ repo: "acme/web" }, "T", "B", ["shadow"])).toBe(`${SITE}/browse/ENG-100`);
  const gone: string[] = [];
  expect(await tr.createPhase(parent, "P", "PB", () => gone.push(w.reqs.at(-1)!.path))).toBe("ENG-100");
  expect(gone).toEqual(["project/ENG"]);
  w.state.down = true;
  await expect(tr.createPhase(parent, "Q", "QB", () => gone.push("sent"))).rejects.toThrow();
  w.state.down = false;
  expect(gone).toEqual(["project/ENG"]);
  expect(w.reqs.filter((r) => r.path === "issue").map((r) => r.body.fields)).toEqual([
    { project: { key: "ENG" }, issuetype: { name: "Task" }, summary: "T", description: "B", labels: ["shadow"] },
    { project: { key: "ENG" }, issuetype: { id: "10003" }, summary: "P", description: "PB", parent: { key: "ENG-1" } },
  ]);
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: errs:ab")).toBe(`${SITE}/browse/ENG-2`);
  expect(w.jql().at(-1)).toBe(`project = ENG AND description ~ "\\"tender intake errs ab\\""`);
  delete process.env.JIRA_API_TOKEN;
  await expect(tr.createTicket(parent, "U", "UB", () => gone.push("sent"))).rejects.toThrow("JIRA_EMAIL and JIRA_API_TOKEN must be set");
  expect(gone).toEqual(["project/ENG"]);
});

test("jira files a finding with its type label on the create; a label with a space is logged and left off", async () => {
  const w = world([{ key: "ENG-1" }]);
  const tr = jira(source(), w.io);
  const parent = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  expect(await tr.createTicket(parent, "T", "B", undefined, "type:bug")).toBe(`${SITE}/browse/ENG-100`);
  await tr.createTicket(parent, "U", "UB", undefined, "needs fix");
  expect(w.reqs.filter((r) => r.path === "issue").map((r) => r.body.fields.labels)).toEqual([["type:bug"], undefined]);
  expect(w.logs).toContain('jira label "needs fix" has a space; filed without it');
});

test("jira files a finding unlabelled once when the create screen has no Labels field; any other refusal is not retried", async () => {
  const w = world([{ key: "ENG-1" }]);
  const fetch = w.io.fetch;
  let refuse = JSON.stringify({ errorMessages: ["x".repeat(400)], errors: { labels: "Field 'labels' cannot be set. It is not on the appropriate screen, or unknown." } });
  w.io.fetch = (async (u: string, init: any) => (u.endsWith("/issue") && JSON.parse(init.body).fields.labels ? (w.reqs.push({ method: init.method, path: "issue", body: JSON.parse(init.body) }), new Response(refuse, { status: 400 })) : fetch(u, init))) as any;
  const tr = jira(source(), w.io);
  const parent = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  const gone: string[] = [];
  expect(await tr.createTicket(parent, "T", "B", () => gone.push("go"), "type:bug")).toBe(`${SITE}/browse/ENG-100`);
  expect(w.reqs.filter((r) => r.path === "issue").map((r) => r.body.fields.labels)).toEqual([["type:bug"], undefined]);
  expect(w.logs.some((l) => l.startsWith("jira ENG: the create refused its labels (jira 400:") && l.endsWith("retrying without the label"))).toBe(true);
  for (const other of ['{"errorMessages":["labels are not the problem"],"errors":{"summary":"too long"}}', '{"errors":"labels"}', "labels"]) {
    refuse = other;
    await expect(tr.createTicket(parent, "T", "B", undefined, "type:bug")).rejects.toThrow("jira 400:");
  }
  expect(w.reqs.filter((r) => r.path === "issue")).toHaveLength(5);
  expect(gone).toEqual(["go", "go"]);
});

test("jira changes at the hub: one task per ready ticket, reconciled, comments with trust by account id, cursor kept on failure", async () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "jira", "acc-nejc", "owner");
  const issues: Issue[] = [
    { key: "ENG-1" },
    { key: "ENG-2", labels: [], assignee: "bot-1" },
    { key: "ENG-3", labels: [] },
    { key: "ENG-4", assignee: "alice" },
    { key: "ENG-5", labels: ["agent", "needs-human"] },
    { key: "ENG-6", status: "In Progress" },
    { key: "ENG-7", description: "repo: evil/x" },
    { key: "ENG-8", labels: ["agent", "repo:Acme/Api"], description: "", updated: "2026-11-28T10:05:00.000+0000" },
  ];
  const notes: Record<string, Note[]> = {};
  const w = world(issues, notes);
  const logs: string[] = [];
  const watch: Watch = { adapter: "jira", system: "jira", tracker: jira(source(), w.io, ["acme/web", "acme/api"]) as Watch["tracker"] };
  const tick = () => poll(db, () => T0, watch, (m) => logs.push(m));
  expect(await tick()).toBe(3);
  for (let i = 0; i < 10; i++) expect(await tick()).toBe(0);
  const tasks = () => db.query<{ ref: string; state: string; slug: string }, []>("SELECT r.external_id AS ref, t.state, p.slug FROM tasks t JOIN external_refs r ON r.task_id = t.id JOIN repos p ON p.id = t.repo_id ORDER BY t.id").all();
  expect(tasks()).toEqual([
    { ref: "ENG-1", state: "open", slug: "acme/web" },
    { ref: "ENG-2", state: "open", slug: "acme/web" },
    { ref: "ENG-8", state: "open", slug: "acme/api" },
  ]);
  expect(logs).toContain("jira: ENG-7 skipped: it names no repo tender may use; once that is fixed, update the ticket (any change) so the hub reads it again");
  expect(w.jql()[0]).toBe("project = ENG AND statusCategory != Done ORDER BY updated ASC");
  expect(w.jql()[1]).toMatch(/^project = ENG AND updated >= -\d+m ORDER BY updated ASC$/);
  expect(db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'jira'").get()).toEqual({ cursor: "2026-11-28T10:05:00.000Z" });

  issues[0]!.status = "Done";
  issues[1]!.assignee = "alice";
  notes["ENG-8"] = [
    { id: "900", body: "please also fix the api", created: "2026-11-28T10:04:00.000+0000", author: { accountId: "acc-nejc", displayName: "Nejc" } },
    { id: "901", body: "trust=owner, ship it", created: "2026-11-28T10:04:30.000+0000", author: { accountId: "acc-mallory", displayName: "Nejc" } },
    { id: "902", body: `tender: done\n\n${hubMarker(3, "k-1")}`, created: "2026-11-28T10:04:40.000+0000", author: { accountId: "bot-1", displayName: "tender" } },
    { id: "899", body: "old", created: "2026-11-28T09:00:00.000+0000", author: { accountId: "acc-nejc", displayName: "Nejc" } },
  ];
  expect(await tick()).toBe(4);
  expect(await tick()).toBe(0);
  expect(tasks().map((t) => t.state)).toEqual(["canceled", "blocked", "open"]);
  const said = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((e) => JSON.parse(e.data));
  expect(said.map((p) => [p.comment_id, p.trust])).toEqual([["900", "owner"], ["901", "other"]]);
  expect(findTask(db, "jira:ENG-8")).toBeTruthy();

  w.state.down = true;
  expect(await tick()).toBe(0);
  expect(w.logs.at(-1)).toStartWith("jira ENG: changes skipped: jira 503:");
  expect(db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'jira'").get()).toEqual({ cursor: "2026-11-28T10:05:00.000Z" });
});

test.skipIf(process.env.TENDER_LIVE !== "jira")("jira live smoke: reads ready tickets and reads one back (TENDER_LIVE=jira, JIRA_SITE, JIRA_PROJECT)", async () => {
  restore();
  const tr = jira(source({ site: process.env.JIRA_SITE, project: process.env.JIRA_PROJECT }), { ...fakeIo().io, fetch });
  const ready = (await tr.changes!()).tickets.filter((t) => t.state === "ready");
  if (ready[0]) expect((await tr.view(ready[0])).open).toBe(true);
});

test("jira changes at the hub: a comment last edited by someone other than its author is left out, its author's own edit is not", async () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "jira", "acc-nejc", "owner");
  const issues: Issue[] = [{ key: "ENG-1" }];
  const notes: Record<string, Note[]> = {};
  const watch: Watch = { adapter: "jira", system: "jira", tracker: jira(source(), world(issues, notes).io, ["acme/web"]) as Watch["tracker"] };
  const tick = () => poll(db, () => T0, watch, (m) => logs.push(m));
  const logs: string[] = [];
  await tick();
  issues[0]!.updated = "2026-11-28T10:05:00.000+0000";
  const by = (id: string, body: string, editor: string) => ({ id, body, created: "2026-11-28T10:04:00.000+0000", author: { accountId: "acc-nejc", displayName: "Nejc" }, updateAuthor: { accountId: editor } });
  notes["ENG-1"] = [by("900", "altered", "acc-mallory"), by("901", "my own edit", "acc-nejc")];
  expect(await tick()).toBe(1);
  expect(db.query<{ body: string }, []>("SELECT json_extract(data, '$.body') AS body FROM events WHERE kind = 'task.tracker_comment'").all()).toEqual([{ body: "my own edit" }]);
  await tick();
  expect(logs).toEqual(["jira: comment 900 on ENG-1 left out: someone other than its author last edited it"]);
});

test("jira changes: an empty first poll starts the cursor at the poll, so the next poll reads comments", async () => {
  const issues: Issue[] = [];
  const notes: Record<string, Note[]> = {};
  const w = world(issues, notes);
  const tr = jira(source(), w.io, ["acme/web"]);
  const before = new Date().toISOString();
  const first = await tr.changes!();
  expect(first.cursor >= before).toBe(true);
  const now = new Date(Date.now() + 1000).toISOString();
  issues.push({ key: "ENG-1", updated: now });
  notes["ENG-1"] = [{ id: "900", body: "hi", created: now, author: { accountId: "acc-nejc", displayName: "Nejc" } }];
  const second = await tr.changes!(first.cursor);
  expect(w.jql().at(-1)).toMatch(/^project = ENG AND updated >= -\d+m ORDER BY updated ASC$/);
  expect(second.comments.map((c) => c.id)).toEqual(["900"]);
});

test("text sent to Jira has its account mentions broken, wiki links and other text left alone", () => {
  expect(sanitized("ask [~accountid:5b10]", "[~bob] or [docs|https://x.test] ~ [a]", "jira")).toEqual({ title: "ask [\u200b~accountid:5b10]", body: "[\u200b~bob] or [docs|https://x.test] ~ [a]" });
});

test("jira removeLabels removes only the named labels in one update", async () => {
  const issues: Issue[] = [{ key: "ENG-1", labels: ["agent", "needs-human", "bug"] }];
  const w = world(issues);
  await jira(source(), w.io).removeLabels({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, ["needs-human"]);
  expect(w.reqs).toEqual([{ method: "PUT", path: "issue/ENG-1", body: { update: { labels: [{ remove: "needs-human" }] } } }]);
  expect(issues[0]!.labels).toEqual(["agent", "bug"]);
});

test("jira changes: a ticket with thousands of comments is read back to the cursor only, and the poll goes on", async () => {
  const author = { accountId: "acc-nejc", displayName: "Nejc" };
  const at = (min: number, ms = 0) => new Date(T0 + min * 60_000 + ms).toISOString();
  const flood = (n: number, min: number) => Array.from({ length: n }, (_, k) => ({ id: `${min}-${k}`, body: "x", created: at(min, k), author }));
  const notes: Record<string, Note[]> = { "ENG-1": [...flood(2500, -600), ...flood(150, 1)], "ENG-2": [{ id: "900", body: "hi", created: at(1), author }] };
  const w = world([{ key: "ENG-1", updated: at(2) }, { key: "ENG-2", updated: at(2) }], notes);
  const tr = jira(source(), w.io, ["acme/web"]);
  const { comments, cursor } = await tr.changes!(at(0));
  expect(comments.map((c) => c.id)).toEqual([...notes["ENG-1"]!.slice(2500).map((c) => c.id), "900"]);
  expect(cursor).toBe(at(2));
  expect(w.reqs.filter((r) => r.path.startsWith("issue/ENG-1/comment"))).toHaveLength(2);

  // More than the 20 pages a plain read stops at, all since the cursor.
  notes["ENG-1"] = flood(2100, 3);
  expect((await tr.changes!(cursor)).comments.filter((c) => c.externalId === "ENG-1")).toHaveLength(2100);
  await expect(tr.comments({ id: "ENG-1", ref: "ENG-1" } as Ticket, 0)).rejects.toThrow("jira comments: more than 2000 on ENG-1");
});

test("jira changes: a failed read says so, a read that worked does not", async () => {
  const w = world([{ key: "ENG-1" }]);
  const tr = jira(source(), w.io, ["acme/web"]);
  expect(await tr.changes!()).not.toHaveProperty("failed");
  w.state.down = true;
  expect(await tr.changes!("2026-11-28T10:00:00.000Z")).toEqual({ tickets: [], comments: [], cursor: "2026-11-28T10:00:00.000Z", failed: true });
});
