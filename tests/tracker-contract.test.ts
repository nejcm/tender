import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { fromHub, hubMarker } from "../src/hub/outbox";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config";
import { parseArgs } from "../src/args";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import { call, task, why } from "../src/node/cli";
import { type Adapter, adapter, invalidTracker, makeTracker, refRouter, register, secretEnv, sourceSystems, ticketRefs, withoutTrackerSecrets } from "../src/trackers";
import { loadPlugins } from "../src/trackers/plugins";
import { github, type GitHubSource } from "../src/trackers/github";
import { jira } from "../src/trackers/jira";
import { clickup, type ClickUpSource } from "../src/trackers/clickup";
import { plane, type PlaneSource, toHtml } from "../src/trackers/plane";
import { LINEAR_CHANGED, LINEAR_COMMENTS, linear, linearUserId } from "../src/trackers/linear";
import { REQUEST_MS, restJson } from "../src/trackers/shared";
import type { Config, JiraSource, Source, Ticket, Tracker } from "../src/types";
import { clickupWorld, config, CU_BOT, CU_LIST, CU_SPACE, CU_TEAM, FAKE_TOKEN, fakeIo, fakeTracker, gh, lin, linearMarkers, oddAdapter, PLANE, PLANE_BOT, planeWorld, raw, root, ROOT_UNMAPPED, src, ticket, two, useTempRoot, withLinearKey } from "./helpers";

useTempRoot();

