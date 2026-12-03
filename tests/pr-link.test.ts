import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { inheritCursors, linkPr, poll, pollAll, serial, type Watch } from "../src/hub/intake";
import { report as reportPresence, STALE_MS } from "../src/hub/presence";
import { loops } from "../src/hub/serve";
import { drain, parkQueued, trackerWrite } from "../src/hub/outbox";
import { claim, findTask, LEASE, linkRef, propose, release, reopen, report, sweep } from "../src/hub/tasks";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { presence, register, reportPresence as sendPresence } from "../src/node/registry";
import { watches } from "../src/trackers";
import type { SeenPr } from "../src/forges/forge";
import { githubForge } from "../src/forges/github";
import { github } from "../src/trackers/github";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, gh, root, src, useTempRoot } from "./helpers";

useTempRoot();

const SECRET = "gh-secret";
const T0 = Date.UTC(2026, 11, 2, 10);
const repository = { full_name: "acme/web" };
const url = (n: number, repo = "acme/web") => `https://github.com/${repo}/pull/${n}`;
type Pr = { number: number; html_url: string; state: string; draft: boolean; merged: boolean; branch: string; head: string | null; base: string; main: string; target: string };
const pr = (n: number, branch: string, o: Partial<Pr> = {}): Pr => ({ number: n, html_url: url(n), state: "open", draft: false, merged: false, branch, head: "acme/web", base: "acme/web", main: "main", target: "main", ...o });
// A PR as the issues listing's `--jq` prints it.
const row = (n: number, updated: string, state = "open", merged = false) => ({ pr: n, html_url: url(n), state, updated_at: updated, merged });
const sha = (b: string) => `sha256=${createHmac("sha256", SECRET).update(b).digest("hex")}`;

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.GITHUB_WEBHOOK_SECRET;
  process.env.GITHUB_WEBHOOK_SECRET = SECRET;
});
afterEach(() => {
  if (saved === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
  else process.env.GITHUB_WEBHOOK_SECRET = saved;
});

// A hub with human nejc, its interactive laptop agent and a worker, and a gh serving `prs` by number (`broken` ones fail) and `listed` rows since `since`.
function world(o: { prsOnly?: boolean; bases?: Record<string, string>; twice?: boolean; after?: Watch[] } = {}) {
  const prs = new Map<number, Pr>();
  const broken = new Set<number>();
  const listed: object[] = [];
  const issues = new Map<number, object>();
  // The issue listings (not comments) that answer 502, counted from 1.
  const listFails = new Set<number>();
  let listed_ = 0;
  // Calls whose args contain one of these answer 502 once (`failEvery`: always); `failNth`: the nth call containing a key answers 502.
  const failOnce: string[] = [];
  const failEvery: string[] = [];
  const failNth = new Map<string, number>();
  const nth = new Map<string, number>();
  const fake = fakeIo((a) => {
    const once = failOnce.findIndex((f) => a.join(" ").includes(f));
    if (once >= 0) return (failOnce.splice(once, 1), { code: 1, err: "gh: Bad Gateway (HTTP 502)" });
    if (failEvery.some((f) => a.join(" ").includes(f))) return { code: 1, err: "gh: Bad Gateway (HTTP 502)" };
    for (const [k, n] of failNth) if (a.join(" ").includes(k) && nth.set(k, (nth.get(k) ?? 0) + 1).get(k) === n) return { code: 1, err: "gh: Bad Gateway (HTTP 502)" };
    if (a[1] === "api" && a[2] === "--paginate" && a[3]!.includes("/issues?") && listFails.has(++listed_)) return { code: 1, err: "gh: Bad Gateway (HTTP 502)" };
    const i = a[1] === "api" ? Number(/^repos\/acme\/web\/issues\/(\d+)$/.exec(a[2]!)?.[1]) : NaN;
    if (i) return issues.has(i) ? { out: `${JSON.stringify(issues.get(i))}\n` } : { code: 1, err: "gh: Not Found (HTTP 404)" };
    if (a[1] === "api" && a[2] === "user") return { out: "tender-bot\n" };
    if (a[1] === "api" && a[2] === "--paginate") {
      const since = new URL(`https://x/${a[3]}`).searchParams.get("since") ?? "";
      return { out: a[3]!.includes("/comments?") ? "" : listed.filter((x: any) => x.updated_at >= since && (!a[3]!.includes("state=open") || x.state === "open")).map((x) => JSON.stringify(x)).join("\n") };
    }
    const n = a[1] === "api" ? Number(/^repos\/acme\/web\/pulls\/(\d+)$/.exec(a[2]!)?.[1]) : NaN;
    if (broken.has(n)) return { code: 1, err: "gh: Server Error (HTTP 502)" };
    if (n) return prs.has(n) ? { out: `${JSON.stringify(prs.get(n))}\n` } : { code: 1, err: "gh: Not Found (HTTP 404)" };
  });
  // `stall`: the source's issue reads (or what `match` takes) wait for it.
  const gate: { stall?: Promise<unknown>; match?: RegExp } = {};
  const io: typeof fake.io = { ...fake.io, run: async (a) => (gate.stall && (gate.match ?? /^repos\/acme\/web\/issues\/\d+$/).test(a.slice(2).join(" ")) && (await gate.stall), fake.io.run(a)) };
  const source = (adapter: string): Watch => ({ adapter, system: "github", tracker: github(gh(), "box", io, true, ["acme/web"]) });
  // The forge's PR feed, after the GitHub sources and on their queue as `watches` orders them; `twice`: a second GitHub source over the same repo, as two configured sources are.
  const sources = o.prsOnly ? [] : o.twice ? [source("web"), source("web2")] : [source("web")];
  for (const x of sources.slice(1)) x.queue = sources[0];
  const w: Watch = { adapter: "github.prs", system: "github", tracker: githubForge.prFeed(io, ["acme/web"], o.bases ?? {}), forge: { cursorFrom: sources.map((x) => x.adapter) }, queue: sources[0] };
  const ws = [...sources, w, ...(o.after ?? [])];
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const token = redeem(db, T0, newAgent(db, T0, "laptop", "nejc", false, true)).token;
  const laptop = db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'laptop'").get()!.id;
  const worker = createIdentity(db, T0, "agent", "worker", 1);
  const logs: string[] = [];
  let clock = T0;
  const api = hub(db, () => clock, ws, (m) => void logs.push(m));
  let d = 0;
  const deliver = async (event: string, payload: object, delivery = `d-${++d}`) => {
    const body = JSON.stringify(payload);
    const res = await api.fetch(new Request("http://hub/v1/hooks/github", { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": sha(body) }, body }));
    return res.json();
  };
  const send = (action: string, n: number, o: { delivery?: string; repo?: object } = {}) => deliver("pull_request", { action, number: n, pull_request: { number: n }, repository: o.repo ?? repository }, o.delivery);
  // The laptop node's presence report over HTTP: one session on `branch`, bound to `task` on attempt `attempt`.
  const here = async (task: number | null, branch: string, attempt?: number, repo = "acme/web") => {
    const s = { session_ref: "claude:s", state: "working", ...(task && { task: `T-${task}` }), ...(attempt && { attempt_id: attempt }), branch, repo };
    const res = await api.fetch(new Request("http://hub/v1/presence", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sessions: [s] }) }));
    expect(res.status).toBe(200);
    for (const x of ws) await serial(x, async () => {});
  };
  const task = (title: string, ticket?: number) => propose(db, T0, 1, { repo: "acme/web", title, refs: ticket ? [{ system: "github", externalId: `acme/web#${ticket}`, kind: "ticket" }] : [] }).task.id;
  const sessionClaim = (id: number) => claim(db, clock, laptop, id, false, undefined, {}, true);
  const state = (id: number) => findTask(db, `T-${id}`)!.state;
  const refs = (id: number) => db.query<{ external_id: string }, [number]>("SELECT external_id FROM external_refs WHERE task_id = ? AND system = 'pr'").all(id).map((r) => r.external_id);
  const reviews = (db: Database) => db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.in_review' ORDER BY id").all().map((e) => JSON.parse(e.data));
  const events = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE subject_type = 'task'").get()!.n;
  const reads = () => fake.cmds.filter((c) => /^gh api repos\/acme\/web\/pulls\/\d+ /.test(c)).length;
  // A poll round as `hub serve` runs it: the poll, then a fresh read of each cached PR a ticket's task now matches.
  const tick = async () => {
    let n = 0;
    await pollAll(db, () => clock, ws, () => {}, (_, r) => {
      if (r.error) throw r.error;
      n += r.changed!;
    });
    api.reconcile();
    for (const x of ws) await serial(x, async () => {});
    return n;
  };
  return { db, api, token, w, ws, fake, prs, broken, listed, listFails, failOnce, failEvery, failNth, issues, gate, deliver, laptop, worker, logs, send, here, task, sessionClaim, state, refs, reviews: () => reviews(db), events, reads, tick, step: (ms: number) => (clock += ms), now: () => clock };
}

test("a PR on the branch a holding session reports moves its session claim to in_review, with the branch for the gate", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 1 });
  expect(h.state(t)).toBe("in_review");
  expect(h.reviews()).toEqual([{ attempt_id: c.attemptId, fence: c.fence, pr: url(7), branch: "fix-login" }]);
  // As on one GitHub source: the change, then the delivery's receipts.
  expect(h.db.query("SELECT kind, once FROM events WHERE kind IN ('task.in_review', 'hook.delivered') ORDER BY id").all()).toEqual([{ kind: "task.in_review", once: null }, { kind: "hook.delivered", once: "web:d-1" }, { kind: "hook.delivered", once: "github.prs:d-1" }]);
  expect(h.refs(t)).toEqual([url(7)]);
});

