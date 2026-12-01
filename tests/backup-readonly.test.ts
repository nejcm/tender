import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS, openDb, schemaVersion } from "../src/db";
import { backup } from "../src/hub/backup";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("backup copies an older store, open or closed, without migrating it", () => {
  const file = join(root, "hub.db");
  const live = openDb(file, undefined, MIGRATIONS.slice(0, 16));
  live.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-1', 'start')");
  const copied = () => {
    const c = new Database(backup(file), { readonly: true });
    const out = [schemaVersion(c), c.query("SELECT count(*) AS n FROM events").get()];
    c.close();
    return out;
  };
  expect(copied()).toEqual([16, { n: 1 }]);
  expect(schemaVersion(live)).toBe(16);
  live.close();
  expect(copied()).toEqual([16, { n: 1 }]);
  const after = new Database(file, { readonly: true });
  expect(schemaVersion(after)).toBe(16);
  after.close();
});

test("backup keeps the last good copy when the store is not a tender store", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  const good = readFileSync(backup(file));
  writeFileSync(file, "");
  expect(() => backup(file)).toThrow("not a tender store");
  expect(readFileSync(`${file}.bak`)).toEqual(good);
});

test("backup keeps the last good copy when the store has an events table but does not migrate", () => {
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

test("backup keeps the last good copy when the store migrates but restore could not mark it", () => {
  const file = join(root, "hub.db");
  openDb(file, undefined, MIGRATIONS.slice(0, 17)).close();
  const good = readFileSync(backup(file));
  const damaged = new Database(file);
  damaged.run("ALTER TABLE events DROP COLUMN host");
  damaged.close();
  expect(() => backup(file)).toThrow("no column named host");
  expect(readFileSync(`${file}.bak`)).toEqual(good);
});

test("backup of a closed store leaves no -wal or -shm beside it, and a missing destination fails cleanly", () => {
  const file = join(root, "hub.db");
  openDb(file).close();
  backup(file);
  expect([existsSync(`${file}-wal`), existsSync(`${file}-shm`)]).toEqual([false, false]);
  expect(() => backup(file, join(root, "missing", "hub.bak"))).toThrow();
});
