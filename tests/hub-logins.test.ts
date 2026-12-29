import { expect, setSystemTime, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS } from "../src/agents";
import { codexBroker, codexHubFile } from "../src/agents/codex/login";
import { codexHome } from "../src/agents/codex";
import { memoryDb, openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { issue, join as redeem, narrowed, newAgent, OWNER_LIFE, ownerToken } from "../src/hub/auth";
import { backup } from "../src/hub/backup";
import { hubLogins, LOGIN_RETRY_MS, loginFile } from "../src/hub/logins";
import { claim, propose, report } from "../src/hub/tasks";
import { fakeApp, fakeIo, fakeTracker, repoFiles, root, useTempRoot } from "./helpers";
import { INTAKE_KIND } from "../src/protocol";
import { winName } from "../src/session/windows";
import { nodeSetup, t1, T0 } from "./lifecycle";
import { hubStore, lockFd } from "../tender";

useTempRoot();

const DAY = 86_400_000;
const jwt = (o: object) => `x.${Buffer.from(JSON.stringify(o)).toString("base64url")}.x`;
const ID_TOKEN = jwt({ sub: "fixture-user" });
const access = (exp: number, n = 0) => jwt({ exp: exp / 1000, n });
const stored = (exp: number, lastRefresh = T0, refresh = "rt-1") => JSON.stringify({ auth_mode: "chatgpt", last_refresh: new Date(lastRefresh).toISOString(), tokens: { access_token: access(exp), refresh_token: refresh, id_token: ID_TOKEN, account_id: "fixture-account" } });

// A fake token endpoint: each call rotates the refresh token and mints a 10-day access token.
function openai(now: () => number, answer?: () => Response) {
  const calls: { url: string; body: any }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    if (answer) return answer();
    return Response.json({ access_token: access(now() + 10 * DAY, calls.length), refresh_token: `rt-${calls.length + 1}`, id_token: ID_TOKEN });
  }) as unknown as typeof fetch;
  return { fetch: fake, calls };
}

test("the hub refreshes a due login once however many ask, writes it 0600 beside its store, and a restarted hub serves it", async () => {
  const db = join(root, "hub.db");
  const file = loginFile(db, "codex");
  writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
  const o = openai(() => T0);
  const logs: string[] = [];
  const logins = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: (m) => logs.push(m) }, lockFd);
  const [a, b] = await Promise.all([logins.serve("codex", T0), logins.serve("codex", T0)]);
  expect(o.calls).toEqual([{ url: "https://auth.openai.com/oauth/token", body: { client_id: "app_EMoamEEZ73f0CkXaXp7hrann", grant_type: "refresh_token", refresh_token: "rt-1" } }]);
  expect(a).toEqual(b);
  expect(a!.expires_at).toBe(T0 + 10 * DAY);
  expect(JSON.parse(a!.login).tokens.refresh_token).toBe("");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const kept = JSON.parse(readFileSync(file, "utf8"));
  expect([kept.tokens.refresh_token, kept.last_refresh]).toEqual(["rt-2", new Date(T0).toISOString()]);
  const again = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: () => {} }, lockFd);
  expect(await again.serve("codex", T0 + DAY)).toEqual(a);
  expect(o.calls).toHaveLength(1);
  expect(logs).toEqual(["codex login refreshed"]);
});

for (const [failing, warning] of [[1, "written, but not synced: EIO"], [2, "written, but its directory not synced: EIO"]] as const)
  test(`a failed ${failing === 1 ? "file" : "directory"} fsync is a warning: the rotated login is stored and served`, async () => {
    const db = join(root, "hub.db");
    const file = loginFile(db, "codex");
    writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
    const logs: string[] = [];
    let syncs = 0;
    const sync = () => {
      if (++syncs === failing) throw new Error("EIO");
    };
    const served = await hubLogins(db, { codex: codexBroker }, { fetch: openai(() => T0).fetch, log: (m) => logs.push(m) }, lockFd, sync).serve("codex", T0);
    expect([served!.expires_at, JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token]).toEqual([T0 + 10 * DAY, "rt-2"]);
    expect(logs).toEqual([`${file}: ${warning}`, "codex login refreshed"]);
  });