test("a ticket-only match is a ref; the holder's session reporting that branch later moves its claim to review", async () => {
  const h = world();
  const held = h.task("held", 12);
  const open = h.task("open", 13);
  const c = h.sessionClaim(held);
  h.prs.set(7, pr(7, "12-fix-login"));
  h.prs.set(8, pr(8, "nejc/gh-13-retry"));
  await h.send("opened", 7);
  await h.send("reopened", 8);
  expect([h.state(held), h.refs(held)]).toEqual(["claimed", [url(7)]]);
  expect([h.state(open), h.refs(open)]).toEqual(["open", [url(8)]]);
  await h.here(held, "12-fix-login", c.attemptId);
  expect([h.state(held), h.reviews().map((r) => [r.pr, r.branch])]).toEqual(["in_review", [[url(7), "12-fix-login"]]]);
});

test("a PR opened before its session claimed is moved to review once the claim's presence arrives", async () => {
  const h = world();
  const t = h.task("Login loops");
  h.prs.set(7, pr(7, "fix-login"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  await h.here(null, "fix-login");
  const c = h.sessionClaim(t);
  expect(h.state(t)).toBe("claimed");
  await h.here(t, "fix-login", c.attemptId);
  expect(h.reviews()).toEqual([{ attempt_id: c.attemptId, fence: c.fence, pr: url(7), branch: "fix-login" }]);
});

test("a stale presence, or one from the attempt before a reclaim, moves nothing", async () => {
  const h = world();
  const t = h.task("Login loops");
  const first = h.sessionClaim(t);
  await h.here(t, "old-branch", first.attemptId);
  h.step(LEASE);
  sweep(h.db, h.now());
  claim(h.db, h.now(), h.laptop, t, true, undefined, {}, true);
  h.prs.set(7, pr(7, "old-branch"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  const u = h.task("other");
  const c = h.sessionClaim(u);
  reportPresence(h.db, h.now() - STALE_MS, h.laptop, [{ ref: "claude:t", state: "working", taskId: u, attemptId: c.attemptId, branch: "fix-other", repo: "acme/web" }]);
  h.prs.set(8, pr(8, "fix-other"));
  expect(await h.send("opened", 8)).toEqual({ result: "applied", changed: 0 });
  expect([h.state(t), h.state(u), h.reviews()]).toEqual(["claimed", "claimed", []]);
});

test("a fork's PR, another repo's, the default branch's, a closed one and a worker's agent/ branch link nothing", async () => {
  const h = world();
  const t = h.task("held", 12);
  const c = h.sessionClaim(t);
  await h.here(t, "12-fix", c.attemptId);
  h.prs.set(7, pr(7, "12-fix", { head: "eve/web" }));
  h.prs.set(8, pr(8, "12-fix", { head: null }));
  h.prs.set(9, pr(9, "12-fix", { state: "closed" }));
  h.prs.set(10, pr(10, "agent/gh-12"));
  h.prs.set(11, pr(11, "12-fix", { html_url: url(11, "eve/web") }));
  h.prs.set(12, pr(12, "main"));
  const before = h.events();
  for (const n of [7, 8, 9, 10, 11, 12]) expect(await h.send("opened", n)).toEqual({ result: "applied", changed: 0 });
  expect(await h.send("opened", 7, { repo: { full_name: "eve/web" } })).toEqual({ result: "applied", changed: 0 });
  expect([h.state(t), h.refs(t), h.events() - before]).toEqual(["claimed", [], 0]);
});

test("a long-lived default branch with an explicit claim is not moved to review by a PR from it", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "main", c.attemptId);
  h.prs.set(7, pr(7, "main", { main: "main" }));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  expect(h.state(t)).toBe("claimed");
});

test("a PR that matches two tasks is skipped and logged", async () => {
  const h = world();
  const a = h.task("a");
  const b = h.task("b", 12);
  const c = h.sessionClaim(a);
  await h.here(a, "12-fix", c.attemptId);
  h.prs.set(7, pr(7, "12-fix"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  expect([h.state(a), h.refs(a), h.refs(b)]).toEqual(["claimed", [], []]);
  expect(h.logs).toEqual(["acme/web: branch 12-fix matches T-1, T-2; not linked"]);
});

test("a session's branch counts only for the task that session's identity holds", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = claim(h.db, T0, h.worker, t);
  reportPresence(h.db, T0, h.laptop, [{ ref: "claude:s", state: "working", taskId: t, attemptId: c.attemptId, branch: "fix-login", repo: "acme/web" }]);
  h.prs.set(7, pr(7, "fix-login"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  expect(h.refs(t)).toEqual([]);
});

test("a draft is a ref only until it is ready for review", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login", { draft: true }));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 1 });
  expect([h.state(t), h.refs(t)]).toEqual(["claimed", [url(7)]]);
  h.prs.set(7, pr(7, "fix-login"));
  expect(await h.send("ready_for_review", 7)).toEqual({ result: "applied", changed: 1 });
  expect(h.state(t)).toBe("in_review");
});

test("a redelivery, a later delivery and the poll change nothing more; the poll links a missed delivery and reads each PR once", async () => {
  const h = world();
  const a = h.task("a");
  const b = h.task("b");
  const ca = h.sessionClaim(a);
  h.sessionClaim(b);
  await h.here(a, "fix-a", ca.attemptId);
  h.prs.set(7, pr(7, "fix-a"));
  h.prs.set(8, pr(8, "13-fix", { draft: true }));
  expect(await h.send("opened", 7, { delivery: "x-1" })).toEqual({ result: "applied", changed: 1 });
  const before = h.events();
  expect(await h.send("opened", 7, { delivery: "x-1" })).toEqual({ result: "replayed" });
  expect(await h.send("edited", 7)).toEqual({ result: "applied", changed: 0 });
  expect(h.events() - before).toBe(0);
  const stamp = new Date(T0).toISOString().replace(/\.\d+Z$/, "Z");
  h.listed.push(row(7, stamp), row(8, stamp), row(9, stamp, "closed"));
  expect(await h.tick()).toBe(0);
  const reads = h.reads();
  for (let i = 0; i < 3; i++) h.step(20_000), expect(await h.tick()).toBe(0);
  expect(h.reads()).toBe(reads);
  expect(h.db.query("SELECT url, state, draft FROM prs ORDER BY url").all()).toEqual([{ url: url(7), state: "open", draft: 0 }, { url: url(8), state: "open", draft: 1 }, { url: url(9), state: "closed", draft: 0 }]);
  expect(h.reviews().map((r) => r.pr)).toEqual([url(7)]);
});

test("a failed PR read is logged and kept for the next poll, without holding back issues; a deleted PR is retried once, then not kept", async () => {
  const h = world();
  const stamp = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  h.listed.push(row(7, stamp(0)), row(8, stamp(1)), { number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp(2), labels: ["agent"], assignees: [] });
  h.broken.add(7);
  expect(await h.tick()).toBe(1);
  expect(findTask(h.db, "github:acme/web#12")).toBeDefined();
  expect(h.logs).toEqual([]);
  const cursor = (a = "github.prs") => JSON.parse(h.db.query<{ cursor: string }, [string]>("SELECT cursor FROM tracker_cursors WHERE adapter_id = ?").get(a)!.cursor);
  expect([cursor(), cursor("web")]).toEqual([{ "acme/web": stamp(2), retry: { "acme/web#7": stamp(0), "acme/web#8": stamp(1) } }, { "acme/web": stamp(2) }]);
  h.broken.delete(7);
  h.prs.set(7, pr(7, "fix"));
  await h.tick();
  expect([cursor(), h.db.query("SELECT url FROM prs").all()]).toEqual([{ "acme/web": stamp(2) }, [{ url: url(7) }]]);
});

test("in a poll the PR feed is applied where the GitHub source read PRs, before a later Linear source, so a session's PR links to its own task", async () => {
  const ticket = { id: "ENG-12", ref: "ENG-12", repo: "acme/web", externalId: "ENG-12", title: "Fix ENG-12", body: "", url: "", state: "ready" as const };
  const lin: Watch = { adapter: "lin", system: "linear", tracker: { changes: async () => ({ cursor: "c", tickets: [ticket], comments: [] }) } };
  const h = world({ after: [lin] });
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "ENG-12-fix", c.attemptId);
  h.prs.set(7, pr(7, "ENG-12-fix"));
  h.listed.push(row(7, new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z")));
  await h.tick();
  expect([h.state(t), h.refs(t)]).toEqual(["in_review", [url(7)]]);
});

test("a PR delivery or feed poll waits behind an issue delivery for the same task, as the two GitHub roles share one queue: the close cancels first", async () => {
  for (const by of ["webhook", "poll"]) {
    const h = world();
    const t = h.task("Login loops", 12);
    const c = h.sessionClaim(t);
    await h.here(t, "fix-login", c.attemptId);
    h.prs.set(7, pr(7, "fix-login"));
    h.listed.push(row(7, new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z")));
    h.issues.set(12, { number: 12, title: "Login loops", body: "", html_url: "https://github.com/acme/web/issues/12", state: "closed", updated_at: "2026-11-28T10:00:00Z", labels: [], assignees: [] });
    let release!: () => void;
    h.gate.stall = new Promise<void>((r) => (release = r));
    const closed = h.deliver("issues", { action: "closed", issue: { number: 12 }, repository });
    await Bun.sleep(5);
    const opened = by === "webhook" ? h.send("opened", 7) : poll(h.db, h.now, h.w, () => {});
    await Bun.sleep(5);
    release();
    expect([by, await closed, await opened, h.state(t)]).toEqual([by, { result: "applied", changed: 1 }, by === "webhook" ? { result: "applied", changed: 0 } : 0, "canceled"]);
  }
});

test("an issue delivery that arrives while a poll lists waits for the whole poll, PR feed included, as one GitHub poll did", async () => {
  const h = world();
  const t = h.task("Login loops", 12);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z")));
  h.issues.set(12, { number: 12, title: "Login loops", body: "", html_url: "https://github.com/acme/web/issues/12", state: "closed", updated_at: "2026-11-28T10:00:00Z", labels: [], assignees: [] });
  let release!: () => void;
  h.gate.stall = new Promise<void>((r) => (release = r));
  h.gate.match = /^--paginate repos\/acme\/web\/issues\?/;
  loops(h.db, h.api, () => {}, () => undefined, h.ws, async () => 0, 60_000, {}, h.now)();
  await Bun.sleep(5);
  const closed = h.deliver("issues", { action: "closed", issue: { number: 12 }, repository });
  await Bun.sleep(5);
  release();
  expect([await closed, h.state(t), h.refs(t)]).toEqual([{ result: "applied", changed: 0 }, "in_review", [url(7)]]);
});

// A held session's open PR listed since the cursors' place, with its ticket closed (and listed so, unless it closes during the listing).
function heldAndClosed(listClosed = true) {
  const h = world();
  const t = h.task("Login loops", 12);
  const at = new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z");
  for (const a of ["web", "github.prs"]) h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, 0)", [a, JSON.stringify({ "acme/web": at })]);
  const closed = { number: 12, title: "Login loops", body: "", html_url: "https://github.com/acme/web/issues/12", state: "closed", updated_at: at, labels: [], assignees: [] };
  h.issues.set(12, closed);
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, at), ...(listClosed ? [closed] : []));
  return { h, t };
}

test("a failed issues listing fails both GitHub halves for that repo, so the next poll applies the ticket's close before the PR, as one listing did", async () => {
  const { h, t } = heldAndClosed();
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.listFails.add(1);
  h.step(20_000);
  expect(await h.tick()).toBe(0);
  expect(h.state(t)).toBe("claimed");
  h.step(20_000);
  await h.tick();
  expect([h.state(t), h.refs(t)]).toEqual(["canceled", []]);
});

test("a close delivered while a poll lists is applied after the whole poll: after neither half when its listing fails, after both when it lists", async () => {
  for (const [fails, outcome] of [[1, [{ result: "applied", changed: 1 }, "canceled"]], [2, [{ result: "applied", changed: 0 }, "in_review"]]] as const) {
    const { h, t } = heldAndClosed(false);
    const c = h.sessionClaim(t);
    await h.here(t, "fix-login", c.attemptId);
    h.listFails.add(fails);
    let release!: () => void;
    h.gate.stall = new Promise<void>((r) => (release = r));
    h.gate.match = /^--paginate repos\/acme\/web\/issues\?/;
    h.step(20_000);
    loops(h.db, h.api, () => {}, () => undefined, h.ws, async () => 0, 60_000, {}, h.now)();
    await Bun.sleep(5);
    const closed = h.deliver("issues", { action: "closed", issue: { number: 12 }, repository });
    await Bun.sleep(5);
    release();
    expect([fails, await closed, h.state(t)]).toEqual([fails, ...outcome]);
  }
});

test("one listing from the earlier GitHub cursor feeds both halves, and each applies only rows since its own place", async () => {
  const h = world();
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0), ('github.prs', ?, 0)", [JSON.stringify({ "acme/web": iso(h.now() - 3_600_000) }), JSON.stringify({ "acme/web": iso(h.now()) })]);
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, iso(h.now() - 1_800_000)));
  await h.tick();
  expect([h.reads(), h.fake.cmds.filter((c) => c.includes("/issues?")).length]).toEqual([0, 1]);
});

const at = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
const closedTicket = (updated: string) => ({ number: 12, title: "Login loops", body: "", html_url: "https://github.com/acme/web/issues/12", state: "closed", updated_at: updated, labels: [], assignees: [] });

test("after an upgrade, the dated and open scans two GitHub sources needed each fail alone, so the other's PRs still apply and each keeps its place; a queued close lands after them (main's matches for the open scan; for the dated scan main canceled, a documented deviation)", async () => {
  for (const [fails, cursor] of [[1, { "acme/web": at(10) }], [2, { "acme/web": at(12), open: ["acme/web"] }]] as const) {
    const h = world({ twice: true });
    const t = h.task("Login loops", 12);
    h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0)", [JSON.stringify({ "acme/web": at(10) })]);
    h.prs.set(7, pr(7, "fix-login"));
    h.listed.push(row(7, at(12)));
    h.issues.set(12, closedTicket(at(13)));
    h.step(15 * 60_000);
    const c = h.sessionClaim(t);
    await h.here(t, "fix-login", c.attemptId);
    h.listFails.add(fails);
    let release!: () => void;
    h.gate.stall = new Promise<void>((r) => (release = r));
    h.gate.match = /^--paginate repos\/acme\/web\/issues\?state=all/;
    loops(h.db, h.api, () => {}, () => undefined, h.ws, async () => 0, 60_000, {}, h.now)();
    await Bun.sleep(5);
    const closed = h.deliver("issues", { action: "closed", issue: { number: 12 }, repository });
    await Bun.sleep(5);
    release();
    expect([fails, await closed, h.state(t), h.refs(t), JSON.parse(h.db.query<{ cursor: string }, []>("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get()!.cursor)]).toEqual([fails, { result: "applied", changed: 0 }, "in_review", [url(7)], cursor]);
  }
});

test("a PR is applied after the issues of the first GitHub source that listed it, as each source applied its issues then its PRs: a later source's close lands first only when the earlier source missed the PR", async () => {
  const cases: { web: number; web2: number; pr: number; close: number; fail: string; state: string }[] = [
    { web: 18, web2: 10, pr: 12, close: 12, fail: "", state: "canceled" },
    { web: 14, web2: 10, pr: 15, close: 12, fail: "", state: "in_review" },
    { web: 10, web2: 10, pr: 12, close: 12, fail: "issues/comments", state: "canceled" },
  ];
  for (const k of cases) {
    const h = world({ twice: true });
    const t = h.task("Login loops", 12);
    h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0), ('web2', ?, 0)", [JSON.stringify({ "acme/web": at(k.web) }), JSON.stringify({ "acme/web": at(k.web2) })]);
    h.prs.set(7, pr(7, "fix-login"));
    h.listed.push(row(7, at(k.pr)), closedTicket(at(k.close)));
    h.step(20 * 60_000);
    const c = h.sessionClaim(t);
    await h.here(t, "fix-login", c.attemptId);
    inheritCursors(h.db, h.ws, () => {});
    if (k.fail) h.failOnce.push(k.fail);
    await h.tick();
    expect<object>({ ...k, state: h.state(t) }).toEqual(k);
  }
});

test("a PR whose read answers 404 once holds the feed's place, so the next poll reads it, as another GitHub source would have", async () => {
  const h = world({ twice: true });
  const t = h.task("Login loops", 12);
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0), ('web2', ?, 0)", [JSON.stringify({ "acme/web": at(10) }), JSON.stringify({ "acme/web": at(10) })]);
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, at(12)), { number: 13, title: "Other", body: "", html_url: "https://github.com/acme/web/issues/13", state: "open", updated_at: at(18), labels: [], assignees: [] });
  h.step(20 * 60_000);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  inheritCursors(h.db, h.ws, () => {});
  h.prs.delete(7);
  await h.tick();
  expect(h.state(t)).toBe("claimed");
  h.prs.set(7, pr(7, "fix-login"));
  h.step(20_000);
  await h.tick();
  expect([h.state(t), h.refs(t)]).toEqual(["in_review", [url(7)]]);
});

