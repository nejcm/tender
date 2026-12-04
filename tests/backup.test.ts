import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDb, openHubDb, SCHEMA } from "../src/db";
import { hub } from "../src/hub/api";
import { openNodeDb } from "../src/node/client";
import { ownerToken } from "../src/hub/auth";
import { backup, ID_GAP, restore } from "../src/hub/backup";
import { propose } from "../src/hub/tasks";
import { parseArgs } from "../tender";
import { raw, root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "hub.db");
const count = (db: Database, table = "events") => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
const head = (db: Database) => db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
const ids = (db: Database, limit = -1) => db.query<{ id: number }, [number]>("SELECT id FROM events ORDER BY id LIMIT ?").all(limit).map((r) => r.id);
const until = async (ok: () => boolean) => {
  for (let i = 0; !ok(); i++) {
    if (i > 500) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

test("VACUUM INTO copies the store while another process writes, and the copy holds exactly the commits before it", async () => {
  const db = openHubDb(file());
  const script = `const { openHubDb } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/db.ts"))}); const { propose } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/hub/tasks.ts"))}); const db = openHubDb(${JSON.stringify(file())}); for (;;) { propose(db, Date.now(), 1, { repo: "acme/web", title: "t" }); Bun.sleepSync(1); }`;
  const writer = Bun.spawn(["bun", "-e", script], { stderr: "pipe" });
  try {
    await until(() => count(db) >= 200);
    const before = count(db);
    const copy = backup(file());
    const after = count(db);
    await until(() => count(db) > after);
    expect(writer.exitCode).toBeNull();

    const c = openDb(copy);
    const n = count(c);
    expect(n).toBeGreaterThanOrEqual(before);
    expect(n).toBeLessThanOrEqual(after);
    expect(count(c, "tasks")).toBe(n);
    expect(ids(c)).toEqual(ids(db, n));
    c.close();
  } finally {
    writer.kill();
    await writer.exited;
    db.close();
  }
}, 20_000);

test("restore drill: stop, replace the store, start; a node cursor in the backup resumes, one past it stays refused", async () => {
  let db = openHubDb(file());
  const owner = ownerToken(db, Date.now(), "nejc");
  const task = (title: string) => propose(db, Date.now(), 1, { repo: "acme/web", title });
  for (const t of ["a", "b", "c"]) task(t);
  const kept = head(db);
  backup(file());
  for (const t of ["lost 1", "lost 2"]) task(t);
  const lost = head(db);
  let n = 0;
  const call = (api: ReturnType<typeof hub>, path: string, body?: object) =>
    api.fetch(new Request(`http://hub${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${owner}`, "idempotency-key": `k${++n}` }, body: body && JSON.stringify(body) })).then(async (r) => ({ status: r.status, body: await r.json() }));
  const page = (api: ReturnType<typeof hub>, after: number) => call(api, `/v1/feed?after=${after}&wait=0`);
  db.close();

  const marker = restore(`${file()}.bak`, file(), 0);
  expect(marker).toBe(lost + ID_GAP);
  expect(existsSync(`${file()}.restore`)).toBe(false);
  db = openHubDb(file());
  const api = hub(db);

  const resumed = await page(api, kept - 1);
  expect(resumed.status).toBe(200);
  expect(resumed.body.events.map((e: { id: number }) => e.id)).toEqual([kept]);
  expect(resumed.body.next).toBe(marker);
  expect((await call(api, "/v1/ack", { event_id: marker })).status).toBe(200);

  expect(await page(api, lost)).toMatchObject({ status: 400, body: { error: "cursor_unknown" } });
  for (let i = 0; i <= lost - kept; i++) task(`new ${i}`);
  expect(await page(api, lost)).toMatchObject({ status: 400, body: { error: "cursor_unknown" } });
  const next = await page(api, marker);
  expect(next.body.events.map((e: { id: number; payload: { title: string } }) => [e.id, e.payload.title])).toEqual([...Array(lost - kept + 1).keys()].map((i) => [marker + 1 + i, `new ${i}`]));
  expect(count(db, "tasks")).toBe(3 + lost - kept + 1);
  db.close();
});

