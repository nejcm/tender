import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, openDb, recorder, schemaVersion } from "../src/db";
import { findTask } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "tender.db");
const tables = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
const count = (db: Database) => db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;

test("a new db is migrated to the current version in WAL mode", () => {
  const db = openDb(file());
  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(tables(db)).toEqual(["areas", "artifacts", "asks", "attempts", "events", "external_identities", "external_refs", "idempotency", "identities", "intake_runs", "intake_seen", "join_codes", "mentions", "messages", "outbox", "presence", "prs", "read_positions", "repos", "schema_version", "task_needs", "tasks", "tokens", "tracker_cursors"]);
  expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
  expect(db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('intake_runs')").all().map((r) => r.name)).toEqual(["rule", "ran_at", "error"]);
  db.close();
  const again = openDb(file());
  expect(again.query("SELECT * FROM schema_version").all()).toEqual([{ version: MIGRATIONS.length }]);
  again.close();
});

test("a db at version 1 is migrated to current and keeps its events", () => {
  const old = new Database(file(), { create: true });
  old.run("CREATE TABLE schema_version (version INTEGER NOT NULL)");
  old.run(MIGRATIONS[0]!);
  old.run("INSERT INTO schema_version VALUES (1)");
  old.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-1', 'start')");
  old.close();
  const db = openDb(file());
  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(tables(db)).toContain("intake_seen");
  expect(count(db)).toBe(1);
  db.close();
});

test("an upgrade stores each pr ref in one spelling, and keeps refs that would collide as written, each resolving as before", () => {
  const old = new Database(file(), { create: true });
  old.run("CREATE TABLE schema_version (version INTEGER NOT NULL)");
  for (const sql of MIGRATIONS.slice(0, 20)) old.run(sql);
  old.run("INSERT INTO schema_version VALUES (20)");
  old.run("INSERT INTO repos (id, slug) VALUES (1, 'Acme/Web')");
  for (const [id, state] of [[1, "open"], [2, "in_review"]] as const) old.run("INSERT INTO tasks (id, repo_id, title, body, kind, state, created_at, updated_at) VALUES (?, 1, 't', '', 'work', ?, 0, 0)", [id, state]);
  const ref = (task: number, id: string, at: number) => old.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?, 'pr', 'pr', ?, ?, 'link', ?)", [task, id, id, at]);
  ref(1, "https://github.com/Acme/Web/pull/7", 1);
  ref(1, "https://github.com/acme/web/pull/8/", 2);
  ref(1, "https://github.com/acme/web/pull/9", 3);
  ref(2, "https://github.com/Acme/Web/pull/9", 4);
  ref(1, "opaque-7", 5);
  old.close();
  const db = openDb(file());
  expect(db.query("SELECT task_id, external_id FROM external_refs ORDER BY external_id").all()).toEqual([
    { task_id: 2, external_id: "https://github.com/Acme/Web/pull/9" },
    { task_id: 1, external_id: "https://github.com/acme/web/pull/7" },
    { task_id: 1, external_id: "https://github.com/acme/web/pull/8" },
    { task_id: 1, external_id: "https://github.com/acme/web/pull/9" },
    { task_id: 1, external_id: "opaque-7" },
  ]);
  expect([findTask(db, "pr:https://github.com/Acme/Web/pull/9")?.id, findTask(db, "pr:https://github.com/acme/web/pull/9")?.id, findTask(db, "pr:https://github.com/ACME/web/pull/8/files")?.id]).toEqual([2, 1, 1]);
  db.close();
});

test("two processes migrate and write at once while a reader reads", async () => {
  const script = (n: number) => `const { recorder } = await import(${JSON.stringify(join(import.meta.dir, "../src/db.ts"))}); const e = recorder(${JSON.stringify(file())}, "p${n}", (m) => { console.error(m); process.exit(1); }); for (let i = 0; i < 200; i++) e("start", "acme/web", "gh-" + i);`;
  const procs = [1, 2].map((n) => Bun.spawn(["bun", "-e", script(n)], { stderr: "pipe" }));
  const codes = await Promise.all(procs.map((p) => p.exited));
  expect(await Promise.all(procs.map((p) => new Response(p.stderr).text()))).toEqual(["", ""]);
  expect(codes).toEqual([0, 0]);
  const writer = openDb(file());
  const reader = new Database(file(), { readonly: true });
  writer.run("BEGIN IMMEDIATE");
  writer.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-x', 'start')");
  expect(count(reader)).toBe(400);
  writer.run("COMMIT");
  expect(count(reader)).toBe(401);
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