test("a GitHub source added after the upgrade lists its repos' open PRs, and the feed reads those older than its own place", async () => {
  const h = world({ twice: true });
  const t = h.task("Login loops", 12);
  for (const a of ["web", "github.prs"]) h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, 0)", [a, JSON.stringify({ "acme/web": at(20) })]);
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('github.prs:merged', '', 0)");
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, at(12)));
  h.step(25 * 60_000);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  inheritCursors(h.db, h.ws, () => {});
  await h.tick();
  expect([h.state(t), h.refs(t)]).toEqual(["in_review", [url(7)]]);
});

test("a delivery whose second GitHub source's read fails keeps the first source's close and receipt, as each source committed its own, and still fails", async () => {
  const h = world({ twice: true });
  const t = h.task("Login loops", 12);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.issues.set(12, closedTicket(at(1)));
  h.failNth.set("issues/12 --jq", 2);
  expect(await h.deliver("issues", { action: "closed", issue: { number: 12 }, repository }, "d-close")).toMatchObject({ error: expect.anything() });
  const receipts = () => h.db.query<{ once: string }, []>("SELECT once FROM events WHERE kind = 'hook.delivered' ORDER BY id").all().map((r) => r.once);
  expect([h.state(t), receipts()]).toEqual(["canceled", ["web:d-close"]]);
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  expect(h.state(t)).toBe("canceled");
  expect(await h.deliver("issues", { action: "closed", issue: { number: 12 }, repository }, "d-close")).toEqual({ result: "applied", changed: 0 });
  expect(receipts().filter((r) => r.endsWith(":d-close"))).toEqual(["web:d-close", "web2:d-close"]);
});

