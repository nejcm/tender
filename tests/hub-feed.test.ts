import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join, newAgent, ownerToken } from "../src/hub/auth";
import { PAGE } from "../src/hub/feed";
import { claim, propose } from "../src/hub/tasks";

const T0 = Date.UTC(2026, 10, 1);

const setup = () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const web = join(db, T0, newAgent(db, T0, "claude")).token;
  const api = join(db, T0, newAgent(db, T0, "codex")).token;
  const id = (token: string) => authenticate(db, T0, token);
  db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/web"], actions: ["*"] }), id(web).tokenId]);
  db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/api"], actions: ["*"] }), id(api).tokenId]);
  const h = hub(db, () => T0);
  let n = 0;
  const call = async (token: string, method: string, url: string, body?: object) => {
    const res = await h.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": `k${++n}` }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  return { db, h, owner, web, api, call, ids: { owner: id(owner).identityId, web: id(web).identityId, api: id(api).identityId } };
};
const head = (db: Database) => db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
// What a caller may see, worked out apart from the feed's own query.
const visible = (db: Database, repo: string, identity: number) =>
  db
    .query<{ id: number }, [string, number]>(
      "SELECT e.id FROM events e WHERE (e.subject_type = 'task' AND e.subject_id IN (SELECT t.id FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE r.slug = ?1)) OR (e.subject_type = 'identity' AND e.subject_id = ?2) ORDER BY e.id",
    )
    .all(repo, identity)
    .map((r) => r.id);

test("a client reconnecting with after=<id> gets every later event it may see, once, in order", async () => {
  const s = setup();
  const got: number[] = [];
  let after = 0;
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < 150; i++) {
      const repo = i % 3 ? "acme/web" : "acme/api";
      const t = propose(s.db, T0, s.ids.owner, { repo, title: `r${round}-${i}` }).task.id;
      if (i % 5 === 0) claim(s.db, T0, repo === "acme/web" ? s.ids.web : s.ids.api, t);
    }
    await s.call(s.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: `http ${round}` });
    for (;;) {
      const page = (await s.call(s.web, "GET", `/v1/feed?after=${after}`)).body;
      expect(page.events.length).toBeLessThanOrEqual(PAGE);
      got.push(...page.events.map((e: { id: number }) => e.id));
      if (page.next === after) break;
      after = page.next;
    }
  }
  expect(after).toBe(head(s.db));
  expect(got).toEqual(visible(s.db, "acme/web", s.ids.web));
  expect(new Set(got).size).toBe(got.length);
});

test("an unknown, future or malformed cursor is an error, not a replay", async () => {
  const s = setup();
  propose(s.db, T0, s.ids.owner, { repo: "acme/web", title: "Fix it" });
  const top = head(s.db);
  for (const after of [String(top + 1), "999999", "-1", "abc", "", "1.5"]) expect((await s.call(s.web, "GET", `/v1/feed?after=${after}`)).body.error).toBe("cursor_unknown");
  expect((await s.call(s.web, "GET", `/v1/feed?after=${top}`)).body).toEqual({ events: [], next: top });
  expect((await s.call(s.web, "GET", "/v1/feed?after=0")).body.events.length).toBeGreaterThan(0);
  expect((await s.call(s.web, "POST", "/v1/ack", { event_id: top + 1 })).body.error).toBe("cursor_unknown");
  expect((await s.call(s.web, "GET", "/v1/feed?after=0&wait=31")).body.error).toBe("bad_request");
});

test("a caller never receives an event for a repo or identity outside its scopes", async () => {
  const s = setup();
  const t = propose(s.db, T0, s.ids.owner, { repo: "acme/web", title: "Fix it" }).task.id;
  claim(s.db, T0, s.ids.web, t);
  propose(s.db, T0, s.ids.owner, { repo: "acme/api", title: "Other" });
  const ana = ownerToken(s.db, T0, "ana");
  const feedOf = async (token: string) => (await s.call(token, "GET", "/v1/feed?after=0")).body.events as { id: number; kind: string; subject_type: string; subject_id: number }[];
  expect((await feedOf(s.web)).map((e) => e.id)).toEqual(visible(s.db, "acme/web", s.ids.web));
  expect((await feedOf(s.api)).map((e) => e.id)).toEqual(visible(s.db, "acme/api", s.ids.api));
  const mine = (await feedOf(s.owner)).filter((e) => e.subject_type === "identity").map((e) => e.subject_id);
  expect(new Set(mine)).toEqual(new Set([s.ids.owner, s.ids.web, s.ids.api]));
  const anas = (await feedOf(ana)).filter((e) => e.subject_type === "identity").map((e) => e.subject_id);
  expect(new Set(anas)).toEqual(new Set([authenticate(s.db, T0, ana).identityId]));
});

test("a long poll wakes only for an event its caller may see, and times out empty", async () => {
  const s = setup();
  const pending = Symbol("pending");
  const settled = (p: Promise<unknown>) => Promise.race([p, Bun.sleep(30).then(() => pending)]);
  const after = head(s.db);
  const poll = s.call(s.web, "GET", `/v1/feed?after=${after}&wait=10`);
  await s.call(s.owner, "POST", "/v1/tasks/propose", { repo: "acme/api", title: "Not for claude" });
  expect(await settled(poll)).toBe(pending);
  const started = performance.now();
  await s.call(s.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "For claude" });
  const woke = (await poll).body;
  expect(performance.now() - started).toBeLessThan(1000);
  expect(woke.events.map((e: { kind: string; payload: { title: string } }) => [e.kind, e.payload.title])).toEqual([["task.created", "For claude"]]);

  const outside = s.call(s.web, "GET", `/v1/feed?after=${woke.next}&wait=10`);
  propose(s.db, T0, s.ids.owner, { repo: "acme/web", title: "Written beside the API" });
  expect(await settled(outside)).toBe(pending);
  s.h.notify();
  expect((await outside).body.events.map((e: { payload: { title: string } }) => e.payload.title)).toEqual(["Written beside the API"]);

  const quiet = await s.call(s.web, "GET", `/v1/feed?after=${head(s.db)}&wait=0.1`);
  expect(quiet).toEqual({ status: 200, body: { events: [], next: head(s.db) } });
});

test("ack moves the read position forward only, and a feed without after resumes there", async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) propose(s.db, T0, s.ids.owner, { repo: "acme/web", title: `t${i}` });
  const all = (await s.call(s.web, "GET", "/v1/feed")).body.events.map((e: { id: number }) => e.id);
  expect(all).toEqual(visible(s.db, "acme/web", s.ids.web));
  const mid = all.at(-2);
  expect((await s.call(s.web, "POST", "/v1/ack", { event_id: mid })).body).toEqual({ ok: true });
  expect((await s.call(s.web, "POST", "/v1/ack", { event_id: all[0] })).status).toBe(200);
  expect((await s.call(s.web, "GET", "/v1/feed")).body.events.map((e: { id: number }) => e.id)).toEqual([all.at(-1)]);
  expect((await s.call(s.api, "GET", "/v1/feed")).body.events.map((e: { id: number }) => e.id)).toEqual(visible(s.db, "acme/api", s.ids.api));
});

test("a long poll whose client already left answers at once", async () => {
  const s = setup();
  const gone = AbortSignal.abort();
  const started = performance.now();
  const res = await s.h.fetch(new Request(`http://hub/v1/feed?after=${head(s.db)}&wait=10`, { headers: { authorization: `Bearer ${s.web}` }, signal: gone }));
  expect(performance.now() - started).toBeLessThan(1000);
  expect(await res.json()).toEqual({ events: [], next: head(s.db) });
});