test("restore over a readable store never gives a task id out twice, even restored twice: a task created after the backup keeps its number", () => {
  let db = openHubDb(file());
  const task = (title: string) => propose(db, Date.now(), 1, { repo: "acme/web", title }).task.id;
  backup(file());
  expect(task("lost")).toBe(1);
  db.close();
  for (const _ of [1, 2]) restore(`${file()}.bak`, file());
  db = openHubDb(file());
  expect(count(db, "tasks")).toBe(0);
  expect(task("new")).toBe(2);
  db.close();
});

test("restore refuses a file that is not a tender store and leaves the live store as it was", () => {
  const db = openHubDb(file());
  propose(db, Date.now(), 1, { repo: "acme/web", title: "a" });
  db.close();
  const junk = join(root, "junk.db");
  writeFileSync(junk, "not a database");
  expect(() => restore(junk, file())).toThrow();
  new Database(join(root, "empty.db")).close();
  expect(() => restore(join(root, "empty.db"), file())).toThrow("not a tender store");
  const foreign = new Database(join(root, "foreign.db"));
  foreign.run("CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT, host TEXT, repo TEXT, ticket TEXT, kind TEXT, data TEXT, subject_type TEXT, subject_id INTEGER)");
  foreign.run(`PRAGMA user_version = 1`);
  foreign.close();
  expect(() => restore(join(root, "foreign.db"), file())).toThrow("not a tender store of this tender version (application_id 0, schema 1)");
  openNodeDb(join(root, "node.db")).close();
  expect(() => restore(join(root, "node.db"), file())).toThrow("not a tender store of this tender version");
  expect(existsSync(`${file()}.restore`)).toBe(false);
  const live = openHubDb(file());
  expect(count(live)).toBe(1);
  live.close();
});

test("hub backup and restore from the CLI; restore waits for hub serve's lock", async () => {
  expect(parseArgs(["hub", "backup"])).toMatchObject({ cmd: "hub", id: "backup" });
  expect(parseArgs(["hub", "restore", "x.bak"])).toMatchObject({ cmd: "hub", id: "restore", name: "x.bak" });
  for (const argv of [["hub", "restore"], ["hub", "backup", "x"], ["hub", "restore", "a", "b"]]) expect(parseArgs(argv)).toHaveProperty("error");

  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const store = join(root, "tender.db");
  const db = openHubDb(store);
  propose(db, Date.now(), 1, { repo: "acme/web", title: "a" });
  db.close();
  const tender = async (...args: string[]) => {
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "hub", ...args, "--config", cfg], { stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    return { code, err };
  };
  expect(await tender("backup")).toEqual({ code: 0, err: `${store} backed up to ${store}.bak\n` });

  const lock = `${store}.lock`;
  const holder = Bun.spawn(["flock", lock, "cat"], { stdin: "pipe" });
  try {
    await until(() => Bun.spawnSync(["flock", "-n", lock, "true"]).exitCode !== 0);
    expect(await tender("restore", `${store}.bak`)).toEqual({ code: 1, err: `hub serve or a local tender run holds ${lock}; stop it first\n` });
  } finally {
    holder.kill();
    await holder.exited;
  }
  const before = Date.now();
  const done = await tender("restore", `${store}.bak`);
  expect(done.code).toBe(0);
  expect(Number(/event (\d+) marks the restore/.exec(done.err)?.[1])).toBeGreaterThanOrEqual(before + ID_GAP);
});

test("a schema 2 store backs up as is and restores upgraded, the backup left untouched and old presence rows unverified", () => {
  const old = join(root, "v2.db");
  const db = openDb(old);
  db.run("ALTER TABLE presence DROP COLUMN verified");
  db.run("INSERT INTO presence (identity_id, session_ref, state, last_seen_at) VALUES (1, 's', 'idle', 0)");
  db.run("PRAGMA user_version = 2");
  db.close();
  const copy = backup(old, join(root, "v2.bak"));
  const saved = readFileSync(copy);
  restore(copy, file());
  expect(readFileSync(copy).equals(saved)).toBe(true);
  const kept = new Database(copy, { readonly: true });
  expect(kept.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  kept.close();
  const live = openHubDb(file());
  expect(live.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA.version });
  expect(live.query("SELECT session_ref, verified FROM presence").all()).toEqual([{ session_ref: "s", verified: 0 }]);
  live.close();
});