const ENV = { LINEAR_API_KEY: "k", JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt", GITHUB_WEBHOOK_SECRET: "gh-secret", LINEAR_WEBHOOK_SECRET: "lin-secret", PLANE_API_KEY: "pk", PLANE_WEBHOOK_SECRET: "plane-secret", CLICKUP_API_KEY: "pk_tok", CLICKUP_WEBHOOK_SECRET: "clickup-secret" };
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const hmac = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

type World = {
  tr: Tracker;
  done: [string, string];
  canceled: [string, string];
  // Unset for trackers the hub does not route refs to.
  system?: string;
  // The config refs are routed through; unset: two().
  cfg?: Config;
  sign?: (body: string, secret?: string) => Record<string, string>;
  writes: () => number;
  // A plugin that reads no creator: its tickets have no author.
  anonymous?: true;
};

const firstReady = async (w: World) => (await w.tr.changes!()).tickets.find((t) => t.state === "ready")!;

function trackerContract(name: string, make: () => World) {
  test(`${name}: changes names each ready ticket by a unique external id that stays the same, under refs the hub routes back`, async () => {
    const w = make();
    const first = await w.tr.changes!();
    const ready = first.tickets.filter((t) => t.state === "ready");
    expect(ready.length).toBeGreaterThan(0);
    const ids = ready.map((t) => t.externalId);
    expect(ids.every((x) => typeof x === "string" && x.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect((await w.tr.changes!()).tickets.filter((t) => t.state === "ready").map((t) => t.externalId)).toEqual(ids);
    expect(first.cursor).not.toBe("");
    expect(typeof (await w.tr.changes!(first.cursor)).cursor).toBe("string");
    if (!w.system) return;
    const route = refRouter(w.cfg ?? two(), fakeIo().io);
    for (const t of first.tickets) expect(route(w.system, t.externalId)?.ticket.externalId).toBe(t.externalId);
    const routed = route(w.system, ids[0]!)?.ticket;
    expect(routed?.id).toBe(ready[0]!.id);
    expect([undefined, ready[0]!.repo]).toContain(routed?.repo);
  });

  test(`${name}: closed tells done, canceled and open apart`, async () => {
    const w = make();
    const open = await firstReady(w);
    expect(await w.tr.closed(...w.done)).toBe("done");
    expect(await w.tr.closed(...w.canceled)).toBe("canceled");
    expect(await w.tr.closed(open.id, open.repo!)).toBeUndefined();
  });

  test(`${name}: changes calls a closed ticket completed when closed answers done for it, and only then`, async () => {
    const w = make();
    const { tickets } = await w.tr.changes!();
    const at = (id: string) => tickets.find((t) => t.id === id);
    expect([at(w.done[0]), at(w.canceled[0])]).toMatchObject([{ state: "closed", completed: true }, { state: "closed" }]);
    expect(tickets.filter((t) => t.completed).map((t) => t.id)).toEqual([w.done[0]]);
  });

  test(`${name}: a hub-marked comment comes back with its marker`, async () => {
    const w = make();
    const t = await firstReady(w);
    await w.tr.comment(t, `hello\n\n${hubMarker(1, "k-1")}`);
    const back = await w.tr.comments(t, 0);
    expect(back.filter((c) => fromHub(c.body)).map((c) => c.body.split("\n").at(-1))).toEqual([hubMarker(1, "k-1")]);
    expect(back.every((c) => typeof c.id === "string" && typeof c.createdAt === "string")).toBe(true);
  });

  test(`${name}: park and toReview send nothing when go throws, and run go right before their write`, async () => {
    const w = make();
    const t = await firstReady(w);
    const start = w.writes();
    const stop = () => {
      throw new Error("stop");
    };
    await expect(w.tr.park(t, stop)).rejects.toThrow("stop");
    await expect(w.tr.toReview(t, "note", stop)).rejects.toThrow("stop");
    expect(w.writes()).toBe(start);
    let at = -1;
    await w.tr.park(t, () => void (at = w.writes()));
    expect(at).toBe(start);
    const mid = w.writes();
    expect(mid).toBeGreaterThan(start);
    await w.tr.toReview(t, "note", () => void (at = w.writes()));
    expect(at).toBe(mid);
    expect(w.writes()).toBeGreaterThan(mid);
  });

  test(`${name}: park waits for an async go, sending nothing while it is pending or when it rejects`, async () => {
    const w = make();
    const t = await firstReady(w);
    const start = w.writes();
    await expect(w.tr.park(t, async () => Promise.reject(new Error("stale")))).rejects.toThrow("stale");
    expect(w.writes()).toBe(start);
    let open!: () => void;
    const parked = w.tr.park(t, () => new Promise<void>((r) => (open = r)));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await Bun.sleep(5);
    expect(w.writes()).toBe(start);
    open();
    await parked;
    expect(w.writes()).toBeGreaterThan(start);
  });

  test(`${name}: toReview waits for an async go after its own reads, sending nothing while it is pending or when it rejects`, async () => {
    const w = make();
    const t = await firstReady(w);
    const start = w.writes();
    await expect(w.tr.toReview(t, "note", async () => Promise.reject(new Error("stale")))).rejects.toThrow("stale");
    expect(w.writes()).toBe(start);
    let open!: () => void;
    const moved = w.tr.toReview(t, "note", () => new Promise<void>((r) => (open = r)));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await Bun.sleep(5);
    expect(w.writes()).toBe(start);
    open();
    await moved;
    expect(w.writes()).toBeGreaterThan(start);
  });

  test(`${name}: a ticket's creator is the same tracker user id in changes and in view`, async () => {
    const w = make();
    const t = await firstReady(w);
    expect(t.authorId).toEqual(w.anonymous ? undefined : expect.any(String));
    expect((await w.tr.view(t)).authorId).toBe(t.authorId);
  });

  test(`${name}: linkPr and verifyWebhook hold their contract where present`, async () => {
    const w = make();
    const t = await firstReady(w);
    if (w.tr.linkPr) {
      await w.tr.linkPr(t, "https://github.com/acme/web/pull/5");
      await w.tr.linkPr(t, "https://github.com/acme/web/pull/5");
    }
    if (!w.tr.verifyWebhook) return;
    const body = JSON.stringify({ action: "opened", webhookTimestamp: 1 });
    const req = (headers: Record<string, string>, b = body) => new Request("http://hub/v1/hooks/x", { method: "POST", headers, body: b });
    expect(await w.tr.verifyWebhook(req({}))).toBe(false);
    expect(await w.tr.verifyWebhook(req(w.sign!(body, "wrong")))).toBe(false);
    expect(await w.tr.verifyWebhook(req(w.sign!(body), body.replace("opened", "closed")))).toBe(false);
    const good = req(w.sign!(body));
    expect(await w.tr.verifyWebhook(good)).toBe(true);
    expect(await good.text()).toBe(body);
    delete process.env.GITHUB_WEBHOOK_SECRET;
    delete process.env.LINEAR_WEBHOOK_SECRET;
    delete process.env.PLANE_WEBHOOK_SECRET;
    delete process.env.CLICKUP_WEBHOOK_SECRET;
    expect(await w.tr.verifyWebhook(req(w.sign!(body)))).toBe(false);
  });
}

const fakeTicket = (n: number): Ticket => ({ id: `gh-${n}`, ref: String(n), externalId: `acme/web#${n}`, title: `Fix ${n}`, body: "", url: `https://x/${n}`, repo: "acme/web", authorId: "u-1" });
trackerContract("fakeTracker", () => {
  const { tr, calls, ready } = fakeTracker({ ready: [fakeTicket(12), fakeTicket(15)], done: ["gh-13"], canceled: ["gh-14"], comments: {} });
  const changes = async () => ({ tickets: [...ready().map((t) => ({ ...t, externalId: t.id, state: "ready" as const })), ...[13, 14].map((n) => ({ ...fakeTicket(n), externalId: `gh-${n}`, state: "closed" as const, completed: n === 13 }))], comments: [], cursor: "c" });
  return { tr: { ...tr, changes }, done: ["gh-13", "acme/web"], canceled: ["gh-14", "acme/web"], writes: () => calls.length };
});

// Shaped like `gh issue view --json ...` output; the `gh api --paginate` answer maps it to the REST shape.
const GH_ISSUES = [
  { number: 12, title: "Fix login", body: "It breaks.", url: "https://github.com/acme/web/issues/12", labels: [{ id: "LA_1", name: "agent", description: "", color: "ededed" }], assignees: [], issueType: null },
  { number: 15, title: "Fix logout", body: "", url: "https://github.com/acme/web/issues/15", labels: [{ id: "LA_1", name: "agent", description: "", color: "ededed" }], assignees: [{ id: "U_1", login: "tender-bot", name: "" }], issueType: { name: "Bug" } },
];
const GH_STATES: Record<string, object> = { "12": { state: "OPEN", stateReason: "" }, "15": { state: "OPEN", stateReason: "" }, "13": { state: "CLOSED", stateReason: "COMPLETED" }, "14": { state: "CLOSED", stateReason: "NOT_PLANNED" } };
trackerContract("github", () => {
  const comments: object[] = [];
  const { io, cmds } = fakeIo((a) => {
    if (a[1] === "api" && a[2] === "user") return { out: "tender-bot\n" };
    if (a[1] === "api" && a[2] === "--paginate" && a[3]!.includes("/comments?")) return { out: "" };
    if (a[1] === "api" && a[2] === "--paginate") return { out: GH_ISSUES.map((i) => JSON.stringify({ number: i.number, title: i.title, body: i.body, html_url: i.url, state: "open", updated_at: "2026-11-28T10:00:00Z", labels: i.labels.map((x) => x.name), assignees: i.assignees.map((x) => x.login), user_id: 7001 })).concat(["completed", "not_planned"].map((state_reason, i) => JSON.stringify({ number: 13 + i, title: "t", state: "closed", state_reason, updated_at: "2026-11-28T10:00:00Z", labels: ["agent"], assignees: [] }))).join("\n") };
    const n = /^repos\/acme\/web\/issues\/(\d+)$/.exec(a[2] ?? "")?.[1];
    const one = GH_ISSUES.find((i) => String(i.number) === n);
    if (a[1] === "api" && one) return { out: JSON.stringify({ number: one.number, title: one.title, body: one.body, html_url: one.url, state: "open", labels: one.labels.map((x) => x.name), type: one.issueType?.name ?? null, user_id: 7001 }) };
    if (a[1] === "issue" && a[2] === "comment") {
      comments.push({ id: `IC_${comments.length + 1}`, author: { login: "tender-bot" }, authorAssociation: "OWNER", body: a.at(-1), createdAt: "2026-11-28T10:00:00Z", url: "u" });
      return { out: `https://github.com/acme/web/issues/${a[3]}#issuecomment-${comments.length}\n` };
    }
    if (a[1] === "issue" && a[2] === "view" && a.at(-1) === "comments") return { out: JSON.stringify({ comments }) };
    if (a[1] === "issue" && a[2] === "view") return { out: JSON.stringify(GH_STATES[a[3]!]) };
  });
  return { tr: github(gh(), io, ["acme/web"]), done: ["gh-13", "acme/web"], canceled: ["gh-14", "acme/web"], system: "github", sign: (b, s = ENV.GITHUB_WEBHOOK_SECRET) => ({ "x-hub-signature-256": `sha256=${hmac(s, b)}` }), writes: () => cmds.filter((c) => /^gh (issue (edit|comment|close|reopen)|label create)/.test(c)).length };
});

// Shaped like Linear GraphQL answers.
const LIN_NODE = (n: number) => ({ id: `uuid-${n}`, identifier: `ENG-${n}`, title: `Fix ${n}`, description: "repo: acme/web", url: `https://linear.app/acme/issue/ENG-${n}`, priority: 2, labels: { nodes: [{ name: "agent", parent: null }] }, project: null, assignee: null, creator: { id: "lin-user-7" }, updatedAt: `2026-11-28T10:0${n % 10}:00.000Z`, trashed: false, state: { name: "Todo", type: "unstarted" }, team: { key: "ENG" } });
const LIN_STATES: Record<string, object> = { "ENG-12": { trashed: false, state: { name: "Todo", type: "unstarted" } }, "ENG-15": { trashed: false, state: { name: "Todo", type: "unstarted" } }, "ENG-13": { trashed: false, state: { name: "Done", type: "completed" } }, "ENG-14": { trashed: false, state: { name: "Canceled", type: "canceled" } } };
trackerContract("linear", () => {
  const comments: object[] = [];
  const attachments: object[] = [];
  let writes = 0;
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.trimStart().startsWith("mutation")) writes++;
    const data = (d: object) => Response.json({ data: d });
    if (query === LINEAR_CHANGED) return data({ issues: { nodes: [LIN_NODE(12), LIN_NODE(15), { ...LIN_NODE(13), ...LIN_STATES["ENG-13"] }, { ...LIN_NODE(14), ...LIN_STATES["ENG-14"] }], pageInfo: { hasNextPage: false, endCursor: null } } });
    if (query === LINEAR_COMMENTS) return data({ comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });
    if (query.includes("commentCreate")) {
      comments.push({ id: `cm-${comments.length + 1}`, body: variables.i.body, createdAt: "2026-11-28T10:00:00.000Z", user: { email: "bot@acme.test" } });
      return data({ commentCreate: { success: true } });
    }
    if (query.includes("comments(")) return data({ issue: { comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } } } });
    if (query.includes("attachmentCreate")) return data({ attachmentCreate: { success: !!attachments.push(variables.i) } });
    if (query.includes("trashed state { name type }")) return data({ issue: LIN_STATES[variables.id] });
    if (query.includes("issue(id: $id) { title description")) return data({ issue: [LIN_NODE(12), LIN_NODE(15)].find((i) => i.id === variables.id) });
    if (query.includes("workflowStates(")) return data({ workflowStates: { nodes: ["Todo", "In Progress", "In Review"].map((name, i) => ({ id: `st-${i}`, name, team: { id: "team-1" } })) } });
    if (query.includes("issueLabels(")) return data({ issueLabels: { nodes: [{ id: "lb-1", parent: null }] } });
    if (query.includes("issueUpdate(")) return data({ issueUpdate: { success: true } });
    if (query.includes("issueAddLabel(")) return data({ issueAddLabel: { success: true } });
    return Response.json({ errors: [{ message: `unexpected query ${query.slice(0, 60)}` }] });
  }) as any;
  const l = lin(two(), 1);
  return { tr: linear(l, io), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "linear", sign: (b, s = ENV.LINEAR_WEBHOOK_SECRET) => ({ "linear-signature": hmac(s, b) }), writes: () => writes };
});

