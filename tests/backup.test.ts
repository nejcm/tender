import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { openDb, openHubDb, SCHEMA } from "../src/db";
import { hub } from "../src/hub/api";
import { openNodeDb } from "../src/node/client";
import { ownerToken } from "../src/hub/auth";
import { backup, restore } from "../src/hub/backup";
import { ID_GAP } from "../src/protocol";
import { propose } from "../src/hub/tasks";
import { parseArgs } from "../src/args";
import { storeV20 } from "./fixtures/store-v20";
import { CLI_TIMEOUT, flockHolder, raw, root, useTempRoot } from "./helpers";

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

test("a later backup replaces the last one and leaves no other file beside the store but the generations", () => {
  const db = openHubDb(file());
  backup(file());
  propose(db, Date.now(), 1, { repo: "acme/web", title: "later" });
  db.close();
  const copy = openDb(backup(file()));
  expect(count(copy, "tasks")).toBe(1);
  copy.close();
  expect(readdirSync(root).filter((f) => f.includes(".bak") && !/-(wal|shm)$/.test(f))).toEqual([`${basename(file())}.bak`]);
});

test("a backup leaves alone the directory a migration's copy would clear, since another backup may be running", () => {
  openHubDb(file()).close();
  const partial = `${file()}.bak.partial`;
  mkdirSync(partial);
  writeFileSync(join(partial, "store"), "being written");
  backup(file());
  expect(readFileSync(join(partial, "store"), "utf8")).toBe("being written");
});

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
  expect(existsSync(`${file()}.restoring`)).toBe(false);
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
  expect(existsSync(`${file()}.restoring`)).toBe(false);
  const live = openHubDb(file());
  expect(count(live)).toBe(1);
  live.close();
});

test("restore refuses a backup kept where it works, and leaves it there", () => {
  openHubDb(file()).close();
  const scratch = `${file()}.restoring`;
  backup(file(), scratch);
  expect(() => restore(scratch, file())).toThrow("move it elsewhere");
  expect(existsSync(scratch)).toBe(true);
  rmSync(scratch);
  mkdirSync(scratch);
  backup(file(), join(scratch, "store"));
  symlinkSync(join(scratch, "store"), join(root, "link.bak"));
  for (const from of [join(scratch, "store"), join(root, "link.bak")]) expect(() => restore(from, file())).toThrow("move it elsewhere");
  expect(existsSync(join(scratch, "store"))).toBe(true);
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
    return { code, err: err.replace(/^WARN SQLite .*\n/, "") };
  };
  expect(await tender("backup")).toEqual({ code: 0, err: `${store} backed up to ${store}.bak\n` });

  const lock = `${store}.lock`;
  const release = await flockHolder(lock);
  try {
    expect(await tender("restore", `${store}.bak`)).toEqual({ code: 1, err: `hub serve or a local tender runner run holds ${lock}; stop it first\n` });
  } finally {
    await release();
  }
  const before = Date.now();
  const done = await tender("restore", `${store}.bak`);
  expect(done.code).toBe(0);
  expect(Number(/event (\d+) marks the restore/.exec(done.err)?.[1])).toBeGreaterThanOrEqual(before + ID_GAP);
}, CLI_TIMEOUT);

test("hub backup refuses a schema 3 store, which this tender cannot upgrade", () => {
  const old = join(root, "v3.db");
  const db = openDb(old);
  db.run("PRAGMA user_version = 3");
  db.close();
  expect(() => backup(old, join(root, "v3.bak"))).toThrow(`(application_id ${SCHEMA.id}, schema 3)`);
});

const schema = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

test("a backup of a schema 20 store stays at schema 20, and restoring it gives a store at the current schema with the restore marked", () => {
  storeV20(file()).close();
  const copy = new Database(backup(file()), { readonly: true });
  expect([schema(copy), count(copy), count(copy, "tasks")]).toEqual([20, 2, 2]);
  copy.close();
  const marker = restore(`${file()}.bak`, file(), 0);
  const db = openHubDb(file());
  expect([schema(db), count(db, "tasks"), head(db)]).toEqual([SCHEMA.version, 2, marker]);
  expect(db.query("SELECT kind FROM events ORDER BY id DESC LIMIT 1").get()).toEqual({ kind: "hub.restored" });
  db.close();
});

test("restore refuses a backup of a newer schema and leaves the live store as it was", () => {
  openHubDb(file()).close();
  const newer = join(root, "newer.bak");
  openHubDb(newer).close();
  const db = new Database(newer);
  db.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  db.close();
  const live = readFileSync(file());
  expect(() => restore(newer, file())).toThrow(`${newer} is a tender store at schema ${SCHEMA.version + 1}, newer than this tender's schema ${SCHEMA.version}`);
  expect(readFileSync(file())).toEqual(live);
});
