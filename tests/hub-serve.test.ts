import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb, openHubDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, join as redeem, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { enqueue, type Route } from "../src/hub/outbox";
import { DRAIN_MS, loops, serve } from "../src/hub/serve";
import { claim, LEASE, propose } from "../src/hub/tasks";
import { call } from "../src/node/cli";
import { fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

test("loops sweeps and gates at once, a claim lapsed while the hub was down included, then on its timers until stopped", async () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const agent = createIdentity(db, 0, "agent", "claude", owner);
  claim(db, 0, agent, propose(db, 0, owner, { repo: "acme/web", title: "t" }).task.id);
  let gates = 0;
  const now = () => LEASE + 1;
  const stop = loops(db, hub(db, now), () => {}, { route: () => undefined, watches: [], gate: async () => (gates++, 0), gateMs: 5, now });
  expect(db.query<{ state: string; lease_expires_at: number }, []>("SELECT state, lease_expires_at FROM tasks").get()).toEqual({ state: "requeued", lease_expires_at: expect.any(Number) });
  expect(gates).toBe(1);
  for (let i = 0; gates < 3; i++) {
    if (i > 200) throw new Error("no gate timer");
    await Bun.sleep(5);
  }
  stop();
  const after = gates;
  await Bun.sleep(30);
  expect(gates).toBe(after);
});

test("loops logs once at start each source whose comment authors are trusted only through hub link and which has no linked user", () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const logs: string[] = [];
  const ws = [{ adapter: "jira", system: "jira", tracker: {} }, { adapter: "plane", system: "plane", tracker: {} }, { adapter: "gh", system: "github", tracker: {}, forge: true, authors: () => [] }];
  linkExternal(db, 0, owner, owner, "plane", "u-1", "owner");
  const stop = loops(db, hub(db, () => 0), (m) => void logs.push(m), { route: () => undefined, watches: ws as never, gate: async () => 0, gateMs: 60_000, now: () => 0 });
  stop();
  expect(logs).toEqual(["jira: no jira user is linked (tender hub link): its ticket comments are never trusted, so a reply answers no question and reaches no session"]);
});

