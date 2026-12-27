import { expect, spyOn, test } from "bun:test";
import { chmodSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { hubHealth } from "../src/hub/health";
import { poll, type Watch } from "../src/hub/intake";
import { loops, serve, SWEEP_MS } from "../src/hub/serve";
import { fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const URL_ = "https://ping.example/secret-uuid";
const MIN = 60_000;
const file = () => join(root, "tender.db");
const copied = (at: number) => {
  writeFileSync(`${file()}.bak`, "");
  utimesSync(`${file()}.bak`, at / 1000, at / 1000);
};
const watch = (adapter: string, changes?: () => Promise<unknown>) => ({ adapter, system: adapter, tracker: { changes } }) as unknown as Watch;

const world = (watches: Watch[] = [], heartbeat?: typeof fetch) => {
  const clock = { now: Date.now() };
  const db = openHubDb(file());
  const logs: string[] = [];
  const health = hubHealth(db, watches, (m) => logs.push(m), () => clock.now, heartbeat && { url: URL_, fetch: heartbeat });
  copied(clock.now);
  const after = (ms: number) => ((clock.now += ms), health.tick(), health.report());
  return { clock, db, logs, health, after };
};

test("the store check fails while the store takes no write, logs once each way, and leaves the feed positions alone", () => {
  const w = world();
  expect(w.health.report()).toEqual({ ok: false, checks: { store: { ok: false }, tracker: { ok: true }, backup: { ok: false } } });
  const value = () => w.db.query<{ event_id: number }, []>("SELECT event_id FROM read_positions WHERE identity_id = 0 AND scope = 'health'").get()!.event_id;
  expect(w.after(0)).toEqual({ ok: true, checks: { store: { ok: true, age_ms: 0 }, tracker: { ok: true }, backup: { ok: true, age_ms: expect.any(Number) } } });
  const first = value();
  w.after(0);
  expect(value()).not.toBe(first);
  w.db.run("PRAGMA query_only = ON");
  w.after(SWEEP_MS);
  expect(w.after(SWEEP_MS)).toMatchObject({ ok: false, checks: { store: { ok: false, age_ms: 2 * SWEEP_MS } } });
  w.db.run("PRAGMA query_only = OFF");
  expect(w.after(SWEEP_MS).ok).toBe(true);
  expect(w.logs).toEqual([expect.stringMatching(/^health: store failing: .*readonly/), "health: store recovered"]);
  expect(w.db.query("SELECT scope FROM read_positions").all()).toEqual([{ scope: "health" }]);
});

test("a backup over 3 hours old, missing or unreadable fails, and a new one recovers", () => {
  const w = world();
  copied(w.clock.now - 3 * 60 * MIN - 1000);
  expect(w.after(0)).toMatchObject({ ok: false, checks: { backup: { ok: false } } });
  copied(w.clock.now);
  expect(w.after(0).ok).toBe(true);
  rmSync(`${file()}.bak`);
  expect(w.after(0).checks.backup).toEqual({ ok: false });
  copied(w.clock.now);
  expect(w.after(0).ok).toBe(true);
  chmodSync(root, 0);
  try {
    if (process.getuid!() !== 0) expect(w.after(0).checks.backup).toEqual({ ok: false });
  } finally {
    chmodSync(root, 0o700);
  }
  expect(w.after(0).ok).toBe(true);
});

test("a source whose reads fail or throw for over 5 minutes fails; one good poll recovers it; webhook-only sources do not count", async () => {
  let mode = "ok";
  const changes = async () => {
    if (mode === "throw") throw new Error("plugin down");
    return { tickets: [], comments: [], cursor: "c", ...(mode === "failed" && { failed: true }) };
  };
  const src = watch("lin", changes);
  const w = world([src, watch("hook-only")]);
  const round = () => poll(w.db, () => w.clock.now, src, () => {}, () => w.health.read(src)).catch(() => {});
  await round();
  expect(w.after(5 * MIN).ok).toBe(true);
  for (mode of ["failed", "throw"]) {
    await round();
    expect(w.after(1000)).toMatchObject({ ok: false, checks: { tracker: { ok: false }, store: { ok: true } } });
    const was = mode;
    mode = "ok";
    await round();
    expect(w.after(5 * MIN).ok).toBe(true);
    mode = was;
  }
  expect(w.logs).toEqual(Array(2).fill(["health: tracker failing: no good poll of lin for 5 minutes", "health: tracker recovered"]).flat());
});

test("a loop that stopped ticking fails the whole answer until it ticks again", () => {
  const w = world();
  w.after(0);
  w.clock.now += MIN;
  expect(w.health.report().ok).toBe(true);
  w.clock.now += 1;
  expect(w.health.report().ok).toBe(false);
  expect(w.after(0).ok).toBe(true);
});

test("the heartbeat pings once a minute only while every check passes, and its failures never show the URL", async () => {
  const pings: string[] = [];
  let answer = async () => new Response("ok");
  const w = world([], (async (u: string) => (pings.push(u), answer())) as unknown as typeof fetch);
  const minute = async () => {
    for (let i = 0; i < MIN / SWEEP_MS; i++) w.after(SWEEP_MS);
    await Bun.sleep(0);
  };
  w.after(0);
  expect(pings).toEqual([]);
  w.after(SWEEP_MS);
  expect(pings).toEqual([URL_]);
  await minute();
  await minute();
  expect(pings).toHaveLength(3);
  rmSync(`${file()}.bak`);
  await minute();
  expect(pings).toHaveLength(3);
  copied(w.clock.now);
  answer = () => Promise.reject(new Error(`Unable to connect to ${URL_}`));
  await minute();
  await minute();
  answer = async () => new Response("", { status: 404 });
  await minute();
  answer = async () => new Response("ok");
  await minute();
  expect(w.logs).toEqual([expect.stringMatching(/^health: backup failing/), "health: backup recovered", "health: heartbeat failing: no answer", "health: heartbeat recovered"]);
  expect(w.logs.join()).not.toContain("ping.example");
});

test("closing cuts a hanging ping and logs nothing", async () => {
  let cut = false;
  const hang = ((_: string, { signal }: RequestInit) => new Promise((_ok, no) => signal!.addEventListener("abort", () => ((cut = true), no(signal!.reason))))) as unknown as typeof fetch;
  const w = world([], hang);
  w.after(0);
  w.after(SWEEP_MS);
  w.health.close();
  await Bun.sleep(0);
  expect([cut, w.logs]).toEqual([true, []]);
});

test("hub serve answers ?full=1 from memory, 503 or 200, naming no source or path, and leaves plain health as it was", async () => {
  const db = openHubDb(file());
  copied(Date.now());
  const pings: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (u: string) => (pings.push(u), new Response("ok"))) as unknown as typeof fetch;
  const timers = spyOn(globalThis, "setInterval");
  const src = watch("secret-source", async () => ({ tickets: [], comments: [], cursor: "c" }));
  const s = serve(db, "127.0.0.1", 0, () => {}, { io, version: "1.2.3", heartbeat: URL_, watches: [src] });
  const ticks = timers.mock.calls.filter(([, ms]) => ms === SWEEP_MS).map(([f]) => f as () => void);
  timers.mockRestore();
  try {
    const get = async (q: string) => {
      const r = await fetch(`${s.url.origin}/v1/health${q}`);
      return { status: r.status, text: await r.text() };
    };
    expect((await get("?full=1")).status).toBe(200);
    expect(pings).toEqual([]);
    ticks.forEach((f) => f());
    const writes = () => db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const before = writes();
    const full = await get("?full=1");
    expect(writes()).toBe(before);
    expect(full.status).toBe(200);
    expect(JSON.parse(full.text)).toEqual({ ok: true, version: "1.2.3", checks: { store: { ok: true, age_ms: expect.any(Number) }, tracker: { ok: true, age_ms: expect.any(Number) }, backup: { ok: true, age_ms: expect.any(Number) } } });
    expect(await get("")).toEqual({ status: 200, text: '{"ok":true,"version":"1.2.3"}' });
    expect(pings).toEqual([URL_]);
    rmSync(`${file()}.bak`);
    ticks.forEach((f) => f());
    const bad = await get("?full=1");
    expect(bad.status).toBe(503);
    for (const secret of ["secret-source", root, "ENOENT", "ping.example"]) expect(bad.text).not.toContain(secret);
  } finally {
    await s.stop();
  }
});

test("a local hub's loops probe nothing, and its API answers ?full=1 as plain health", async () => {
  const db = openHubDb(file());
  const api = hub(db, () => 0);
  const stop = loops(db, api, () => {}, { route: () => undefined, watches: [], gate: async () => 0, gateMs: 60_000, now: () => 0 });
  expect(await (await api.fetch(new Request("http://hub/v1/health?full=1"))).text()).toBe('{"ok":true}');
  await stop();
  expect(db.query("SELECT 1 FROM read_positions WHERE scope = 'health'").all()).toEqual([]);
});

test("hub serve logs an error no route expected through its own log, stack included", async () => {
  const db = openHubDb(file());
  const logs: string[] = [];
  const s = serve(db, "127.0.0.1", 0, (m) => logs.push(m));
  try {
    db.run("ALTER TABLE join_codes RENAME TO gone");
    const r = await fetch(`${s.url.origin}/v1/join`, { method: "POST", body: JSON.stringify({ code: "x" }) });
    expect(r.status).toBe(500);
    expect(logs).toContainEqual(expect.stringMatching(/no such table: .*join_codes[\s\S]*\n\s+at /));
  } finally {
    await s.stop();
  }
});
