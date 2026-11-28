import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { fromHub, hubMarker } from "../src/hub/outbox";
import { refRouter } from "../src/trackers";
import { github } from "../src/trackers/github";
import { jira } from "../src/trackers/jira";
import { LINEAR_CHANGED, LINEAR_COMMENTS, LINEAR_ISSUES, linear } from "../src/trackers/linear";
import type { Config, JiraSource, Ticket, Tracker } from "../src/types";
import { config, fakeIo, fakeTracker, gh, lin, src, two, useTempRoot } from "./helpers";

useTempRoot();

const ENV = { LINEAR_API_KEY: "k", JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt", GITHUB_WEBHOOK_SECRET: "gh-secret", LINEAR_WEBHOOK_SECRET: "lin-secret" };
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
};

function trackerContract(name: string, make: () => World) {
  test(`${name}: listReady names each ticket by a unique external id that stays the same`, async () => {
    const w = make();
    const first = await w.tr.listReady();
    expect(first.length).toBeGreaterThan(0);
    const ids = first.map((t) => t.externalId);
    expect(ids.every((x) => typeof x === "string" && x.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect((await w.tr.listReady()).map((t) => t.externalId)).toEqual(ids);
    if (!w.system) return;
    const routed = refRouter(w.cfg ?? two(), fakeIo().io)(w.system, ids[0]!)?.ticket;
    expect(routed?.id).toBe(first[0]!.id);
    expect([undefined, first[0]!.repo]).toContain(routed?.repo);
  });

  test(`${name}: changes calls ready what listReady lists, under refs the hub routes back`, async () => {
    const w = make();
    if (!w.tr.changes) return;
    const first = await w.tr.changes();
    expect(first.tickets.filter((t) => t.state === "ready").map((t) => t.externalId)).toEqual((await w.tr.listReady()).map((t) => t.externalId!));
    const route = refRouter(w.cfg ?? two(), fakeIo().io);
    for (const t of first.tickets) expect(route(w.system!, t.externalId)?.ticket.externalId).toBe(t.externalId);
    expect(first.cursor).not.toBe("");
    expect(typeof (await w.tr.changes(first.cursor)).cursor).toBe("string");
  });

  test(`${name}: closed tells done, canceled and open apart`, async () => {
    const w = make();
    const open = (await w.tr.listReady())[0]!;
    expect(await w.tr.closed(...w.done)).toBe("done");
    expect(await w.tr.closed(...w.canceled)).toBe("canceled");
    expect(await w.tr.closed(open.id, open.repo!)).toBeUndefined();
  });

  test(`${name}: a hub-marked comment comes back with its marker`, async () => {
    const w = make();
    const t = (await w.tr.listReady())[0]!;
    await w.tr.comment(t, `hello\n\n${hubMarker(1, "k-1")}`);
    const back = await w.tr.comments(t, 0);
    expect(back.filter((c) => fromHub(c.body)).map((c) => c.body.split("\n").at(-1))).toEqual([hubMarker(1, "k-1")]);
    expect(back.every((c) => typeof c.id === "string" && typeof c.createdAt === "string")).toBe(true);
  });

  test(`${name}: linkPr and verifyWebhook hold their contract where present`, async () => {
    const w = make();
    const t = (await w.tr.listReady())[0]!;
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
    expect(await w.tr.verifyWebhook(req(w.sign!(body)))).toBe(false);
  });
}

const fakeTicket = (n: number): Ticket => ({ id: `gh-${n}`, ref: String(n), externalId: `acme/web#${n}`, title: `Fix ${n}`, body: "", url: `https://x/${n}`, repo: "acme/web" });
trackerContract("fakeTracker", () => ({ tr: fakeTracker({ ready: [fakeTicket(12), fakeTicket(15)], done: ["gh-13"], canceled: ["gh-14"], comments: {} }).tr, done: ["gh-13", "acme/web"], canceled: ["gh-14", "acme/web"] }));

// Shaped like `gh issue list --json ...` and `gh issue view --json ...` output.
const GH_ISSUES = [
  { number: 12, title: "Fix login", body: "It breaks.", url: "https://github.com/acme/web/issues/12", labels: [{ id: "LA_1", name: "agent", description: "", color: "ededed" }], assignees: [], issueType: null },
  { number: 15, title: "Fix logout", body: "", url: "https://github.com/acme/web/issues/15", labels: [{ id: "LA_1", name: "agent", description: "", color: "ededed" }], assignees: [{ id: "U_1", login: "tender-bot", name: "" }], issueType: { name: "Bug" } },
];
const GH_STATES: Record<string, object> = { "12": { state: "OPEN", stateReason: "" }, "15": { state: "OPEN", stateReason: "" }, "13": { state: "CLOSED", stateReason: "COMPLETED" }, "14": { state: "CLOSED", stateReason: "NOT_PLANNED" } };
trackerContract("github", () => {
  const comments: object[] = [];
  const { io } = fakeIo((a) => {
    if (a[1] === "api" && a[2] === "user") return { out: "tender-bot\n" };
    if (a[1] === "issue" && a[2] === "list") return { out: JSON.stringify(GH_ISSUES) };
    if (a[1] === "api" && a[2] === "--paginate" && a[3]!.includes("/comments?")) return { out: "" };
    if (a[1] === "api" && a[2] === "--paginate") return { out: GH_ISSUES.map((i) => JSON.stringify({ number: i.number, title: i.title, body: i.body, html_url: i.url, state: "open", updated_at: "2026-11-28T10:00:00Z", labels: i.labels.map((x) => x.name), assignees: i.assignees.map((x) => x.login) })).join("\n") };
    if (a[1] === "issue" && a[2] === "comment") {
      comments.push({ id: `IC_${comments.length + 1}`, author: { login: "tender-bot" }, authorAssociation: "OWNER", body: a.at(-1), createdAt: "2026-11-28T10:00:00Z", url: "u" });
      return { out: `https://github.com/acme/web/issues/${a[3]}#issuecomment-${comments.length}\n` };
    }
    if (a[1] === "issue" && a[2] === "view" && a.at(-1) === "comments") return { out: JSON.stringify({ comments }) };
    if (a[1] === "issue" && a[2] === "view") return { out: JSON.stringify(GH_STATES[a[3]!]) };
  });
  return { tr: github(gh(), "box", io, true, ["acme/web"]), done: ["gh-13", "acme/web"], canceled: ["gh-14", "acme/web"], system: "github", sign: (b, s = ENV.GITHUB_WEBHOOK_SECRET) => ({ "x-hub-signature-256": `sha256=${hmac(s, b)}` }) };
});

// Shaped like Linear GraphQL answers.
const LIN_NODE = (n: number) => ({ id: `uuid-${n}`, identifier: `ENG-${n}`, title: `Fix ${n}`, description: "repo: acme/web", url: `https://linear.app/acme/issue/ENG-${n}`, priority: 2, labels: { nodes: [{ name: "agent", parent: null }] }, project: null, assignee: null, updatedAt: `2026-11-28T10:0${n % 10}:00.000Z`, trashed: false, state: { name: "Todo", type: "unstarted" }, team: { key: "ENG" } });
const LIN_STATES: Record<string, object> = { "ENG-12": { trashed: false, state: { name: "Todo", type: "unstarted" } }, "ENG-15": { trashed: false, state: { name: "Todo", type: "unstarted" } }, "ENG-13": { trashed: false, state: { name: "Done", type: "completed" } }, "ENG-14": { trashed: false, state: { name: "Canceled", type: "canceled" } } };
trackerContract("linear", () => {
  const comments: object[] = [];
  const attachments: object[] = [];
  const { io } = fakeIo();
  io.fetch = (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    const data = (d: object) => Response.json({ data: d });
    if (query === LINEAR_ISSUES || query === LINEAR_CHANGED) return data({ issues: { nodes: [LIN_NODE(12), LIN_NODE(15)], pageInfo: { hasNextPage: false, endCursor: null } } });
    if (query === LINEAR_COMMENTS) return data({ comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });
    if (query.includes("commentCreate")) {
      comments.push({ id: `cm-${comments.length + 1}`, body: variables.i.body, createdAt: "2026-11-28T10:00:00.000Z", user: { email: "bot@acme.test" } });
      return data({ commentCreate: { success: true } });
    }
    if (query.includes("comments(")) return data({ issue: { comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } } } });
    if (query.includes("attachmentCreate")) return data({ attachmentCreate: { success: !!attachments.push(variables.i) } });
    if (query.includes("trashed state { name type }")) return data({ issue: LIN_STATES[variables.id] });
    return Response.json({ errors: [{ message: `unexpected query ${query.slice(0, 60)}` }] });
  }) as any;
  const l = lin(two(), 1);
  return { tr: linear(l, "box", io, true), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "linear", sign: (b, s = ENV.LINEAR_WEBHOOK_SECRET) => ({ "linear-signature": hmac(s, b) }) };
});

