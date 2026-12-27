import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, recorder, SCHEMA, sqliteCheck } from "../src/db";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { CLI_TIMEOUT, root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "tender.db");
const tables = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
const version = (db: Database) => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
const count = (db: Database) => db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;

test("a new db is created at the current schema in WAL mode, and one at another version is refused", () => {
  const db = openDb(file());
  expect(version(db)).toBe(SCHEMA.version);
  expect(tables(db)).toEqual(["areas", "artifacts", "asks", "attempts", "events", "external_identities", "external_refs", "idempotency", "identities", "intake_runs", "intake_seen", "join_codes", "mentions", "messages", "outbox", "pools", "presence", "prs", "read_positions", "repos", "task_needs", "tasks", "tokens", "tracker_cursors"]);
  expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
  expect(db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('intake_runs')").all().map((r) => r.name)).toEqual(["rule", "ran_at", "error", "task_id", "state", "next_state", "filed", "unfiled"]);
  db.close();
  const again = openDb(file());
  expect(version(again)).toBe(SCHEMA.version);
  again.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  again.close();
  expect(() => openDb(file())).toThrow(`${file()} is not a tender store of this tender version (application_id ${SCHEMA.id}, schema ${SCHEMA.version + 1}), newer than this tender's schema ${SCHEMA.version}; use a tender version that reads schema ${SCHEMA.version + 1}, or put back its backup from before the upgrade, if there is one: tender hub restore ${file()}.v${SCHEMA.version}.bak (it needs a "hub" section: add "hub": {} to a config without one)`);
  rmSync(file());
  const foreign = new Database(file());
  foreign.run("CREATE TABLE events (x)");
  foreign.close();
  expect(() => openDb(file())).toThrow("is not a tender store of this tender version (application_id 0, schema 0)");
  const left = new Database(file());
  expect(left.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("delete");
  left.close();
});

const settings = (db: Database) => ["synchronous", "auto_vacuum", "journal_size_limit"].map((p) => db.query<[number], []>(`PRAGMA ${p}`).values()[0]![0]);

test("a store syncs every commit, vacuums incrementally and caps its journal; one made without auto-vacuum still opens", () => {
  openDb(file()).close();
  let db = openDb(file());
  expect(settings(db)).toEqual([2, 2, 67_108_864]);
  db.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-1', 'start')");
  for (const sql of ["PRAGMA journal_mode = DELETE", "PRAGMA auto_vacuum = NONE", "VACUUM"]) db.run(sql);
  db.close();
  db = openDb(file());
  expect(settings(db)).toEqual([2, 0, 67_108_864]);
  expect(count(db)).toBe(1);
  db.close();
});

test("a SQLite before 3.51.3 is refused on Linux with what to update", () => {
  const check = (version: string) => sqliteCheck(version, "linux");
  expect(check("3.51.2")).toThrow("SQLite 3.51.2 has a bug that can corrupt a store two processes write (https://sqlite.org/wal.html#walresetbug); tender needs 3.51.3 or later: update bun to 1.3.14 or later");
  expect(check("3.9.0")).toThrow("SQLite 3.9.0 has a bug");
  expect(check("3.51.3")).not.toThrow();
  expect(check("3.100.0")).not.toThrow();
});

test("a SQLite before 3.51.3 on macOS is warned about once and used", () => {
  const lines: string[] = [];
  const check = sqliteCheck("3.51.0", "darwin", (line) => lines.push(line));
  check();
  check();
  sqliteCheck("3.51.3", "darwin", (line) => lines.push(line))();
  expect(lines).toEqual(["WARN SQLite 3.51.0 has a bug that can corrupt a store two processes write (https://sqlite.org/wal.html#walresetbug); 3.51.3 fixes it: bun uses the one macOS ships, so update macOS"]);
  const said: string[] = [];
  const checked = sqliteCheck("3.51.0", "darwin", (line) => lines.push(line));
  checked((line) => said.push(line));
  checked();
  expect([said, lines.length]).toEqual([[lines[0]!], 1]);
});

test("a store at schema 1, from before the pause flag, is refused", () => {
  const db = openDb(file());
  db.run("PRAGMA user_version = 1");
  db.close();
  expect(() => openDb(file())).toThrow(`(application_id ${SCHEMA.id}, schema 1); delete it`);
});

test("a store at schema 3, from before the tasks' ticket facts, is refused", () => {
  const db = openDb(file());
  db.run("PRAGMA user_version = 3");
  db.close();
  expect(() => openDb(file())).toThrow(`(application_id ${SCHEMA.id}, schema 3); delete it`);
});

test("a node store at schema 1, from before its kept lease deadline, is refused", () => {
  const node = join(root, NODE_DB);
  const db = openNodeDb(node);
  db.run("PRAGMA user_version = 1");
  db.close();
  expect(() => openNodeDb(node)).toThrow("(application_id 1953394532, schema 1); delete it");
});

test("a node store of a newer schema is refused with the delete hint, as it has no migrations or backup", () => {
  const node = join(root, NODE_DB);
  const db = openNodeDb(node);
  const newer = version(db) + 1;
  db.run(`PRAGMA user_version = ${newer}`);
  db.close();
  expect(() => openNodeDb(node)).toThrow(`(application_id 1953394532, schema ${newer}); delete it`);
});

test("a hub store and a node store refuse to open as each other", () => {
  const node = join(root, NODE_DB);
  openNodeDb(node).close();
  openDb(file()).close();
  expect(() => openDb(node)).toThrow("is not a tender store");
  expect(() => openNodeDb(file())).toThrow("is not a node store");
});

// On macOS tender warns once per process about the system SQLite.
const stderrOf = async (p: { stderr: ReadableStream }) => (await new Response(p.stderr).text()).replace(/^WARN SQLite .*\n/, "");

test("processes opening and polling new files while they are created see each one empty or whole, never foreign", async () => {
  const n = 60;
  const at = (i: number) => join(root, `s${i}.db`);
  const loop = (body: string) => `const { isStore, openDb } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))}); const { Database } = await import("bun:sqlite"); const { existsSync } = await import("node:fs"); for (let i = 0; i < ${n}; i++) { const f = ${JSON.stringify(root)} + "/s" + i + ".db"; while (!existsSync(f)) Bun.sleepSync(1); ${body} }`;
  // macOS's SQLite cannot open a WAL file read-only until its -wal exists, a moment after the header says WAL.
  const poll = loop(`const db = new Database(f, { readonly: true }); db.run("PRAGMA busy_timeout = 5000"); for (;;) try { if (isStore(db)) break; } catch (e) { if (e.code !== "SQLITE_CANTOPEN") throw e; } db.close();`);
  const readers = [poll, poll, poll, loop("openDb(f).close();"), loop("openDb(f).close();")].map((script) => Bun.spawn(["bun", "-e", script], { stderr: "pipe" }));
  const open: Database[] = [];
  for (let i = 0; i < n; i++) {
    new Database(at(i)).close();
    await Bun.sleep(15);
    open.push(openDb(at(i)));
  }
  const codes = await Promise.all(readers.map((p) => p.exited));
  for (const db of open) db.close();
  expect(await Promise.all(readers.map((p) => stderrOf(p)))).toEqual(["", "", "", "", ""]);
  expect(codes).toEqual([0, 0, 0, 0, 0]);
}, CLI_TIMEOUT);

test("two processes create and write at once while a reader reads", async () => {
  const script = (n: number) => `const { recorder } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))}); const e = recorder(${JSON.stringify(file())}, "p${n}", (m) => console.error(m)); for (let i = 0; i < 200; i++) e("start", "acme/web", "gh-" + i);`;
  const procs = [1, 2].map((n) => Bun.spawn(["bun", "-e", script(n)], { stderr: "pipe" }));
  const codes = await Promise.all(procs.map((p) => p.exited));
  // The recorder drops and logs an event that waits out the busy timeout, which a slow disk can cause; a recorder that does not wait loses most of them.
  const drops = (await Promise.all(procs.map((p) => stderrOf(p)))).join("").split("\n").filter(Boolean);
  expect(drops.filter((l) => !/^event start acme\/web\/gh-\d+ not recorded: database is locked$/.test(l))).toEqual([]);
  expect(codes).toEqual([0, 0]);
  const kept = 400 - drops.length;
  expect(kept).toBeGreaterThan(300);
  const writer = openDb(file());
  const reader = new Database(file(), { readonly: true });
  writer.run("BEGIN IMMEDIATE");
  writer.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-x', 'start')");
  expect(count(reader)).toBe(kept);
  writer.run("COMMIT");
  expect(count(reader)).toBe(kept + 1);
  reader.close();
  writer.close();
});

test("an event under another process's held write lock is dropped and logged within the busy timeout", async () => {
  openDb(file()).close();
  const holder = Bun.spawn(["bun", "-e", `const { Database } = await import("bun:sqlite"); const db = new Database(${JSON.stringify(file())}); db.run("BEGIN IMMEDIATE"); console.log("held"); await Bun.sleep(5000);`], { stdout: "pipe" });
  try {
    await holder.stdout.getReader().read();
    const logs: string[] = [];
    const started = performance.now();
    recorder(file(), "box", (m) => logs.push(m))("start", "acme/web", "gh-1");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(logs).toEqual([expect.stringMatching(/^event start acme\/web\/gh-1 not recorded: .*locked/)]);
  } finally {
    holder.kill();
  }
});

test("a db deleted mid-run is recreated on the next event", () => {
  const logs: string[] = [];
  const event = recorder(file(), "box", (m) => logs.push(m));
  event("start", "acme/web", "gh-1");
  for (const f of ["", "-wal", "-shm"]) rmSync(file() + f, { force: true });
  event("claim", "acme/web", "gh-1", { x: 1 });
  const db = openDb(file());
  expect(db.query("SELECT host, repo, ticket, kind, data FROM events").all()).toEqual([{ host: "box", repo: "acme/web", ticket: "gh-1", kind: "claim", data: '{"x":1}' }]);
  db.close();
  expect(logs).toEqual([]);
});

test("a failed write is logged, never thrown", () => {
  mkdirSync(file());
  const logs: string[] = [];
  recorder(file(), "box", (m) => logs.push(m))("start", "acme/web", "gh-1");
  expect(logs).toEqual([expect.stringMatching(/^event start acme\/web\/gh-1 not recorded: /)]);
});

test("a file whose tables mimic the header pragmas is not taken for a store", () => {
  const db = new Database(file());
  db.run(`CREATE TABLE pragma_application_id (application_id INTEGER)`);
  db.run(`INSERT INTO pragma_application_id VALUES (${SCHEMA.id})`);
  db.run(`CREATE TABLE pragma_user_version (user_version INTEGER)`);
  db.run(`INSERT INTO pragma_user_version VALUES (${SCHEMA.version})`);
  db.close();
  expect(() => openDb(file())).toThrow("is not a tender store of this tender version (application_id 0, schema 0)");
  const left = new Database(file());
  expect(left.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("delete");
  left.close();
});

test("every way to open a store refuses a SQLite with the WAL-reset bug", () => {
  openDb(file()).close();
  const script = `
    Object.defineProperty(process, "platform", { value: "linux" });
    const { Database } = await import("bun:sqlite");
    const query = Database.prototype.query;
    Database.prototype.query = function (sql) { return sql.includes("sqlite_version()") ? { get: () => ({ v: "3.51.2" }) } : query.call(this, sql); };
    const { openDb, openExisting } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))});
    for (const open of [openDb, openExisting]) {
      try {
        open(${JSON.stringify(file())}).close();
        console.log(open.name + " opened it");
      } catch (e) {
        console.log(e.message.slice(0, 23));
      }
    }`;
  const run = Bun.spawnSync([process.execPath, "-e", script]);
  expect([run.stdout.toString(), run.stderr.toString()]).toEqual(["SQLite 3.51.2 has a bug\n".repeat(2), ""]);
});
