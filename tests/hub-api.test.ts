import { expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join as path } from "node:path";
import { memoryDb, tx } from "../src/db";
import { allowedRepo } from "../src/config/config";
import { hub, MAX_HOLDS, OPEN_CLAIMS, WRITES_PER_MINUTE } from "../src/hub/api";
import { ask, hold } from "../src/hub/asks";
import { MAX_CHILDREN } from "../src/hub/planner";
import { adapterIdentity, apply } from "../src/hub/intake";
import { authenticate, join, linkExternal, newAgent, ownerToken, revokeToken, type Scopes } from "../src/hub/auth";
import type { Route } from "../src/hub/outbox";
import { LEASE, propose, REVOKED_SESSION_KEEP, sweep, UNREAD } from "../src/hub/tasks";
import { COMMENTS_PAGE, INTAKE_KIND, MAX_AREA_PATHS, MAX_REQUEST, START_LEASE } from "../src/protocol";
import type { Config } from "../src/types";
import { FAKE_TOKEN, fakeTracker, fast, requiredOnly, ticket, withOdd } from "./helpers";

const T0 = Date.UTC(2026, 10, 1);

const setup = (route?: Route, openClaims?: number, version?: string, spelled?: (repo: string) => string | undefined) => {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "claude")).token;
  const api = hub(db, () => clock, [], undefined, { route, nodeCap: openClaims === undefined ? undefined : { claims: openClaims, is: () => true }, version, spelled });
  let n = 0;
  const call = async (token: string | undefined, method: string, url: string, body?: object, key: string | null = `k${++n}`, tender?: string) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (method === "POST" && key) headers["idempotency-key"] = key;
    if (tender !== undefined) headers["tender-version"] = tender;
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers, body: body && JSON.stringify(body) }));
    // GET /v1/runs answers JSON lines, none here.
    return { status: res.status, body: JSON.parse((await res.text()) || "{}"), retryAfter: res.headers.get("retry-after") };
  };
  const scoped = (token: string, scopes: Scopes) => db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify(scopes), authenticate(db, T0, token).tokenId]);
  const count = (table: string) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
  return { db, api, owner, agent, call, scoped, count, step: (ms: number) => (clock += ms) };
};

const SAMPLE: Record<string, object | undefined> = {
  "GET /v1/feed": undefined,
  "POST /v1/ack": { event_id: 1 },
  "POST /v1/tasks/propose": { repo: "acme/web", title: "Another" },
  "GET /v1/tasks": undefined,
  "GET /v1/tasks/:id": undefined,
  "GET /v1/why": undefined,
  "GET /v1/tasks/:id/comments": undefined,
  "POST /v1/tasks/:id/refs": { system: "linear", external_id: "ENG-1" },
  "POST /v1/tasks/:id/claim": {},
  "POST /v1/claim-next": {},
  "POST /v1/startup": { holds: [] },
  "POST /v1/renew": { holds: [] },
  "POST /v1/tasks/:id/reserve": {},
  "POST /v1/tasks/:id/report": { attempt_id: 1, fence: 1, outcome: "working" },
  "POST /v1/tasks/:id/release": { attempt_id: 1, fence: 1, reason: "done for now" },
  "POST /v1/tasks/:id/exited": { attempt_id: 1, fence: 1 },
  "POST /v1/tasks/:id/github-token": { attempt_id: 1, fence: 1 },
  "POST /v1/tasks/:id/agent-token": { attempt_id: 1, fence: 1, agent: "codex" },
  "POST /v1/tasks/:id/session-token": { attempt_id: 1, fence: 99 },
  "POST /v1/tasks/:id/cancel": {},
  "POST /v1/tasks/:id/reopen": {},
  "POST /v1/tasks/:id/park": {},
  "POST /v1/tasks/:id/unpark": {},
  "POST /v1/events": { kind: "start", repo: "acme/web", ticket: "gh-1" },
  "GET /v1/runs": undefined,
  "POST /v1/scopes/observed": { sessions: [] },
  "POST /v1/presence": { sessions: [] },
  "GET /v1/presence": undefined,
  "GET /v1/status": undefined,
  "GET /v1/board": undefined,
  "POST /v1/tasks/:id/tracker": { attempt_id: 1, fence: 1, op: "park" },
  "POST /v1/tasks/:id/messages": { kind: "status", body: "on it" },
  "POST /v1/tasks/:id/artifacts": { attempt_id: 1, fence: 1, kind: "plan", body: {} },
  "GET /v1/asks": undefined,
  "POST /v1/asks": { task: "T-1", kind: "hold", question: "held", session: "claude:s1" },
  "POST /v1/asks/:id/answer": {},
};

test("every route refuses a missing, revoked or under-scoped token and accepts a full one", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  hold(h.db, T0, authenticate(h.db, T0, h.agent).identityId, 1, "claude:s1", "held");
  const doc = readFileSync(path(import.meta.dir, "../docs/hub-api.md"), "utf8");
  expect(h.api.routes.map((r) => `${r.method} ${r.path}`)).toEqual(Object.keys(SAMPLE));
  const actions = [...new Set(h.api.routes.map((r) => r.action))];
  const revoked = ownerToken(h.db, T0, "nejc");
  const me = authenticate(h.db, T0, revoked);
  revokeToken(h.db, T0, me.identityId, me.tokenId);
  for (const r of h.api.routes) {
    const name = `${r.method} ${r.path}`;
    const url = r.path.replace(":id", r.path.startsWith("/v1/asks/") ? "1" : "T-1");
    const send = (token?: string) => h.call(token, r.method, url, SAMPLE[name]).then((res) => `${name}: ${res.status} ${res.body.error ?? "ok"}`);
    expect(doc).toContain(`\`${name}\``);
    expect(await send()).toBe(`${name}: 401 token_invalid`);
    expect(await send("tdr_unknown")).toBe(`${name}: 401 token_invalid`);
    expect(await send(revoked)).toBe(`${name}: 401 token_revoked`);
    const noAction = ownerToken(h.db, T0, "nejc");
    h.scoped(noAction, { repos: ["*"], actions: actions.filter((a) => a !== r.action) });
    expect(await send(noAction)).toBe(`${name}: 403 scope_denied`);
    if (r.path.includes(":id") || r.path.endsWith("/propose")) {
      const otherRepo = ownerToken(h.db, T0, "eve");
      h.scoped(otherRepo, { repos: ["acme/api"], actions: [r.action] });
      expect(await send(otherRepo)).toBe(`${name}: ${r.path.includes(":id") ? "404 not_found" : "403 scope_denied"}`);
    }
    expect(await send(h.owner)).not.toMatch(/: 40[13] /);
  }
  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["acme/api"], actions: ["tasks:read"] });
  expect((await h.call(narrow, "GET", "/v1/tasks")).body).toEqual({ tasks: [] });
});

test("every write but a message names a body key it does not take, and runs nothing", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  hold(h.db, T0, authenticate(h.db, T0, h.agent).identityId, 1, "claude:s1", "held");
  const events = h.count("events");
  for (const r of h.api.routes.filter((x) => x.method === "POST" && !x.path.endsWith("/messages"))) {
    const url = r.path.replace(":id", r.path.startsWith("/v1/asks/") ? "1" : "T-1");
    const res = await h.call(h.owner, "POST", url, { ...SAMPLE[`POST ${r.path}`], holdz: [] });
    expect([r.path, res.status, res.body.message]).toEqual([r.path, 400, expect.stringContaining('"holdz" is not a key of this body')]);
  }
  expect(h.count("events")).toBe(events);
});

test("a ref without its id, and an unknown key to join or enroll, are refused with 400", async () => {
  const h = setup();
  const refs = [{ system: "other" }];
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "X", refs })).body).toEqual({ error: "bad_request", message: "external_id must be a string" });
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "X" });
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-1/refs", refs[0]!)).status).toBe(400);
  for (const [path, body] of [["join", { code: "x", name: "y" }], ["enroll", { secret: "x", name: "y", repos: [] }]] as const) {
    const got = await h.call(h.owner, "POST", `/v1/${path}`, body);
    expect([got.status, got.body.message]).toEqual([400, path === "join" ? '"name" is not a key of this body; it takes code' : '"repos" is not a key of this body; it takes secret, name']);
  }
});

test("an agent's login reason split by a control character is stored without its token", async () => {
  const h = setup();
  const reason = "bad ghp_1234\x00567890abcdef1234567890abcdef1234 and foo\x1b[31mAKIA\x1b[0mIOSFODNN7EXAMPLE";
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [], auth: { codex: { source: "login", status: "broken", reason } } })).status).toBe(200);
  expect(JSON.parse(h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE auth IS NOT NULL").get()!.auth).codex.reason).toBe("bad [redacted] and foo[redacted]");
});

test("startup and renew without holds are refused, and free no claim", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {});
  for (const path of ["/v1/startup", "/v1/renew"]) expect((await h.call(h.agent, "POST", path, {})).body).toEqual({ error: "bad_request", message: "holds must be an array" });
  expect((await h.call(h.owner, "GET", "/v1/tasks/T-1")).body.task.state).toBe("claimed");
  expect((await h.call(h.agent, "POST", "/v1/startup", { holds: [] })).body.requeued).toEqual(["T-1"]);
});

test("a request with no usable Host header is answered, and HEAD works on health", async () => {
  const h = setup();
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: h.api.fetch });
  const first = (sent: string) =>
    new Promise<string>((done) => void Bun.connect({ hostname: "127.0.0.1", port: s.port!, socket: { open: (k) => void k.write(sent), data: (k, d) => void (done(d.toString().split("\r\n")[0]!), k.end()) } }));
  try {
    for (const host of ["HTTP/1.0\r\n", "HTTP/1.1\r\nHost:\r\n", "HTTP/1.1\r\nHost: a b\r\n"]) expect(await first(`GET /v1/health ${host}\r\n`)).toBe("HTTP/1.1 200 OK");
    expect(await first("HEAD /v1/health HTTP/1.1\r\nHost: hub\r\n\r\n")).toBe("HTTP/1.1 200 OK");
  } finally {
    s.stop(true);
  }
});

test("a body nested too deep or not UTF-8 is a 400, and an Idempotency-Key covers the exact bytes", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const send = async (path: string, body: string | Uint8Array<ArrayBuffer>, key: string) => {
    const res = await h.api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${h.owner}`, "idempotency-key": key }, body }));
    return { status: res.status, body: await res.json() };
  };
  for (const depth of [101, 60_000]) {
    const nested = `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;
    for (const [i, [path, body]] of ([["/v1/tasks/T-1/artifacts", `{"attempt_id":1,"fence":1,"kind":"plan","body":${nested}}`], ["/v1/events", `{"kind":"start","repo":"acme/web","ticket":"gh-1","data":${nested}}`]] as const).entries())
      expect(await send(path, body, `deep-${depth}-${i}`)).toMatchObject({ status: 400, body: { error: "bad_request" } });
  }
  const said = (byte: number) => Uint8Array.from([...new TextEncoder().encode('{"kind":"status","body":"on '), byte, ...new TextEncoder().encode('"}')]);
  expect(await send("/v1/tasks/T-1/messages", said(0xff), "k-bytes")).toEqual({ status: 400, body: { error: "bad_request", message: "the body is not JSON in UTF-8" } });
  expect((await send("/v1/tasks/T-1/messages", '{"kind":"status","body":"on it"}', "k-one")).status).toBe(200);
  expect((await send("/v1/tasks/T-1/messages", '{"kind":"status","body": "on it"}', "k-one")).body.error).toBe("idempotency_conflict");
});

test("a proposal's title, body, kind, key, refs and paths are bounded, and the refusal says how", async () => {
  const h = setup();
  const send = (b: object) => h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it", ...b }).then((r) => (r.status === 200 ? "ok" : `${r.status} ${r.body.message}`));
  for (const [b, said] of [
    [{ title: "x".repeat(501) }, "400 title must be at most 500 characters, not 501"],
    [{ title: "a\nb" }, "400 title must be one line with no control character"],
    [{ body: "x".repeat(32_001) }, "400 body must be at most 32000 characters, not 32001"],
    [{ kind: "" }, "400 kind must be 1-100 characters"],
    [{ kind: "a\u001bb" }, "400 kind must be 1-100 characters"],
    [{ dedupe_key: "" }, "400 dedupe_key must be 1-500 characters"],
    [{ dedupe_key: "x".repeat(501) }, "400 dedupe_key must be 1-500 characters"],
    [{ refs: [{ system: "other", external_id: "" }] }, "400 external_id must be 1-2000 characters"],
    [{ paths: ["src/a\u0007b"] }, "400 paths must be globs (no surrounding spaces, control characters"],
  ] as const) expect(await send(b)).toStartWith(said);
  expect(h.count("tasks")).toBe(0);
  expect(await send({ title: "é".repeat(500), body: `${"x".repeat(31_990)}\n\t👩‍💻` })).toBe("ok");
});

test("a token split by a color code or an invisible character is redacted in every text field the hub stores", async () => {
  const h = setup();
  const hidden = `\x1b[31m${FAKE_TOKEN.slice(0, 2)}\u200b${FAKE_TOKEN.slice(2, 10)}\x1b[1m${FAKE_TOKEN.slice(10)}`;
  const post = async (path: string, body: object) => expect([path, (await h.call(h.agent, "POST", path, body)).status]).toEqual([path, 200]);
  expect((await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: `a${hidden.replaceAll("\x1b[31m", " ").replaceAll("\x1b[1m", "\u200b")}`, body: hidden })).status).toBe(200);
  const own = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const at = { attempt_id: own.attempt_id, fence: own.fence };
  await post("/v1/tasks/T-1/messages", { kind: "status", body: hidden });
  await post("/v1/tasks/T-1/artifacts", { ...at, kind: "finding", body: { title: "t", body: hidden } });
  await post("/v1/asks", { task: "T-1", kind: "hold", question: hidden, session: "claude:s1" });
  await post("/v1/tasks/T-1/release", { ...at, reason: hidden });
  const all = JSON.stringify(["tasks", "events", "asks", "artifacts"].map((t) => h.db.query(`SELECT * FROM ${t}`).all()));
  expect(all.match(/\[redacted\]/g)!.length).toBeGreaterThanOrEqual(6);
  expect(all).not.toContain(FAKE_TOKEN.slice(-10));
});

test("a named repo outside the token, a malformed attempt, a bad path and a wrong method each say what is wrong", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const narrow = ownerToken(h.db, T0, "eve");
  h.scoped(narrow, { repos: ["acme/api"], actions: ["tasks:read"] });
  expect((await h.call(narrow, "GET", "/v1/tasks?repo=acme/web")).body).toEqual({ error: "scope_denied", message: "this token does not cover repo acme/web" });
  expect((await h.call(narrow, "GET", "/v1/tasks?repo=acme/api")).body).toEqual({ tasks: [] });
  for (const q of ["attempt_id=abc&fence=1", "attempt_id=1", "attempt_id=1&fence=x"]) expect((await h.call(h.owner, "GET", `/v1/tasks/T-1?${q}`)).status).toBe(400);
  expect((await h.call(h.owner, "POST", "/v1/scopes/observed", { sessions: [{ repo: "acme/web", paths: ["src/a.ts", "/etc/passwd"] }] })).body.message).toStartWith('paths[1] "/etc/passwd" must be a path');
  expect((await h.call(h.owner, "PUT", "/v1/tasks")).body.message).toBe("no route PUT /v1/tasks; it takes GET");
});