// Shaped like Jira Cloud REST v2 answers.
const JIRA_ISSUE = (n: number) => ({ id: String(10000 + n), key: `ENG-${n}`, fields: { summary: `Fix ${n}`, description: "repo: acme/web", labels: ["agent"], status: { name: "To Do", statusCategory: { key: "new" } }, assignee: null, priority: { name: "High" }, creator: { accountId: "557058:f00d-Cafe" }, updated: `2026-11-28T10:0${n % 10}:00.000+0000` } });
const JIRA_STATUS: Record<string, object> = { "ENG-12": { name: "To Do", statusCategory: { key: "new" } }, "ENG-15": { name: "To Do", statusCategory: { key: "new" } }, "ENG-13": { name: "Done", statusCategory: { key: "done" } }, "ENG-14": { name: "Won't Do", statusCategory: { key: "done" } } };
const jiraConfig = () => config({ hub: { sources: [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" })] } });
trackerContract("jira", () => {
  const comments: object[] = [];
  const links = new Map<string, object>();
  let writes = 0;
  const { io } = fakeIo();
  io.fetch = (async (url: string, init: any) => {
    const path = url.replace("https://acme.atlassian.net/rest/api/2/", "");
    const body = init.body && JSON.parse(init.body);
    if (init.method !== "GET" && path !== "search/jql") writes++;
    if (init.method === "GET" && path === "myself") return Response.json({ accountId: "bot-1" });
    if (init.method === "POST" && path === "search/jql") return Response.json({ issues: [12, 15, 13, 14].map((n) => ({ ...JIRA_ISSUE(n), fields: { ...JIRA_ISSUE(n).fields, status: JIRA_STATUS[`ENG-${n}`] } })), isLast: true });
    if (init.method === "POST" && path.endsWith("/comment")) {
      comments.push({ id: String(100 + comments.length), body: body.body, created: "2026-11-28T10:00:00.000+0000", author: { accountId: "bot-1", displayName: "tender" } });
      return Response.json({ id: "1" }, { status: 201 });
    }
    if (init.method === "GET" && path.includes("/comment?")) return Response.json({ startAt: 0, maxResults: 100, total: comments.length, comments });
    if (init.method === "POST" && path.endsWith("/remotelink")) return Response.json({ id: links.set(body.globalId, body).size }, { status: links.size === 1 ? 201 : 200 });
    const moving = /^issue\/([A-Z0-9-]+)\?fields=status&expand=transitions$/.exec(path)?.[1];
    if (init.method === "GET" && moving) return Response.json({ key: moving, fields: { status: JIRA_STATUS[moving] }, transitions: [{ id: "31", to: { name: "In Review" } }] });
    if ((init.method === "PUT" && /^issue\/[A-Z0-9-]+$/.test(path)) || (init.method === "POST" && path.endsWith("/transitions"))) return new Response(null, { status: 204 });
    const viewed = /^issue\/ENG-(\d+)\?fields=summary,description,labels,status,creator$/.exec(path)?.[1];
    if (init.method === "GET" && viewed) return Response.json(JIRA_ISSUE(Number(viewed)));
    const key = /^issue\/([A-Z0-9-]+)\?fields=status$/.exec(path)?.[1];
    if (init.method === "GET" && key) return Response.json({ key, fields: { status: JIRA_STATUS[key] } });
    return Response.json({ errorMessages: [`unexpected ${init.method} ${path}`] }, { status: 400 });
  }) as any;
  const c = jiraConfig();
  return { tr: jira(c.sources[0] as JiraSource, io, ["acme/web"]), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "jira", cfg: c, writes: () => writes };
});

test("refRouter maps allowlisted GitHub refs, configured Linear teams and configured Jira projects only", () => {
  const route = refRouter(two(), fakeIo().io);
  const at = (system: string, id: string) => route(system, id)?.ticket;
  expect(at("github", "acme/api#7")).toEqual({ id: "gh-7", ref: "7", repo: "acme/api", externalId: "acme/api#7", title: "", body: "", url: "https://github.com/acme/api/issues/7" });
  expect(at("linear", "ENG-3")).toEqual({ id: "ENG-3", ref: "ENG-3", repo: undefined, externalId: "ENG-3", title: "", body: "", url: "" });
  expect(route("github", "acme/web#7")?.tracker).toBe(route("github", "acme/web#8")!.tracker);
  const jiraAt = refRouter(jiraConfig(), fakeIo().io);
  expect(jiraAt("jira", "ENG-3")?.ticket).toEqual({ id: "ENG-3", ref: "ENG-3", repo: undefined, externalId: "ENG-3", title: "", body: "", url: "https://acme.atlassian.net/browse/ENG-3" });
  for (const id of ["OPS-3", "eng-3", "ENG_X-3", "ENG"]) expect(jiraAt("jira", id)).toBeUndefined();
  for (const [system, id] of [["github", "evil/repo#1"], ["github", "acme/web#x"], ["github", "acme/web"], ["linear", "OPS-1"], ["linear", "eng-1"], ["jira", "ENG-1"], ["github", "ENG-1"]]) expect(route(system!, id!)).toBeUndefined();
});

type Half = { system: string; s: Source; externalId: string; id: string; url: string; repo: string; label: string; foreign: string; derivesUrl?: true };

const planeConfig = () => config({ hub: { sources: [src({ name: "plane", tracker: "plane", baseUrl: PLANE, workspace: "acme", project: "ENG" })] } });
trackerContract("plane", () => {
  const w = planeWorld([{ seq: 12 }, { seq: 15 }, { seq: 13, state: "Done" }, { seq: 14, state: "Cancelled" }]);
  const c = planeConfig();
  return { tr: plane(c.sources[0] as PlaneSource, w.io, ["acme/web"]), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "plane", cfg: c, sign: (b, s = ENV.PLANE_WEBHOOK_SECRET) => ({ "x-plane-signature": hmac(s, b) }), writes: w.writes };
});

const clickupConfig = () => config({ hub: { sources: [src({ name: "clickup", tracker: "clickup", team: CU_TEAM, space: CU_SPACE, lists: [CU_LIST], prefix: "ENG", canceled: ["canceled"], prField: "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c" })] } });
trackerContract("clickup", () => {
  const w = clickupWorld([{ n: 12 }, { n: 15 }, { n: 13, status: "complete" }, { n: 14, status: "canceled" }]);
  const c = clickupConfig();
  return { tr: clickup(c.sources[0] as ClickUpSource, w.io, ["acme/web"]), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "clickup", cfg: c, sign: (b, s = ENV.CLICKUP_WEBHOOK_SECRET) => ({ "x-signature": hmac(s, b) }), writes: w.writes };
});

type Marker = { body: string; by: "tender" | "stranger" | "nobody" };
const MARK = "tender-hub: T-1 k-1";
const OWN: Marker = { body: `x\n\n${MARK}`, by: "tender" };
const THEIRS: Marker = { ...OWN, by: "stranger" };
const NEAR: Marker = { body: `see ${MARK}`, by: "tender" };
const byId = (by: Marker["by"], bot: string) => ({ tender: bot, stranger: "someone-else", nobody: undefined })[by];

// Each lists its tickets in order, numbered from 1, and cuts its search off at `limit`.
const searches: [name: string, limit: number, make: (ms: Marker[]) => Tracker][] = [
  ["github", 100, (ms) => {
    const all = ms.map((m, i) => ({ url: `https://github.com/acme/web/issues/ENG-${i + 1}`, body: m.body, author: m.by === "nobody" ? null : { login: byId(m.by, "tender") } }));
    const { io } = fakeIo((a) => (a[2] === "user" ? { out: "tender\n" } : a[2] === "list" ? { out: JSON.stringify(all.filter((i) => !a.some((x) => x.endsWith(" author:tender")) || i.author?.login === "tender").slice(0, 100)) } : undefined));
    return github(config().sources[0] as GitHubSource, io, ["acme/web"]);
  }],
  ["linear", 100, (ms) => linear(lin(two(), 1), { ...fakeIo().io, fetch: linearMarkers(ms.map((m, i) => ({ url: `https://linear.app/acme/issue/ENG-${i + 1}`, description: m.body, creator: m.by === "nobody" ? null : { id: byId(m.by, "lin-bot")! } }))) })],
  ["jira", 1000, (ms) => {
    const { io } = fakeIo();
    io.fetch = (async (url: string, init: any) => {
      if (url.endsWith("/myself")) return Response.json({ accountId: "bot-1" });
      const { fields, nextPageToken = "0" } = JSON.parse(init.body);
      const at = Number(nextPageToken);
      const issues = ms.slice(at, at + 100).map((m, i) => ({ key: `ENG-${at + i + 1}`, fields: { ...(fields.includes("description") && { description: m.body }), ...(fields.includes("creator") && { creator: m.by === "nobody" ? null : { accountId: byId(m.by, "bot-1") } }) } }));
      return Response.json({ issues, ...(ms.length > at + 100 && { nextPageToken: String(at + 100) }) });
    }) as any;
    return jira(jiraConfig().sources[0] as JiraSource, io);
  }],
  ["plane", 10_000, (ms) => {
    const { io } = planeWorld(ms.map((m, i) => ({ seq: i + 1, description_html: toHtml(m.body), creator: byId(m.by, PLANE_BOT) })));
    const all = io.fetch;
    // The world gives an item with no creator its default author.
    io.fetch = (async (url: string, init: any) => {
      const r = await all(url, init);
      if (!url.includes("/work-items/?")) return r;
      const d: any = await r.json();
      return Response.json({ ...d, results: d.results.map((x: any) => (ms[x.sequence_id - 1]!.by === "nobody" ? { ...x, created_by: null } : x)) });
    }) as any;
    return plane(planeConfig().sources[0] as PlaneSource, io);
  }],
  ["clickup", 1000, (ms) => {
    const { io } = clickupWorld(ms.map((m, i) => ({ n: i + 1, status: "complete", markdown: m.body, creator: m.by === "tender" ? CU_BOT : 7 })));
    const all = io.fetch;
    io.fetch = (async (url: string, init: any) => {
      const r = await all(url, init);
      if (!url.includes("/task?")) return r;
      const d: any = await r.json();
      return Response.json({ tasks: d.tasks.map((x: any) => (ms[Number(x.custom_id.slice(4)) - 1]!.by === "nobody" ? { ...x, creator: null } : x)) });
    }) as any;
    return clickup(clickupConfig().sources[0] as ClickUpSource, io);
  }],
];
for (const [name, limit, make] of searches) {
  const found = async (ms: Marker[]) => (await make(ms).markerTickets!({ repo: "acme/web" }, MARK)).map((t) => [/ENG-\d+/.exec(t.url)![0], t.own, t.body]);

  test(`${name}: markerTickets lists whole-line matches, each tender's own only by its creator's id`, async () => {
    expect(await found([NEAR, OWN])).toEqual([["ENG-2", true, OWN.body]]);
    expect(await found([THEIRS, { ...OWN, by: "nobody" }, OWN])).toEqual([["ENG-1", false, OWN.body], ["ENG-2", false, OWN.body], ["ENG-3", true, OWN.body]]);
    expect(await found([NEAR])).toEqual([]);
    expect(await make([NEAR, THEIRS]).findMarker!({ repo: "acme/web" }, MARK)).toContain("ENG-2");
  });

  test(`${name}: a marker search cut off before tender's own ticket throws, even with a stranger's match in hand`, async () => {
    const near = Array<Marker>(limit).fill(NEAR);
    await expect(found([...near, OWN])).rejects.toThrow("cannot rule out a duplicate");
    await expect(found([THEIRS, ...near])).rejects.toThrow("cannot rule out a duplicate");
    expect(await found([OWN, ...near])).toEqual([["ENG-1", true, OWN.body]]);
    expect(await found([THEIRS, ...near.slice(2)])).toEqual([["ENG-1", false, OWN.body]]);
  });
}

function adapterContract(name: string, make: () => Half) {
  test(`${name} adapter: ticket, ownsId and fromUrl agree on one ticket, and label shows it`, async () => {
    const h = make();
    const a = adapter(h.system)!;
    const t = a.ticket(h.s, h.externalId)!;
    expect(t.id).toBe(h.id);
    expect(t.url).toBe(h.derivesUrl ? h.url : "");
    expect(a.ownsId(t.id, h.s)).toBe(true);
    expect(a.ownsId(t.id)).toBe(true);
    expect(a.ticket(h.s, h.foreign)).toBeUndefined();
    const back = a.fromUrl!(h.s, h.url, h.repo)!;
    expect([back.id, back.ref, back.repo]).toEqual([t.id, t.ref, h.repo]);
    expect(a.fromUrl!(h.s, `${h.url}x/1`, h.repo)).toBeUndefined();
    expect(a.label(t)).toBe(h.label);
  });

  test(`${name} adapter: its secretEnv is in the union every launcher strips`, () => {
    const a = adapter(make().system)!;
    expect(a.secretEnv.length).toBeGreaterThan(0);
    expect(secretEnv()).toEqual(expect.arrayContaining(a.secretEnv));
    expect(Object.keys(withoutTrackerSecrets(Object.fromEntries(a.secretEnv.map((k) => [k, "x"])))).length).toBe(0);
  });
}

adapterContract("github", () => ({ system: "github", s: gh(), externalId: "acme/web#12", id: "gh-12", url: "https://github.com/acme/web/issues/12", repo: "acme/web", label: "#12", foreign: "ENG-12", derivesUrl: true }));
adapterContract("linear", () => ({ system: "linear", s: lin(two(), 1), externalId: "ENG-12", id: "ENG-12", url: "https://linear.app/acme/issue/ENG-12/fix-login", repo: "acme/web", label: "ENG-12", foreign: "OPS-12" }));
adapterContract("jira", () => ({ system: "jira", s: jiraConfig().sources[0]!, externalId: "ENG-12", id: "ENG-12", url: "https://acme.atlassian.net/browse/ENG-12", repo: "acme/web", label: "ENG-12", foreign: "OPS-12", derivesUrl: true }));
adapterContract("plane", () => ({ system: "plane", s: planeConfig().sources[0]!, externalId: "ENG-12", id: "ENG-12", url: `${PLANE}/acme/browse/ENG-12/`, repo: "acme/web", label: "ENG-12", foreign: "OPS-12", derivesUrl: true }));
adapterContract("clickup", () => ({ system: "clickup", s: clickupConfig().sources[0]!, externalId: "ENG-12", id: "ENG-12", url: `https://app.clickup.com/t/${CU_TEAM}/ENG-12`, repo: "acme/web", label: "ENG-12", foreign: "OPS-12", derivesUrl: true }));
describe("odd", () => {
  let off = () => {};
  beforeEach(() => void (off = register(oddAdapter())));
  afterEach(() => off());
  adapterContract("odd", () => ({ system: "odd", s: { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" }, externalId: "ODD-7", id: "odd-7", url: "https://odd.example/t?key=ODD-7", repo: "acme/web", label: "ODD-7", foreign: "acme/web#7", derivesUrl: true }));
});

test("every ID tender prints for a ticket names its task again, whatever tracker or plugin made it, and a word that is no ticket names none", async () => {
  const PLAIN: Adapter = { ...oddAdapter(), system: "plain", ticket: (_s, x) => ({ ...ticket(1), id: x.replace("page:", ""), externalId: x }), ownsId: () => false };
  const offs = [register(oddAdapter()), register(PLAIN)];
  try {
    const clickup = { tracker: "clickup", team: CU_TEAM, space: CU_SPACE };
    const cfg = config({ hub: { sources: [
      src(), src({ name: "lin", tracker: "linear", team: "3D" }), src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "AB2" }), src({ name: "plane", tracker: "plane", baseUrl: PLANE, workspace: "acme", project: "PLN" }),
      src({ name: "cu", ...clickup }), src({ name: "cu-key", ...clickup, space: "90123457", prefix: "CU" }), src({ name: "odd", tracker: "odd", space: "S" }), src({ name: "plain", tracker: "plain", space: "S" }),
    ] } });
    const cases = [["github", "acme/web#37"], ["linear", "3D-12"], ["jira", "AB2-12"], ["plane", "PLN-12"], ["clickup", "86abc123x"], ["clickup", "CU-12"], ["odd", "ODD-12"], ["plain", "page:onboarding"], ["plain", "page:4711"]] as const;
    expect(new Set<string>(cases.map(([s]) => s))).toEqual(new Set(sourceSystems()));
    const db = memoryDb();
    const node = { hub: "http://hub", tokenFile: "", token: ownerToken(db, 0, "nejc") };
    const api = hub(db, () => 1, [], () => {}, { route: refRouter(cfg, fakeIo().io) });
    const io = { fetch: api.fetch as typeof fetch };
    for (const [system, externalId] of cases) propose(db, 0, 1, { repo: "acme/web", title: externalId, refs: [{ system, externalId, kind: "ticket" }] });
    const queued: { task: string; id: string }[] = (await call(io, node, "GET", "/v1/board")).queued;
    const listed = (await task(io, node, "ls", [], {})).split("\n").map((l) => /^(T-\d+) \((.+?)\)\t/.exec(l)!.slice(1, 3) as [string, string]);
    expect(listed).toHaveLength(cases.length);
    for (const [id, name] of [...listed, ...queued.map((t) => [t.task, t.id] as const)])
      for (const ref of [name, name.toLowerCase(), name.toUpperCase(), `acme/web/${name}`]) {
        expect(parseArgs(["why", ref])).toMatchObject({ id: ref });
        expect([ref, JSON.parse(await why(io, node, ref, true)).task]).toEqual([ref, id]);
        expect([ref, JSON.parse(await task(io, node, "show", [ref], {})).task.id]).toEqual([ref, id]);
      }
    for (const word of ["onboardin", "86abc123", "37", "12", "gh-3", "37-fix", "status", "acme/api/gh-37", "acme/web/"]) await expect(task(io, node, "show", [word], {})).rejects.toThrow(`no task ${word}`);
  } finally {
    for (const off of offs) off();
  }
});

test("a plugin that throws or gives no usable ID costs no other tracker its lookup, and is asked once a task", async () => {
  let asked = 0;
  const bad = (system: string, id: () => unknown): Adapter => ({ ...oddAdapter(), system, ticket: () => (asked++, { ...ticket(1), id: id() as string }), ownsId: () => { throw new Error("boom"); } });
  const plugins = { throws: () => { throw new Error("boom"); }, number: () => 4711, empty: () => "", none: () => undefined };
  const offs = Object.entries(plugins).map(([system, id]) => register(bad(system, id)));
  try {
    const cfg = config({ hub: { sources: [src(), src({ name: "lin", tracker: "linear", team: "ENG" }), ...Object.keys(plugins).map((p) => src({ name: p, tracker: p, space: "S" }))] } });
    const db = memoryDb();
    const node = { hub: "http://hub", tokenFile: "", token: ownerToken(db, 0, "nejc") };
    const io = { fetch: hub(db, () => 1, [], () => {}, { route: refRouter(cfg, fakeIo().io) }).fetch as typeof fetch };
    for (const [system, externalId] of [...Object.keys(plugins).map((p) => [p, `${p}-x`]), ["github", "acme/web#37"]] as [string, string][]) propose(db, 0, 1, { repo: "acme/web", title: externalId, refs: [{ system, externalId, kind: "ticket" }] });
    const named = async (name: string) => (await call(io, node, "GET", `/v1/tasks?${new URLSearchParams({ name })}`)).task;
    asked = 0;
    await expect(named("acme/web/gh-38")).rejects.toThrow("no task acme/web/gh-38");
    expect(asked).toBe(Object.keys(plugins).length);
    expect([await named("acme/web/gh-37"), await named("number-x")]).toEqual(["T-5", "T-2"]);
    for (const word of ["4711", "undefined", "acme/web/"]) await expect(named(word)).rejects.toThrow(`no task ${word}`);
    expect(ticketRefs("acme/web", "ENG-7", cfg.sources).map(([system]) => system)).toContain("linear");
  } finally {
    for (const off of offs) off();
  }
});

test("a made tracker redacts the title, body and note of every write; an optional write it lacks stays absent", async () => {
  const odd = { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" };
  const f = fakeTracker({ readyToMerge: true });
  const t = { id: "odd-7", ref: "r7", title: "", body: "", url: "", repo: "acme/web" };
  const text = `see ${FAKE_TOKEN} here`;
  let off = register(oddAdapter(f.tr));
  try {
    const tr = makeTracker(odd as Source, fakeIo().io, ["acme/web"]);
    await tr.comment(t, text);
    await tr.toReview(t, text);
    await tr.toReadyToMerge!(t, text);
    await tr.createPhase!(t, text, text);
    await tr.createTicket!(t, text, text);
    await tr.fileTicket!({ repo: "acme/web" }, text, text, ["agent"]);
    expect(f.calls).toHaveLength(6);
    expect(f.calls.join("\n")).not.toContain(FAKE_TOKEN);
    expect(f.calls[0]).toBe("comment odd-7 see [redacted] here");
    expect(f.subs[0]).toMatchObject({ title: "see [redacted] here", body: "see [redacted] here" });
  } finally {
    off();
  }
  off = register(oddAdapter());
  try {
    expect(makeTracker(odd as Source, fakeIo().io, ["acme/web"]).createPhase).toBeUndefined();
  } finally {
    off();
  }
});

test("a made tracker that is frozen or keeps #private fields still works, its writes redacted", async () => {
  const odd = { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" };
  const t = { id: "odd-7", ref: "r7", title: "", body: "", url: "", repo: "acme/web" };
  class Private {
    #said: string[] = [];
    describe = () => "private";
    async comment(_t: unknown, body: string) {
      this.#said.push(body);
    }
    said() {
      return this.#said;
    }
  }
  const f = fakeTracker({});
  const inner = new Private();
  for (const made of [Object.freeze({ ...f.tr }), Object.assign(inner, { ...f.tr, comment: inner.comment, describe: inner.describe })]) {
    const off = register(oddAdapter(made as Tracker));
    try {
      const tr = makeTracker(odd as Source, fakeIo().io, ["acme/web"]);
      expect(invalidTracker(tr)).toBeUndefined();
      await tr.comment(t, `see ${FAKE_TOKEN}`);
    } finally {
      off();
    }
  }
  expect(f.calls).toEqual(["comment odd-7 see [redacted]"]);
  expect(inner.said()).toEqual(["see [redacted]"]);
});

test("making a tracker reads none of its getters", () => {
  const odd = { name: "odd", tracker: "odd", readyLabel: "agent", needsHumanLabel: "needs-human", space: "S" };
  let reads = 0;
  const made = Object.defineProperty({ ...fakeTracker({}).tr }, "client", { get: () => ++reads });
  const off = register(oddAdapter(made as Tracker));
  try {
    const tr = makeTracker(odd as Source, fakeIo().io, ["acme/web"]);
    expect(invalidTracker(tr)).toBeUndefined();
    expect(reads).toBe(0);
    expect((tr as unknown as { client: number }).client).toBe(1);
  } finally {
    off();
  }
});

describe.skipIf(ROOT_UNMAPPED)("files example plugin, loaded from beside a --config file", () => {
  let cfg: Config;
  let prev: string | undefined;
  const tickets = () => join(root, "tickets");
  const put = (n: number, status: string) => writeFileSync(join(tickets(), `${n}.json`), JSON.stringify({ title: `Fix ${n}`, body: "", repo: "acme/web", status, labels: ["agent"], updatedAt: `2026-11-28T10:00:0${n % 10}.000Z` }));
  beforeEach(async () => {
    mkdirSync(join(root, "cfg/trackers"), { recursive: true });
    mkdirSync(tickets());
    for (const [n, st] of [[12, "todo"], [15, "todo"], [13, "done"], [14, "canceled"]] as const) put(n, st);
    copyFileSync(join(import.meta.dir, "../docs/examples/trackers/files.ts"), join(root, "cfg/trackers/files.ts"));
    writeFileSync(join(root, "cfg/tender.json"), JSON.stringify(raw({ hub: { sources: [{ name: "local", tracker: "files" }] } })));
    prev = process.env.FILES_TRACKER_DIR;
    process.env.FILES_TRACKER_DIR = tickets();
    cfg = await loadConfig(join(root, "cfg/tender.json"), true);
  });
  afterEach(async () => {
    await loadPlugins(undefined, []);
    if (prev === undefined) delete process.env.FILES_TRACKER_DIR;
    else process.env.FILES_TRACKER_DIR = prev;
  });
  trackerContract("files", () => {
    const snap = () => readdirSync(tickets()).sort().map((f) => readFileSync(join(tickets(), f), "utf8")).join("\n");
    let last = snap();
    let writes = 0;
    const tr = makeTracker(cfg.sources[0]!, fakeIo().io, ["acme/web"]);
    return { tr, done: ["file-13", "acme/web"], canceled: ["file-14", "acme/web"], system: "files", cfg, anonymous: true, writes: () => (snap() === last ? writes : ((last = snap()), ++writes)) };
  });
  adapterContract("files", () => ({ system: "files", s: cfg.sources[0]!, externalId: "file-12", id: "file-12", url: `file://${tickets()}/12.json`, repo: "acme/web", label: "file-12", foreign: "acme/web#12" }));
});

test("a 200 answer without its list fails a poll or a comment read, never passing for an empty one", async () => {
  const at = Date.UTC(2026, 10, 28, 11);
  const worlds = {
    plane: () => {
      const w = planeWorld([{ seq: 12, updated_at: "2026-11-28T11:00:00.000000Z" }], { 12: [{ id: "c1", comment_html: "<p>hi</p>", created_at: "2026-11-28T11:00:00.000000Z", actor: "u" }] });
      return { io: w.io, make: () => plane(planeConfig().sources[0] as PlaneSource, w.io), cursor: "2026-11-28T10:59:30.000000Z" };
    },
    clickup: () => {
      const w = clickupWorld([{ n: 12, updated: at }], { 12: [{ id: "c1", text: "hi", date: at, user: 9 }] });
      return { io: w.io, make: () => clickup(clickupConfig().sources[0] as ClickUpSource, w.io), cursor: String(at - 1000) };
    },
  };
  for (const [name, make] of Object.entries(worlds)) {
    let asked = 0;
    for (let bad = -1; bad < asked; bad++) {
      const { io, make: tracker, cursor } = make();
      const real = io.fetch;
      let n = 0;
      io.fetch = (async (...a: Parameters<typeof fetch>) => (n++ === bad ? Response.json({}) : real(...a))) as any;
      const r = await tracker().changes!(cursor);
      const paths = `${name} request ${bad}`;
      if (bad < 0) {
        asked = n;
        expect(r.comments.map((c) => c.body), paths).toEqual(["hi"]);
      } else expect([r.failed, r.cursor, r.comments], paths).toEqual([true, cursor, []]);
    }
    expect(asked, name).toBeGreaterThan(2);
  }
});

test("restJson waits out a read's 429 as told, at most a minute, and retries it once; a write's 429 is never resent; a dry mutation is logged and not sent", async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);
  const call = async (...answers: Response[]) => {
    const { io, logs } = fakeIo();
    const sent: string[] = [];
    io.fetch = (async (url: string, init: any) => (sent.push(`${init.method} ${url}`), answers.shift()!)) as any;
    const r = await restJson(io, "odd", "https://odd.example/api/", "x", { method: "GET", headers: {} }, false, wait).catch((e: Error) => e.message);
    return { r, sent, logs };
  };
  const limited = (h: Record<string, string>) => new Response("slow down", { status: 429, headers: h });
  expect(await call(limited({ "retry-after": "3" }), Response.json({ ok: 1 }))).toEqual({ r: { ok: 1 }, sent: ["GET https://odd.example/api/x", "GET https://odd.example/api/x"], logs: [] });
  expect(waits).toEqual([3000]);
  const reset = new Date(Date.now() + 10_000).toUTCString();
  expect((await call(limited({ "x-ratelimit-reset": reset }), Response.json({ ok: 2 }))).r).toEqual({ ok: 2 });
  expect(waits[1]).toBeGreaterThan(5000);
  expect((await call(limited({ "retry-after": "61" }))).r).toBe("odd 429: rate limited, retry in 61s");
  expect((await call(limited({}))).r).toBe("odd 429: rate limited");
  expect((await call(limited({ "retry-after": "1" }), limited({ "retry-after": "1" }))).r).toBe("odd 429: slow down");
  expect(waits).toHaveLength(3);
  const sent: string[] = [];
  const live = fakeIo().io;
  live.fetch = (async (_u: string, init: any) => (sent.push(init.method), limited({ "retry-after": "0" }))) as any;
  expect(await restJson(live, "odd", "https://odd.example/api/", "x", { method: "PUT", headers: {}, body: {} }, true, wait).catch((e: Error) => e.message)).toBe("odd 429: rate limited, retry in 0s");
  expect(sent).toEqual(["PUT"]);
  expect(waits).toHaveLength(3);
  const { io, logs } = fakeIo(undefined, true);
  expect(await restJson(io, "odd", "https://odd.example/api/", "x", { method: "PUT", headers: {}, body: { a: 1 } })).toEqual({});
  expect(logs).toEqual(['dry: odd PUT x {"a":1}']);
});

test("restJson takes a numeric X-RateLimit-Reset as a Unix time in seconds or milliseconds", async () => {
  const waits: number[] = [];
  for (const reset of [String(Math.floor(Date.now() / 1000) + 10), String(Date.now() + 10_000)]) {
    const { io } = fakeIo();
    const answers = [new Response("slow down", { status: 429, headers: { "x-ratelimit-reset": reset } }), Response.json({ ok: 1 })];
    io.fetch = (async () => answers.shift()!) as any;
    expect(await restJson(io, "odd", "https://odd.example/api/", "x", { method: "GET", headers: {} }, false, async (ms) => void waits.push(ms))).toEqual({ ok: 1 });
  }
  expect(waits.every((ms) => ms > 8000 && ms <= 11_000)).toBe(true);
});

test("a request whose answer never ends is given up on, on every tracker read over HTTP", async () => {
  const s = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(5); c.enqueue(new TextEncoder().encode(" ")); } })) });
  const real = AbortSignal.timeout;
  const limits: number[] = [];
  const cut = spyOn(AbortSignal, "timeout").mockImplementation((ms) => (limits.push(ms), real.call(AbortSignal, 40)));
  try {
    const io = { ...fakeIo().io, fetch: ((_: unknown, init: RequestInit) => fetch(s.url, init)) as typeof fetch };
    await expect(restJson(io, "plane", "https://x", "/y", { method: "GET", headers: {} })).rejects.toThrow("timed out");
    await withLinearKey(async () => {
      await expect(linearUserId(io, "a@b.c")).rejects.toThrow("timed out");
    });
  } finally {
    cut.mockRestore();
    await s.stop(true);
  }
  expect(limits).toEqual([REQUEST_MS, REQUEST_MS]);
});