test("an unreadable login file is logged by tick, never thrown past it", async () => {
  const db = join(root, "hub.db");
  mkdirSync(loginFile(db, "codex"));
  const logs: string[] = [];
  await hubLogins(db, { codex: codexBroker }, { fetch: openai(() => T0).fetch, log: (m) => logs.push(m) }, lockFd).tick(T0);
  expect(logs).toEqual([expect.stringContaining("codex login unreadable: EISDIR")]);
});

test("the hub refreshes a login weekly, whatever its access token's expiry, so a session's copy is never 8 days stale", async () => {
  const db = join(root, "hub.db");
  writeFileSync(loginFile(db, "codex"), stored(T0 + 9 * DAY), { mode: 0o600 });
  let now = T0 + 6 * DAY;
  const o = openai(() => now);
  const logins = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: () => {} }, lockFd);
  await logins.tick(now);
  expect(o.calls).toHaveLength(0);
  now = T0 + 7 * DAY;
  await logins.tick(now);
  expect(o.calls).toHaveLength(1);
  await logins.tick(now + 1000);
  expect(o.calls).toHaveLength(1);
});

test("a refused refresh logs its code but never the token, waits an hour, and still serves a token with an hour left", async () => {
  const db = join(root, "hub.db");
  writeFileSync(loginFile(db, "codex"), stored(T0 + 2 * 3_600_000), { mode: 0o600 });
  const o = openai(() => T0, () => Response.json({ error: { code: "refresh_token_reused", message: "rt-1 was used" } }, { status: 401 }));
  const logs: string[] = [];
  const logins = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: (m) => logs.push(m) }, lockFd);
  expect((await logins.serve("codex", T0))!.expires_at).toBe(T0 + 2 * 3_600_000);
  expect(logs).toEqual(["codex login not refreshed, tried again in an hour: refresh refused: HTTP 401 refresh_token_reused; run `tender auth codex` on the hub host"]);
  await logins.tick(T0 + LOGIN_RETRY_MS - 1);
  expect(o.calls).toHaveLength(1);
  await expect(logins.serve("codex", T0 + LOGIN_RETRY_MS + 1)).rejects.toThrow("expires within the hour");
  expect(o.calls).toHaveLength(2);
  expect(logs.join("\n")).not.toContain("rt-1");
});

function routeSetup(withLogin = true, login = stored(T0 + 5 * DAY), answer?: () => Response) {
  const db = memoryDb();
  const store = join(root, "hub.db");
  if (withLogin) writeFileSync(loginFile(store, "codex"), login, { mode: 0o600 });
  const o = openai(() => T0, answer);
  const api = hub(db, () => T0, [], () => {}, { app: fakeApp(), logins: hubLogins(store, { codex: codexBroker }, { fetch: o.fetch, log: () => {} }, lockFd) });
  ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "a")).token;
  propose(db, T0, 1, { repo: "acme/web", title: "Fix it" });
  const c = claim(db, T0, 2, 1);
  const send = async (path: string, body: object, key: string = crypto.randomUUID()) => {
    const res = await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "idempotency-key": key }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const call = (body: object, key?: string) => send("/v1/tasks/T-1/agent-token", body, key);
  const status = async (key = agent) => (await api.fetch(new Request("http://hub/v1/status", { headers: { authorization: `Bearer ${key}` } }))).json();
  return { db, send, call, status, held: { attempt_id: c.attemptId, fence: c.fence, agent: "codex" } };
}