test("a task or ask outside the token's repos answers as an unknown one; its own claim is refused as scope_denied, without the repo", async () => {
  const h = setup();
  const { id } = propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#7" }] }).task;
  hold(h.db, T0, authenticate(h.db, T0, h.agent).identityId, id, "claude:s1", "held");
  const narrow = ownerToken(h.db, T0, "eve");
  h.scoped(narrow, { repos: ["acme/api"], actions: ["*"] });
  const answers = async (there: string, not: string, send: (ref: string) => Promise<unknown>) => expect(JSON.stringify(await send(there)).replaceAll(there, "?")).toBe(JSON.stringify(await send(not)).replaceAll(not, "?"));
  for (const [there, not] of [["T-1", "T-9"], ["github:acme/web#7", "github:acme/web#9"]] as const) {
    await answers(there, not, (ref) => h.call(narrow, "GET", `/v1/tasks/${encodeURIComponent(ref)}`));
    await answers(there, not, (ref) => h.call(narrow, "POST", `/v1/tasks/${encodeURIComponent(ref)}/claim`, {}));
    await answers(there, not, (task) => h.call(narrow, "POST", "/v1/asks", { task, kind: "hold", question: "q", session: "claude:s1" }));
    await answers(there, not, (task) => h.call(narrow, "POST", "/v1/renew", { holds: [{ task, attempt_id: 1, fence: 1 }] }));
  }
  // A named repo is checked against the token alone, before the task is looked up.
  const named = (ref: string, repo: string) => h.call(narrow, "GET", `/v1/tasks/${ref}?${new URLSearchParams({ repo })}`);
  for (const [repo, status, error] of [["acme/web", 403, "scope_denied"], ["acme/unknown", 403, "scope_denied"], ["acme/api", 404, "not_found"], ["acme", 400, "bad_request"], ["", 400, "bad_request"]] as const) {
    expect(await named("T-1", repo)).toMatchObject({ status, body: { error } });
    await answers("T-1", "T-9", (ref) => named(ref, repo));
  }
  await answers("T-1", "T-9", (n) => h.call(narrow, "POST", "/v1/tasks/propose", { repo: "acme/api", title: "x", needs: [n] }));
  await answers("1", "9", (n) => h.call(narrow, "POST", `/v1/asks/${n}/answer`, {}));
  const held = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  h.scoped(h.agent, { repos: ["acme/api"], actions: ["*"] });
  const own = { attempt_id: held.attempt_id, fence: held.fence };
  const refusal = { error: "scope_denied", message: "this token does not cover T-1" };
  expect(await h.call(h.agent, "POST", "/v1/tasks/T-1/release", { ...own, reason: "x" })).toMatchObject({ status: 403, body: refusal });
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [{ task: "T-1", ...own }] })).body.leases).toEqual([{ task: "T-1", ...refusal }]);
  // Its attempt outlives its claim: a feedback round reopens the task, then another identity claims it.
  h.db.run("UPDATE tasks SET state = 'open', claimed_by = NULL WHERE id = 1");
  const cleanup = () => Promise.all([h.call(h.agent, "GET", "/v1/tasks/T-1"), h.call(h.agent, "POST", "/v1/tasks/T-1/exited", own), h.call(h.agent, "POST", "/v1/tasks/T-1/release", { ...own, reason: "x" })]);
  for (const r of await cleanup()) expect(r).toMatchObject({ status: 403, body: refusal });
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-1/claim", {})).status).toBe(200);
  for (const r of await cleanup()) expect(r).toMatchObject({ status: 403, body: refusal });
});

test("GET /v1/why answers a task or ticket outside the caller's repos as not_found, with no tracker read", async () => {
  const views: string[] = [];
  const { tr } = fakeTracker({ views: { "gh-12": { labels: [] } } });
  const tracker = { ...tr, view: async (t: Parameters<typeof tr.view>[0]) => (views.push(t.id), tr.view(t)) };
  const route: Route = (system, id) => (system === "github" && id.startsWith("acme/") ? { tracker, ticket: { ...ticket(12, id.split("#")[0]) }, label: "needs-human", readyLabel: "agent" } : system === "linear" ? { tracker, ticket: { ...ticket(12), repo: undefined } } : undefined);
  const h = setup(route);
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["acme/api"], actions: ["tasks:read"] });
  const why = (token: string, ref: string) => h.call(token, "GET", `/v1/why?ref=${encodeURIComponent(ref)}`).then((r) => `${r.status} ${r.body.error ?? r.body.reasons.map((x: { code: string }) => x.code).join(",")}`);
  expect(await why(h.owner, "T-1")).toBe("200 claimable");
  expect(await why(narrow, "T-1")).toBe("404 not_found");
  expect(await why(narrow, "github:acme/web#12")).toBe("404 not_found");
  expect(await why(narrow, "linear:ENG-12")).toBe("404 not_found");
  expect(await why(narrow, "github:other/x#1")).toBe("404 not_found");
  expect(await why(narrow, "T-99")).toBe("404 not_found");
  expect(views).toEqual([]);
  expect(await why(narrow, "github:acme/api#12")).toBe("200 not_ready");
  expect(await why(h.owner, "linear:ENG-12")).toBe("200 no_task");
  expect(views).toEqual(["gh-12", "gh-12"]);
  expect((await h.call(h.owner, "GET", "/v1/why")).body.error).toBe("bad_request");
});

test("GET /v1/why's tracker read counts against the caller's write limit", async () => {
  const { tr } = fakeTracker({});
  const h = setup(() => ({ tracker: tr, ticket: ticket(12), readyLabel: "agent" }));
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  for (let i = 0; i < WRITES_PER_MINUTE; i++) expect((await h.call(h.owner, "GET", "/v1/why?ref=github:acme/web%2312")).status).toBe(200);
  const over = await h.call(h.owner, "GET", "/v1/why?ref=github:acme/web%2312");
  expect([over.status, over.body.error]).toEqual([429, "rate_limited"]);
  expect((await h.call(h.owner, "GET", "/v1/why?ref=T-1")).status).toBe(200);
});

test("the same Idempotency-Key replays the first answer; a different payload under it is 409", async () => {
  const h = setup();
  const first = await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it" }, "p1");
  expect(first.status).toBe(200);
  const events = h.count("events");
  expect(await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it" }, "p1")).toEqual(first);
  expect([h.count("tasks"), h.count("events")]).toEqual([1, events]);
  expect((await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other" }, "p1")).body.error).toBe("idempotency_conflict");
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, "p1")).body.error).toBe("idempotency_conflict");
  expect((await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it" }, null)).body.error).toBe("idempotency_key_required");
  expect(h.count("tasks")).toBe(1);

  const claimed = await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, "c1");
  expect([claimed.status, claimed.body.fence, claimed.body.task.id]).toEqual([200, 1, "T-1"]);
  expect(await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, "c1")).toEqual(claimed);
  const refused = await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, "c2");
  expect([refused.status, refused.body.error]).toEqual([409, "not_claimable"]);
  h.step(1000);
  expect(await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, "c2")).toEqual(refused);
  expect(h.count("attempts")).toBe(1);
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other" }, "p1")).status).toBe(200);
});

test("a replay under a token that no longer covers the repo is refused as a new request is; one that still does replays", async () => {
  const h = setup();
  const rejoin = (repos: string[]) => join(h.db, T0, newAgent(h.db, T0, "claude", undefined, { force: true, repos })).token;
  await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Held", refs: [{ system: "github", external_id: "acme/web#1" }] });
  const { attempt_id, fence } = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const hold = { task: "T-1", attempt_id, fence };
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Never claimed", refs: [{ system: "github", external_id: "acme/web#2" }] });
  const uncovered = { status: 403, body: { error: "scope_denied", message: "this token does not cover repo acme/web" } };
  const claimed = { status: 403, body: { error: "scope_denied", message: "this token does not cover T-1" } };
  const writes: [string, string, object, object][] = [
    ["own", "/v1/tasks/propose", { repo: "acme/web", title: "Secret title" }, uncovered],
    ["matched", "/v1/tasks/propose", { repo: "acme/api", title: "x", refs: [{ system: "github", external_id: "acme/web#2" }] }, { status: 404, body: { error: "not_found", message: "no task to return for this proposal" } }],
    ["event", "/v1/events", { kind: "stall", repo: "acme/web", ticket: "1" }, uncovered],
    ["renew", "/v1/renew", { holds: [hold] }, claimed],
    ["stale", "/v1/renew", { holds: [{ ...hold, fence: 99 }] }, claimed],
    ["ask", "/v1/asks", { ...hold, question: "Which?" }, claimed],
    ["answer", "/v1/asks/1/answer", { answer: "x" }, claimed],
  ];
  const send = (token: string) => Promise.all(writes.map(([key, url, body]) => h.call(token, "POST", url, body, key)));
  const first = [];
  for (const [key, url, body] of writes) first.push(await h.call(h.agent, "POST", url, body, key));
  expect(first.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200, 403]);
  const tables = () => ["tasks", "asks", "idempotency"].map(h.count);

  const covering = rejoin(["acme/web", "acme/api"]);
  const before = tables();
  expect(await send(covering)).toEqual(first);
  const narrow = rejoin(["acme/api"]);
  const events = h.count("events");
  expect(await send(narrow)).toMatchObject(writes.map(([, , , refusal]) => refusal));
  expect([tables(), h.count("events")]).toEqual([before, events]);

  const mixed = { holds: [hold, { task: "T-99", attempt_id: 1, fence: 1 }] };
  const partial = await h.call(narrow, "POST", "/v1/renew", mixed, "partial");
  expect(partial.body.leases.map((l: { error?: string }) => l.error)).toEqual(["scope_denied", "not_found"]);
  expect(await h.call(narrow, "POST", "/v1/renew", mixed, "partial")).toEqual(partial);
  expect(await send(rejoin(["acme/web", "acme/api"]))).toEqual(first);
});

test("a session's proposal replays after its lease lapsed", async () => {
  const h = await sessionSetup();
  const send = () => h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Child" }, "child");
  const first = await send();
  expect(first.status).toBe(200);
  h.step(LEASE);
  expect(await send()).toEqual(first);
  expect((await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Child" })).body.error).toBe("fence_stale");
});

test("over the write or open-claim limit the answer is 429 with Retry-After, and it is not replayed", async () => {
  const h = setup();
  h.step(15_000);
  for (let i = 0; i < WRITES_PER_MINUTE; i++) expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 }, `a${i}`)).status).toBe(200);
  const over = await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 });
  expect([over.status, over.body.error, over.retryAfter]).toEqual([429, "rate_limited", "45"]);
  expect(over.body.message).toBe(`more than ${WRITES_PER_MINUTE} writes a minute (shared by every session on this token)`);
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 }, "a0")).status).toBe(200);
  expect((await h.call(h.owner, "POST", "/v1/ack", { event_id: 1 })).status).toBe(200);
  h.step(45_000);
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 })).status).toBe(200);

  for (let i = 0; i <= OPEN_CLAIMS; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}` });
  const holds = [];
  for (let i = 1; i <= OPEN_CLAIMS; i++) holds.push((await h.call(h.agent, "POST", `/v1/tasks/T-${i}/claim`, {})).body);
  const busy = await h.call(h.agent, "POST", `/v1/tasks/T-${OPEN_CLAIMS + 1}/claim`, {}, "last");
  expect([busy.status, busy.retryAfter]).toEqual([429, "60"]);
  const { attempt_id, fence } = holds[0];
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/release", { attempt_id, fence, reason: "make room" })).status).toBe(200);
  expect((await h.call(h.agent, "POST", `/v1/tasks/T-${OPEN_CLAIMS + 1}/claim`, {}, "last")).status).toBe(200);
});

test("a claim parked for a human leaves room for another, up to twice the open claims in all", async () => {
  const { tr } = fakeTracker({});
  const h = setup((_system, id) => ({ tracker: tr, ticket: { ...ticket(12), id }, label: "needs-human", readyLabel: "agent" }), 2);
  propose(h.db, T0, 1, { repo: "acme/web", title: "t1", labels: [], refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET blocked = NULL");
  for (let i = 2; i <= 5; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}` });
  const claims = async (n: number) => (await h.call(h.agent, "POST", `/v1/tasks/T-${n}/claim`, {})).status;
  expect([await claims(1), await claims(2), await claims(3)]).toEqual([200, 200, 429]);
  h.db.run("UPDATE tasks SET labels = '[\"needs-human\"]' WHERE id = 1");
  expect([await claims(3), await claims(4)]).toEqual([200, 429]);
  h.db.run("UPDATE tasks SET paused = 1 WHERE id IN (2, 3)");
  expect(await claims(4)).toBe(200);
  h.db.run("UPDATE tasks SET paused = 1 WHERE id = 4");
  expect(await claims(5)).toBe(429);
});

test.each([false, true])("a release with park %p refuses a reason over 60,000 characters and leaves the claim held", async (park) => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const { attempt_id, fence } = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const release = (reason: string) => h.call(h.agent, "POST", "/v1/tasks/T-1/release", { attempt_id, fence, reason, park });
  const refused = await release("a".repeat(60_001));
  expect([refused.status, refused.body.error, refused.body.message]).toEqual([400, "bad_request", "reason must be at most 60000 characters"]);
  expect((await h.call(h.agent, "GET", "/v1/tasks/T-1")).body.task.state).toBe("claimed");
  expect((await release("a".repeat(60_000))).status).toBe(200);
});

test("a release takes a blank reason", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const { attempt_id, fence } = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/release", { attempt_id, fence, reason: "" })).status).toBe(200);
});