test("stopping hub serve answers parked long polls as on their timeout, lets a write in flight finish, then refuses new ones", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  const owner = ownerToken(db, Date.now(), "nejc");
  const agent = redeem(db, Date.now(), newAgent(db, Date.now(), "claude")).token;
  const post = (token: string, path: string, body: BodyInit) => fetch(`${s.url.origin}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body });
  const last = db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  const feed = fetch(`${s.url.origin}/v1/feed?wait=25&after=${last}`, { headers: { authorization: `Bearer ${agent}` } });
  const pull = post(agent, "/v1/claim-next?wait=25", "{}");
  await Bun.sleep(50);
  const write = post(owner, "/v1/tasks/propose", new ReadableStream({ start: async (c) => (await Bun.sleep(300), c.enqueue(new TextEncoder().encode(JSON.stringify({ repo: "acme/web", title: "late" }))), c.close()) }));
  await Bun.sleep(50);
  const t0 = Date.now();
  const stopped = s.stop();
  const [f, p, w] = await Promise.all([feed, pull, write]);
  expect([f.status, ((await f.json()) as { events: unknown[] }).events, p.status, w.status]).toEqual([200, [], 204, 200]);
  await stopped;
  expect(Date.now() - t0).toBeLessThan(DRAIN_MS);
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n).toBe(1);
  await expect(fetch(`${s.url.origin}/v1/health`)).rejects.toThrow();
});

test("a loops or hub serve stop resolves only once the gate round it started ends, and stopping hub serve twice stops it once", async () => {
  const db = openHubDb(join(root, "tender.db"));
  let release = () => {};
  let gated = false;
  const gate = () => new Promise<number>((resolve) => (release = () => ((gated = true), resolve(0))));
  const stop = loops(db, hub(db, () => 0), () => {}, { route: () => undefined, watches: [], gate, gateMs: 60_000, now: () => 0 });
  const stopped = stop().then(() => gated);
  await Bun.sleep(20);
  release();
  expect(await stopped).toBe(true);
  gated = false;
  const s = serve(memoryDb(), "127.0.0.1", 0, () => {}, { route: () => undefined, gate });
  expect(s.stop()).toBe(s.stop());
  const served = s.stop().then(() => gated);
  await Bun.sleep(20);
  release();
  expect(await served).toBe(true);
});

test("a stopped loops starts no further watch, blocker read or reconcile, and waits for a login refresh and reconcile it started", async () => {
  const db = openHubDb(join(root, "tender.db"));
  let unstick = () => {};
  const polled: string[] = [];
  const changes = (name: string) => async () => {
    polled.push(name);
    if (name === "a") await new Promise<void>((r) => (unstick = r));
    return { tickets: [], comments: [], cursor: "c" };
  };
  const ws = ["a", "b"].map((name) => ({ adapter: name, system: name, tracker: { changes: changes(name) } }));
  let reconciled = 0;
  const api = { ...hub(db, () => 0), reconcile: async () => void reconciled++ };
  let endLogin = () => {};
  const logins = { tick: () => new Promise<void>((r) => (endLogin = r)) } as never;
  const stop = loops(db, api, () => {}, { route: () => undefined, watches: ws as never, gate: async () => 0, gateMs: 60_000, now: () => 0, logins });
  await Bun.sleep(10);
  let done = false;
  const stopped = stop().then(() => (done = true));
  unstick();
  await Bun.sleep(10);
  expect([polled, reconciled, done]).toEqual([["a"], 0, false]);
  endLogin();
  await stopped;
  expect(done).toBe(true);
});

test("a loops stop waits for the reconcile its poll started", async () => {
  const db = openHubDb(join(root, "tender.db"));
  let endReconcile = () => {};
  let reconciling = false;
  const api = { ...hub(db, () => 0), reconcile: () => ((reconciling = true), new Promise<void>((r) => (endReconcile = r))) };
  const stop = loops(db, api, () => {}, { route: () => undefined, watches: [], gate: async () => 0, gateMs: 60_000, now: () => 0 });
  for (let i = 0; !reconciling && i < 100; i++) await Bun.sleep(5);
  let done = false;
  const stopped = stop().then(() => (done = true));
  await Bun.sleep(10);
  expect(done).toBe(false);
  endReconcile();
  await stopped;
});

test("loops and serve forward attribution to drain when filing findings", async () => {
  const run = async (via: "loops" | "serve", attr: (repo: string) => boolean) => {
    const db = memoryDb();
    const owner = createIdentity(db, 0, "human", "nejc");
    const agent = createIdentity(db, 0, "agent", "claude", owner);
    const { task } = propose(db, 0, agent, { repo: "acme/web", title: "Work", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
    const c = claim(db, 0, agent, task.id);
    tx(db, () => enqueue(db, 0, agent, task.id, { op: "file", title: "Bug", body: "details" }, "finding:1", { taskId: task.id, attemptId: c.attemptId, fence: c.fence }));
    const f = fakeTracker({});
    const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: f.tr, ticket: ticket(12) } : undefined);
    const stop =
      via === "loops"
        ? loops(db, hub(db, () => 0), () => {}, { route, watches: [], gate: async () => 0, gateMs: 60_000, now: () => 0, attribution: attr })
        : serve(db, "127.0.0.1", 0, () => {}, { route, gate: async () => 0, gateMs: 60_000, attribution: attr }).stop;
    try {
      for (let i = 0; db.query("SELECT 1 FROM outbox WHERE op = 'file' AND done_at IS NULL").get(); i++) {
        if (i > 200) throw new Error("finding not filed");
        await Bun.sleep(10);
      }
    } finally {
      await stop();
      db.close();
    }
    return f.calls.find((x) => x.startsWith("file "))!;
  };
  for (const via of ["loops", "serve"] as const) {
    expect(await run(via, (repo) => repo === "acme/web")).toContain("---\nFiled by tender from the agent session on gh-12 (https://x/12): agent-written, not reviewed by a human.\n\n");
    expect(await run(via, () => false)).toContain("---\nFrom gh-12 (https://x/12)\n\n");
  }
});

test("a served hub refuses a proposal for a configured repo in another case", async () => {
  const db = memoryDb();
  const token = ownerToken(db, Date.now(), "nejc");
  const s = serve(db, "127.0.0.1", 0, () => {}, { spelled: () => "Acme/Web" });
  try {
    await expect(call({ fetch }, { hub: s.url.origin, tokenFile: "" }, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x" }, { bearer: token })).rejects.toThrow("hub: bad_request: this hub's config spells repo acme/web as Acme/Web");
  } finally {
    await s.stop();
  }
});

test("a served hub answers each repo's maxFindings as filing", async () => {
  const db = memoryDb();
  const token = ownerToken(db, Date.now(), "nejc");
  const route: Route = (_s, id) => ({ tracker: fakeTracker({}).tr, ticket: { ...ticket(1), externalId: id } });
  for (const repo of ["acme/web", "acme/api"]) propose(db, 0, 1, { repo, title: repo, refs: [{ system: "github", externalId: `${repo}#1`, kind: "ticket" }] });
  const s = serve(db, "127.0.0.1", 0, () => {}, { route, maxFindings: (repo) => (repo === "acme/web" ? 0 : 3) });
  try {
    const filing = async (id: string) => (await call({ fetch }, { hub: s.url.origin, tokenFile: "" }, "GET", `/v1/tasks/${id}`, undefined, { bearer: token })).task.ticket.filing;
    expect([await filing("T-1"), await filing("T-2")]).toEqual([0, 3]);
  } finally {
    await s.stop();
  }
});