test("agent-token serves only the live fenced holder, and its answer is never stored for replay", async () => {
  const h = routeSetup();
  const got = await h.call(h.held, "k");
  expect(got.status).toBe(200);
  expect(got.body.expires_at).toBe(T0 + 5 * DAY);
  expect(JSON.parse(got.body.login).tokens).toMatchObject({ refresh_token: "", account_id: "fixture-account" });
  expect(JSON.stringify(h.db.query("SELECT * FROM idempotency").all())).not.toContain("fixture-account");
  expect((await h.call(h.held, "k")).status).toBe(200);
  expect((await h.call({ ...h.held, fence: h.held.fence + 1 })).body.error).toBe("fence_stale");
  expect((await h.call({ ...h.held, agent: "claude" })).body.error).toBe("not_configured");
  expect((await h.call({ ...h.held, agent: "Codex!" })).body.error).toBe("bad_request");
});

test("agent-token refuses a developer session's claim", async () => {
  const h = routeSetup();
  h.db.run("UPDATE attempts SET session = 1 WHERE id = ?", [h.held.attempt_id]);
  expect(await h.call(h.held)).toEqual({ status: 403, body: { error: "forbidden", message: "a session's claim gets no agent login; use your own" } });
});

test("agent-token refuses an interactive token's claim, though not marked as a session's, and serves a token limited to repos", async () => {
  const h = routeSetup();
  h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = 2", [JSON.stringify(narrowed({ interactive: true }))]);
  expect(await h.call(h.held)).toEqual({ status: 404, body: { error: "not_configured", message: "an interactive token gets no agent login; use your own" } });
  h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = 2", [JSON.stringify(narrowed({ repos: ["acme/web"] }))]);
  expect((await h.call(h.held)).status).toBe(200);
});

test("agent-token without a login on the hub is not_configured", async () => {
  expect((await routeSetup(false).call(routeSetup(false).held)).body.error).toBe("not_configured");
});

test("hub backup never copies the login beside the store", () => {
  const store = join(root, "hub.db");
  openHubDb(store).close();
  writeFileSync(loginFile(store, "codex"), stored(T0 + 5 * DAY), { mode: 0o600 });
  const to = backup(store);
  expect(readFileSync(to).includes("rt-1")).toBe(false);
  expect(existsSync(loginFile(to, "codex"))).toBe(false);
});

test("tender auth codex on a hub host stores the ChatGPT login beside the store, mode 600; a runner host is told to run it there", async () => {
  const source = AGENTS.codex.auth.hub!;
  const { io } = fakeIo();
  const file = loginFile(join(root, "ws", "hub.db"), "codex");
  const execs: string[][] = [];
  const exec = async (argv: string[], env?: Record<string, string>) => {
    execs.push(argv);
    writeFileSync(join(env!.CODEX_HOME!, "auth.json"), stored(Date.now() + 5 * DAY, Date.now()));
    return 0;
  };
  const flow = { env: {}, tty: true, exec, paste: async () => "" };
  expect(await source.store(io, { ...flow, hubStore: hubStore(file) })).toBe(file);
  expect(execs).toEqual([["codex", "login"]]);
  expect(await source.store(io, { ...flow, deviceAuth: true, hubStore: hubStore(file) })).toBe(file);
  expect(execs.at(-1)).toEqual(["codex", "login", "--device-auth"]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token).toBe("rt-1");
  await expect(source.store(io, flow)).rejects.toThrow("on the hub host");
});