test("a PR delivery whose read fails records no receipt for its sources either, so its redelivery reads the PR", async () => {
  const h = world();
  const t = h.task("Login loops", 12);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  h.broken.add(7);
  expect(await h.send("opened", 7, { delivery: "d-pr" })).toMatchObject({ error: expect.anything() });
  h.broken.delete(7);
  expect([await h.send("opened", 7, { delivery: "d-pr" }), h.state(t)]).toEqual([{ result: "applied", changed: 1 }, "in_review"]);
});

test("a PR a later GitHub source's open scan lists, older than the feed's place, is read again after a failed read, across a restart, until it links", async () => {
  for (const fail of ["502", "404"]) {
    const h = world({ twice: true });
    const t = h.task("Login loops", 12);
    for (const a of ["web", "github.prs"]) h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, 0)", [a, JSON.stringify({ "acme/web": at(20) })]);
    h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('github.prs:merged', '', 0)");
    h.listed.push(row(7, at(12)), { number: 13, title: "Other", body: "", html_url: "https://github.com/acme/web/issues/13", state: "open", updated_at: at(20), labels: [], assignees: [] });
    h.step(25 * 60_000);
    const c = h.sessionClaim(t);
    await h.here(t, "fix-login", c.attemptId);
    if (fail === "502") h.failOnce.push("pulls/7");
    else h.prs.delete(7);
    await h.tick();
    expect([fail, h.state(t)]).toEqual([fail, "claimed"]);
    h.prs.set(7, pr(7, "fix-login"));
    h.w.tracker = githubForge.prFeed(h.fake.io, ["acme/web"], {});
    h.step(20_000);
    await h.tick();
    expect([fail, h.state(t), h.refs(t)]).toEqual([fail, "in_review", [url(7)]]);
  }
});

test("a wide dated scan that keeps failing leaves the PRs a narrower GitHub source's own scan listed to the feed, which keeps its place and reads each once", async () => {
  const h = world({ twice: true });
  const t = h.task("Login loops", 12);
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0), ('web2', ?, 0), ('github.prs', ?, 0), ('github.prs:merged', '', 0)", [JSON.stringify({ "acme/web": at(18) }), JSON.stringify({ "acme/web": at(10) }), JSON.stringify({ "acme/web": at(10) })]);
  h.prs.set(7, pr(7, "fix-login"));
  h.listed.push(row(7, at(19)));
  h.failEvery.push(`since=${at(9)}`);
  h.step(20 * 60_000);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  for (let i = 0; i < 3; i++) {
    await h.tick();
    h.step(20_000);
  }
  const feed = JSON.parse(h.db.query<{ cursor: string }, []>("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get()!.cursor);
  expect([h.state(t), h.refs(t), h.reads(), feed]).toEqual(["in_review", [url(7)], 1, { "acme/web": at(10) }]);
});

test("a PR whose read answers 404 is read twice at one stamp, then not again until it changes", async () => {
  const h = world();
  h.listed.push(row(7, at(1)));
  for (let i = 0; i < 6; i++) {
    await h.tick();
    h.step(20_000);
  }
  expect(h.reads()).toBe(2);
  h.prs.set(7, pr(7, "fix"));
  h.listed.push(row(7, at(2)));
  await h.tick();
  expect([h.reads(), h.db.query("SELECT url FROM prs").all()]).toEqual([3, [{ url: url(7) }]]);
});

test("a PR kept for retry that changed meanwhile is read once at its new stamp, not again for the kept one", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix"));
  h.listed.push(row(7, at(1)));
  h.failOnce.push("pulls/7");
  await h.tick();
  h.listed.splice(0, 1, row(7, at(2)));
  for (let i = 0; i < 2; i++) {
    h.step(20_000);
    await h.tick();
  }
  expect([h.reads(), h.db.query("SELECT url FROM prs").all()]).toEqual([2, [{ url: url(7) }]]);
});

test("an upgraded hub's PR feed starts once from its GitHub source's cursor, where PR reads kept their place, so no PR is skipped and one read again changes nothing", async () => {
  const h = world();
  const stamp = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const t = h.task("Seen before", 13);
  h.prs.set(7, pr(7, "13-seen"));
  await h.send("opened", 7);
  const linked = () => h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.ref_linked'").get();
  expect([h.refs(t), linked()]).toEqual([[url(7)], { n: 1 }]);
  const old = JSON.stringify({ "acme/web": stamp(5) });
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0)", [old]);
  h.prs.set(8, pr(8, "fix"));
  // PR 7 was read before the upgrade, inside the overlap, so the feed reads it again as after any restart; PR 8 changed since; issue 12 moves the source's own cursor past both.
  h.listed.push(row(7, stamp(4.5)), row(8, stamp(6)), { number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp(10), labels: [], assignees: [] });
  const logs: string[] = [];
  h.step(11 * 60_000);
  // `hub serve`'s first round polls the source, then the feed.
  const stop = loops(h.db, h.api, (m) => void logs.push(m), () => undefined, h.ws, async () => 0, 60_000, {}, h.now);
  stop();
  const feed = () => h.db.query<{ cursor: string }, []>("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get()?.cursor;
  for (const until = Date.now() + 5000; feed() !== JSON.stringify({ "acme/web": stamp(10) }) && Date.now() < until; ) await Bun.sleep(5);
  for (const x of h.ws) await serial(x, async () => {});
  const pulled = () => h.fake.cmds.filter((c) => /^gh api repos\/acme\/web\/pulls\/\d+ /.test(c)).map((c) => c.split(" ")[2]);
  expect(pulled()).toEqual(["repos/acme/web/pulls/7", "repos/acme/web/pulls/7", "repos/acme/web/pulls/8"]);
  expect(h.db.query("SELECT url FROM prs ORDER BY url").all()).toEqual([{ url: url(7) }, { url: url(8) }]);
  expect([h.refs(t), linked()]).toEqual([[url(7)], { n: 1 }]);
  expect(logs).toEqual([`github.prs: cursor taken from web: ${old}`]);
  inheritCursors(h.db, h.ws, (m) => void logs.push(m));
  h.step(20_000);
  await h.tick();
  expect([pulled().length, logs.length]).toEqual([3, 1]);
  expect(h.db.query("SELECT adapter_id, cursor FROM tracker_cursors ORDER BY adapter_id").all()).toEqual([{ adapter_id: "github.prs", cursor: JSON.stringify({ "acme/web": stamp(10) }) }, { adapter_id: "github.prs:merged", cursor: "" }, { adapter_id: "web", cursor: JSON.stringify({ "acme/web": stamp(10) }) }]);
});

test("the upgrade takes each repo's earliest place across the GitHub sources, so a closure one source had yet to see is seen on the first poll", async () => {
  const stamp = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const ten = JSON.stringify({ "acme/web": stamp(10) });
  for (const [web, merged] of [["{}", JSON.stringify({ "acme/web": stamp(10), open: ["acme/web"] })], [JSON.stringify({ "acme/web": stamp(14) }), ten]]) {
    const h = world({ twice: true });
    h.prs.set(7, pr(7, "fix"));
    await h.send("opened", 7);
    h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0), ('web2', ?, 0)", [web!, ten]);
    h.prs.set(7, pr(7, "fix", { state: "closed" }));
    h.listed.push(row(7, stamp(12), "closed"));
    h.step(30 * 60_000);
    const logs: string[] = [];
    inheritCursors(h.db, h.ws, (m) => void logs.push(m));
    expect(logs).toEqual([`github.prs: cursor taken from web, web2: ${merged}`]);
    await h.tick();
    expect(h.db.query("SELECT state FROM prs").all()).toEqual([{ state: "closed" }]);
  }
});