// Shaped like Jira Cloud REST v2 answers.
const JIRA_ISSUE = (n: number) => ({ id: String(10000 + n), key: `ENG-${n}`, fields: { summary: `Fix ${n}`, description: "repo: acme/web", labels: ["agent"], status: { name: "To Do", statusCategory: { key: "new" } }, assignee: null, priority: { name: "High" }, updated: `2026-11-28T10:0${n % 10}:00.000+0000` } });
const JIRA_STATUS: Record<string, object> = { "ENG-12": { name: "To Do", statusCategory: { key: "new" } }, "ENG-15": { name: "To Do", statusCategory: { key: "new" } }, "ENG-13": { name: "Done", statusCategory: { key: "done" } }, "ENG-14": { name: "Won't Do", statusCategory: { key: "done" } } };
const jiraConfig = () => config({ sources: [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" })] });
trackerContract("jira", () => {
  const comments: object[] = [];
  const links = new Map<string, object>();
  const { io } = fakeIo();
  io.fetch = (async (url: string, init: any) => {
    const path = url.replace("https://acme.atlassian.net/rest/api/2/", "");
    const body = init.body && JSON.parse(init.body);
    if (init.method === "GET" && path === "myself") return Response.json({ accountId: "bot-1" });
    if (init.method === "POST" && path === "search/jql") return Response.json({ issues: [JIRA_ISSUE(12), JIRA_ISSUE(15)], isLast: true });
    if (init.method === "POST" && path.endsWith("/comment")) {
      comments.push({ id: String(100 + comments.length), body: body.body, created: "2026-11-28T10:00:00.000+0000", author: { accountId: "bot-1", displayName: "tender" } });
      return Response.json({ id: "1" }, { status: 201 });
    }
    if (init.method === "GET" && path.includes("/comment?")) return Response.json({ startAt: 0, maxResults: 100, total: comments.length, comments });
    if (init.method === "POST" && path.endsWith("/remotelink")) return Response.json({ id: links.set(body.globalId, body).size }, { status: links.size === 1 ? 201 : 200 });
    const key = /^issue\/([A-Z0-9-]+)\?fields=status$/.exec(path)?.[1];
    if (init.method === "GET" && key) return Response.json({ key, fields: { status: JIRA_STATUS[key] } });
    return Response.json({ errorMessages: [`unexpected ${init.method} ${path}`] }, { status: 400 });
  }) as any;
  const c = jiraConfig();
  return { tr: jira(c.sources[0] as JiraSource, "box", io, true, ["acme/web"]), done: ["ENG-13", "acme/web"], canceled: ["ENG-14", "acme/web"], system: "jira", cfg: c };
});

test("refRouter maps allowlisted GitHub refs, configured Linear teams and configured Jira projects only", () => {
  const route = refRouter(two(), fakeIo().io);
  const at = (system: string, id: string) => route(system, id)?.ticket;
  expect(at("github", "acme/api#7")).toEqual({ id: "gh-7", ref: "7", repo: "acme/api", externalId: "acme/api#7", title: "", body: "", url: "" });
  expect(at("linear", "ENG-3")).toEqual({ id: "ENG-3", ref: "ENG-3", repo: undefined, externalId: "ENG-3", title: "", body: "", url: "" });
  expect(route("github", "acme/web#7")?.tracker).toBe(route("github", "acme/web#8")!.tracker);
  const jiraAt = refRouter(jiraConfig(), fakeIo().io);
  expect(jiraAt("jira", "ENG-3")?.ticket).toEqual({ id: "ENG-3", ref: "ENG-3", repo: undefined, externalId: "ENG-3", title: "", body: "", url: "" });
  for (const id of ["OPS-3", "eng-3", "ENG_X-3", "ENG"]) expect(jiraAt("jira", id)).toBeUndefined();
  for (const [system, id] of [["github", "evil/repo#1"], ["github", "acme/web#x"], ["github", "acme/web"], ["linear", "OPS-1"], ["linear", "eng-1"], ["jira", "ENG-1"], ["github", "ENG-1"]]) expect(route(system!, id!)).toBeUndefined();
});