test("the hub source gives a session the claim's login, refreshes its copy from a newer one, and serves no judge", async () => {
  const source = AGENTS.codex.auth.hub!;
  const { io } = fakeIo();
  const wt = join(root, "acme/web/gh-1");
  const dir = codexHome(wt);
  const target = { dir, nono: true, purpose: "primary" } as const;
  await expect(source.resolve(io, target)).rejects.toThrow("live holder");
  expect(await source.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  await expect(source.resolve(io, { ...target, purpose: "judge" })).rejects.toThrow("task sessions only");
  mkdirSync(dir, { recursive: true });
  const first = codexBroker.serve(stored(T0 + 5 * DAY), T0).login;
  writeFileSync(source.claimFile!(wt), first);
  expect(codexHubFile(dir)).toBe(source.claimFile!(wt));
  const files = (await source.resolve(io, target)).files!();
  expect(Object.keys(files)).toEqual([join(dir, "auth.json"), `${dir}-account`]);
  for (const [p, d] of Object.entries(files)) writeFileSync(p, d);
  const next = codexBroker.serve(JSON.stringify({ ...JSON.parse(stored(T0 + 9 * DAY)), tokens: { ...JSON.parse(stored(T0 + 9 * DAY)).tokens, access_token: access(T0 + 9 * DAY, 1) } }), T0).login;
  writeFileSync(source.claimFile!(wt), next);
  await source.passRefresh!(io, () => [{ win: "w", wid: "@1", wt }], async () => ({ listed: true, get: () => "@1" }));
  expect(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")).tokens.access_token).toBe(JSON.parse(next).tokens.access_token);
});

test("a runner with the hub source writes the claim's login beside the clone before its session starts", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.cfg.agentAuth = { codex: "hub" };
  a.restart();
  const store = join(root, "hub.db");
  writeFileSync(loginFile(store, "codex"), stored(T0 + 5 * DAY), { mode: 0o600 });
  const logins = hub(h.db, h.now, [], () => {}, { app: fakeApp(), logins: hubLogins(store, { codex: codexBroker }, { fetch: openai(h.now).fetch, log: () => {} }, lockFd) });
  const fetch0 = a.io.fetch;
  a.io.fetch = ((r: Request) => (new URL(r.url).pathname.endsWith("/agent-token") ? logins.fetch(r) : fetch0(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  const file = codexHubFile(codexHome(join(a.ws, "acme/web/gh-1")));
  expect(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token).toBe("");
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("a refresh answer that is no usable login leaves the stored one, logs no unknown error code, and waits an hour", async () => {
  const db = join(root, "hub.db");
  const file = loginFile(db, "codex");
  for (const answer of [() => Response.json({ access_token: "", refresh_token: "" }), () => Response.json({ error: "rt_1_echoed" }, { status: 400 })]) {
    writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
    const o = openai(() => T0, answer);
    const logs: string[] = [];
    const logins = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: (m) => logs.push(m) }, lockFd);
    await logins.tick(T0);
    await logins.tick(T0 + 1000);
    expect(o.calls).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(stored(T0 + DAY / 2));
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("rt_1");
  }
});

test("a refresh holds the login's lock from its read to its write, so a served login is on disk first, and a store under way defers it", async () => {
  const db = join(root, "hub.db");
  const file = loginFile(db, "codex");
  writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
  const o = openai(() => T0);
  let lockedDuring: boolean | undefined;
  const fetch = (async (url: string, init: RequestInit) => {
    const fd = lockFd(`${file}.lock`);
    lockedDuring = fd === undefined;
    if (fd !== undefined) closeSync(fd);
    return o.fetch(url, init);
  }) as typeof globalThis.fetch;
  const logins = hubLogins(db, { codex: codexBroker }, { fetch, log: () => {} }, lockFd);
  const fd = lockFd(`${file}.lock`)!;
  try {
    expect((await logins.serve("codex", T0))!.expires_at).toBe(T0 + DAY / 2);
  } finally {
    closeSync(fd);
  }
  expect(o.calls).toHaveLength(0);
  const got = await logins.serve("codex", T0);
  expect([lockedDuring, got!.expires_at, JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token]).toEqual([true, T0 + 10 * DAY, "rt-2"]);
});

test("a refresh answer with an unusable id token leaves the stored login", async () => {
  const db = join(root, "hub.db");
  const file = loginFile(db, "codex");
  writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
  const o = openai(() => T0, () => Response.json({ access_token: access(T0 + 10 * DAY), refresh_token: "rt-2", id_token: "" }));
  await hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: () => {} }, lockFd).tick(T0);
  expect(o.calls).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toBe(stored(T0 + DAY / 2));
});

test("the hub serves no login last refreshed 8 days ago, which Codex would try to refresh in the session", () => {
  expect(() => codexBroker.serve(stored(T0 + 5 * DAY, T0 - 8 * DAY), T0)).toThrow("not refreshed for 8 days");
  expect(codexBroker.serve(stored(T0 + 5 * DAY, T0 - 7 * DAY), T0).expires_at).toBe(T0 + 5 * DAY);
});

test("a Codex start on the hub source fails, without reading broken, on an empty claim file or none", async () => {
  const source = AGENTS.codex.auth.hub!;
  const { io } = fakeIo();
  const wt = join(root, "acme/web/gh-1");
  const dir = codexHome(wt);
  const target = { dir, nono: true, purpose: "primary" } as const;
  await expect(source.resolve(io, target)).rejects.toThrow("live holder");
  mkdirSync(dir, { recursive: true });
  writeFileSync(source.claimFile!(wt), "");
  await expect(source.resolve(io, target)).rejects.toThrow("no Codex login from the hub");
  expect(await source.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  expect(source.health(io, true).status).toBe("ok");
});

function hubRunner(withLogin = true) {
  const h = nodeSetup();
  const a = h.node("a");
  a.cfg.agentAuth = { codex: "hub" };
  a.restart();
  const store = join(root, "hub.db");
  if (withLogin) writeFileSync(loginFile(store, "codex"), stored(Date.now() + 5 * DAY), { mode: 0o600 });
  const logins = hub(h.db, h.now, [], () => {}, { app: fakeApp(), logins: hubLogins(store, { codex: codexBroker }, { fetch: openai(h.now).fetch, log: () => {} }, lockFd) });
  const fetch0 = a.io.fetch;
  const asked: string[] = [];
  const on = { ask: () => {} };
  a.io.fetch = ((r: Request) => {
    const path = new URL(r.url).pathname;
    if (path.endsWith("/agent-token")) return asked.push(r.url), on.ask(), logins.fetch(r);
    return ["/v1/renew", "/v1/startup"].includes(path) || path.endsWith("/release") ? logins.fetch(r) : fetch0(r);
  }) as typeof fetch;
  return { h, a, asked, on, store, file: codexHubFile(codexHome(join(a.ws, "acme/web/gh-1"))) };
}

test("a runner asks for a live session's login hourly, fetches it before a resume builds its session, and drops it with the claim", async () => {
  const { a, asked, file } = hubRunner();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(asked).toHaveLength(1);
  a.live.wins = [winName("acme/web", "gh-1")];
  try {
    setSystemTime(Date.now() + 30 * 60_000);
    await a.w.tick();
    expect(asked).toHaveLength(1);
    setSystemTime(Date.now() + 31 * 60_000);
    await a.w.tick();
    expect(asked).toHaveLength(2);
  } finally {
    setSystemTime();
  }
  rmSync(file);
  await a.w.seated("acme/web", "gh-1");
  expect(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token).toBe("");
  a.w.drop("acme/web", "gh-1");
  expect(existsSync(file)).toBe(false);
});

test("a runner whose Codex login the hub holds claims no judge or intake work", async () => {
  const { h, a } = hubRunner();
  const id = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "codex", model: "gpt-5", prompt: "p", candidates: [] }), kind: INTAKE_KIND, dedupeKey: `intake:judge:x@${T0}`, priority: 1 }).task.id;
  await a.run(fakeTracker({}).tr);
  expect(h.db.query<{ state: string; attempt_id: number | null }, [number]>("SELECT state, attempt_id FROM tasks WHERE id = ?").get(id)).toEqual({ state: "open", attempt_id: null });
});