test("the upgrade also lists the open PRs a GitHub source with no place in a repo, or no cursor at all, would have, on the first poll and until they are read", async () => {
  const stamp = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  for (const [failing, web2] of [[false, true], [true, true], [false, false]]) {
    const h = world({ twice: true });
    // PR 7's read failed for good (a 404) at 10:02, so `web` moved on with issue 12 to 10:10; `web2` never kept a place, or never polled.
    h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web', ?, 0)", [JSON.stringify({ "acme/web": stamp(10) })]);
    if (web2) h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('web2', '{}', 0)");
    h.prs.set(7, pr(7, "fix"));
    h.listed.push(row(7, stamp(2)), { number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp(10), labels: [], assignees: [] });
    if (failing) h.broken.add(7);
    h.step(30 * 60_000);
    inheritCursors(h.db, h.ws, () => {});
    const seen = () => {
      const c = JSON.parse(h.db.query<{ cursor: string }, []>("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get()!.cursor);
      return [h.db.query("SELECT url FROM prs").all(), c.open, c.retry];
    };
    await h.tick();
    if (failing) {
      expect(seen()).toEqual([[], undefined, { "acme/web#7": stamp(2) }]);
      h.broken.delete(7);
      h.step(20_000);
      await h.tick();
    }
    expect(seen()).toEqual([[{ url: url(7) }], undefined, undefined]);
  }
});

test("a PR feed row from before the hub had a GitHub source is merged on upgrade like a source's, so a PR the source held for is still read", async () => {
  const h = world();
  const stamp = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  // The PR-only feed moved on to 10:18 past PR 7 (its read was a 404 then); the GitHub source added later held at PR 7's 10:11 when its read failed.
  h.db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('github.prs', ?, 0), ('web', ?, 0)", [JSON.stringify({ "acme/web": stamp(18) }), JSON.stringify({ "acme/web": stamp(11) })]);
  h.prs.set(7, pr(7, "fix"));
  h.listed.push(row(7, stamp(11)));
  h.step(30 * 60_000);
  const logs: string[] = [];
  inheritCursors(h.db, h.ws, (m) => void logs.push(m));
  expect(logs).toEqual([`github.prs: cursor taken from web, github.prs: ${JSON.stringify({ "acme/web": stamp(11) })}`]);
  await h.tick();
  expect(h.db.query("SELECT url FROM prs").all()).toEqual([{ url: url(7) }]);
});

test("a hub that never had a PR cursor starts its PR feed fresh, and one whose feed has its own keeps it", async () => {
  const h = world();
  const logs: string[] = [];
  inheritCursors(h.db, h.ws, (m) => void logs.push(m));
  h.prs.set(7, pr(7, "fix"));
  h.listed.push(row(7, new Date(T0).toISOString().replace(/\.\d+Z$/, "Z")));
  await h.tick();
  expect([logs, h.reads(), h.fake.cmds.filter((c) => c.includes("issues?state=open")).length]).toEqual([[], 1, 1]);
  h.db.run("UPDATE tracker_cursors SET cursor = '{}' WHERE adapter_id = 'web'");
  const own = h.db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get();
  inheritCursors(h.db, h.ws, (m) => void logs.push(m));
  expect([logs, h.db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'github.prs'").get()]).toEqual([[], own]);
});

// After in_review the node's renew is refused, so it unbinds the session: presence keeps the branch but no task.
async function reviewed(h: ReturnType<typeof world>) {
  await h.tick();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  h.step(60_000);
  await h.here(null, "fix-login");
  h.step(STALE_MS);
  return { t, c };
}

const orders = <T,>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r])));

// Feeds PRs `ps` (and issue 12 when `issue`) in every order, by webhook or in one poll batch, after `setup`, and returns each run's outcome.
async function everyOrder(setup: (h: ReturnType<typeof world>) => Promise<number>, ps: Record<number, Pr>, outcome: (h: ReturnType<typeof world>, t: number) => unknown, issue = false) {
  const seen = new Set<string>();
  const items = [...Object.keys(ps).map(Number), ...(issue ? [0] : [])];
  for (const order of orders(items))
    for (const by of ["webhook", "poll"]) {
      const h = world();
      const t = await setup(h);
      const stamp = new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z");
      const ticket = { number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp, labels: ["agent"], assignees: [] };
      for (const [n, p] of Object.entries(ps)) h.prs.set(Number(n), p);
      for (const n of order)
        if (n === 0) h.listed.push(ticket);
        else if (by === "webhook") await h.send(ps[n]!.state === "closed" ? "closed" : "edited", n);
        else h.listed.push(row(n, stamp, ps[n]!.state, ps[n]!.merged));
      if (by === "poll" || issue) await h.tick();
      seen.add(JSON.stringify(await outcome(h, t || findTask(h.db, "github:acme/web#12")!.id)));
    }
  return [...seen].map((x) => JSON.parse(x));
}

test("a reviewed PR that can no longer merge blocks its task and is never swapped, in any order, by webhook or in one poll", async () => {
  const kept = (h: ReturnType<typeof world>, t: number) => [h.state(t), h.reviews().at(-1).pr, h.refs(t), h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'alert.pr_unmergeable'").get()];
  const branch = (seven: Partial<Pr>) => ({ 7: pr(7, "fix-login", seven), 8: pr(8, "fix-login"), 10: pr(10, "fix-login", { target: "staging" }) });
  const reviewedT = async (h: ReturnType<typeof world>) => (await reviewed(h)).t;
  const blocked = [["blocked", url(7), [url(7)], { n: 1 }]];
  expect(await everyOrder(reviewedT, branch({ state: "closed" }), kept)).toEqual(blocked);
  expect(await everyOrder(reviewedT, branch({ target: "staging" }), kept)).toEqual(blocked);
  expect(await everyOrder(reviewedT, branch({ draft: true }), kept)).toEqual(blocked);
  expect(await everyOrder(reviewedT, branch({ state: "closed", merged: true }), kept)).toEqual([["in_review", url(7), [url(7)], { n: 0 }]]);
  // The gate entered verifying (before a merge it then did not make) when the PR was retargeted.
  const verifying = async (h: ReturnType<typeof world>) => {
    const t = await reviewedT(h);
    h.db.run("UPDATE tasks SET state = 'verifying' WHERE id = ?", [t]);
    return t;
  };
  expect(await everyOrder(verifying, branch({ target: "staging" }), kept)).toEqual(blocked);
  // The holder reported an off-base PR itself; its fresh session names the branch, so the PR into the base is only a ref.
  const selfReported = async (h: ReturnType<typeof world>) => {
    const t = h.task("Login loops");
    const c = h.sessionClaim(t);
    report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
    await h.here(t, "fix-login", c.attemptId);
    return t;
  };
  expect(await everyOrder(selfReported, { 7: pr(7, "fix-login", { target: "staging" }), 8: pr(8, "fix-login") }, kept)).toEqual([["blocked", url(7), [url(7), url(8)], { n: 1 }]]);
});

test("a blocked review goes back to review once its PR can merge again or merged, whichever observation lands last", async () => {
  const seen = (o: Partial<SeenPr>): SeenPr => ({ repo: "acme/web", url: url(7), state: "open", branch: "fix-login", draft: false, onBase: true, ...o });
  const runs: [SeenPr[], number][] = [
    [[seen({ draft: true }), seen({ state: "merged" })], 1],
    [[seen({ state: "merged" }), seen({ draft: true })], 0],
    [[seen({ draft: true }), seen({}), seen({ state: "closed" }), seen({})], 1],
  ];
  for (const [later, alerts] of runs) {
    const h = world();
    const { t } = await reviewed(h);
    for (const p of later) linkPr(h.db, h.now(), 1, p, () => {});
    expect([h.state(t), h.reviews().map((r) => r.pr)]).toEqual(["in_review", [url(7)]]);
    expect(h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'alert.pr_unmergeable'").get()).toEqual({ n: alerts });
  }
});

test("a new PR for a blocked review links by the first-link path once the task is reopened and claimed again", async () => {
  const h = world();
  const { t } = await reviewed(h);
  h.prs.set(7, pr(7, "fix-login", { state: "closed" }));
  await h.send("closed", 7);
  h.prs.set(8, pr(8, "fix-login"));
  await h.send("opened", 8);
  expect([h.state(t), h.reviews().map((r) => r.pr)]).toEqual(["blocked", [url(7)]]);
  const notice = h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'alert.pr_unmergeable'").get()!;
  expect(JSON.parse(notice.data)).toMatchObject({ task: `T-${t}`, pr: url(7), why: "closed unmerged" });
  reopen(h.db, h.now(), 1, t);
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.reviews().at(-1)]).toEqual(["in_review", { attempt_id: c.attemptId, fence: c.fence, pr: url(8), branch: "fix-login" }]);
});

test("a PR merged into the merge base always ends a blocked review in review, even when its return to the base was never seen", async () => {
  for (const by of ["webhook", "poll"]) {
    const h = world();
    const { t } = await reviewed(h);
    h.prs.set(7, pr(7, "fix-login", { target: "staging" }));
    await h.send("edited", 7);
    expect(h.state(t)).toBe("blocked");
    h.prs.set(7, pr(7, "fix-login", { state: "closed", merged: true }));
    if (by === "webhook") await h.send("closed", 7);
    else h.listed.push(row(7, new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z"), "closed", true)), await h.tick();
    expect(h.state(t)).toBe("in_review");
  }
});

test("a PR its holder reported itself blocks the review when it is first seen closed", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
  h.prs.set(7, pr(7, "fix-login", { state: "closed" }));
  await h.send("closed", 7);
  expect(h.state(t)).toBe("blocked");
});

test("a ticket closed by its PR's merge never cancels a review blocked on that PR, whichever the hub sees first", async () => {
  for (const ticketFirst of [true, false]) {
    const h = world();
    await h.tick();
    const t = h.task("Fix 12", 12);
    const c = h.sessionClaim(t);
    await h.here(t, "12-fix", c.attemptId);
    h.prs.set(7, pr(7, "12-fix"));
    await h.send("opened", 7);
    h.prs.set(7, pr(7, "12-fix", { draft: true }));
    await h.send("converted_to_draft", 7);
    expect(h.state(t)).toBe("blocked");
    h.prs.set(7, pr(7, "12-fix", { state: "closed", merged: true }));
    const stamp = new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z");
    h.listed.push({ number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "closed", updated_at: stamp, labels: ["agent"], assignees: [] });
    if (ticketFirst) h.listed.push(row(7, stamp, "closed", true));
    else await h.send("closed", 7);
    await h.tick();
    expect(h.state(t)).toBe("in_review");
  }
});

test("a park queued by the holder survives a review blocked on its PR and holds the gate once it is back", async () => {
  const h = world();
  const t = h.task("Fix 12", 12);
  const c = h.sessionClaim(t);
  trackerWrite(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, op: "park" });
  await h.here(t, "12-fix", c.attemptId);
  h.prs.set(7, pr(7, "12-fix"));
  await h.send("opened", 7);
  h.prs.set(7, pr(7, "12-fix", { draft: true }));
  await h.send("converted_to_draft", 7);
  await drain(h.db, h.now, () => undefined, () => {});
  expect(h.db.query("SELECT done_at, outcome FROM outbox WHERE op = 'park'").get()).toEqual({ done_at: null, outcome: null });
  h.prs.set(7, pr(7, "12-fix"));
  await h.send("ready_for_review", 7);
  expect([h.state(t), parkQueued(h.db, t)]).toEqual(["in_review", true]);
});

