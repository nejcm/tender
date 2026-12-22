import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb, SCHEMA } from "../src/db";
import { migrateStore } from "../src/hub/backup";
import { insert, storeV20 } from "./fixtures/store-v20";
import { root, useTempRoot } from "./helpers";

useTempRoot();

let file = "";
let saved = "";
beforeEach(() => {
  file = join(root, "hub.db");
  saved = `${file}.v20.bak`;
});

const read = (path: string) => {
  // Not read-only: macOS's SQLite refuses that for a WAL file without its -wal.
  const db = new Database(path, { readwrite: true, create: false });
  try {
    const all = (sql: string) => db.prepare<Record<string, unknown>, []>(sql).all();
    const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => t.name as string);
    return { version: all("PRAGMA user_version")[0]!.user_version, integrity: all("PRAGMA integrity_check")[0]!.integrity_check, rows: tables.map((t) => [t, all(`SELECT * FROM ${t} ORDER BY rowid`)]) };
  } finally {
    db.close();
  }
};

test("an older store is copied to a private backup of its own schema, then migrated; a second call touches neither", () => {
  storeV20(file).close();
  const before = read(file);
  expect(migrateStore(file)).toEqual({ from: 20, to: SCHEMA.version, backup: saved });
  expect(before).toMatchObject({ version: 20, integrity: "ok" });
  expect(read(saved)).toEqual(before);
  expect((statSync(saved).mode & 0o777).toString(8)).toBe("600");
  openHubDb(file).close();
  expect(read(file)).toMatchObject({ version: SCHEMA.version, integrity: "ok" });

  const kept = statSync(saved);
  expect(migrateStore(file)).toBeUndefined();
  expect(statSync(saved)).toEqual(kept);
});

test("a backup that cannot be written stops the migration with the store untouched", () => {
  storeV20(file).close();
  mkdirSync(saved);
  const before = readFileSync(file);
  expect(() => migrateStore(file)).toThrow(`${file} is unchanged: it could not be copied to ${saved}: `);
  expect(readFileSync(file)).toEqual(before);
  expect(readdirSync(root).filter((f) => f.includes(".bak"))).toEqual(["hub.db.v20.bak"]);
});

test("the next start clears what a start killed while it copied left behind", () => {
  storeV20(file).close();
  mkdirSync(`${saved}.partial`);
  for (const f of ["store", "store-journal"]) writeFileSync(join(`${saved}.partial`, f), "half a copy");
  expect(migrateStore(file)?.backup).toBe(saved);
  expect(read(saved)).toMatchObject({ version: 20, integrity: "ok" });
  expect(readdirSync(root).filter((f) => f.includes(".bak"))).toEqual(["hub.db.v20.bak"]);
});

test("a store with clashing runner names is refused by name after its backup, and stays at its schema", () => {
  const db = storeV20(file);
  insert(db, "identities", { id: 5, kind: "agent", name: "mac", owner_id: 2, created_at: 0 });
  db.close();
  const before = read(file);
  expect(() => migrateStore(file)).toThrow(`${file}: runner names must be unique in any case, but these clash: agent Mac (id 3) and agent mac (id 5); rename all but one of each in the store with sqlite3 and start again; the store is unchanged, and copied to ${saved}`);
  expect(read(file)).toEqual(before);
  expect(read(saved)).toEqual(before);
});

test("a refused start tried again adds no copy, and the copy from before a hand edit is kept beside the new one", () => {
  const edit = (sql: string) => {
    const db = new Database(file);
    db.run(sql);
    db.close();
  };
  const db = storeV20(file);
  insert(db, "identities", { id: 5, kind: "agent", name: "mac", owner_id: 2, created_at: 0 });
  db.run("UPDATE events SET data = hex(zeroblob(1500000))");
  db.close();
  const untouched = read(file);
  const copies = () => readdirSync(root).filter((f) => f.includes(".bak")).sort();
  for (let i = 0; i < 3; i++) expect(() => migrateStore(file)).toThrow("these clash");
  expect(copies()).toEqual(["hub.db.v20.bak"]);
  edit("UPDATE events SET data = substr(data, 1, length(data) - 1) || '1'");
  expect(() => migrateStore(file)).toThrow("these clash");
  edit("UPDATE identities SET name = 'mac-2' WHERE id = 5");
  const fixed = read(file);
  expect(migrateStore(file)?.backup).toBe(saved);
  expect(copies()).toEqual(["hub.db.v20.bak", "hub.db.v20.bak.1", "hub.db.v20.bak.2"]);
  expect(read(`${saved}.1`)).toEqual(untouched);
  expect(read(saved)).toEqual(fixed);
});

test("the hub refuses an older store it was not asked to migrate and a newer one, each with its way out", () => {
  storeV20(file).close();
  expect(() => openHubDb(file)).toThrow("schema 20); start tender hub serve or tender runner run of this version");
  const newer = new Database(file);
  newer.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  newer.close();
  expect(() => openHubDb(file)).toThrow(`newer than this tender's schema ${SCHEMA.version}; use a tender version that reads schema ${SCHEMA.version + 1}`);
});

test("a missing, empty, current, newer, below-floor or foreign store is left alone", () => {
  expect(migrateStore(file)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, "");
  expect(migrateStore(file)).toBeUndefined();
  expect(statSync(file).size).toBe(0);
  storeV20(file).close();
  for (const pragma of [`user_version = ${SCHEMA.version}`, `user_version = ${SCHEMA.version + 1}`, "user_version = 19", "application_id = 7"]) {
    const db = new Database(file);
    db.run(`PRAGMA ${pragma}`);
    db.close();
    const before = readFileSync(file);
    expect(migrateStore(file)).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
  }
  expect(readdirSync(root).filter((f) => f.endsWith(".bak"))).toEqual([]);
});