test("a pass refreshes session copies through every source, so a session outlives a switch of source", async () => {
  const { a } = hubRunner();
  const called: string[] = [];
  const { login, hub: held } = AGENTS.codex.auth;
  const saved = [login!.passRefresh, held!.passRefresh];
  login!.passRefresh = async () => void called.push("login");
  held!.passRefresh = async () => void called.push("hub");
  try {
    await a.run(fakeTracker({}).tr);
  } finally {
    [login!.passRefresh, held!.passRefresh] = saved;
  }
  expect(called).toEqual(["login", "hub"]);
});

test("a failed ask fails only a start that needs the login: a Claude start goes on, the source stays ok, and the file goes with the claim", async () => {
  const { a, file } = hubRunner();
  const fetch1 = a.io.fetch;
  a.io.fetch = ((r: Request) => (new URL(r.url).pathname.endsWith("/agent-token") ? Promise.reject(new Error("connection reset")) : fetch1(r))) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), readFileSync(file, "utf8"), AGENTS.codex.auth.hub!.health(a.io, true).status]).toEqual([1, "", "ok"]);
  await a.w.report("acme/web", "gh-1", "https://github.com/acme/web/pull/1");
  expect(existsSync(file)).toBe(false);
  await expect(a.w.github("acme/web", "gh-1")).rejects.toThrow("fence_stale");
  expect(existsSync(file)).toBe(false);
});