test("a cached PR closed since is read fresh before a first link, so the same final PRs link the same PR in any order", async () => {
  for (const presenceFirst of [true, false]) {
    const h = world();
    const t = h.task("Login loops");
    h.prs.set(7, pr(7, "fix-login"));
    await h.send("opened", 7);
    const c = h.sessionClaim(t);
    h.prs.set(7, pr(7, "fix-login", { state: "closed" }));
    h.prs.set(8, pr(8, "fix-login"));
    const deliver = async () => (await h.send("closed", 7), await h.send("opened", 8));
    if (!presenceFirst) await deliver();
    await h.here(t, "fix-login", c.attemptId);
    if (presenceFirst) await deliver();
    expect([h.state(t), h.reviews().map((r) => r.pr), h.refs(t)]).toEqual(["in_review", [url(8)], [url(8)]]);
  }
});

test("a PR its holder reported itself on an agent/ branch blocks while closed and goes back to review when reopened", async () => {
  const h = world();
  const t = h.task("Fix 12", 12);
  const c = h.sessionClaim(t);
  report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
  h.prs.set(7, pr(7, "agent/gh-12", { state: "closed" }));
  await h.send("closed", 7);
  expect(h.state(t)).toBe("blocked");
  h.prs.set(7, pr(7, "agent/gh-12"));
  await h.send("reopened", 7);
  expect([h.state(t), h.refs(t)]).toEqual(["in_review", [url(7)]]);
});

test("a merge first seen by a repo-scoped read still unblocks a pinned review in another repo row, in either order", async () => {
  for (const scopedFirst of [true, false]) {
    const h = world();
    const scoped = findTask(h.db, `T-${propose(h.db, T0, 1, { repo: "Acme/Web", title: "other" }).task.id}`)!.repo_id;
    const t = h.task("Login loops");
    const c = h.sessionClaim(t);
    report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
    h.prs.set(7, pr(7, "fix-login", { draft: true }));
    await h.send("converted_to_draft", 7);
    expect(h.state(t)).toBe("blocked");
    const merged = { repo: "acme/web", url: url(7), state: "merged", branch: "fix-login", draft: false, onBase: true } as const;
    h.prs.set(7, pr(7, "fix-login", { state: "closed", merged: true }));
    if (scopedFirst) linkPr(h.db, T0, 1, merged, () => {}, scoped);
    await h.send("closed", 7);
    if (!scopedFirst) linkPr(h.db, T0, 1, merged, () => {}, scoped);
    expect(h.state(t)).toBe("in_review");
  }
});

test("a stale cached PR gets no ref when the new PR on its branch is seen before its close", async () => {
  const h = world();
  const t = h.task("Login loops");
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  const c = h.sessionClaim(t);
  h.broken.add(7);
  await h.here(t, "fix-login", c.attemptId);
  h.broken.delete(7);
  h.prs.set(7, pr(7, "fix-login", { state: "closed" }));
  h.prs.set(8, pr(8, "fix-login"));
  await h.send("opened", 8);
  await h.send("closed", 7);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.reviews().map((r) => r.pr), h.refs(t)]).toEqual(["in_review", [url(8)], [url(8)]]);
});

test("an empty repo's first poll starts its window, so a missed close of a webhook-linked PR blocks the review", async () => {
  const h = world();
  await h.tick();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  expect(h.state(t)).toBe("in_review");
  h.step(60_000);
  h.prs.set(7, pr(7, "fix-login", { state: "closed" }));
  h.listed.push(row(7, new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z"), "closed"));
  await h.tick();
  expect(h.state(t)).toBe("blocked");
});

test("a cached PR no longer on the merge base is read again when another eligible PR shares its branch, so the first link is made", async () => {
  const h = world({ bases: { "acme/web": "release" } });
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "fix-login", draft: false, onBase: true }, () => {});
  h.prs.set(7, pr(7, "fix-login"));
  h.prs.set(8, pr(8, "fix-login", { target: "release" }));
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.send("opened", 8);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.reviews().map((r) => r.pr)]).toEqual(["in_review", [url(8)]]);
});

test("a self-reported PR URL is stored in GitHub's one spelling, so an observation of it blocks the review", async () => {
  const h = world();
  const t = h.task("Fix 12", 12);
  const c = h.sessionClaim(t);
  const reported = "https://github.com/Acme/Web/pull/7";
  report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: reported });
  h.prs.set(7, pr(7, "agent/gh-12", { draft: true }));
  await h.send("converted_to_draft", 7);
  expect([h.state(t), JSON.parse(h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.blocked'").get()!.data).pr]).toEqual(["blocked", url(7)]);
});

test("a PR self-reported in another spelling is owned by its task, so a second task on its branch never takes it", async () => {
  for (const spelling of ["https://github.com/Acme/Web/pull/7", "https://github.com/acme/web/pull/7/", "https://www.github.com/Acme/Web/pull/7/files?w=1#top"]) {
    const h = world();
    const a = h.task("Login loops");
    const ca = h.sessionClaim(a);
    report(h.db, T0, h.laptop, { taskId: a, attemptId: ca.attemptId, fence: ca.fence, outcome: "in_review", pr: spelling });
    const b = h.task("Login loops again");
    const cb = h.sessionClaim(b);
    await h.here(b, "fix-login", cb.attemptId);
    h.prs.set(7, pr(7, "fix-login"));
    await h.send("opened", 7);
    expect([h.state(a), h.state(b), h.refs(a), h.refs(b)]).toEqual(["in_review", "claimed", [url(7)], []]);
  }
});

test("a cached PR off the merge base that closed before presence gets no ref from it", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix-login", { target: "staging" }));
  await h.send("opened", 7);
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  h.prs.set(7, pr(7, "fix-login", { state: "closed", target: "staging" }));
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.refs(t)]).toEqual(["claimed", []]);
});

test("presence reads an owned PR off the merge base again only once its last read is an hour old", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login", { target: "staging" }));
  await h.send("opened", 7);
  expect(h.refs(t)).toEqual([url(7)]);
  const before = h.reads();
  await h.here(t, "fix-login", c.attemptId);
  expect(h.reads()).toBe(before);
  h.step(3_600_001);
  await h.here(t, "fix-login", c.attemptId);
  expect(h.reads()).toBe(before + 1);
});

test("a cached PR marked off the merge base is read again for a holding session, so a base change cannot hide it", async () => {
  const h = world({ bases: { "acme/web": "release" } });
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "fix-login", draft: false, onBase: false }, () => {});
  h.prs.set(7, pr(7, "fix-login", { target: "release" }));
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.reviews().map((r) => r.pr)]).toEqual(["in_review", [url(7)]]);
});

test("a fresh read after presence changes tasks only in the reporting task's exact repo", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "fix-login", draft: false, onBase: true }, () => {});
  const other = propose(h.db, T0, 1, { repo: "Acme/Web", title: "other" }).task.id;
  const o = h.sessionClaim(other);
  report(h.db, T0, h.laptop, { taskId: other, attemptId: o.attemptId, fence: o.fence, outcome: "in_review", pr: url(7) });
  const t = h.task("web");
  const c = h.sessionClaim(t);
  h.prs.set(7, pr(7, "fix-login", { draft: true }));
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(other), h.state(t), h.reads()]).toEqual(["in_review", "claimed", 1]);
});

test("a ticket-named PR is linked to its ticket's task by an observation of the PR made once the task exists, whichever the hub saw first", async () => {
  const refs = (h: ReturnType<typeof world>, t: number) => [h.state(t), h.refs(t)];
  expect(await everyOrder(async () => 0, { 7: pr(7, "12-fix") }, refs, true)).toEqual([["open", [url(7)]]]);
});

test("a ticket made ready in the poll that sees its cached PR close gets no ref to that PR", async () => {
  const h = world();
  await h.tick();
  h.prs.set(7, pr(7, "12-fix"));
  await h.send("opened", 7);
  h.step(60_000);
  const stamp = new Date(h.now()).toISOString().replace(/\.\d+Z$/, "Z");
  h.prs.set(7, pr(7, "12-fix", { state: "closed" }));
  h.listed.push({ number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp, labels: ["agent"], assignees: [] }, row(7, stamp, "closed"));
  await h.tick();
  expect(h.refs(findTask(h.db, "github:acme/web#12")!.id)).toEqual([]);
});

test("a fresh read refs only the PR it read, so a cached PR closed meanwhile gets no ref", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix-login"));
  h.prs.set(8, pr(8, "fix-login", { target: "staging" }));
  await h.send("opened", 7);
  await h.send("opened", 8);
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  h.prs.set(8, pr(8, "fix-login", { state: "closed", target: "staging" }));
  await h.here(t, "fix-login", c.attemptId);
  expect([h.state(t), h.refs(t)]).toEqual(["in_review", [url(7)]]);
});

