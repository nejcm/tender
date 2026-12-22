import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db";
import { backup } from "../src/hub/backup";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("backup keeps the last good copy when the store is not a tender store", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  const good = readFileSync(backup(file));
  writeFileSync(file, "");
  expect(() => backup(file)).toThrow("not a tender store");
  expect(readFileSync(`${file}.bak`)).toEqual(good);
});

test("backup keeps the last good copy when the store has an events table but is not at the schema", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  const good = readFileSync(backup(file));
  rmSync(file);
  const other = new Database(file);
  other.run("CREATE TABLE events (x)");
  other.close();
  expect(() => backup(file)).toThrow("not a tender store");
  expect(readFileSync(`${file}.bak`)).toEqual(good);
});

test("backup keeps the last good copy when restore could not mark the store", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  const good = readFileSync(backup(file));
  const damaged = new Database(file);
  damaged.run("ALTER TABLE events DROP COLUMN host");
  damaged.close();
  expect(() => backup(file)).toThrow("no column named host");
  expect(readFileSync(`${file}.bak`)).toEqual(good);
});

test("backup of a closed store adds no -wal or -shm beside it, and a missing destination fails cleanly", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  // macOS's SQLite keeps both after the last close.
  const beside = () => [existsSync(`${file}-wal`), existsSync(`${file}-shm`)];
  const before = beside();
  if (process.platform !== "darwin") expect(before).toEqual([false, false]);
  backup(file);
  expect(beside()).toEqual(before);
  expect(() => backup(file, join(root, "missing", "hub.bak"))).toThrow();
});