test("the hub source's health follows the hub's login state from each renew: a dead login gives a Codex task back once, alerts once, and clears once stored", async () => {
  const { h, a, store } = hubRunner(false);
  repoFiles["config.yaml"] = "agent: codex\n";
  try {
    await a.w.tick();
    expect(AGENTS.codex.auth.hub!.health(a.io, true)).toMatchObject({ status: "broken", reason: expect.stringContaining("tender auth codex") });
    for (let i = 0; i < 3; i++) await a.run(fakeTracker({ ready: [t1()] }).tr), await a.w.tick();
    expect([a.starts(), h.count("task.released"), h.count("alert.auth_broken")]).toEqual([0, 1, 1]);
    writeFileSync(loginFile(store, "codex"), stored(Date.now() + 5 * DAY), { mode: 0o600 });
    await a.w.tick();
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect(a.starts()).toBe(1);
  } finally {
    AGENTS.codex.auth.hub!.hubState!(undefined);
  }
});

test("a live session's hub login follows the source it started with, not the config", async () => {
  const { a, asked, file } = hubRunner();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.cfg.agentAuth = { codex: "login" };
  a.restart();
  a.live.wins = [winName("acme/web", "gh-1")];
  await a.w.tick();
  expect([asked.length, existsSync(file)]).toEqual([2, true]);
  a.w.drop("acme/web", "gh-1");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.cfg.agentAuth = { codex: "hub" };
  a.restart();
  await a.w.tick();
  expect([asked.length, existsSync(file)]).toEqual([2, false]);
});

test("an agent-token answer that lands after its claim ended writes no file", async () => {
  const { a, asked, on, file } = hubRunner();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = [winName("acme/web", "gh-1")];
  on.ask = () => a.w.drop("acme/web", "gh-1");
  try {
    setSystemTime(Date.now() + 61 * 60_000);
    await a.w.tick();
  } finally {
    setSystemTime();
  }
  expect([asked.length, existsSync(file)]).toEqual([2, false]);
});