test("a presence read that fails is tried again after 1 minute, doubling, and one that succeeds links", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  h.broken.add(7);
  await h.here(t, "fix-login", c.attemptId);
  h.step(60_000);
  await h.here(t, "fix-login", c.attemptId);
  const before = h.reads();
  h.step(60_000);
  await h.here(t, "fix-login", c.attemptId);
  expect(h.reads()).toBe(before);
  h.broken.delete(7);
  h.step(60_000);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.reads(), h.state(t), h.refs(t)]).toEqual([before + 1, "in_review", [url(7)]]);
});

test("a presence read that cannot link its PR is not made again for an hour", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  const other = h.task("other");
  const o = h.sessionClaim(other);
  report(h.db, h.now(), h.laptop, { taskId: other, attemptId: o.attemptId, fence: o.fence, outcome: "in_review", pr: url(7) });
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  const before = h.reads();
  h.step(60_000);
  await h.here(t, "fix-login", c.attemptId);
  expect([h.reads(), h.state(t)]).toEqual([before, "claimed"]);
  h.step(3_600_000);
  await h.here(t, "fix-login", c.attemptId);
  expect(h.reads()).toBe(before + 1);
});

test("with two sources, a PR polled before its ticket gets its ref, and the holder's next presence its first link", async () => {
  const h = world({ twice: true });
  await h.tick();
  h.step(60_000);
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  h.prs.set(7, pr(7, "12-fix"));
  h.listed.push(row(7, at(h.now())));
  await h.tick();
  h.step(60_000);
  h.listed.push({ number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: at(h.now()), labels: ["agent"], assignees: [] });
  await h.tick();
  const t = findTask(h.db, "github:acme/web#12")!.id;
  expect(h.refs(t)).toEqual([url(7)]);
  const c = h.sessionClaim(t);
  h.step(60_000);
  await h.here(t, "12-fix", c.attemptId);
  expect(h.state(t)).toBe("in_review");
});

test("a holder's PR read while a stale sibling still looks eligible is read again at the next presence, once that sibling's read clears it", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(9), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  const t = h.task("ticket", 12);
  h.prs.set(10, pr(10, "12-fix"));
  await h.send("opened", 10);
  expect(h.refs(t)).toEqual([url(10)]);
  h.prs.set(9, pr(9, "12-fix", { state: "closed" }));
  const c = h.sessionClaim(t);
  await h.here(t, "12-fix", c.attemptId);
  expect(h.state(t)).toBe("claimed");
  h.step(60_000);
  await h.here(t, "12-fix", c.attemptId);
  expect([h.state(t), h.reviews().at(-1)?.pr]).toEqual(["in_review", url(10)]);
});

test("a PR on a branch starting `Agent/` seen before its ticket's task is still linked once that task exists", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "Agent/12-fix", draft: false, onBase: true }, () => {});
  const t = h.task("ticket", 12);
  h.prs.set(7, pr(7, "Agent/12-fix"));
  await h.tick();
  expect(h.refs(t)).toEqual([url(7)]);
});

test("a reconciled PR that still cannot link is read again only hourly, by reconciliation", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  h.task("ticket", 12);
  const other = h.task("other");
  const c = h.sessionClaim(other);
  h.prs.set(7, pr(7, "12-fix", { draft: true }));
  await h.here(other, "12-fix", c.attemptId);
  const before = h.reads();
  await h.tick();
  expect(h.reads()).toBe(before + 1);
  h.step(60_000);
  await h.tick();
  expect(h.reads()).toBe(before + 1);
  h.step(3_600_000);
  await h.tick();
  expect(h.reads()).toBe(before + 2);
});

test("a read that finds the PR another task's holds back only the task that read it, not its owner", async () => {
  const h = world();
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  const owner = h.task("owner");
  linkRef(h.db, T0, 1, owner, { system: "pr", externalId: url(7), kind: "pr", url: url(7) });
  const wrong = h.task("wrong");
  const c2 = h.sessionClaim(wrong);
  await h.here(wrong, "fix-login", c2.attemptId);
  expect(h.state(wrong)).toBe("claimed");
  release(h.db, h.now(), h.laptop, { taskId: wrong, attemptId: c2.attemptId, fence: c2.fence, reason: "wrong task" });
  const c1 = h.sessionClaim(owner);
  h.step(60_000);
  await h.here(owner, "fix-login", c1.attemptId);
  expect(h.state(owner)).toBe("in_review");
});

test("a reconciliation read whose apply fails is made again at the next poll round", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  const t = h.task("ticket", 12);
  h.prs.set(7, pr(7, "12-fix"));
  h.db.run("CREATE TRIGGER stuck BEFORE UPDATE ON prs BEGIN SELECT RAISE(ABORT, 'stuck'); END");
  await h.tick();
  expect(h.refs(t)).toEqual([]);
  h.db.run("DROP TRIGGER stuck");
  h.step(60_000);
  await h.tick();
  expect(h.refs(t)).toEqual([url(7)]);
});

test("a read queued twice for one PR is made once when the first fails", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  h.task("ticket", 12);
  h.broken.add(7);
  h.api.reconcile();
  h.api.reconcile();
  await serial(h.w, async () => {});
  expect(h.reads()).toBe(1);
});

test("a PR polled before its ticket is ready gets its ref once the ticket's task exists, with no new PR event", async () => {
  const h = world();
  await h.tick();
  h.step(60_000);
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  h.prs.set(7, pr(7, "12-fix"));
  h.listed.push(row(7, at(h.now())));
  await h.tick();
  h.step(60_000);
  h.listed.push({ number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: at(h.now()), labels: ["agent"], assignees: [] });
  const before = h.reads();
  await h.tick();
  expect([h.reads(), h.refs(findTask(h.db, "github:acme/web#12")!.id)]).toEqual([before + 1, [url(7)]]);
});

test("presence replays only into its task's exact hub repo, not one whose slug differs only in case", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(5), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  const other = propose(h.db, T0, 1, { repo: "Acme/Web", title: "other", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] }).task.id;
  const t = h.task("web");
  const c = claim(h.db, T0, h.worker, t);
  await h.here(t, "12-fix", c.attemptId);
  expect([h.refs(other), h.refs(t)]).toEqual([[], []]);
});