test("a served hub names its version in health and refuses a machine on another minor", async () => {
  const db = memoryDb();
  const token = ownerToken(db, Date.now(), "nejc");
  const served = async (version: string | undefined, check: (origin: string) => Promise<void>) => {
    const s = serve(db, "127.0.0.1", 0, () => {}, { version });
    try {
      await check(s.url.origin);
    } finally {
      await s.stop();
    }
  };
  const health = async (origin: string) => (await fetch(`${origin}/v1/health`)).json();
  const tasks = (origin: string) => call({ fetch }, { hub: origin, tokenFile: "" }, "GET", "/v1/tasks", undefined, { bearer: token });
  await served(process.env.TENDER_VERSION, async (origin) => {
    expect(await health(origin)).toEqual({ ok: true, version: "0.30.2" });
    expect(await tasks(origin)).toEqual({ tasks: [] });
  });
  await served("0.31.0", async (origin) => {
    await expect(tasks(origin)).rejects.toThrow("hub: version_skew: this machine runs tender 0.30.2, the hub runs 0.31.0");
  });
  await served(undefined, async (origin) => {
    expect(await health(origin)).toEqual({ ok: true });
  });
});

test("on a full disk reads still answer, writes are refused, a revoked token too, and the log says it once", async () => {
  const db = openHubDb(join(root, "tender.db"));
  const logs: string[] = [];
  const s = serve(db, "127.0.0.1", 0, (m) => logs.push(m));
  const owner = ownerToken(db, Date.now(), "nejc");
  const agent = redeem(db, Date.now(), newAgent(db, Date.now(), "claude")).token;
  const get = (token: string) => fetch(`${s.url.origin}/v1/tasks`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
  const propose = () => fetch(`${s.url.origin}/v1/tasks/propose`, { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ repo: "acme/web", title: "t".repeat(100), body: "b".repeat(20_000) }) }).then((r) => r.status);
  try {
    db.run("UPDATE tokens SET revoked_at = 1 WHERE id = (SELECT max(id) FROM tokens)");
    db.run("CREATE TABLE filler (x)");
    db.run("CREATE TRIGGER grow AFTER UPDATE ON tokens BEGIN INSERT INTO filler VALUES (zeroblob(1000000)); END");
    db.run(`PRAGMA max_page_count = ${db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count}`);
    logs.length = 0;
    await Bun.sleep(2);
    expect([await get(owner), await get(owner), await get(agent)]).toEqual([200, 200, 401]);
    expect([await propose(), await propose()]).toEqual([500, 500]);
    expect(logs.filter((l) => !l.startsWith("health: "))).toEqual([`${db.filename}: database or disk is full: writes are refused until there is space`]);
    db.run("PRAGMA max_page_count = 1000000");
    expect(await propose()).toBe(200);
  } finally {
    await s.stop();
  }
});