test("agent-token refuses an attempt whose PR is in review", async () => {
  const h = routeSetup();
  report(h.db, T0, 2, { taskId: 1, attemptId: h.held.attempt_id, fence: h.held.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  expect((await h.call(h.held)).body.error).toBe("fence_stale");
});

test("agent-token answers a failed refresh only to a holder that still holds", async () => {
  let lose = () => {};
  const h = routeSetup(true, stored(T0 + 5 * DAY, T0 - 8 * DAY), () => (lose(), Response.json({ error: "invalid_grant" }, { status: 400 })));
  lose = () => void report(h.db, T0, 2, { taskId: 1, attemptId: h.held.attempt_id, fence: h.held.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  expect((await h.call(h.held)).body.error).toBe("fence_stale");
});

test("a dead hub login costs a task no give-back, however many runners or restarts take it meanwhile", async () => {
  const { h, a } = hubRunner(false);
  repoFiles["config.yaml"] = "agent: codex\n";
  try {
    for (let i = 0; i < 3; i++) a.restart(), await a.run(fakeTracker({ ready: [t1()] }).tr);
    const released = h.db.query<{ g: string }, []>("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released'").all();
    expect([a.starts(), released.map((r) => r.g)]).toEqual([0, ["login_outage", "login_outage", "login_outage"]]);
  } finally {
    AGENTS.codex.auth.hub!.hubState!(undefined);
  }
});

test("a fresh runner hears the hub's login state at startup, before its first claim", async () => {
  const { a } = hubRunner(false);
  try {
    await a.run(fakeTracker({}).tr);
    expect(AGENTS.codex.auth.hub!.health(a.io, true).status).toBe("broken");
  } finally {
    AGENTS.codex.auth.hub!.hubState!(undefined);
  }
});

test("a claim file the end of its claim failed to remove goes at the next tick", async () => {
  const { a, file } = hubRunner();
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = [winName("acme/web", "gh-1")];
  await a.w.report("acme/web", "gh-1", "https://github.com/acme/web/pull/1");
  writeFileSync(file, "left");
  await a.w.tick();
  expect(existsSync(file)).toBe(false);
});

test("during the hub login's outage a give-back by a release naming that agent, exit or startup is uncounted, and status answers the login to a claiming token; once stored, give-backs count", async () => {
  const h = routeSetup(false);
  await h.send("/v1/renew", { holds: [], auth: { codex: { source: "hub", status: "broken", reason: "no login" } } });
  const claimed = async () => {
    const c = (await h.send("/v1/tasks/T-1/claim", {})).body;
    return { task: "T-1", attempt_id: c.attempt_id, fence: c.fence };
  };
  let held: { attempt_id: number; fence: number } = h.held;
  const own = (c = held) => ({ attempt_id: c.attempt_id, fence: c.fence });
  const giveBacks = async () => {
    expect((await h.send("/v1/tasks/T-1/release", { ...own(), reason: "session not started", broken: "codex" })).status).toBe(200);
    expect((await h.send("/v1/tasks/T-1/exited", own(await claimed()))).status).toBe(200);
    await claimed();
    expect((await h.send("/v1/startup", { holds: [] })).body.requeued).toEqual(["T-1"]);
  };
  const given = () => h.db.query<{ g: string | number }, []>("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released' ORDER BY id").all().map((r) => r.g);
  await giveBacks();
  expect(given()).toEqual(["login_outage", "login_outage", "login_outage"]);
  expect((await h.status()).logins.codex.status).toBe("broken");
  const reader = issue(h.db, T0, 2, OWNER_LIFE, null, { repos: ["*"], actions: ["status:read"] }).token;
  expect((await h.status(reader)).logins).toBeUndefined();
  writeFileSync(loginFile(join(root, "hub.db"), "codex"), stored(T0 + 5 * DAY), { mode: 0o600 });
  expect((await h.status()).logins.codex.status).toBe("ok");
  held = await claimed();
  await giveBacks();
  expect(given().slice(3)).toEqual([1, 1, 1]);
});

test("during the hub login's outage a give-back counts unless the runner reported that agent broken on the hub source and a release names it", async () => {
  const h = routeSetup(false);
  const claimed = async () => {
    const c = (await h.send("/v1/tasks/T-1/claim", {})).body;
    return { task: "T-1", attempt_id: c.attempt_id, fence: c.fence };
  };
  const given = () => h.db.query<{ g: string | number }, []>("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released' ORDER BY id").all().map((r) => r.g);
  let held: { attempt_id: number; fence: number } = h.held;
  const own = (c = held) => ({ attempt_id: c.attempt_id, fence: c.fence });
  const giveBacks = async (broken?: string) => {
    expect((await h.send("/v1/tasks/T-1/release", { ...own(), reason: "session not started", ...(broken && { broken }) })).status).toBe(200);
    expect((await h.send("/v1/tasks/T-1/exited", own(await claimed()))).status).toBe(200);
    held = await claimed();
  };
  await giveBacks("codex");
  await h.send("/v1/renew", { holds: [], auth: { claude: { source: "hub", status: "broken", reason: "x" } } });
  await giveBacks("codex");
  await h.send("/v1/renew", { holds: [], auth: { codex: { source: "login", status: "broken", reason: "x" } } });
  await giveBacks("codex");
  expect(given()).toEqual([1, 1, 1, 1, 1, 1]);
  await h.send("/v1/renew", { holds: [], auth: { codex: { source: "hub", status: "broken", reason: "no login" } } });
  await giveBacks();
  await giveBacks("claude");
  expect(given().slice(6)).toEqual([1, "login_outage", 1, "login_outage"]);
  expect((await h.send("/v1/tasks/T-1/release", { ...own(), reason: "x", broken: "Codex!" })).body.error).toBe("bad_request");
});

test("a release naming both an agent in the hub login's outage and an agent its runner paused is a login_outage give-back", async () => {
  const h = routeSetup(false);
  await h.send("/v1/renew", { holds: [], auth: { codex: { source: "hub", status: "broken", reason: "no login" }, x: { source: "token", status: "paused", reason: "usage limit", until: T0 + 60_000 } } });
  expect((await h.send("/v1/tasks/T-1/release", { attempt_id: h.held.attempt_id, fence: h.held.fence, reason: "session not started", broken: "codex", paused: "x" })).status).toBe(200);
  expect(h.db.query("SELECT json_extract(data, '$.given_back') AS g FROM events WHERE kind = 'task.released'").all()).toEqual([{ g: "login_outage" }]);
});

test("a release the hub took is not logged as failed when its claim file will not go", async () => {
  const { h, a, file } = hubRunner();
  mkdirSync(join(file, "x"), { recursive: true });
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.released"), a.logs.some((l) => l.includes("release gh-1 failed"))]).toEqual([0, 1, false]);
});

test("agent-token refuses the attempt once its PR is in review", async () => {
  const h = routeSetup();
  report(h.db, T0, 2, { taskId: 1, attemptId: h.held.attempt_id, fence: h.held.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  const got = await h.call(h.held);
  expect([got.status, got.body.login]).toEqual([409, undefined]);
});

test("a refreshed login whose write fails is served from memory, refreshed once, and written at a later tick, unless the login was stored again", async () => {
  for (const again of [false, true]) {
    const dir = join(root, `full-${again}`);
    mkdirSync(dir);
    const db = join(dir, "hub.db");
    const file = loginFile(db, "codex");
    writeFileSync(file, stored(T0 + DAY / 2), { mode: 0o600 });
    const o = openai(() => T0);
    const logs: string[] = [];
    const logins = hubLogins(db, { codex: codexBroker }, { fetch: o.fetch, log: (m) => logs.push(m) }, lockFd);
    // Stands in for a full disk: the temp file cannot replace a directory, nor be renamed over one.
    const tmp = `${file}.${process.pid}.tmp`;
    mkdirSync(join(tmp, "full"), { recursive: true });
    chmodSync(tmp, 0o500);
    const fresh = await logins.serve("codex", T0);
    expect(fresh!.expires_at).toBe(T0 + 10 * DAY);
    expect(logs).toEqual([expect.stringMatching(/^WARN .* not written: .*kept in memory/), "codex login refreshed"]);
    expect(await logins.serve("codex", T0 + DAY)).toEqual(fresh);
    expect(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token).toBe("rt-1");
    if (again) writeFileSync(file, stored(T0 + 9 * DAY, T0, "rt-new"));
    chmodSync(tmp, 0o700);
    rmSync(tmp, { recursive: true });
    await logins.tick(T0 + DAY);
    expect(JSON.parse(readFileSync(file, "utf8")).tokens.refresh_token).toBe(again ? "rt-new" : "rt-2");
    expect(o.calls).toHaveLength(1);
    expect(existsSync(tmp)).toBe(false);
  }
});