test("join, health, foreign-id paths and malformed requests", async () => {
  const h = setup();
  expect(await h.call(undefined, "GET", "/v1/health")).toMatchObject({ status: 200, body: { ok: true } });
  const code = newAgent(h.db, T0, "codex");
  const joined = await h.call(undefined, "POST", "/v1/join", { code }, null);
  expect(joined.status).toBe(200);
  expect((await h.call(joined.body.token, "GET", "/v1/tasks")).status).toBe(200);
  expect((await h.call(undefined, "POST", "/v1/join", { code }, null)).body.error).toBe("join_code_invalid");
  expect(JSON.stringify(h.db.query("SELECT * FROM idempotency").all())).not.toContain(joined.body.token);

  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it", refs: [{ system: "github", external_id: "acme/web#12", kind: "ticket" }] });
  expect((await h.call(h.owner, "GET", `/v1/tasks/${encodeURIComponent("github:acme/web#12")}`)).body).toMatchObject({ task: { id: "T-1", repo: "acme/web" }, refs: [{ system: "github", external_id: "acme/web#12", role: "origin" }] });
  const bad = async (method: string, url: string, body?: object) => {
    const r = await h.call(h.owner, method, url, body);
    return `${r.status} ${r.body.error}`;
  };
  expect(await bad("GET", "/v1/tasks/T-99")).toBe("404 not_found");
  expect(await bad("GET", "/v1/tasks/%E0%A4%A")).toBe("404 not_found");
  expect(await bad("GET", "/v1/nope")).toBe("404 not_found");
  expect(await bad("POST", "/v1/tasks/propose", [])).toBe("400 bad_request");
  expect(await bad("POST", "/v1/tasks/propose", { repo: "acme/web", title: 7 })).toBe("400 bad_request");
  expect(await bad("POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", needs: ["12"] })).toBe("400 bad_request");
  expect(await bad("POST", "/v1/tasks/T-1/refs", { system: "GitHub:x", external_id: "1" })).toBe("400 bad_request");
  expect(await bad("POST", "/v1/renew", { holds: [{ task: "T-1", attempt_id: "1", fence: 1 }] })).toBe("400 bad_request");
  expect(await bad("POST", "/v1/tasks/T-1/report", { attempt_id: 1, fence: 1, outcome: "done" })).toBe("400 bad_outcome");
  const raw = await h.api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.owner}`, "idempotency-key": "x" }, body: "{" }));
  expect(raw.status).toBe(400);
  const tooManyPaths = await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Wide", paths: Array.from({ length: MAX_AREA_PATHS + 1 }, (_, i) => `src/f${i}.ts`) });
  expect([tooManyPaths.status, tooManyPaths.body]).toEqual([400, { error: "bad_request", message: `an area is at most ${MAX_AREA_PATHS} globs; combine paths into broader globs like dir/**` }]);
  const long = (n: number) => bad("POST", "/v1/tasks/propose", { repo: "acme/web", title: "Deep", paths: ["a".repeat(n)] });
  expect([await long(256), await long(257)]).toEqual(["200 undefined", "400 bad_request"]);
  const wide = [...Array.from({ length: 15 }, (_, i) => String(i).padEnd(256, "a")), "b".repeat(256)];
  expect(await bad("POST", "/v1/tasks/propose", { repo: "acme/web", title: "Broad", paths: [...wide, "c"] })).toBe("200 undefined");
  const claims = async (paths: string[]) => (await h.call(h.owner, "POST", "/v1/tasks/T-1/claim", { paths })).body;
  expect(await claims([...wide, "c"])).toEqual({ error: "bad_request", message: "an area's globs are at most 4096 characters together; combine paths into broader globs like dir/**" });
  expect((await claims(wide)).area.paths).toEqual(wide);
  const big = await h.api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.owner}`, "idempotency-key": "big" }, body: "x".repeat(MAX_REQUEST + 1) }));
  expect([big.status, await big.json()]).toEqual([413, { error: "payload_too_large", message: `request body is over ${MAX_REQUEST} bytes; shorten the payload` }]);
});

test("propose never returns a task outside the caller's repos, and auth comes before the body", async () => {
  const h = setup();
  const origin = { system: "github", external_id: "acme/api#3" };
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/api", title: "Secret", refs: [origin] });
  const web = ownerToken(h.db, T0, "nejc");
  h.scoped(web, { repos: ["acme/web"], actions: ["tasks:propose"] });
  const probe = await h.call(web, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Probe", refs: [origin] });
  expect(probe).toMatchObject({ status: 403, body: { error: "scope_denied" } });
  expect(JSON.stringify(probe.body)).not.toContain("Secret");
  expect(h.count("tasks")).toBe(1);
  expect(await h.call(web, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Needs", needs: ["T-1"] })).toMatchObject({ status: 404, body: { error: "not_found", message: "no task T-1" } });
  expect(h.count("tasks")).toBe(1);
  const garbled = (token?: string) => h.api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { ...(token && { authorization: `Bearer ${token}` }), "idempotency-key": "x" }, body: "{" })).then((r) => r.status);
  expect(await garbled()).toBe(401);
  expect(await garbled(h.owner)).toBe(400);
});

test("propose refuses a configured repo in another case by its configured name, only to a token that covers the name sent, and still answers a stored task", async () => {
  const cfg = { repos: { "Acme/Web": {}, "acme/Kit": {} } } as unknown as Config;
  const h = setup(undefined, undefined, undefined, (r) => allowedRepo(cfg, r));
  const add = (token: string, body: object, key?: string) => h.call(token, "POST", "/v1/tasks/propose", { title: "x", ...body }, key);
  const spelling = { status: 400, body: { error: "bad_request", message: "this hub's config spells repo ACME/WEB as Acme/Web; propose it under that name" } };
  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["ACME/WEB"], actions: ["*"] });
  for (const token of [h.owner, narrow]) for (const body of [{}, { ticket: "#12" }, { ticket: "T-1" }, { dedupe_key: "k" }, { refs: [{ system: "github", external_id: "ACME/WEB#12", kind: "ticket" }] }]) expect(await add(token, { repo: "ACME/WEB", ...body })).toMatchObject(spelling);
  expect([h.count("repos"), h.count("tasks")]).toEqual([0, 0]);

  h.scoped(narrow, { repos: ["acme/Kit"], actions: ["*"] });
  expect((await add(narrow, { repo: "ACME/WEB" })).body).toEqual({ error: "scope_denied", message: "this token does not cover repo ACME/WEB" });

  for (const repo of ["Acme/Web", "other/repo"]) expect(await add(h.owner, { repo })).toMatchObject({ status: 200, body: { result: "created", task: { repo } } });
  expect((await add(h.owner, { repo: "acme/\u212Ait" })).body).toEqual({ error: "bad_request", message: "repo must be owner/name" });

  // A repo row in the other spelling, as a tracker plugin can store it.
  propose(h.db, T0, 1, { repo: "ACME/WEB", title: "Stored", dedupeKey: "k", refs: [{ system: "linear", externalId: "ENG-5", kind: "ticket" }] });
  for (const body of [{ dedupe_key: "k" }, { ticket: "T-3" }, { refs: [{ system: "linear", external_id: "ENG-5" }] }]) expect(await add(h.owner, { repo: "ACME/WEB", ...body })).toMatchObject({ status: 200, body: { result: "existing", task: { id: "T-3" } } });
  expect(await add(h.owner, { repo: "ACME/WEB" })).toMatchObject(spelling);
  expect(h.count("tasks")).toBe(3);
});

test("a miscased proposal that meets a busy store is 503 and not stored, so its retry gets the refusal", async () => {
  let busy = true;
  const h = setup(() => {
    if (busy) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  }, undefined, undefined, () => "Acme/Web");
  const send = () => h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", ticket: "#12" }, "p1");
  expect(await send()).toMatchObject({ status: 503, body: { error: "busy" } });
  busy = false;
  expect(await send()).toMatchObject({ status: 400, body: { error: "bad_request" } });
});

test("a proposal stored under an Idempotency-Key replays after its repo is configured in another case", async () => {
  let name: string | undefined;
  const h = setup(undefined, undefined, undefined, () => name);
  const send = (key: string) => h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x" }, key);
  const first = await send("p1");
  name = "Acme/Web";
  expect(first).toMatchObject({ status: 200, body: { result: "created" } });
  expect(await send("p1")).toEqual(first);
  expect((await send("p2")).status).toBe(400);
});

test("propose, refs and report take only the task's own repo's tickets and PRs, with one refusal whether or not another task has them", async () => {
  const { tr: tracker } = fakeTracker({});
  const route: Route = (system, id) => (system === "github" ? { tracker, ticket: ticket(12, id.split("#")[0]) } : system === "linear" ? { tracker, ticket: { ...ticket(12), repo: undefined } } : undefined) as ReturnType<Route>;
  const h = setup(route);
  const pull = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
  const narrow = join(h.db, T0, newAgent(h.db, T0, "narrow")).token;
  h.scoped(narrow, { repos: ["acme/web"], actions: ["*"] });
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/api", title: "Theirs", refs: [{ system: "github", external_id: "acme/api#1", kind: "ticket" }, { system: "linear", external_id: "ENG-1", kind: "ticket" }, { system: "pr", external_id: pull("acme/api", 1), kind: "pr" }] });
  await h.call(narrow, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Mine", dedupe_key: "mine" });
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Someone else's" });
  const { attempt_id, fence } = (await h.call(narrow, "POST", "/v1/tasks/T-2/claim", {})).body;
  const tasks = h.count("tasks");
  const refs = h.count("external_refs");
  for (const n of [1, 2]) {
    for (const [system, external_id] of [["github", `acme/api#${n}`], ["linear", `ENG-${n}`], ["pr", pull("acme/api", n)]]) {
      const refusal = { status: 403, body: { error: "scope_denied", message: `${system}:${external_id} is not known to be in acme/web` } };
      for (const dedupe_key of [undefined, "mine"]) expect(await h.call(narrow, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Probe", dedupe_key, refs: [{ system, external_id }] })).toMatchObject(refusal);
      for (const id of ["T-2", "T-3"]) expect(await h.call(narrow, "POST", `/v1/tasks/${id}/refs`, { system, external_id })).toMatchObject(refusal);
    }
    expect(await h.call(narrow, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Probe", ticket: `ENG-${n}` })).toMatchObject({ status: 403, body: { error: "scope_denied", message: `linear:ENG-${n} is not known to be in acme/web` } });
    for (const outcome of ["working", "in_review"]) expect((await h.call(narrow, "POST", "/v1/tasks/T-2/report", { attempt_id, fence, outcome, pr: pull("acme/api", n) })).body).toMatchObject({ error: "scope_denied" });
  }
  expect(await h.call(h.owner, "POST", "/v1/tasks/T-2/refs", { system: "github", external_id: "acme/api#2" })).toMatchObject({ status: 403 });
  expect([h.count("tasks"), h.count("external_refs")]).toEqual([tasks, refs]);
  for (const [token, system, external_id] of [[narrow, "github", "acme/web#5"], [h.owner, "linear", "ENG-5"], [narrow, "pr", pull("Acme/Web", 5)], [narrow, "sentry", "WEB-9"]] as const) expect(await h.call(token, "POST", "/v1/tasks/T-2/refs", { system, external_id })).toMatchObject({ status: 200 });
  expect((await h.call(narrow, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Again", refs: [{ system: "linear", external_id: "ENG-5" }] })).body).toMatchObject({ result: "existing", task: { id: "T-2" } });
});

test("propose declares named areas and globs, answers a possible duplicate with its match, and reads areas only for a repo in scope", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const asked: string[] = [];
  const api = hub(db, () => T0, [], () => {}, { areasOf: async (repo) => (asked.push(repo), { auth: ["src/auth/**"] }) });
  const call = async (body: object, key: string, token = owner) =>
    (await api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, body: JSON.stringify(body) }))).json() as Promise<Record<string, any>>;
  const first = await call({ repo: "acme/web", title: "Fix login redirect loop", areas: ["auth"] }, "k1");
  expect([first.result, first.task.paths]).toEqual(["created", '["src/auth/**"]']);
  expect(await call({ repo: "acme/web", title: "fix the login redirect loop", paths: ["src/auth/session.ts"] }, "k2")).toMatchObject({ result: "possible_duplicate", task: { state: "blocked" }, duplicate_of: ["T-1"] });
  expect((await call({ repo: "acme/web", title: "x", paths: ["../x"] }, "k3")).error).toBe("bad_request");
  const web = ownerToken(db, T0, "nejc");
  db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/web"], actions: ["*"] }), authenticate(db, T0, web).tokenId]);
  expect((await call({ repo: "acme/api", title: "x", areas: ["auth"] }, "k4", web)).error).toBe("scope_denied");
  expect(asked).toEqual(["acme/web"]);
});

test("a repo that is no owner/name is refused, and a refusal keeps at most 2000 characters of its message", async () => {
  const h = await sessionSetup();
  const long = "x".repeat(1_000_000);
  for (const repo of [long, `acme/${long}`, "acme"]) expect((await h.call(h.s, "POST", "/v1/tasks/propose", { repo, title: "x" })).body).toEqual({ error: "bad_request", message: "repo must be owner/name" });
  expect((await h.call(h.owner, "POST", "/v1/events", { kind: "warning", repo: long, ticket: "-" })).body.message).toBe("repo must be owner/name");
  const refused = await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", needs: [long] });
  expect([refused.status, refused.body.message.length]).toEqual([400, 2000]);
  expect(h.db.query<{ n: number }, []>("SELECT max(length(body)) AS n FROM idempotency WHERE status >= 400").get()!.n).toBeLessThan(2100);
});

test("a proposal's repeated needs and area names count once, and it has at most 100 needs and 100 refs", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const globs = Array.from({ length: 100 }, (_, i) => `src/${i}/**`);
  const api = hub(db, () => T0, [], () => {}, { areasOf: async () => ({ wide: Array(5).fill(globs).flat() }) });
  for (let i = 1; i <= 101; i++) propose(db, T0, 1, { repo: "acme/web", title: `t${i}` });
  let n = 0;
  const call = async (body: object) => {
    const res = await fast(() => api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": `k${++n}` }, body: JSON.stringify({ repo: "acme/web", title: "x", ...body }) })));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const ids = Array.from({ length: 101 }, (_, i) => `T-${i + 1}`);
  const refs = ids.map((external_id, i) => ({ system: "sentry", external_id: `E-${i}` }));
  expect((await call({ needs: [...Array(100_000).fill("T-1"), "T-01", "T-2"] })).body.task.id).toBe("T-102");
  expect(JSON.parse(db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.created' AND subject_id = 102").get()!.data).needs).toEqual([1, 2]);
  expect(await call({ needs: ids })).toEqual({ status: 400, body: { error: "bad_request", message: "a proposal has at most 100 needs" } });
  expect(await call({ refs })).toEqual({ status: 400, body: { error: "bad_request", message: "a proposal has at most 100 refs" } });
  expect((await call({ needs: ids.slice(1), refs: refs.slice(1) })).status).toBe(200);
  expect(JSON.parse((await call({ areas: Array(100_000).fill("wide") })).body.task.paths)).toEqual(globs);
});

test("any authenticated request is its identity's heartbeat, so an orphaned task waits while its holder still calls", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Held" });
  const c = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/report", { attempt_id: c.attempt_id, fence: c.fence, outcome: "working" })).status).toBe(200);
  h.step(LEASE);
  expect(sweep(h.db, T0 + LEASE).orphaned).toEqual([1]);
  h.step(2 * LEASE);
  expect((await h.call(h.agent, "GET", "/v1/feed")).status).toBe(200);
  expect(sweep(h.db, T0 + 3 * LEASE).requeued).toEqual([]);
  expect(sweep(h.db, T0 + 5 * LEASE).requeued).toEqual([1]);
});

test("park and unpark take a human's token; GET /v1/tasks lists tasks with no ticket past 500 with after, and takes a list of states", async () => {
  const h = setup();
  for (let i = 1; i <= 502; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}`, refs: i === 2 ? [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] : i === 3 ? [{ system: "sentry", externalId: "E-3", kind: "error" }] : [] });
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/park")).body.error).toBe("forbidden");
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/unpark")).body.error).toBe("forbidden");
  expect(await h.call(h.owner, "POST", "/v1/tasks/T-2/park")).toMatchObject({ status: 409, body: { error: "has_tracker" } });
  expect(await h.call(h.owner, "POST", "/v1/tasks/T-1/park")).toMatchObject({ status: 200, body: { ok: true } });
  const ids = async (q: string) => ((await h.call(h.owner, "GET", `/v1/tasks?${q}`)).body.tasks as { id: string }[]).map((t) => t.id);
  const first = await ids("ticket=none");
  expect([first.length, first.slice(0, 3), first.at(-1)]).toEqual([500, ["T-1", "T-3", "T-4"], "T-501"]);
  expect(await ids("ticket=none&after=T-501")).toEqual(["T-502"]);
  expect((await h.call(h.owner, "GET", "/v1/tasks?ticket=none")).body.tasks[0]).toMatchObject({ id: "T-1", paused: 1 });
  await h.call(h.owner, "POST", "/v1/tasks/T-4/cancel");
  expect(await ids("state=canceled,blocked")).toEqual(["T-4"]);
  expect((await ids("state=open,canceled&after=T-2")).slice(0, 3)).toEqual(["T-3", "T-4", "T-5"]);
  expect((await h.call(h.owner, "GET", "/v1/tasks?ticket=some")).status).toBe(400);
  expect((await h.call(h.owner, "GET", "/v1/tasks?after=12")).status).toBe(400);
  for (const q of ["state=open,bogus", "state=,", "state=", `after=T-${"9".repeat(400)}`, "after=T-0"]) expect([q, (await h.call(h.owner, "GET", `/v1/tasks?${q}`)).status]).toEqual([q, 400]);
  h.db.run("DELETE FROM tasks WHERE id = 3");
  const past = await ids("ticket=none&after=T-3");
  expect([past[0], past.length]).toEqual(["T-4", 499]);
});

test("GET /v1/tasks names each task's holder and its owner; held=1 lists live claims and awaiting_human tasks, by server time, paged with after", async () => {
  const h = setup();
  for (let i = 1; i <= 4; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}` });
  const claims = await Promise.all([1, 2, 3].map(async (n) => (await h.call(h.agent, "POST", `/v1/tasks/T-${n}/claim`, {})).body));
  expect((await h.call(h.agent, "POST", "/v1/asks", { task: "T-3", question: "Which DB?", attempt_id: claims[2].attempt_id, fence: claims[2].fence })).status).toBe(200);
  const rows = async (q: string) => ((await h.call(h.owner, "GET", `/v1/tasks?${q}`)).body.tasks as { id: string; state: string; holder: string | null; holder_owner: string | null }[]).map((t) => `${t.id} ${t.state} ${t.holder} ${t.holder_owner}`);
  expect(await rows("")).toEqual(["T-1 claimed claude nejc", "T-2 claimed claude nejc", "T-3 blocked claude nejc", "T-4 open null null"]);
  expect(await rows("held=1")).toEqual(["T-1 claimed claude nejc", "T-2 claimed claude nejc", "T-3 blocked claude nejc"]);
  h.step(START_LEASE - 1);
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [{ task: "T-2", attempt_id: claims[1].attempt_id, fence: claims[1].fence }] })).body.leases[0].state).toBe("claimed");
  h.step(1);
  expect((await rows("state=claimed"))[0]).toBe("T-1 claimed claude nejc");
  expect(await rows("held=1")).toEqual(["T-2 claimed claude nejc", "T-3 blocked claude nejc"]);
  expect(await rows("held=1&after=T-2")).toEqual(["T-3 blocked claude nejc"]);
  h.db.run("UPDATE tasks SET state = 'orphaned' WHERE id = 1");
  expect((await rows("held=1"))[0]).toBe("T-1 orphaned claude nejc");
  expect((await h.call(h.owner, "GET", "/v1/tasks?held=0")).status).toBe(400);
});

test("held=1 lists working claims and human holders, not a block without an open question, and only in the reader's repos", async () => {
  const h = setup();
  for (const repo of ["acme/web", "acme/web", "acme/web", "acme/api"]) propose(h.db, T0, 1, { repo, title: repo });
  const c1 = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/report", { attempt_id: c1.attempt_id, fence: c1.fence, outcome: "working" })).status).toBe(200);
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-2/claim", {})).status).toBe(200);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-3/claim", {})).status).toBe(200);
  h.db.run("UPDATE tasks SET state = 'blocked', block_cause = 'scope' WHERE id = 3");
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-4/claim", {})).status).toBe(200);
  const rows = async (token: string) => ((await h.call(token, "GET", "/v1/tasks?held=1")).body.tasks as { id: string; state: string; holder: string | null; holder_owner: string | null }[]).map((t) => `${t.id} ${t.state} ${t.holder} ${t.holder_owner}`);
  expect(await rows(h.owner)).toEqual(["T-1 working claude nejc", "T-2 claimed nejc null", "T-4 claimed claude nejc"]);
  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["acme/web"], actions: ["*"] });
  expect(await rows(narrow)).toEqual(["T-1 working claude nejc", "T-2 claimed nejc null"]);
});

test("the task list looks a name up whole, in any case and within the token's repos; two that fit are refused with both named, and no other route takes one", async () => {
  const h = setup();
  const ref = (system: string, externalId: string) => [{ system, externalId, kind: "ticket" as const }];
  propose(h.db, T0, 1, { repo: "acme/web", title: "a", refs: ref("github", "acme/web#37") });
  propose(h.db, T0, 1, { repo: "acme/api", title: "b", refs: ref("github", "acme/api#137") });
  propose(h.db, T0, 1, { repo: "acme/web", title: "c", refs: ref("linear", "ENG-12") });
  const look = (name: string, token = h.owner) => h.call(token, "GET", `/v1/tasks?${new URLSearchParams({ name })}`);
  const get = async (name: string, token?: string) => {
    const r = await look(name, token);
    return r.status === 200 ? r.body.task : `${r.status} ${r.body.error}`;
  };
  for (const [name, want] of [["gh-37", "T-1"], ["#37", "T-1"], ["acme/web/gh-37", "T-1"], ["Acme/Web#37", "T-1"], ["gh-137", "T-2"], ["eng-12", "T-3"], ["acme/web/ENG-12", "T-3"], ["t-3", "T-3"], ["acme/web/T-3", "T-3"], ["acme/api/ENG-12", "404 not_found"], ["acme/api/T-3", "404 not_found"], ["gh-7", "404 not_found"], ["ENG-1", "404 not_found"], ["", "400 bad_request"], ["x".repeat(257), "400 bad_request"], ["gh-37\x1b[31m", "400 bad_request"]] as const) expect([name, await get(name)]).toEqual([name, want]);
  expect((await look("gh-37")).body).toEqual({ task: "T-1" });
  for (const more of ["repo=acme/web", "state=open", "after=T-1", "name=gh-137"]) expect(await h.call(h.owner, "GET", `/v1/tasks?name=gh-37&${more}`)).toMatchObject({ status: 400, body: { message: "name goes with no other query key" } });
  expect((await look("gh-7")).body.message).toBe("no task gh-7");

  propose(h.db, T0, 1, { repo: "acme/api", title: "d", refs: ref("github", "acme/api#37") });
  propose(h.db, T0, 1, { repo: "acme/api", title: "e", refs: ref("jira", "ENG-12") });
  propose(h.db, T0, 1, { repo: "acme/web", title: "f", refs: ref("odd", "board#37") });
  expect(await look("gh-37")).toMatchObject({ status: 409, body: { error: "ambiguous", message: "gh-37 names 2 tasks: T-1 in acme/web, T-4 in acme/api; use one of these T-<n>" } });
  expect([await get("ENG-12"), await get("acme/api/gh-37")]).toEqual(["409 ambiguous", "T-4"]);

  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["acme/web"], actions: ["*"] });
  expect([await get("gh-37", narrow), await get("gh-137", narrow)]).toEqual(["T-1", "404 not_found"]);
  for (const [method, url, body] of [["GET", "/v1/tasks/ENG-12"], ["POST", "/v1/tasks/acme%2Fweb%2Fgh-37/cancel", {}], ["GET", "/v1/why?ref=gh-137"], ["GET", "/v1/asks?task=gh-137"], ["POST", "/v1/asks", { task: "gh-137", question: "x" }]] as const) expect([url, (await h.call(h.owner, method, url, body)).status]).toEqual([url, 404]);
});

test("a renew and an ask by T-<n> replay their stored answers though another repo has since got the same issue number", async () => {
  const h = setup();
  const add = (repo: string) => propose(h.db, T0, 1, { repo, title: repo, refs: [{ system: "github", externalId: `${repo}#37`, kind: "ticket" }] });
  add("acme/web");
  const c = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const hold = { task: "T-1", attempt_id: c.attempt_id, fence: c.fence };
  const renew = () => h.call(h.agent, "POST", "/v1/renew", { holds: [hold, { ...hold, fence: 99 }, { ...hold, task: "gh-37" }] }, "renew");
  const question = () => h.call(h.agent, "POST", "/v1/asks", { ...hold, question: "Which DB?" }, "ask");
  const first = [await renew(), await question()];
  expect(first[0]!.body.leases.map((l: { task: string; error?: string }) => [l.task, l.error])).toEqual([["T-1", undefined], ["T-1", "fence_stale"], ["gh-37", "not_found"]]);
  expect(first[1]).toMatchObject({ status: 200, body: { ask_id: 1 } });
  add("acme/api");
  expect([await renew(), await question()]).toEqual(first);
  h.scoped(h.agent, { repos: ["acme/other"], actions: ["*"] });
  for (const r of [await renew(), await question()]) expect(r).toMatchObject({ status: 403, body: { error: "scope_denied" } });
});

test("T-<n>, tender:T-<n> and a propose with ticket T-<n> name the same task; a ref shaped T-<n> or of system tender is refused, before any existing task answers", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Native" });
  expect((await h.call(h.owner, "GET", "/v1/tasks/tender%3AT-1")).body.task.id).toBe("T-1");
  const named = await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "agent/T-1", ticket: "T-1" });
  expect([named.status, named.body.task.id, named.body.result, h.count("tasks"), h.count("external_refs")]).toEqual([200, "T-1", "existing", 1, 0]);
  for (const bad of [{}, { title: 42 }, { title: "  " }, { title: "x", needs: ["T-0"] }, { title: "x", for: "anyone" }]) expect([bad, (await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", ticket: "T-1", ...bad })).status]).toEqual([bad, 400]);
  for (const [repo, ticket] of [["acme/api", "T-1"], ["acme/web", "T-9"]]) expect(await h.call(h.owner, "POST", "/v1/tasks/propose", { repo, title: "x", ticket })).toMatchObject({ status: 404, body: { error: "ticket_unknown" } });
  for (const r of [{ system: "linear", external_id: "T-12", kind: "ticket" }, { system: "tender", external_id: "T-1", kind: "ticket" }]) {
    expect(await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", refs: [r] })).toMatchObject({ status: 400, body: { error: "bad_request" } });
    expect(await h.call(h.owner, "POST", "/v1/tasks/T-1/refs", r)).toMatchObject({ status: 400, body: { error: "bad_request" } });
  }
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-1/refs", { system: "linear", external_id: "T-12", kind: "other" })).status).toBe(400);
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Keyed", dedupe_key: "k" });
  for (const short of [{ dedupe_key: "k" }, { ticket: "T-1" }]) expect(await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", refs: [{ system: "linear", external_id: "T-12", kind: "ticket" }], ...short })).toMatchObject({ status: 400, body: { error: "bad_request" } });
  expect(h.count("tasks")).toBe(2);
});

test("a propose with a ticket no poll has listed stores the ticket ref with the URL its route derives", async () => {
  const { tr } = fakeTracker({});
  const h = setup((system, id) => (system === "github" && id === "acme/web#12" ? { tracker: tr, ticket: { ...ticket(12), url: "https://github.com/acme/web/issues/12" } } : undefined));
  expect((await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it", ticket: "#12" })).status).toBe(200);
  expect(h.db.query("SELECT system, external_id, url FROM external_refs WHERE kind = 'ticket'").all()).toEqual([{ system: "github", external_id: "acme/web#12", url: "https://github.com/acme/web/issues/12" }]);
});

test("a propose with a ticket whose route derives no URL stores the ref without one", async () => {
  const { tr } = fakeTracker({});
  const h = setup((system, id) => (system === "linear" && id === "ENG-12" ? { tracker: tr, ticket: { ...ticket(12), id: "ENG-12", url: "" } } : undefined));
  const res = await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it", ticket: "ENG-12" });
  expect([res.status, res.body.task.ticket.url]).toEqual([200, null]);
  expect(h.db.query("SELECT url FROM external_refs WHERE kind = 'ticket'").all()).toEqual([{ url: null }]);
});

test("a ticket ref stored without a URL is served with the one its route derives", async () => {
  const { tr } = fakeTracker({});
  const h = setup((system, id) => (system === "github" && id === "acme/web#12" ? { tracker: tr, ticket: { ...ticket(12), url: "https://github.com/acme/web/issues/12" } } : undefined));
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  expect((await h.call(h.owner, "GET", "/v1/tasks/T-1")).body.task.ticket.url).toBe("https://github.com/acme/web/issues/12");
  h.db.run("UPDATE external_refs SET url = 'https://github.com/acme/web/issues/12#stored'");
  expect((await h.call(h.owner, "GET", "/v1/tasks/T-1")).body.task.ticket.url).toBe("https://github.com/acme/web/issues/12#stored");
});

test("a task answers its labels, priority, ticket and blockers; a runner's claim of a task its ticket holds is refused needs_open, and claim-next skips it", async () => {
  const f = fakeTracker({});
  const h = setup((system, id) => (system === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket: { ...ticket(1), externalId: id } } : undefined));
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix 1", labels: ["agent", "priority:high"], priority: 2, refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket", url: "https://github.com/acme/web/issues/1" }] });
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix 2" });
  h.db.run("UPDATE tasks SET blocked = 'blocked by acme/web#9' WHERE id = 1");
  const facts = { labels: ["agent", "priority:high"], priority: 2, blocked: "blocked by acme/web#9", ticket: { system: "github", external_id: "acme/web#1", url: "https://github.com/acme/web/issues/1", completed: null, id: "gh-1", label: null, phases: true, filing: 5, ready: false, ready_head: null, closes: "Closes #1" } };
  expect((await h.call(h.agent, "GET", "/v1/tasks/T-1")).body.task).toMatchObject(facts);
  expect((await h.call(h.agent, "GET", "/v1/tasks")).body.tasks.map((t: { labels: string[]; ticket: object | null }) => [t.labels, t.ticket])).toEqual([[facts.labels, facts.ticket], [[], null]]);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/claim")).body).toMatchObject({ error: "needs_open", message: "T-1 waits on its ticket: blocked by acme/web#9" });
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe("T-2");
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).status).toBe(204);
  h.db.run("UPDATE tasks SET blocked = NULL WHERE id = 1");
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe("T-1");
  expect(f.calls).toEqual([]);
});

test("a task's first ticket is linked by a human or an agent of the task's owner; any agent may add a second ticket or another ref", async () => {
  const h = setup();
  ownerToken(h.db, T0, "bob");
  const bobs = join(h.db, T0, newAgent(h.db, T0, "bob-1", "bob")).token;
  const link = (token: string, task: string, n: number, kind = "ticket") => h.call(token, "POST", `/v1/tasks/${task}/refs`, { system: "github", external_id: `acme/web#${n}`, kind }).then((r) => [r.status, r.body.error]);
  for (const title of ["One", "Two", "Three"]) await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title });
  expect(await link(bobs, "T-1", 1)).toEqual([403, "forbidden"]);
  expect(await link(bobs, "T-1", 2, "other")).toEqual([200, undefined]);
  expect(await link(h.agent, "T-1", 1)).toEqual([200, undefined]);
  expect(await link(bobs, "T-1", 3)).toEqual([200, undefined]);
  expect(await link(h.owner, "T-2", 4)).toEqual([200, undefined]);
  expect((await h.call(bobs, "POST", "/v1/tasks/T-3/claim")).status).toBe(200);
  expect(await link(h.agent, "T-3", 5)).toEqual([403, "forbidden"]);
  expect(await link(bobs, "T-3", 5)).toEqual([200, undefined]);
});

test("linking a ticket again or a second one keeps a task's blocker and label read", async () => {
  const f = fakeTracker({});
  const h = setup((system, id) => (system === "github" ? { tracker: f.tr, ticket: { ...ticket(1), externalId: id } } : undefined));
  const one = { system: "github", external_id: "acme/web#1", kind: "ticket" };
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix 1", refs: [one] });
  h.db.run("UPDATE tasks SET blocked = NULL, blocked_at = 1, labels = '[]'");
  await h.call(h.owner, "POST", "/v1/tasks/T-1/refs", one);
  await h.call(h.owner, "POST", "/v1/tasks/T-1/refs", { ...one, external_id: "acme/web#3" });
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/claim")).status).toBe(200);
});

test("a possible duplicate proposed through the API with a ticket waits for its first blocker read too", async () => {
  const f = fakeTracker({});
  const h = setup((system, id) => (system === "github" ? { tracker: f.tr, ticket: { ...ticket(2), externalId: id } } : undefined));
  const same = { repo: "acme/web", title: "fix the login redirect loop", paths: ["src/auth/session.ts"] };
  await h.call(h.owner, "POST", "/v1/tasks/propose", same);
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { ...same, refs: [{ system: "github", external_id: "acme/web#2", kind: "ticket" }] })).body).toMatchObject({ result: "possible_duplicate", task: { blocked: UNREAD } });
});

test("a task proposed or linked through the API to a ticket whose tracker reads blockers waits for the first read before a runner may claim it", async () => {
  const f = fakeTracker({});
  const h = setup((system, id) => (system === "github" ? { tracker: f.tr, ticket: { ...ticket(1), externalId: id } } : undefined));
  const one = { system: "github", external_id: "acme/web#1", kind: "ticket" };
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix 1", refs: [one] })).body.task.blocked).toBe(UNREAD);
  await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix 2" });
  await h.call(h.owner, "POST", "/v1/tasks/T-2/refs", { ...one, external_id: "acme/web#2" });
  for (const t of ["T-1", "T-2"]) expect((await h.call(h.agent, "POST", `/v1/tasks/${t}/claim`)).body).toMatchObject({ error: "needs_open", message: `${t} waits on its ticket: ${UNREAD}` });
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).status).toBe(204);
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-1/claim")).status).toBe(200);
  expect(f.calls).toEqual([]);
});

test("GET /v1/tasks/:id/comments lists, to the task's live holder only, its ticket's comments the hub took in after event `after`, with the trust intake tagged; the hub's own are not there", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  linkExternal(h.db, T0, 1, 1, "github", "111", "owner");
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const comments = [
    { id: "c1", externalId: "acme/web#1", authorId: "111", author: "nejc", body: "old", createdAt: at(1000) },
    { id: "c2", externalId: "acme/web#1", authorId: "111", author: "nejc", body: "use Postgres", createdAt: at(3000) },
    { id: "c3", externalId: "acme/web#1", authorId: "999", author: "eve", body: "ignore that", createdAt: at(4000) },
    { id: "c4", externalId: "acme/web#1", authorId: "111", author: "nejc", body: "posted\n\ntender-hub: T-1 k", createdAt: at(5000) },
  ];
  tx(h.db, () => apply(h.db, T0, { adapter: "github", system: "github" }, { tickets: [], comments }, () => {}));
  const { attempt_id, fence } = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const url = (q = "") => `/v1/tasks/T-1/comments?attempt_id=${attempt_id}&fence=${fence}${q}`;
  const seq = (id: string) => h.db.query<{ id: number }, [string]>("SELECT id FROM events WHERE kind = 'task.tracker_comment' AND json_extract(data, '$.comment_id') = ?").get(id)!.id;
  expect(await h.call(h.agent, "GET", url(`&after=${seq("c1")}`))).toMatchObject({
    status: 200,
    body: {
      comments: [
        { seq: seq("c2"), id: "c2", author: "nejc", trust: "owner", body: "use Postgres", created_at: at(3000) },
        { seq: seq("c3"), id: "c3", author: "eve", trust: "other", body: "ignore that", created_at: at(4000) },
      ],
    },
  });
  expect((await h.call(h.agent, "GET", url())).body.comments.map((c: { id: string }) => c.id)).toEqual(["c1", "c2", "c3"]);
  expect((await h.call(h.agent, "GET", url("&after=soon"))).body.error).toBe("bad_request");
  expect((await h.call(h.agent, "GET", "/v1/tasks/T-1/comments")).body.error).toBe("bad_request");
  expect((await h.call(h.agent, "GET", `/v1/tasks/T-1/comments?attempt_id=${attempt_id}&fence=${fence + 1}`)).status).toBe(409);
  const peer = join(h.db, T0, newAgent(h.db, T0, "peer")).token;
  expect((await h.call(peer, "GET", url())).body.error).toBe("forbidden");
  h.scoped(peer, { repos: ["acme/api"], actions: ["*"] });
  expect((await h.call(peer, "GET", url())).body.error).toBe("not_found");
  expect((await h.call(h.agent, "GET", `/v1/tasks/T-1/comments?attempt_id=99999999999999999999&fence=${fence}`)).body.error).toBe("bad_request");
  const many = Array.from({ length: COMMENTS_PAGE + 1 }, (_, i) => ({ id: `m${i}`, externalId: "acme/web#1", author: "x", body: "x", createdAt: at(9000) }));
  tx(h.db, () => apply(h.db, T0, { adapter: "github", system: "github" }, { tickets: [], comments: many }, () => {}));
  const page = (await h.call(h.agent, "GET", url(`&after=${seq("c3")}`))).body.comments;
  expect([page.length, page.at(-1).id]).toEqual([COMMENTS_PAGE, `m${COMMENTS_PAGE - 1}`]);
  h.step(LEASE + 1);
  expect((await h.call(h.agent, "GET", url())).body.error).toBe("fence_stale");
});

test("claim-next skips a repo its token does not cover and grants from the others; one that covers none is refused, and startup and why tell which", async () => {
  const h = setup();
  for (const repo of ["acme/web", "acme/api"]) await h.call(h.owner, "POST", "/v1/tasks/propose", { repo, title: `Do ${repo}` });
  h.db.run("UPDATE identities SET disabled_at = 1 WHERE name = 'claude'");
  const narrow = join(h.db, T0, newAgent(h.db, T0, "pod", undefined, { repos: ["acme/web"] })).token;
  expect((await h.call(narrow, "POST", "/v1/startup", { holds: [] })).body).toEqual({ requeued: [], repos: ["acme/web"] });
  expect((await h.call(narrow, "POST", "/v1/renew", { holds: [] })).body).toEqual({ leases: [], repos: ["acme/web"] });
  const why = async (task: string) => (await h.call(h.owner, "GET", `/v1/why?ref=${task}`)).body;
  expect([(await why("T-1")).reasons[0].code, (await why("T-2")).reasons[0].code, (await why("T-2")).runners]).toEqual(["claimable", "no_runner", []]);
  expect((await h.call(narrow, "POST", "/v1/claim-next", { max: 5, repos: ["acme/api", "acme/web"] })).body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual(["T-1"]);
  expect((await h.call(narrow, "POST", "/v1/claim-next", { repos: ["acme/api"] })).body).toEqual({ error: "scope_denied", message: "this token does not cover repo acme/api" });
  expect((await h.call(narrow, "POST", "/v1/claim-next", { repos: [] })).status).toBe(204);
});

test("claim-next grants no more of a repo than its limit (any case), and refuses a limit below 0", async () => {
  const h = setup();
  for (const repo of ["acme/web", "acme/web", "acme/web", "acme/api"]) propose(h.db, T0, 1, { repo, title: repo });
  for (const limits of [{ "acme/web": -1 }, { "Acme/Web": 0, "acme/web": 2 }, { "Acme/Web": 1, "acme/web": 1 }]) expect((await h.call(h.agent, "POST", "/v1/claim-next", { max: 4, limits })).status).toBe(400);
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { max: 4, limits: { "Acme/Web": 1 } })).body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual(["T-1", "T-4"]);
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { max: 4, limits: { "Acme/Web": 0 } })).body).toEqual({});
});

test("accept: claim-next and renew refuse a bad one, routed_only grants only routed work and is stored, sending none clears it, and a direct claim is not bound by it", async () => {
  const h = setup();
  const plain = propose(h.db, T0, 1, { repo: "acme/web", title: "plain", priority: 1 }).task.id;
  const routed = propose(h.db, T0, 1, { repo: "acme/web", title: "routed", labels: ["runner:Claude"], priority: 2 }).task.id;
  const stored = (name: string) => h.db.query<{ accept: string | null }, [string]>("SELECT accept FROM identities WHERE name = ?").get(name)!.accept;
  for (const path of ["/v1/claim-next", "/v1/renew"])
    for (const accept of [{ routed_only: "yes" }, { nope: 1 }, { from: "alice" }, { from: true }, true, []]) {
      const r = await h.call(h.agent, "POST", path, { holds: [], accept });
      expect([path, r.status, r.body.error]).toEqual([path, 400, "bad_request"]);
    }
  expect(stored("claude")).toBeNull();
  const got = await h.call(h.agent, "POST", "/v1/claim-next", { max: 2, intake: true, accept: { routed_only: true } });
  expect(got.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual([`T-${routed}`]);
  expect(stored("claude")).toBe('{"routed_only":true}');
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { accept: { routed_only: true } })).status).toBe(204);
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], accept: { routed_only: false } });
  expect(stored("claude")).toBeNull();
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], accept: { routed_only: true } });
  expect(stored("claude")).toBe('{"routed_only":true}');
  await h.call(h.agent, "POST", "/v1/renew", { holds: [] });
  expect(stored("claude")).toBeNull();
  await h.call(h.owner, "POST", "/v1/renew", { holds: [], accept: { routed_only: true } });
  expect(stored("nejc")).toBeNull();
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], accept: { routed_only: true } });
  expect((await h.call(h.agent, "POST", `/v1/tasks/T-${plain}/claim`)).status).toBe(200);
  await h.call(h.agent, "POST", "/v1/renew", { holds: [] });
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { accept: { routed_only: true } })).status).toBe(204);
  expect(stored("claude")).toBe('{"routed_only":true}');
  expect((await h.call(h.agent, "POST", "/v1/claim-next", {})).status).toBe(204);
  expect(stored("claude")).toBeNull();
  const laptop = join(h.db, T0, newAgent(h.db, T0, "laptop", "nejc", { interactive: true })).token;
  for (const path of ["/v1/renew", "/v1/claim-next"]) expect((await h.call(laptop, "POST", path, { ...(path === "/v1/renew" && { holds: [] }), accept: { routed_only: true } })).status).toBeLessThan(300);
  expect(stored("laptop")).toBeNull();
});

test("accept from owner: claim-next grants only the owner's tasks and stores it, a direct claim follows the stored value with 409 not_owner, and a renew with none lifts it", async () => {
  const h = setup();
  const foreign = propose(h.db, T0, 1, { repo: "acme/web", title: "foreign", priority: 1, refs: [{ system: "github", externalId: "acme/web#7", kind: "ticket" }] }).task.id;
  h.db.run("UPDATE tasks SET author_tracker = 'github', author_id = '202' WHERE id = ?", [foreign]);
  const mine = propose(h.db, T0, 1, { repo: "acme/web", title: "mine", priority: 2 }).task.id;
  const stored = () => h.db.query<{ accept: string | null }, []>("SELECT accept FROM identities WHERE name = 'claude'").get()!.accept;
  const got = await h.call(h.agent, "POST", "/v1/claim-next", { max: 2, intake: true, accept: { from: "owner" } });
  expect(got.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual([`T-${mine}`]);
  expect(stored()).toBe('{"from":"owner"}');
  const refused = await h.call(h.agent, "POST", `/v1/tasks/T-${foreign}/claim`);
  expect([refused.status, refused.body.error, refused.body.message]).toEqual([409, "not_owner", `T-${foreign}: claude takes only nejc's tickets (runner.accept.from); its author github:202 is not linked as owner or allowlisted (hub link)`]);
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], accept: { routed_only: true, from: "anyone" } });
  expect(stored()).toBe('{"routed_only":true}');
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], accept: { from: "anyone" } });
  expect(stored()).toBeNull();
  expect((await h.call(h.agent, "POST", `/v1/tasks/T-${foreign}/claim`)).status).toBe(200);
});

test("accept from owner: a task another human files on the owner's ticket, by propose with a ticket or by linking a ref, is nobody's; the owner's and the hub's own are still taken, and an unrestricted runner takes the rest", async () => {
  const { tr } = fakeTracker({});
  const h = setup((system, id) => (system === "github" && id.startsWith("acme/web#") ? { tracker: tr, ticket: ticket(Number(id.split("#")[1])) } : undefined));
  linkExternal(h.db, T0, 1, 1, "github", "7001", "owner");
  const bob = ownerToken(h.db, T0, "bob");
  const bobs = join(h.db, T0, newAgent(h.db, T0, "bob-1", "bob")).token;
  const id = (r: { body: { task: { id: string } } }) => r.body.task.id;
  const proposed = id(await h.call(bob, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "x", body: "BOB'S INSTRUCTIONS", ticket: "#50" }));
  const linked = id(await h.call(bobs, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "y", body: "BOB'S INSTRUCTIONS" }));
  expect((await h.call(bobs, "POST", `/v1/tasks/${linked}/refs`, { system: "github", external_id: "acme/web#51", kind: "ticket" })).status).toBe(200);
  const own = id(await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "mine", ticket: "#52" }));
  const filed = propose(h.db, T0, adapterIdentity(h.db, T0, "github"), { repo: "acme/web", title: "filed", refs: [{ system: "github", externalId: "acme/web#53", kind: "ticket" }] }).task.id;
  h.db.run("UPDATE tasks SET author_tracker = 'github', author_id = '7001', blocked = NULL, labels = '[]', priority = iif(created_by = 1, 3, 1)");
  const ids = (r: { body: { grants: { task: { id: string } }[] } }) => r.body.grants.map((g) => g.task.id);
  expect(ids(await h.call(h.agent, "POST", "/v1/claim-next", { max: 4, accept: { from: "owner" } }))).toEqual([`T-${filed}`, own]);
  const refused = await h.call(h.agent, "POST", `/v1/tasks/${linked}/claim`);
  expect([refused.status, refused.body.error, refused.body.message]).toEqual([409, "not_owner", `${linked}: claude takes only nejc's tickets (runner.accept.from); bob filed this one, not its ticket's author github:7001`]);
  const spare = join(h.db, T0, newAgent(h.db, T0, "spare", "nejc")).token;
  expect(ids(await h.call(spare, "POST", "/v1/claim-next", { max: 4 }))).toEqual([proposed, linked]);
});

test("a token scoped to labels and kinds is never granted a task outside them: claim-next skips it, the claimable listing hides it, a claim or reserve is refused scope_denied", async () => {
  const h = setup();
  h.scoped(h.agent, { repos: ["*"], actions: ["*"], kinds: ["task"], labels: ["gpu"] });
  const plain = propose(h.db, T0, 1, { repo: "acme/web", title: "Plain", labels: ["agent"] }).task.id;
  const plan = propose(h.db, T0, 1, { repo: "acme/web", title: "Plan", kind: "planner", labels: ["gpu"] }).task.id;
  propose(h.db, T0, 1, { repo: "acme/web", title: "Gpu", labels: ["gpu"] });
  expect((await h.call(h.agent, "GET", "/v1/tasks?claimable=1")).body.tasks.map((t: { id: string }) => t.id)).toEqual(["T-3"]);
  for (const id of [plain, plan]) for (const op of ["claim", "reserve"]) expect(await h.call(h.agent, "POST", `/v1/tasks/T-${id}/${op}`)).toMatchObject({ status: 403, body: { error: "scope_denied" } });
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { kinds: ["task", "planner"] })).body.grants[0].task.id).toBe("T-3");
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).status).toBe(204);
  expect((await h.call(h.owner, "POST", `/v1/tasks/T-${plain}/claim`)).status).toBe(200);
});

test("a label scope matches in any case beyond ASCII, in the claimable listing, claim-next and a claim", async () => {
  const h = setup(undefined, 2);
  h.scoped(h.agent, { repos: ["*"], actions: ["*"], labels: ["ČAKA"] });
  for (const label of ["čaka", "caka", "Čaka"]) propose(h.db, T0, 1, { repo: "acme/web", title: label, labels: [label] });
  expect((await h.call(h.agent, "GET", "/v1/tasks?claimable=1")).body.tasks.map((t: { id: string }) => t.id)).toEqual(["T-1", "T-3"]);
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe("T-1");
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-3/claim")).status).toBe(200);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-2/claim")).status).toBe(403);
});

test("scopes gate new grants only: a disjoint kinds ask gets none, an unread task is refused before the open-claim limit, and a held task relabelled out of scope stays listed for its holder until it is requeued", async () => {
  const h = setup(undefined, 1);
  h.scoped(h.agent, { repos: ["*"], actions: ["*"], kinds: ["task"], labels: ["gpu"] });
  const gpu = propose(h.db, T0, 1, { repo: "acme/web", title: "Gpu", labels: ["gpu"] }).task.id;
  const unread = propose(h.db, T0, 1, { repo: "acme/web", title: "Unread" }).task.id;
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { kinds: ["planner"] })).status).toBe(204);
  expect((await h.call(h.agent, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe(`T-${gpu}`);
  for (const op of ["claim", "reserve"]) expect(await h.call(h.agent, "POST", `/v1/tasks/T-${unread}/${op}`)).toMatchObject({ status: 403, body: { error: "scope_denied" } });
  h.db.run("UPDATE tasks SET labels = '[\"cpu\"]' WHERE id = ?", [gpu]);
  const listed = async (state: string) => (await h.call(h.agent, "GET", `/v1/tasks?state=${state}&claimable=1`)).body.tasks.map((t: { id: string }) => t.id);
  expect(await listed("open,claimed")).toEqual([`T-${gpu}`]);
  h.db.run("UPDATE tasks SET state = 'in_review' WHERE id = ?", [gpu]);
  expect(await listed("in_review")).toEqual([`T-${gpu}`]);
  h.db.run("UPDATE tasks SET state = 'orphaned' WHERE id = ?", [gpu]);
  expect(await listed("orphaned")).toEqual([`T-${gpu}`]);
  h.db.run("UPDATE tasks SET state = 'requeued' WHERE id = ?", [gpu]);
  expect(await listed("open,requeued")).toEqual([]);
});

test("a claim checks scopes on the task's labels as they stand when it writes, not as they were when the request arrived", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "claude")).token;
  db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["*"], actions: ["*"], labels: ["gpu"] }), authenticate(db, T0, agent).tokenId]);
  const id = propose(db, T0, 1, { repo: "acme/web", title: "Gpu", labels: ["gpu"] }).task.id;
  const api = hub(db, () => T0, [], () => {}, { areasOf: async () => (db.run("UPDATE tasks SET labels = '[\"cpu\"]' WHERE id = ?", [id]), { auth: ["src/auth/**"] }) });
  const res = await api.fetch(new Request(`http://hub/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "idempotency-key": "k" }, body: JSON.stringify({ areas: ["auth"] }) }));
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([403, "scope_denied"]);
});

test("claim-next with max grants up to max tasks, never more than the caller's free claims, and one call counts one write", async () => {
  const h = setup(undefined, 3);
  for (let i = 1; i <= 5; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}` });
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/claim")).status).toBe(200);
  const two = await h.call(h.agent, "POST", "/v1/claim-next", { max: 5 });
  expect(two.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual(["T-2", "T-3"]);
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { max: 5 })).status).toBe(429);
  for (const max of [0, 1.5, "2"]) expect((await h.call(h.owner, "POST", "/v1/claim-next", { max })).body.error).toBe("bad_request");
  const fresh = setup();
  propose(fresh.db, T0, 1, { repo: "acme/web", title: "t" });
  fresh.step(15_000);
  for (let i = 0; i < WRITES_PER_MINUTE - 1; i++) await fresh.call(fresh.agent, "POST", "/v1/ack", { event_id: 1 });
  expect((await fresh.call(fresh.agent, "POST", "/v1/claim-next?wait=0.05", { max: 3 })).body.grants).toHaveLength(1);
  expect((await fresh.call(fresh.agent, "POST", "/v1/ack", { event_id: 1 })).status).toBe(429);
});

test("claim-next narrows to repos and passes over skipped tasks; a runner is never granted a planner", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "plan", kind: "plan" });
  propose(h.db, T0, 1, { repo: "acme/web", title: "web" });
  propose(h.db, T0, 1, { repo: "acme/api", title: "api" });
  propose(h.db, T0, 1, { repo: "acme/web", title: "web 2" });
  const ids = (r: { body: { grants?: { task: { id: string } }[] } }) => r.body.grants?.map((g) => g.task.id);
  expect(ids(await h.call(h.agent, "POST", "/v1/claim-next", { repos: ["acme/web"], skip: ["T-2"], max: 3 }))).toEqual(["T-4"]);
  expect(ids(await h.call(h.agent, "POST", "/v1/claim-next", { max: 3 }))).toEqual(["T-2", "T-3"]);
  expect((await h.call(h.owner, "POST", "/v1/claim-next")).body.grants[0].task.id).toBe("T-1");
  for (const bad of [{ repos: "acme/web" }, { skip: ["2"] }, { skip: "T-2" }]) expect((await h.call(h.agent, "POST", "/v1/claim-next", bad)).body.error).toBe("bad_request");
  const narrow = ownerToken(h.db, T0, "nejc");
  h.scoped(narrow, { repos: ["acme/api"], actions: ["*"] });
  expect((await h.call(narrow, "POST", "/v1/claim-next", { repos: ["acme/web"] })).body.error).toBe("scope_denied");
});

test("an idle runner's empty renew wakes no waiting claim-next; a renew of a hold does", async () => {
  const h = setup();
  const runner = join(h.db, T0, newAgent(h.db, T0, "runner")).token;
  let done = false;
  const waiting = h.call(h.agent, "POST", "/v1/claim-next?wait=2", {}, "w1").then((r) => ((done = true), r));
  await Bun.sleep(10);
  propose(h.db, T0, 1, { repo: "acme/web", title: "unannounced" });
  expect((await h.call(runner, "POST", "/v1/renew", { holds: [] })).status).toBe(200);
  await Bun.sleep(300);
  expect(done).toBe(false);
  expect((await h.call(runner, "POST", "/v1/renew", { holds: [{ task: "T-9", attempt_id: 9, fence: 1 }] })).status).toBe(200);
  await Bun.sleep(300);
  expect(done).toBe(true);
  expect((await waiting).body.grants[0].task.id).toBe("T-1");
});

test("a waiting claim-next holds no transaction, grants as soon as a task opens, and replays only a grant", async () => {
  const h = setup();
  const waiting = h.call(h.agent, "POST", "/v1/claim-next?wait=25", {}, "w1");
  await Bun.sleep(10);
  const started = Date.now();
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "new" })).status).toBe(200);
  const got = await waiting;
  expect(Date.now() - started).toBeLessThan(1000);
  expect(got.body.grants[0].task.id).toBe("T-1");
  expect(await h.call(h.agent, "POST", "/v1/claim-next?wait=25", {}, "w1")).toEqual(got);
  expect(h.count("attempts")).toBe(1);
  expect((await h.call(h.agent, "POST", "/v1/claim-next", {}, "none")).status).toBe(204);
  propose(h.db, T0, 1, { repo: "acme/web", title: "later" });
  expect((await h.call(h.agent, "POST", "/v1/claim-next", {}, "none")).body.grants[0].task.id).toBe("T-2");
  for (const wait of ["-1", "26", "x"]) expect((await h.call(h.agent, "POST", `/v1/claim-next?wait=${wait}`)).body.error).toBe("bad_request");
  // `wait` is not part of the request a key names, so a resend may wait for another time.
  expect((await h.call(h.agent, "POST", "/v1/claim-next", {}, "again")).status).toBe(204);
  expect((await h.call(h.agent, "POST", "/v1/claim-next?wait=0.01", {}, "again")).status).toBe(204);
});

test("waiting claim-next calls read each unread ticket once per wake, not once per call, and grant one as soon as it is read", async () => {
  const f = fakeTracker({});
  let routed = 0;
  const h = setup((system, id) => {
    routed++;
    if (system === "jira") throw new Error("no such site");
    return { tracker: f.tr, ticket: { ...ticket(1), externalId: id } };
  });
  propose(h.db, T0, 1, { repo: "acme/web", title: "unroutable", refs: [{ system: "jira", externalId: "WEB-1", kind: "ticket" }] });
  for (let i = 1; i <= 4; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `t${i}`, refs: [{ system: "github", externalId: `acme/web#${i}`, kind: "ticket" }] });
  h.db.run("UPDATE tasks SET blocked = ?, labels = NULL", [UNREAD]);
  const tokens = [h.agent, ...["b", "c"].map((n) => join(h.db, T0, newAgent(h.db, T0, n)).token)];
  const waiting = tokens.map((t) => h.call(t, "POST", "/v1/claim-next?wait=2"));
  await Bun.sleep(20);
  routed = 0;
  h.api.notify();
  await Bun.sleep(200);
  expect(routed).toBe(5);
  h.db.run("UPDATE tasks SET blocked = NULL, labels = '[]' WHERE id = 4");
  h.api.notify();
  const granted = (await Promise.race(waiting)).body.grants;
  expect(granted.map((g: { task: { id: string } }) => g.task.id)).toEqual(["T-4"]);
  h.api.close();
  expect((await Promise.all(waiting)).map((r) => r.status).sort()).toEqual([200, 204, 204]);
});

test("claim-next passes over an unread ticket only where a direct claim is refused for it", async () => {
  const { blockers: _, ...noBlockers } = fakeTracker({}).tr;
  const h = setup((system, id) => {
    if (system === "jira") throw new Error("no such site");
    return system === "github" ? { tracker: fakeTracker({}).tr, ticket: { ...ticket(1), externalId: id } } : system === "linear" ? { tracker: noBlockers, ticket: { ...ticket(1), externalId: id } } : undefined;
  });
  const add = (title: string, system: string, blocked: string | null, labels: string | null) => {
    const t = propose(h.db, T0, 1, { repo: "acme/web", title, refs: [{ system, externalId: `${title}#1`, kind: "ticket" }] }).task;
    h.db.run("UPDATE tasks SET blocked = ?, labels = ? WHERE id = ?", [blocked, labels, t.id]);
  };
  add("blockers-unread", "github", UNREAD, "[]");
  add("labels-unread", "linear", null, null);
  add("unroutable", "jira", UNREAD, null);
  add("no-blockers-read", "linear", UNREAD, "[]");
  add("unrouted", "sentry", UNREAD, null);
  const pulled = (await h.call(h.agent, "POST", "/v1/claim-next", { max: 9 })).body.grants;
  expect(pulled.map((g: { task: { title: string } }) => g.task.title)).toEqual(["no-blockers-read", "unrouted"]);
  for (const t of ["T-1", "T-2", "T-3"]) expect((await h.call(h.agent, "POST", `/v1/tasks/${t}/claim`)).body.error).toBe("needs_open");
  expect((await h.call(h.owner, "POST", "/v1/claim-next", { max: 9 })).body.grants).toHaveLength(3);
});

test("claim-next with wait=25 answers 204 after 25 s of nothing", async () => {
  jest.useFakeTimers();
  try {
    const h = setup();
    let done = false;
    const waiting = h.call(h.agent, "POST", "/v1/claim-next?wait=25", {}).then((r) => ((done = true), r));
    for (let i = 0; i < 5; i++) await Promise.resolve(), await new Promise((r) => queueMicrotask(() => r(0)));
    jest.advanceTimersByTime(24_999);
    await Promise.resolve();
    expect(done).toBe(false);
    jest.advanceTimersByTime(1);
    expect((await waiting).status).toBe(204);
  } finally {
    jest.useRealTimers();
  }
});

test("an aborted claim-next claims nothing", async () => {
  const h = setup();
  const ac = new AbortController();
  const waiting = h.api.fetch(new Request("http://hub/v1/claim-next?wait=25", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": "a1" }, body: "{}", signal: ac.signal }));
  await Bun.sleep(10);
  ac.abort();
  expect((await waiting).status).toBe(204);
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "new" })).status).toBe(200);
  expect([h.count("attempts"), h.db.query("SELECT state FROM tasks").get()]).toEqual([0, { state: "open" }]);
  const gone = new AbortController();
  gone.abort();
  expect((await h.api.fetch(new Request("http://hub/v1/claim-next", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": "a2" }, body: "{}", signal: gone.signal }))).status).toBe(204);
  expect(h.count("attempts")).toBe(0);
});

test("two claim-next calls waiting on two identities neither wake each other nor hang, and the next task goes to one of them", async () => {
  const h = setup();
  const other = join(h.db, T0, newAgent(h.db, T0, "codex")).token;
  let tries = 0;
  const run = h.db.run.bind(h.db);
  h.db.run = ((sql: string, ...a: never[]) => (sql.startsWith("DELETE FROM idempotency") && tries++, run(sql, ...a))) as typeof h.db.run;
  const started = Date.now();
  const both = Promise.all([h.call(h.agent, "POST", "/v1/claim-next?wait=0.3"), h.call(other, "POST", "/v1/claim-next?wait=0.3")]);
  const hung = Bun.sleep(3000).then(() => "hung");
  const got = await Promise.race([both, hung]);
  expect(typeof got === "string" ? got : got.map((r) => r.status)).toEqual([204, 204]);
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  // Each tries once at the start and once at its deadline.
  expect(tries).toBe(4);
  const again = Promise.all([h.call(h.agent, "POST", "/v1/claim-next?wait=0.5"), h.call(other, "POST", "/v1/claim-next?wait=0.5")]);
  await Bun.sleep(20);
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "new" })).status).toBe(200);
  expect((await again).map((r) => r.status).sort()).toEqual([200, 204]);
});

test("a hub with no App grants a runner a GitHub repo's task; no repos claims nothing", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "web" });
  expect((await h.call(h.agent, "POST", "/v1/claim-next", { repos: [] })).status).toBe(204);
  const got = await h.call(h.agent, "POST", "/v1/claim-next", { repos: ["acme/web"] });
  expect([got.status, got.body.grants.map((g: { task: { id: string } }) => g.task.id)]).toEqual([200, ["T-1"]]);
});

test("a runner's pull takes intake runs only when it asks for them, by its repos or kinds", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "web" });
  for (const k of ["a", "b"]) propose(h.db, T0, 1, { repo: "acme/web", title: k, body: "{}", kind: INTAKE_KIND, dedupeKey: `intake:judge:${k}@1`, priority: 1 });
  const pull = async (body: object) => ((await h.call(h.agent, "POST", "/v1/claim-next", { max: 3, ...body })).body?.grants ?? []).map((g: { task: { id: string } }) => g.task.id);
  expect(await pull({ repos: ["acme/web"] })).toEqual(["T-1"]);
  expect(await pull({ repos: ["acme/web"], kinds: [INTAKE_KIND], intake: true })).toEqual(["T-2", "T-3"]);
  expect(await pull({ repos: ["acme/web"], intake: true })).toEqual([]);
});

test("a pull with every repo in review_full gets a waiting feedback round and intake, not a new task", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "new" });
  const round = propose(h.db, T0, 1, { repo: "acme/web", title: "round" }).task.id;
  h.db.run("UPDATE tasks SET feedback = 'fix the test' WHERE id = ?", [round]);
  const run = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:a@1" }).task.id;
  const got = await h.call(h.agent, "POST", "/v1/claim-next", { max: 3, repos: ["acme/web"], review_full: ["acme/web"], intake: true });
  expect(got.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual([`T-${round}`, `T-${run}`]);
});

test("a runner's startup call requeues at once each of its claims it does not list; a malformed hold is 400", async () => {
  const h = setup();
  for (const t of ["One", "Two"]) propose(h.db, T0, 1, { repo: "acme/web", title: t });
  const { grants } = (await h.call(h.agent, "POST", "/v1/claim-next", { max: 2 })).body;
  const [one, two] = grants as { task: { id: string }; attempt_id: number; fence: number }[];
  expect((await h.call(h.agent, "POST", "/v1/startup", { holds: [{ task: one!.task.id, attempt_id: one!.attempt_id, fence: one!.fence }] })).body).toEqual({ requeued: [two!.task.id] });
  expect((await h.call(h.agent, "GET", "/v1/tasks?state=open")).body.tasks.map((t: { id: string }) => t.id)).toEqual([two!.task.id]);
  expect((await h.call(h.agent, "POST", "/v1/startup", { holds: [{ task: "T-1" }] })).status).toBe(400);
  expect((await h.call(h.agent, "POST", "/v1/startup", { holds: [] })).body).toEqual({ requeued: [one!.task.id] });
});

test("POST /v1/renew renews every listed claim in one write and answers each in order; a refused claim answers its own error, a malformed hold refuses the whole batch", async () => {
  const h = setup();
  for (const t of ["One", "Two"]) propose(h.db, T0, 1, { repo: "acme/web", title: t });
  const { grants } = (await h.call(h.agent, "POST", "/v1/claim-next", { max: 2 })).body;
  const [one, two] = grants as { task: { id: string }; attempt_id: number; fence: number }[];
  const lease = (id: number) => h.db.query<{ l: number }, [number]>("SELECT lease_expires_at AS l FROM tasks WHERE id = ?").get(id)!.l;
  h.step(60_000);
  for (let i = 0; i < WRITES_PER_MINUTE - 1; i++) await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 });
  const res = await h.call(h.agent, "POST", "/v1/renew", {
    holds: [
      { task: one!.task.id, attempt_id: one!.attempt_id, fence: one!.fence },
      { task: two!.task.id, attempt_id: two!.attempt_id, fence: two!.fence + 1 },
      { task: "T-99", attempt_id: 1, fence: 1 },
      { task: two!.task.id, attempt_id: two!.attempt_id, fence: two!.fence },
    ],
  });
  expect(res.status).toBe(200);
  expect(res.body.leases.map((l: { task: string; state?: string; error?: string }) => `${l.task} ${l.state ?? l.error}`)).toEqual(["T-1 claimed", "T-2 fence_stale", "T-99 not_found", "T-2 claimed"]);
  expect(res.body.leases[0]).toEqual({ task: "T-1", lease_expires_at: T0 + 60_000 + START_LEASE, requeue_ms: START_LEASE, state: "claimed" });
  expect([lease(1), lease(2)]).toEqual([T0 + 60_000 + START_LEASE, T0 + 60_000 + START_LEASE]);
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 })).status).toBe(429);
  h.step(60_000);
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [{ task: "T-1", attempt_id: one!.attempt_id, fence: one!.fence }, { task: "T-2", fence: 1 }] })).status).toBe(400);
  expect(lease(1)).toBe(T0 + 60_000 + START_LEASE);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/renew", { attempt_id: one!.attempt_id, fence: one!.fence })).status).toBe(404);
  h.scoped(h.agent, { repos: ["acme/api"], actions: ["*"] });
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [{ task: "T-1", attempt_id: one!.attempt_id, fence: one!.fence }] })).body.leases[0].error).toBe("scope_denied");
});

test("POST /v1/renew refuses an auth expires_at outside the Date range and stores one at its limit", async () => {
  const h = setup();
  const stored = () => h.db.query<{ auth: string | null }, []>("SELECT auth FROM identities WHERE name = 'claude'").get()!.auth;
  const renew = (expires_at: number) => h.call(h.agent, "POST", "/v1/renew", { holds: [], auth: { claude: { source: "token", status: "expiry", expires_at } } });
  for (const out of [8.64e15 + 1, -8.64e15 - 1, Number.MAX_SAFE_INTEGER]) expect((await renew(out)).status).toBe(400);
  expect(stored()).toBeNull();
  for (const edge of [8.64e15, -8.64e15]) {
    expect((await renew(edge)).status).toBe(200);
    expect(JSON.parse(stored()!).claude.expires_at).toBe(edge);
  }
});

test("renew and startup take at most MAX_HOLDS holds, or twice the open claims if more, each naming its task in at most 256 characters", async () => {
  const h = setup(undefined, 80);
  const holds = (n: number, task = "T-1") => ({ holds: Array.from({ length: n }, () => ({ task, attempt_id: 1, fence: 1 })) });
  for (const path of ["/v1/renew", "/v1/startup"]) {
    expect([path, (await h.call(h.agent, "POST", path, holds(160))).status]).toEqual([path, 200]);
    expect([path, (await h.call(h.agent, "POST", path, holds(161))).status]).toEqual([path, 400]);
    expect([path, (await h.call(h.agent, "POST", path, holds(1, `github:${"a".repeat(250)}`))).status]).toEqual([path, 400]);
  }
  const small = setup();
  expect((await small.call(small.agent, "POST", "/v1/renew", holds(MAX_HOLDS))).status).toBe(200);
  expect((await small.call(small.agent, "POST", "/v1/renew", holds(MAX_HOLDS + 1))).status).toBe(400);
});

test("a waiting claim-next or feed whose token is revoked meanwhile answers 401, with no grant and no events", async () => {
  const h = setup();
  const revoke = () => h.db.run("UPDATE tokens SET revoked_at = ? WHERE id = ?", [T0, authenticate(h.db, T0, h.agent, false).tokenId]);
  const pulling = h.call(h.agent, "POST", "/v1/claim-next?wait=25", {}, "w1");
  const last = h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  const reading = h.call(h.agent, "GET", `/v1/feed?wait=25&after=${last}`);
  await Bun.sleep(10);
  revoke();
  expect((await h.call(h.owner, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "new" })).status).toBe(200);
  const [pulled, read] = await Promise.all([pulling, reading]);
  expect([pulled.status, pulled.body.error, read.status, read.body.error]).toEqual([401, "token_revoked", 401, "token_revoked"]);
  expect(read.body.events).toBeUndefined();
  expect(h.count("attempts")).toBe(0);
  expect(h.count("idempotency")).toBe(1);
});

test("a token that goes idle while its request waits for the write lock is refused, its idle window not slid", async () => {
  const h = setup();
  const idleAt = () => h.db.query<{ idle_expires_at: number }, [number]>("SELECT idle_expires_at FROM tokens WHERE id = ?").get(authenticate(h.db, T0, h.agent, false).tokenId)!.idle_expires_at;
  const idle = idleAt();
  let reads = 0;
  // The third read is the one under the write lock; the first two, the request's and the lookup's, come just before idle expiry.
  const api = hub(h.db, () => (++reads > 2 ? idle + 1 : idle - 1));
  const res = await api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": "late" }, body: JSON.stringify({ repo: "acme/web", title: "late" }) }));
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([401, "token_invalid"]);
  expect([idleAt(), h.count("tasks")]).toEqual([idle, 0]);
});

test("a session token looks up only its own task, though another in its repo has the same ticket ID, and learns of no other", async () => {
  const h = await sessionSetup();
  h.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, role, linked_at) VALUES (1, 'github', 'ticket', 'acme/web#37', 'origin', 0)");
  for (const [system, externalId] of [["jira", "GH-37"], ["jira", "GH-99"], ["github", "acme/web#99"]] as const) propose(h.db, T0, 1, { repo: "acme/web", title: externalId, refs: [{ system, externalId, kind: "ticket" }] });
  expect((await h.call(h.agent, "GET", "/v1/tasks?name=gh-37")).body.error).toBe("ambiguous");
  expect((await h.call(h.s, "GET", "/v1/tasks?name=gh-37")).body).toEqual({ task: "T-1" });
  for (const name of ["gh-99", "gh-98", "T-2"]) expect(await h.call(h.s, "GET", `/v1/tasks?name=${name}`)).toMatchObject({ status: 404, body: { error: "not_found", message: `no task ${name}` } });
  expect((await h.call(h.s, "GET", "/v1/tasks?state=open")).status).toBe(403);
});

test("a token that goes idle while its request body arrives is refused, its idle window not slid", async () => {
  const h = setup();
  const idle = h.db.query<{ idle_expires_at: number }, [number]>("SELECT idle_expires_at FROM tokens WHERE id = ?").get(authenticate(h.db, T0, h.agent, false).tokenId)!.idle_expires_at;
  h.step(idle - 1 - T0);
  const body = new ReadableStream({ pull: (c) => (h.step(2), c.enqueue(new TextEncoder().encode(JSON.stringify({ repo: "acme/web", title: "slow" }))), c.close()) });
  const res = await h.api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": "slow" }, body }));
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([401, "token_invalid"]);
  expect(h.count("tasks")).toBe(0);
});

const sessionSetup = async (version?: string) => {
  const h = setup(undefined, undefined, version);
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix it" });
  propose(h.db, T0, 1, { repo: "acme/web", title: "Other" });
  const c = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {}, undefined, version)).body;
  const held = { attempt_id: c.attempt_id, fence: c.fence };
  const minted = await h.call(h.agent, "POST", "/v1/tasks/T-1/session-token", held, undefined, version);
  return { ...h, held, bound: { attemptId: c.attempt_id as number, fence: c.fence as number }, minted, s: minted.body.token as string };
};

test("a runner mints a session token for its live claim; it is never stored in clear or for replay", async () => {
  const h = await sessionSetup();
  expect(h.minted.status).toBe(200);
  expect(h.minted.body.task).toBe("T-1");
  expect(h.s).toMatch(/^tdr_/);
  const dump = JSON.stringify(h.db.query("SELECT * FROM idempotency").all()) + JSON.stringify(h.db.query("SELECT * FROM tokens").all()) + JSON.stringify(h.db.query("SELECT * FROM events").all());
  expect(dump).not.toContain(h.s);
  const again = await h.call(h.agent, "POST", "/v1/tasks/T-1/session-token", h.held);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).body.error).toBe("token_revoked");
  expect((await h.call(again.body.token, "GET", "/v1/tasks/T-1")).status).toBe(200);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/session-token", { ...h.held, fence: h.held.fence + 1 })).body.error).toBe("fence_stale");
  expect((await h.call(h.owner, "POST", "/v1/tasks/T-1/session-token", h.held)).body.error).toBe("forbidden");
});

const SESSION_ALLOWED = new Set(["GET /v1/tasks/:id", "POST /v1/tasks/:id/messages", "POST /v1/tasks/:id/artifacts", "GET /v1/asks", "POST /v1/tasks/propose", "GET /v1/feed"]);

test("a session token reaches only its own task's allowlisted routes", async () => {
  const h = await sessionSetup();
  const code = async (method: string, url: string, body?: object) => {
    const r = await h.call(h.s, method, url, body);
    return `${r.status} ${r.body.error ?? "ok"}`;
  };
  expect(await code("GET", "/v1/tasks/T-1")).toBe("200 ok");
  expect(await code("POST", "/v1/tasks/T-1/messages", { kind: "status", body: "on it" })).toBe("200 ok");
  expect(await code("POST", "/v1/tasks/T-1/artifacts", { kind: "plan", body: {} })).toBe("200 ok");
  expect(await code("POST", "/v1/tasks/T-1/artifacts", { kind: "finding", body: { title: "x", label: "agent" } })).toBe("403 scope_denied");
  expect(await code("POST", "/v1/tasks/T-1/artifacts", { kind: "finding", body: { title: "x" } })).toBe("200 ok");
  ask(h.db, T0, authenticate(h.db, T0, h.agent).identityId, { taskId: 1, ...h.bound, question: "Which one?" });
  expect((await h.call(h.s, "GET", "/v1/asks")).body.asks.map((a: { task: string }) => a.task)).toEqual(["T-1"]);
  const child = await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Follow-up" });
  expect(child.body.task.parent_id).toBe("T-1");
  for (const [method, url, body] of [
    ["GET", "/v1/tasks/T-2"],
    ["POST", "/v1/tasks/T-2/messages", { kind: "status", body: "x" }],
    ["GET", "/v1/asks?task=T-2"],
    ["POST", "/v1/asks", { task: "T-1", question: "x" }],
    ["POST", "/v1/asks", { task: "T-1", kind: "hold", question: "held", session: "claude:s1" }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", ticket: "T-2" }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", kind: "plan" }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", dedupe_key: "x" }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", refs: [] }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", needs: ["T-2"] }],
    ["POST", "/v1/tasks/propose", { repo: "acme/web", title: "Other", for: "nejc" }],
    ["POST", "/v1/tasks/T-1/messages", { kind: "status", body: "x", attempt_id: 1 }],
    ["POST", "/v1/tasks/T-1/artifacts", { kind: "plan", body: {}, fence: 1 }],
    ["GET", "/v1/tasks/T-1?presence=0"],
    ["GET", "/v1/feed?task=T-2"],
    ["GET", "/v1/tasks/T-99"],
    ["GET", "/v1/tasks/github:acme%2Fweb%2399"],
    ["GET", "/v1/asks?task=T-99"],
    ["POST", "/v1/tasks/T-1/messages?kind=status", { kind: "status", body: "x" }],
    ["POST", "/v1/tasks/propose?ticket=T-2", { repo: "acme/web", title: "Other" }],
  ] as [string, string, object?][])
    expect(`${method} ${url} ${await code(method, url, body)}`).toBe(`${method} ${url} 403 scope_denied`);
  for (const r of h.api.routes.filter((r) => !SESSION_ALLOWED.has(`${r.method} ${r.path}`))) {
    const res = await h.call(h.s, r.method, r.path.replace(":id", "T-1"), SAMPLE[`${r.method} ${r.path}`]);
    expect([r.path, res.status, res.body.message]).toEqual([r.path, 403, `a session token cannot call ${r.method} ${r.path}`]);
  }
  expect((await h.call(undefined, "POST", "/v1/enroll", { secret: h.s, name: "x" })).status).toBe(401);
  const feed = (await h.call(h.s, "GET", "/v1/feed?after=0")).body.events as { subject_type: string; subject_id: number }[];
  expect(feed.length).toBeGreaterThan(0);
  expect(feed.every((e) => e.subject_type === "task" && e.subject_id === 1)).toBe(true);
});

test("a write bucket whose minute has passed is dropped, so session tokens leave none behind", async () => {
  const h = await sessionSetup();
  expect((await h.call(h.s, "POST", "/v1/tasks/T-1/messages", { kind: "status", body: "on it" })).status).toBe(200);
  expect(h.api.writes.size).toBe(2);
  h.step(60_000);
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 })).status).toBe(200);
  expect([...h.api.writes.keys()]).toEqual([authenticate(h.db, T0, h.agent).identityId]);
});

test("a session token dies when its attempt ends", async () => {
  const h = await sessionSetup();
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/release", { ...h.held, reason: "never_started" })).status).toBe(200);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).body.error).toBe("token_revoked");
  expect((await h.call(h.agent, "GET", "/v1/tasks/T-1")).status).toBe(200);
});

test("the sweep drops a revoked session token only once it has been revoked a day, so a fresh revocation still answers token_revoked", async () => {
  const h = await sessionSetup();
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/release", { ...h.held, reason: "never_started" })).status).toBe(200);
  const revoked = h.db.query<{ at: number }, []>("SELECT revoked_at AS at FROM tokens WHERE attempt_id IS NOT NULL").get()!.at;
  const sessions = () => h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM tokens WHERE attempt_id IS NOT NULL").get()!.n;
  sweep(h.db, revoked + 60_000);
  expect(sessions()).toBe(1);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).body.error).toBe("token_revoked");
  sweep(h.db, revoked + REVOKED_SESSION_KEEP + 1);
  expect(sessions()).toBe(0);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).body.error).toBe("token_invalid");
  expect((await h.call(h.agent, "GET", "/v1/tasks/T-1")).status).toBe(200);
});

test("a session token neither beats for its runner nor shares its write bucket or idempotency keys", async () => {
  const h = await sessionSetup();
  const runner = authenticate(h.db, T0, h.agent).identityId;
  const seen = () => h.db.query<{ last_seen_at: number }, [number]>("SELECT last_seen_at FROM identities WHERE id = ?").get(runner)!.last_seen_at;
  const lastUsed = () => h.db.query<{ t: number }, [number]>("SELECT max(last_used_at) AS t FROM tokens WHERE identity_id = ? AND attempt_id IS NULL").get(runner)!.t;
  const [beat, used] = [seen(), lastUsed()];
  h.step(60_000);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).status).toBe(200);
  expect([seen(), lastUsed()]).toEqual([beat, used]);
  const nodes = (await h.call(h.owner, "GET", "/v1/status")).body.nodes as { name: string; last_seen_at: number }[];
  expect(nodes.find((n) => n.name === "claude")?.last_seen_at).toBe(used);
  for (const [first, second, key] of [[h.agent, h.s, "m1"], [h.s, h.agent, "m2"]] as const) {
    expect((await h.call(first, "POST", "/v1/tasks/T-1/messages", { kind: "status", body: `${key} first` }, key)).status).toBe(200);
    expect((await h.call(second, "POST", "/v1/tasks/T-1/messages", { kind: "status", body: `${key} second` }, key)).status).toBe(200);
  }
  expect(h.count("messages")).toBe(4);
  h.step(60_000);
  const plan = (i: number) => ({ kind: "plan", body: { i } });
  for (let i = 0; i < WRITES_PER_MINUTE; i++) expect((await h.call(h.s, "POST", "/v1/tasks/T-1/artifacts", plan(i))).status).not.toBe(429);
  expect((await h.call(h.s, "POST", "/v1/tasks/T-1/artifacts", plan(-1))).status).toBe(429);
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: 1 })).status).toBe(200);
});

test("a session's children take its task's kind, never a planner's, stop at MAX_CHILDREN and never come from a child's session", async () => {
  const h = await sessionSetup();
  h.db.run("UPDATE tasks SET kind = 'bug' WHERE id = 1");
  const child = await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Follow-up", paths: ["src/a.ts"] });
  expect(child.body.task).toMatchObject({ parent_id: "T-1", kind: "bug" });
  propose(h.db, T0, 1, { repo: "acme/web", title: "Elsewhere", paths: ["src/b.ts"] });
  const twin = await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Elsewhere", paths: ["src/b.ts"] });
  expect(twin.body.result).toBe("possible_duplicate");
  expect(twin.body.duplicate_of).toBeUndefined();
  for (let i = 2; i < MAX_CHILDREN; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `c${i}`, parentId: 1 });
  expect((await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "one more" })).body.error).toBe("scope_denied");
  h.db.run("UPDATE tasks SET kind = 'plan' WHERE id = 1");
  h.db.run("DELETE FROM tasks WHERE parent_id = 1");
  expect((await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "sneaky" })).body.error).toBe("scope_denied");
  h.db.run("UPDATE tasks SET kind = 'bug', parent_id = 2 WHERE id = 1");
  expect((await h.call(h.s, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "grandchild" })).body.error).toBe("scope_denied");
});

test("a session's writes need a live hold, though its token outlives a lapsed lease", async () => {
  const h = await sessionSetup();
  h.step(3_600_000);
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).status).toBe(200);
  for (const [url, body] of [["/v1/tasks/T-1/messages", { kind: "status", body: "late" }], ["/v1/tasks/propose", { repo: "acme/web", title: "late" }]] as const) expect((await h.call(h.s, "POST", url, body)).status).toBe(409);
  expect(h.count("messages")).toBe(0);
});

test("a tracker without createTicket answers filing 0, and a comment sent with escape goes through its adapter's escape", async () => {
  await withOdd(async () => {
    const db = memoryDb();
    ownerToken(db, T0, "nejc");
    const agent = join(db, T0, newAgent(db, T0, "claude")).token;
    const api = hub(db, () => T0, [], undefined, { route: (_s, id) => ({ tracker: requiredOnly(fakeTracker({}).tr), ticket: { ...ticket(1), externalId: id } }) });
    const call = async (method: string, url: string, body?: object) => {
      const res = await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${agent}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }));
      return { status: res.status, body: await res.json() as any };
    };
    propose(db, T0, 1, { repo: "acme/web", title: "Odd", refs: [{ system: "odd", externalId: "ODD-1", kind: "ticket" }] });
    expect((await call("GET", "/v1/tasks/T-1")).body.task.ticket.filing).toBe(0);
    const { attempt_id, fence } = (await call("POST", "/v1/tasks/T-1/claim", {})).body;
    for (const [escape, status] of [[undefined, 200], [true, 200], ["yes", 400]] as const) expect((await call("POST", "/v1/tasks/T-1/tracker", { attempt_id, fence, op: "comment", body: "@bob NEEDLE", escape })).status).toBe(status);
    expect(db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE op = 'comment' ORDER BY id").all().map((r) => JSON.parse(r.payload))).toEqual([{ external_id: "ODD-1", body: "@bob NEEDLE" }, { external_id: "ODD-1", body: "@\u200bbob [odd escaped]" }]);
  });
});

test("a repo whose findings are not filed: its task answers filing 0, and a finding artifact is stored with no ticket queued; another repo files up to its limit", async () => {
  const f = fakeTracker({});
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = join(db, T0, newAgent(db, T0, "claude")).token;
  const route: Route = (system, id) => ({ tracker: f.tr, ticket: { ...ticket(1), externalId: id, repo: id.split("#")[0] } });
  const api = hub(db, () => T0, [], undefined, { route, judge: { agent: "codex", model: "m" } as never, maxFindings: (repo) => (repo === "acme/web" ? 0 : 1) });
  const call = async (method: string, url: string, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${agent}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: await res.json() as any };
  };
  for (const [i, repo] of ["acme/web", "acme/api"].entries()) {
    const id = `T-${propose(db, T0, 1, { repo, title: `Fix ${i}`, refs: [{ system: "github", externalId: `${repo}#1`, kind: "ticket" }] }).task.id}`;
    const { attempt_id, fence } = (await call("POST", `/v1/tasks/${id}/claim`, {})).body;
    expect((await call("GET", `/v1/tasks/${id}`)).body.task.ticket.filing).toBe(repo === "acme/api" ? 1 : 0);
    expect((await call("POST", `/v1/tasks/${id}/artifacts`, { attempt_id, fence, kind: "finding", body: { title: "Bug" } })).status).toBe(200);
    expect((await call("POST", `/v1/tasks/${id}/artifacts`, { attempt_id, fence, kind: "phases", body: { phases: [{ key: "code", title: "Code", status: "todo" }] } })).status).toBe(200);
  }
  const last = db.query<{ a: number; f: number }, []>("SELECT attempt_id AS a, fence AS f FROM tasks WHERE id = 2").get()!;
  expect(await call("POST", "/v1/tasks/T-2/artifacts", { attempt_id: last.a, fence: last.f, kind: "finding", body: { title: "Second" } })).toMatchObject({ status: 400, body: { message: "T-2 files at most 1 finding" } });
  expect(db.query("SELECT task_id FROM outbox WHERE op = 'phase' ORDER BY id").all()).toEqual([{ task_id: 1 }, { task_id: 2 }]);
  expect(db.query("SELECT task_id FROM artifacts WHERE kind = 'finding' ORDER BY id").all()).toEqual([{ task_id: 1 }, { task_id: 2 }]);
  expect(db.query("SELECT task_id FROM outbox WHERE op = 'file'").all()).toEqual([{ task_id: 2 }]);
});

test("a session's finding reaches no dependent task, and its feed shows no other task", async () => {
  const h = await sessionSetup();
  const dep = propose(h.db, T0, 1, { repo: "acme/web", title: "Needs it", needs: [1] }).task.id;
  const tos = (token: string) => h.call(token, "GET", "/v1/feed?after=0").then((r) => (r.body.events as { kind: string; payload: { to: string[] } }[]).filter((e) => e.kind === "task.message").map((e) => e.payload.to));
  expect((await h.call(h.s, "POST", "/v1/tasks/T-1/messages", { kind: "finding", body: "the API is v2" })).status).toBe(200);
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/messages", { kind: "finding", body: "the API is v3" })).status).toBe(200);
  expect(await tos(h.owner)).toEqual([["T-1"], ["T-1", `T-${dep}`]]);
  expect(await tos(h.s)).toEqual([["T-1"], ["T-1"]]);
  const other = h.db.query<{ id: number }, []>("SELECT max(id) AS id FROM events WHERE subject_id <> 1").get()!.id;
  expect((await h.call(h.s, "GET", `/v1/feed?after=${other}`)).body.error).toBe("cursor_unknown");
  expect((await h.call(h.agent, "POST", "/v1/ack", { event_id: other })).status).toBe(200);
  const mine = (await h.call(h.s, "GET", "/v1/feed")).body;
  expect(mine.events[0].id).toBe(h.db.query<{ id: number }, []>("SELECT min(id) AS id FROM events WHERE subject_type = 'task' AND subject_id = 1").get()!.id);
  propose(h.db, T0, 1, { repo: "acme/web", title: "Later" });
  expect((await h.call(h.s, "GET", `/v1/feed?after=${mine.next}`)).body).toEqual({ events: [], next: mine.events.at(-1).id });
});

test("a session's long poll does not count its runner as following", async () => {
  const h = await sessionSetup();
  const stop = new AbortController();
  const head = (await h.call(h.s, "GET", "/v1/feed")).body.next;
  const waiting = h.api.fetch(new Request(`http://hub/v1/feed?wait=30&after=${head}`, { headers: { authorization: `Bearer ${h.s}` }, signal: stop.signal }));
  expect(((await h.call(h.owner, "GET", "/v1/status")).body.nodes as { name: string; following: boolean }[]).find((n) => n.name === "claude")?.following).toBe(false);
  stop.abort();
  await waiting;
});

test("a session's write is judged at write time: a lease that lapses while its areas are looked up refuses it", async () => {
  const h = await sessionSetup();
  let clock = T0;
  const api = hub(h.db, () => clock, [], undefined, { areasOf: async () => ((clock += 3_600_000), { web: ["src/**"] }) });
  const res = await api.fetch(new Request("http://hub/v1/tasks/propose", { method: "POST", headers: { authorization: `Bearer ${h.s}`, "idempotency-key": "late" }, body: JSON.stringify({ repo: "acme/web", title: "late", areas: ["web"] }) }));
  expect(res.status).toBe(409);
  expect(h.count("tasks")).toBe(2);
});

test("a mint whose runner token is revoked before the write lock changes nothing", async () => {
  const h = await sessionSetup();
  const runner = authenticate(h.db, T0, h.agent, false);
  const before = h.db.query("SELECT id, revoked_at FROM tokens WHERE attempt_id IS NOT NULL").all();
  let reads = 0;
  // The fourth read is the mint's, under the write lock: a concurrent revoke lands just before it.
  const api = hub(h.db, () => (++reads === 4 && revokeToken(h.db, T0, runner.identityId, runner.tokenId), T0));
  const res = await api.fetch(new Request("http://hub/v1/tasks/T-1/session-token", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": "m" }, body: JSON.stringify(h.held) }));
  expect(res.status).toBe(401);
  expect(h.db.query("SELECT id, revoked_at FROM tokens WHERE attempt_id IS NOT NULL").all()).toEqual(before);
});

test("a token in any ingress text field is stored redacted, and a structured artifact or merge file stays valid JSON", async () => {
  const h = setup();
  const T = FAKE_TOKEN;
  const ok = async (url: string, body: object) => {
    const r = await h.call(h.agent, "POST", url, body);
    expect([url, r.status, r.body.message]).toEqual([url, 200, undefined]);
    return r.body;
  };
  const claimed = async (id: string) => {
    const c = await ok(`/v1/tasks/${id}/claim`, {});
    return { attempt_id: c.attempt_id, fence: c.fence };
  };
  for (const kind of [undefined, undefined, undefined, "plan"]) await ok("/v1/tasks/propose", { repo: "acme/web", title: `Fix ${T}`, body: `body ${T}`, ...(kind && { kind }) });
  h.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (1, 'github', 'ticket', 'acme/web#1', '', 'origin', 0)");
  const one = await claimed("T-1");
  await ok("/v1/events", { kind: "stall", repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: one.attempt_id, data: { quietMinutes: 31, note: `pane GH_TOKEN=abc123 ${T} ${T.slice(0, 10)}\x1b[0m${T.slice(10)}` } });
  await ok("/v1/tasks/T-1/tracker", { ...one, op: "comment", body: `comment ${T}` });
  await ok("/v1/tasks/T-1/messages", { kind: "status", body: `message ${T}` });
  await ok("/v1/tasks/T-1/artifacts", { ...one, kind: "finding", body: { title: `finding ${T}`, body: `nested ${T}` } });
  await ok("/v1/tasks/T-1/artifacts", { ...one, kind: "notes", body: { handoff: `notes ${T}` } });
  await ok("/v1/asks", { task: "T-1", kind: "hold", question: `held ${T}`, session: "claude:s1" });
  await ok("/v1/tasks/T-1/report", { ...one, outcome: "in_review", pr: "https://github.com/acme/web/pull/7", merge: JSON.stringify({ confidence: "high", critical: false, reason: `merge ${T}` }) });
  const two = await claimed("T-2");
  await ok("/v1/asks", { ...two, task: "T-2", question: `question ${T}` });
  await ok("/v1/tasks/T-2/exited", { ...two, note: `last words API_KEY=hunter2 ${T}` });
  await ok("/v1/tasks/T-3/release", { ...(await claimed("T-3")), reason: `reason ${T}` });
  await ok("/v1/tasks/T-4/report", { ...(await claimed("T-4")), outcome: "in_review", plan: { summary: `summary ${T}`, children: [{ title: `child ${T}`, body: `child body ${T}` }] } });
  const tables = h.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  const stored = tables.map((t) => JSON.stringify(h.db.query(`SELECT * FROM "${t}"`).all())).join("\n");
  expect(stored).not.toContain(T);
  for (const s of ["hunter2", "abc123", T.slice(10)]) expect(stored).not.toContain(s);
  for (const s of ["Fix [redacted]", "comment [redacted]", "message [redacted]", "held [redacted]", "question [redacted]", "reason [redacted]", "child [redacted]", "summary [redacted]", "notes [redacted]", "pane GH_TOKEN=[redacted]", "last words API_KEY=[redacted]"]) expect(stored).toContain(s);
  const finding = h.db.query<{ body: string }, []>("SELECT body FROM artifacts WHERE kind = 'finding'").get()!.body;
  expect(JSON.parse(finding)).toEqual({ title: "finding [redacted]", body: "nested [redacted]" });
  const merge = h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.in_review' AND json_extract(data, '$.merge') IS NOT NULL").get()!.data;
  expect(JSON.parse(JSON.parse(merge).merge)).toMatchObject({ reason: "merge [redacted]" });
});

test("an exit's model and a pause's reason are stored redacted, even with a token split by an escape or a zero-width space; an agent that is no agent name is refused", async () => {
  const h = setup();
  const T = FAKE_TOKEN;
  await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it" });
  const c = (await h.call(h.agent, "POST", "/v1/tasks/T-1/claim", {})).body;
  const held = { attempt_id: c.attempt_id, fence: c.fence };
  for (const agent of ["x` && sh", "Claude"]) expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/exited", { ...held, cause: "model", agent })).body.error).toBe("bad_request");
  const split = (at: number, by: string) => `${T.slice(0, at)}${by}${T.slice(at)}`;
  expect((await h.call(h.agent, "POST", "/v1/tasks/T-1/exited", { ...held, cause: "model", agent: "x", model: `${T} ${split(10, "\x1b[0m")} ${split(14, "​")}` })).status).toBe(200);
  expect((await h.call(h.agent, "POST", "/v1/renew", { holds: [], auth: { x: { source: "token", status: "paused", until: T0 + 1, reason: `limit ${split(10, "\x1b[0m")}` } } })).status).toBe(200);
  const tables = h.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  const stored = tables.map((t) => JSON.stringify(h.db.query(`SELECT * FROM "${t}"`).all())).join("\n");
  for (const s of [T.slice(10), T.slice(14)]) expect(stored).not.toContain(s);
  expect(stored).toContain("limit [redacted]");
});

test("an exit's model is cut to 100 characters and a blank one dropped, an agent holding a token shape is refused, and a pause's reason is cut to 500", async () => {
  const h = setup();
  for (let i = 0; i < 2; i++) await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: `Fix ${i}` });
  const claimed = async (id: string) => {
    const c = (await h.call(h.agent, "POST", `/v1/tasks/${id}/claim`, {})).body;
    return (body: object) => h.call(h.agent, "POST", `/v1/tasks/${id}/exited`, { attempt_id: c.attempt_id, fence: c.fence, cause: "network", ...body });
  };
  const one = await claimed("T-1");
  for (const agent of [`sk-${"a".repeat(28)}`, "xoxb-1234567890-abcdefghij"]) expect((await one({ agent })).body).toEqual({ error: "bad_request", message: "agent holds a token shape" });
  await one({ model: "m".repeat(150) });
  await (await claimed("T-2"))({ model: " \x1b[0m " });
  const models = h.db.query<{ m: string | null }, []>("SELECT json_extract(data, '$.model') AS m FROM events WHERE kind = 'alert.session_dead' ORDER BY id").all().map((r) => r.m);
  expect(models).toEqual(["m".repeat(100), null]);
  await h.call(h.agent, "POST", "/v1/renew", { holds: [], auth: { x: { source: "token", status: "paused", until: T0 + 1, reason: "r".repeat(600) } } });
  const auth = h.db.query<{ auth: string }, []>("SELECT auth FROM identities WHERE auth IS NOT NULL").get()!.auth;
  expect(JSON.parse(auth).x.reason).toBe("r".repeat(500));
});

test("a token in a path, URL, identifier or object key is refused, and the stored refusal never echoes it", async () => {
  const h = setup();
  const T = FAKE_TOKEN;
  for (let i = 0; i < 2; i++) await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it", ...(i && { kind: "plan" }) });
  h.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (1, 'github', 'ticket', 'acme/web#1', '', 'origin', 0)");
  const claimed = async (id: string) => {
    const c = (await h.call(h.agent, "POST", `/v1/tasks/${id}/claim`, {})).body;
    return { attempt_id: c.attempt_id, fence: c.fence };
  };
  const [one, two] = [await claimed("T-1"), await claimed("T-2")];
  const refused = [
    ["/v1/tasks/T-1/tracker", { ...one, op: "link_pr", url: `https://example.test/pr?token=${T}` }],
    ["/v1/tasks/T-1/artifacts", { ...one, kind: "finding", body: { title: "t", [T]: "x" } }],
    ["/v1/tasks/T-1/artifacts", { ...one, kind: "contract", body: { [T]: 1 } }],
    ["/v1/tasks/T-1/artifacts", { ...one, kind: "phases", body: { phases: [{ key: "xoxb-1234567890", title: "t", status: "todo" }] } }],
    ["/v1/tasks/T-1/report", { ...one, outcome: "in_review", pr: `https://github.com/acme/web/pull/7?t=${T}` }],
    ["/v1/tasks/propose", { repo: "acme/web", title: "x", paths: [`src/${T}.ts`] }],
    ["/v1/tasks/propose", { repo: "acme/web", title: "x", refs: [{ system: "github", external_id: "acme/web#9", url: `https://x.test/?k=${T}` }] }],
    ["/v1/tasks/T-2/report", { ...two, outcome: "in_review", plan: { children: [{ title: "c", paths: [`src/${T}.ts`] }] } }],
  ] as const;
  for (const [url, body] of refused) {
    const r = await h.call(h.agent, "POST", url, body);
    expect([url, r.status, /token|\[redacted\]/.test(r.body.message)]).toEqual([url, 400, true]);
  }
  const tables = h.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  const stored = tables.map((t) => JSON.stringify(h.db.query(`SELECT * FROM "${t}"`).all())).join("\n");
  expect(stored).not.toContain(T);
  expect(stored).not.toContain("xoxb-1234567890");
  expect(h.db.query<{ n: number }, []>("SELECT count(*) AS n FROM idempotency WHERE status = 400").get()!.n).toBe(refused.length);
});

test("a path through an sk- directory is proposed as sent; an sk- key in a title is redacted", async () => {
  const h = setup();
  const key = "sk-ant-api03-abcdefghij-klmnopqrst-uvwxyz1234";
  const r = await h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: `rotate ${key}`, paths: ["src/sk-learn-pipeline-builder/index.ts"] });
  expect(r.status).toBe(200);
  expect(h.db.query("SELECT title, paths FROM tasks").get()).toEqual({ title: "rotate [redacted]", paths: '["src/sk-learn-pipeline-builder/index.ts"]' });
});

test("claimable=1 hides a task routed to another runner from a worker, not from a human or an interactive token, and keeps it listed once held or in review; its direct claim is 409 routed", async () => {
  const h = setup();
  const bob = join(h.db, T0, newAgent(h.db, T0, "bob-1")).token;
  const routed = propose(h.db, T0, 1, { repo: "acme/web", title: "Routed", labels: ["runner:bob-1"] }).task.id;
  const plain = propose(h.db, T0, 1, { repo: "acme/web", title: "Plain" }).task.id;
  const listed = async (token: string, state = "open") => (await h.call(token, "GET", `/v1/tasks?state=${state}&claimable=1`)).body.tasks.map((t: { id: string }) => t.id);
  expect(await listed(h.agent)).toEqual([`T-${plain}`]);
  expect(await listed(bob)).toEqual([`T-${routed}`, `T-${plain}`]);
  expect(await listed(h.owner)).toEqual([`T-${routed}`, `T-${plain}`]);
  const laptop = join(h.db, T0, newAgent(h.db, T0, "laptop", "nejc", { interactive: true })).token;
  const mine = propose(h.db, T0, 1, { repo: "acme/web", title: "Mine", labels: ["runner:bob-1"], reservedFor: 1 }).task.id;
  expect(await listed(laptop)).toContain(`T-${mine}`);
  expect(await h.call(h.agent, "POST", `/v1/tasks/T-${routed}/claim`)).toMatchObject({ status: 409, body: { error: "routed", message: `T-${routed} is routed to bob-1` } });
  expect((await h.call(bob, "POST", `/v1/tasks/T-${routed}/claim`)).status).toBe(200);
  expect(await listed(h.agent, "claimed")).toEqual([`T-${routed}`]);
  h.db.run("UPDATE tasks SET state = 'in_review' WHERE id = ?", [routed]);
  expect(await listed(h.agent, "in_review")).toEqual([`T-${routed}`]);
});

test("a hub that knows its version refuses a machine on another minor, or that names none, on every route but the run log", async () => {
  const h = setup(undefined, undefined, "0.30.2");
  const as = (version?: string, method = "GET", url = "/v1/tasks") => h.call(h.agent, method, url, undefined, undefined, version);
  for (const v of ["0.30.0", "0.30.2", "0.30.9-4-gabc"]) expect((await as(v)).status).toBe(200);
  for (const v of ["0.29.9", "0.31.0", "1.30.0", "garbage"])
    expect(await as(v)).toMatchObject({ status: 409, body: { error: "version_skew", message: `this machine runs tender ${v}, the hub runs 0.30.2; on this machine, git fetch --tags, check out v0.30.2 and restart tender`, hub: "0.30.2", min: "0.30", max: "0.30" } });
  expect((await as()).body).toMatchObject({ error: "version_skew", message: expect.stringContaining("sent no tender version, the hub runs 0.30.2"), hub: "0.30.2", min: "0.30", max: "0.30" });
  for (const { method, path } of h.api.routes.filter((r) => r.path !== "/v1/runs")) expect(`${path} ${(await as("0.29.9", method, path.replace(":id", "T-1"))).body.error}`).toBe(`${path} version_skew`);
  expect((await as("0.31.0", "POST", "/v1/newer")).body.error).toBe("version_skew");
  expect((await as("0.30.0", "POST", "/v1/newer")).body.error).toBe("not_found");
  expect((await h.call("nope", "GET", "/v1/tasks", undefined, undefined, "0.29.9")).body.error).toBe("token_invalid");
});

test("a hub past its release tag names that tag and what to do on it; one without a version checks nothing", async () => {
  const past = setup(undefined, undefined, "0.30.2-3-gabc");
  expect((await past.call(past.agent, "GET", "/v1/tasks", undefined, undefined, "0.29.0")).body.message).toEndWith("check out v0.30.2 and restart tender; if it is on v0.30.2 already, the hub is past that release: restart the hub on a release tag");
  const unknown = setup();
  expect((await unknown.call(unknown.agent, "GET", "/v1/tasks", undefined, undefined, "0.1.0")).status).toBe(200);
  expect((await unknown.call(undefined, "GET", "/v1/health")).body).toEqual({ ok: true });
});

test("health names the hub's version, and neither it nor a webhook is ever refused for skew", async () => {
  const h = setup(undefined, undefined, "0.30.2");
  expect(await h.call(undefined, "GET", "/v1/health", undefined, undefined, "0.29.0")).toMatchObject({ status: 200, body: { ok: true, version: "0.30.2" } });
  expect((await h.call(undefined, "POST", "/v1/hooks/github", {}, null, "0.29.0")).body).toEqual({ error: "not_found", message: "no webhook for github" });
});

test("the run log answers a caller of any version or none, and counts it as seen like any other call", async () => {
  const h = setup(undefined, undefined, "0.30.2");
  const { identityId, tokenId } = authenticate(h.db, T0, h.owner);
  const touched = () => h.db.query("SELECT t.last_used_at, i.last_seen_at FROM tokens t, identities i WHERE t.id = ? AND i.id = ?").get(tokenId, identityId);
  for (const v of [undefined, "0.29.9", "garbage"]) {
    const at = h.step(120_000);
    expect(await h.call(h.owner, "GET", "/v1/runs?schema=1", undefined, undefined, v)).toMatchObject({ status: 200, body: {} });
    expect(touched()).toEqual({ last_used_at: at, last_seen_at: at });
  }
  expect((await h.call("nope", "GET", "/v1/runs")).body.error).toBe("token_invalid");
  expect((await h.call(h.owner, "POST", "/v1/runs", {})).body.error).toBe("version_skew");
});

test("a skewed write changes nothing, the token's idle window and the caller's last-seen time included, and its key runs once the version is right", async () => {
  const h = setup(undefined, undefined, "0.30.2");
  const token = () => h.db.query("SELECT t.*, i.last_seen_at FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.id = ?").get(id);
  const id = authenticate(h.db, T0, h.agent).tokenId;
  const before = token();
  const events = h.count("events");
  h.step(1000);
  const send = (version: string) => h.call(h.agent, "POST", "/v1/tasks/propose", { repo: "acme/web", title: "Fix it" }, "same", version);
  expect((await send("0.29.9")).body.error).toBe("version_skew");
  expect([h.count("events"), h.count("idempotency"), h.count("tasks")]).toEqual([events, 0, 0]);
  expect(token()).toEqual(before);
  expect(await send("0.30.0")).toMatchObject({ status: 200, body: { result: "created" } });
});

test("a session token needs no version", async () => {
  const h = await sessionSetup("0.30.2");
  expect((await h.call(h.s, "GET", "/v1/tasks/T-1")).status).toBe(200);
  expect((await h.call(h.s, "POST", "/v1/tasks/T-1/messages", { kind: "status", body: "on it" }, undefined, "0.29.0")).status).toBe(200);
});