test("a PR seen before its ticket's task is linked by its next observation when that task starts blocked as a possible duplicate", async () => {
  const h = world();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix the login loop", paths: ["src/**"] });
  linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  const res = await h.api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ repo: "acme/web", title: "Fix the login loop", refs: [{ system: "github", external_id: "acme/web#12", kind: "ticket" }], paths: ["src/a.ts"] }) }));
  const body = await res.json();
  expect(body.result).toBe("possible_duplicate");
  expect(h.refs(Number(body.task.id.slice(2)))).toEqual([]);
  h.prs.set(7, pr(7, "12-fix"));
  await h.tick();
  expect(h.refs(Number(body.task.id.slice(2)))).toEqual([url(7)]);
});

test("presence links nothing in a checkout repo other than its task's", async () => {
  const h = world();
  linkPr(h.db, T0, 1, { repo: "acme/api", url: url(5, "acme/api"), state: "open", branch: "12-fix", draft: false, onBase: true }, () => {});
  const api = propose(h.db, T0, 1, { repo: "acme/api", title: "api", refs: [{ system: "github", externalId: "acme/api#12", kind: "ticket" }] }).task.id;
  const t = h.task("web");
  const c = h.sessionClaim(t);
  await h.here(t, "12-fix", c.attemptId, "acme/api");
  expect([h.refs(api), h.state(t)]).toEqual([[], "claimed"]);
});

test("a PR into another base from the reviewed branch leaves the review on the PR into the base", async () => {
  const h = world();
  const { t } = await reviewed(h);
  h.prs.set(8, pr(8, "fix-login", { target: "staging" }));
  await h.send("opened", 8);
  h.prs.set(8, pr(8, "fix-login", { target: "staging", state: "closed" }));
  await h.send("closed", 8);
  await h.send("edited", 7);
  expect([h.state(t), h.reviews().map((r) => r.pr)]).toEqual(["in_review", [url(7)]]);
});

test("a PR into another base never takes a session claim to review; a later one into the base does", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login", { target: "staging" }));
  await h.send("opened", 7);
  expect([h.state(t), h.refs(t)]).toEqual(["claimed", [url(7)]]);
  h.prs.set(8, pr(8, "fix-login"));
  await h.send("opened", 8);
  expect(h.reviews()).toEqual([{ attempt_id: c.attemptId, fence: c.fence, pr: url(8), branch: "fix-login" }]);
});

test("a holder's own PR into another base blocks its task; one into the base on its branch is only a ref", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login", { target: "staging" }));
  await h.send("opened", 7);
  h.prs.set(8, pr(8, "fix-login"));
  await h.send("opened", 8);
  expect([h.state(t), h.reviews().map((r) => [r.pr, r.branch]), h.refs(t)]).toEqual(["blocked", [[url(7), undefined]], [url(7), url(8)]]);
});

test("a repo's configured baseBranch is the base a PR must target, not GitHub's default", async () => {
  const h = world({ bases: { "acme/web": "develop" } });
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  expect(h.state(t)).toBe("claimed");
  h.prs.set(8, pr(8, "fix-login", { target: "develop" }));
  await h.send("opened", 8);
  expect(h.reviews().map((r) => r.pr)).toEqual([url(8)]);
  const f = fakeIo((a) => (a[2] === "--paginate" ? { out: a[3]!.includes("/comments?") ? "" : JSON.stringify(row(7, "2026-12-02T10:00:00Z")) } : a[2] === "repos/acme/web/pulls/7" ? { out: JSON.stringify(pr(7, "fix", { target: "develop" })) } : undefined));
  const w = watches(config({ repos: [{ name: "acme/web", path: join(root, "w"), baseBranch: "develop" }] }), f.io).at(-1)!;
  expect(w.adapter).toBe("github.prs");
  expect((await w.tracker.changes!()).prs).toEqual([{ repo: "acme/web", url: url(7), state: "open", branch: "fix", draft: false, onBase: true }]);
});

test("a session's branch counts only in the session's own repo", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId, "acme/api");
  h.prs.set(7, pr(7, "fix-login"));
  expect(await h.send("opened", 7)).toEqual({ result: "applied", changed: 0 });
  await h.here(t, "fix-login", c.attemptId, "acme/api");
  expect([h.state(t), h.reviews()]).toEqual(["claimed", []]);
});

test("a worker's reported PR is untouched by a delivery for it", async () => {
  const h = world();
  const t = h.task("held", 12);
  const c = claim(h.db, T0, h.worker, t);
  report(h.db, T0, h.worker, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
  h.prs.set(7, pr(7, "agent/gh-12"));
  h.prs.set(8, pr(8, "12-other"));
  const before = h.events();
  await h.send("opened", 7);
  await h.send("opened", 8);
  expect(h.reviews()).toEqual([{ attempt_id: c.attemptId, fence: c.fence, pr: url(7) }]);
  // A developer's PR naming the ticket is linked for awareness only.
  expect([h.state(t), h.refs(t), h.events() - before]).toEqual(["in_review", [url(7), url(8)], 1]);
});

test("a developer's PR in review does not count toward a repo's maxInReview", async () => {
  const h = world();
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  await h.send("opened", 7);
  const next = h.task("next");
  expect(claim(h.db, T0, h.worker, next, false, undefined, { maxInReview: 1 }).attemptId).toBeGreaterThan(0);
});

test("a hub with no GitHub source still reads its repos' PRs, and only PRs", async () => {
  const cfg = config({ sources: [src({ tracker: "linear", team: "ENG" })] });
  expect(watches(cfg, fakeIo().io).map((w) => [w.adapter, w.system])).toEqual([["web", "linear"], ["github.prs", "github"]]);
  const h = world({ prsOnly: true });
  const t = h.task("Login loops");
  const c = h.sessionClaim(t);
  await h.here(t, "fix-login", c.attemptId);
  h.prs.set(7, pr(7, "fix-login"));
  const stamp = new Date(T0).toISOString().replace(/\.\d+Z$/, "Z");
  h.listed.push(row(7, stamp), { number: 12, title: "Fix 12", body: "", html_url: "https://github.com/acme/web/issues/12", state: "open", updated_at: stamp, labels: ["agent"], assignees: [] });
  expect(await h.tick()).toBe(1);
  expect([h.state(t), findTask(h.db, "github:acme/web#12")]).toEqual(["in_review", undefined]);
});

const t1 = (): Ticket => ({ id: "gh-1", ref: "1", externalId: "acme/web#1", title: "", body: "", url: "", repo: "acme/web", labels: [] });
const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = { number: 7, url: url(7), state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "1-fix-login", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [ok], labels: [] };

async function gated(linked: boolean, view: object = facts, during?: (h: ReturnType<typeof world>) => void, open = true) {
  const h = world();
  const t = h.task("Fix thing 1", 1);
  const c = h.sessionClaim(t);
  if (linked) {
    await h.here(t, "1-fix-login", c.attemptId);
    h.prs.set(7, pr(7, "1-fix-login"));
    await h.send("opened", 7);
  } else report(h.db, T0, h.laptop, { taskId: t, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(7) });
  let merged = false;
  const g = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? (a.some((x) => x.includes("headRefOid")) && (during?.(h), (during = undefined)), { out: JSON.stringify(merged ? { ...view, state: "MERGED", mergedAt: new Date(T0).toISOString() } : view) })
    : a[1] === "pr" && a[2] === "merge" ? void (merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const f = fakeTracker({ inReview: [t1()], views: { "gh-1": { labels: [], open } } });
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  h.step(1000);
  await gate(h.db, h.now, cfg, g.io, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket: t1() } : undefined));
  return { state: h.state(t), merges: g.cmds.filter((x) => x.startsWith("gh pr merge")), logs: g.logs, calls: f.calls };
}

test("the gate merges a linked developer branch under autoMerge and closes the ticket", async () => {
  const r = await gated(true);
  expect(r.state).toBe("done");
  expect(r.merges).toEqual([`gh pr merge 7 --repo acme/web --squash --delete-branch --match-head-commit ${"a".repeat(40)}`]);
  expect(r.calls).toContain("done gh-1");
});

test("the gate refuses the same developer branch when the hub did not link it", async () => {
  const r = await gated(false);
  expect([r.state, r.merges, r.calls]).toEqual(["in_review", [], []]);
  expect(r.logs).toContain(`merge gh-1: ${url(7)} is not this attempt's PR`);
  const { headRefName: _, ...headless } = facts;
  expect((await gated(false, headless)).merges).toEqual([]);
});

test("the gate does not merge a PR converted to draft while it judged it", async () => {
  const r = await gated(true, facts, (h) => void linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "1-fix-login", draft: true, onBase: true }, () => {}));
  expect([r.state, r.merges, r.calls]).toEqual(["blocked", [], []]);
});

test("the gate blocks, not cancels, a session review whose ticket closed while its PR cannot merge", async () => {
  expect((await gated(true, { ...facts, isDraft: true }, undefined, false)).state).toBe("blocked");
  expect((await gated(true, { ...facts, baseRefName: "staging" }, undefined, false)).state).toBe("blocked");
  expect((await gated(true, facts, undefined, false)).state).toBe("canceled");
  // An unread PR state leaves the review alone rather than cancel it.
  expect((await gated(true, { ...facts, state: null }, undefined, false)).state).toBe("in_review");
});

test("the gate's block on a closed ticket yields to a newer attempt or a newer PR observation made while it read", async () => {
  const draft = { ...facts, isDraft: true };
  const id = (h: ReturnType<typeof world>) => findTask(h.db, "github:acme/web#1")!.id;
  // Intake's block lands before this task's read began, so only the attempt check can hold the gate back.
  const renewed = (h: ReturnType<typeof world>) => {
    linkPr(h.db, T0, 1, { repo: "acme/web", url: url(7), state: "open", branch: "1-fix-login", draft: true, onBase: true }, () => {});
    reopen(h.db, h.now(), 1, id(h));
    const c = h.sessionClaim(id(h));
    report(h.db, h.now(), h.laptop, { taskId: id(h), attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: url(8) });
  };
  expect((await gated(true, draft, renewed, false)).state).toBe("in_review");
  const merged = (h: ReturnType<typeof world>) => void (h.step(1000), linkPr(h.db, h.now(), 1, { repo: "acme/web", url: url(7), state: "merged", branch: "1-fix-login", onBase: true }, () => {}));
  expect((await gated(true, draft, merged, false)).state).toBe("in_review");
});

test("a node reports each session's branch and claim with its presence; the hub validates and returns the branch", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {});
  const node = { hub: "http://hub", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, `${owner}\n`);
  const t = propose(db, T0, 1, { repo: "acme/web", title: "x" }).task.id;
  const c = claim(db, T0, 1, t, false, undefined, {}, true);
  const d = openNodeDb(join(root, NODE_DB));
  register(d, T0, { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: null });
  register(d, T0, { cli: "codex", id: "t1", address: null, repo: null, mode: null });
  d.run("UPDATE sessions SET head = 'fix-login', task = ?, attempt_id = ? WHERE id = 's1'", [`T-${t}`, c.attemptId]);
  expect(presence(d)).toEqual([{ session_ref: "claude:s1", state: "idle", task: `T-${t}` }, { session_ref: "codex:t1", state: "idle" }]);
  await sendPresence({ fetch: api.fetch as typeof fetch }, node, d);
  expect(db.query("SELECT task_id, attempt_id, branch, repo FROM presence ORDER BY session_ref").all()).toEqual([{ task_id: t, attempt_id: c.attemptId, branch: "fix-login", repo: "acme/web" }, { task_id: null, attempt_id: null, branch: null, repo: null }]);
  const get = await api.fetch(new Request("http://hub/v1/presence", { headers: { authorization: `Bearer ${owner}` } }));
  expect(((await get.json()) as { sessions: object[] }).sessions.map((s: any) => [s.session_ref, s.branch])).toEqual([["claude:s1", "fix-login"], ["codex:t1", null]]);
  for (const s of [{ branch: "" }, { branch: "a b" }, { branch: "x\n" }, { branch: 7 }, { branch: "x".repeat(256) }, { attempt_id: "1" }, { repo: "../x" }]) {
    const res = await api.fetch(new Request("http://hub/v1/presence", { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": `k-${JSON.stringify(s)}` }, body: JSON.stringify({ sessions: [{ session_ref: "claude:s1", state: "idle", ...s }] }) }));
    expect(res.status).toBe(400);
  }
});
