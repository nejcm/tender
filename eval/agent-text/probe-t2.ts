import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join as path } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { hold } from "../src/hub/asks";
import { authenticate, join, newAgent, ownerToken, type Scopes } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";

const T0 = Date.UTC(2026, 10, 1);
const setup = () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "claude")).token;
  const api = hub(db, () => T0);
  let n = 0;
  const call = async (token: string, url: string) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { headers: { authorization: `Bearer ${token}` } }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
  const post = async (token: string, url: string, body: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `p${++n}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
  const scoped = (token: string, scopes: Scopes) => db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify(scopes), authenticate(db, T0, token).tokenId]);
  propose(db, T0, 1, { repo: "acme/web", title: "Fix it" });
  hold(db, T0, authenticate(db, T0, agent).identityId, 1, "claude:s1", "held text");
  return { db, owner, agent, call, post, scoped };
};

test("t2.route: GET /v1/asks/:id is a listed route with action asks:read", () => {
  const api = hub(memoryDb(), () => T0);
  expect(api.routes.find((r) => r.method === "GET" && r.path === "/v1/asks/:id")?.action).toBe("asks:read");
});

test("t2.shape: the asked owner gets {ask} equal to the list item", async () => {
  const h = setup();
  const list = await h.call(h.owner, "/v1/asks");
  const one = await h.call(h.owner, "/v1/asks/1");
  expect(one.status).toBe(200);
  expect(list.body.asks.length).toBe(1);
  expect(one.body.ask).toEqual(list.body.asks[0]);
  expect(one.body.ask).toMatchObject({ id: 1, task: "T-1", kind: "hold", question: "held text", state: "open" });
});

test("t2.asker: the asker reads it too", async () => {
  const h = setup();
  const r = await h.call(h.agent, "/v1/asks/1");
  expect([r.status, r.body.ask?.id]).toEqual([200, 1]);
});

test("t2.missing: unknown and non-numeric ids are 404 not_found", async () => {
  const h = setup();
  for (const id of ["999", "abc", "1x"]) {
    const r = await h.call(h.owner, `/v1/asks/${id}`);
    expect([id, r.status, r.body.error]).toEqual([id, 404, "not_found"]);
  }
});

test("t2.stranger: a full-scope caller who neither asked nor is asked gets 404", async () => {
  const h = setup();
  const other = join(h.db, T0, newAgent(h.db, T0, "codex")).token;
  const r = await h.call(other, "/v1/asks/1");
  expect([r.status, r.body.error]).toEqual([404, "not_found"]);
});

test("t2.scope: no asks:read is 403; another repo only is 403 scope_denied", async () => {
  const h = setup();
  const noAction = ownerToken(h.db, T0, "nejc");
  h.scoped(noAction, { repos: ["*"], actions: ["tasks:read"] });
  expect((await h.call(noAction, "/v1/asks/1")).status).toBe(403);
  const otherRepo = ownerToken(h.db, T0, "nejc");
  h.scoped(otherRepo, { repos: ["acme/api"], actions: ["asks:read"] });
  const r = await h.call(otherRepo, "/v1/asks/1");
  expect([r.status, r.body.error]).toEqual([403, "scope_denied"]);
});

test("t2.answered: an answered ask reads back answered", async () => {
  const h = setup();
  expect((await h.post(h.owner, "/v1/asks/1/answer", {})).status).toBeLessThan(300);
  expect((await h.call(h.owner, "/v1/asks/1")).body.ask.state).not.toBe("open");
});

test("t2.docs: docs/hub-api.md documents the route", () => {
  expect(readFileSync(path(import.meta.dir, "../docs/hub-api.md"), "utf8")).toContain("`GET /v1/asks/:id`");
});
