import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { backup, restore } from "../src/hub/backup";
import { propose } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "hub.db");
const dir = () => `${file()}.backups`;
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const backupAt = (time: string) => utimesSync(backup(file()), new Date(time), new Date(time));
const tasks = () => {
  const db = openHubDb(file());
  const titles = db.query<{ title: string }, []>("SELECT title FROM tasks").all().map((t) => t.title);
  db.close();
  return titles;
};

test("bad data backed up over and over leaves the hour's first copy, which restores", () => {
  const db = openHubDb(file());
  propose(db, Date.now(), 1, { repo: "acme/web", title: "good" });
  backupAt("2026-12-22T10:05:00Z");
  db.run("DELETE FROM tasks");
  for (let minute = 10; minute < 50; minute++) backupAt(`2026-12-22T10:${minute}:00Z`);
  db.close();
  expect(readdirSync(dir()).sort()).toEqual(["2026-12-22T10.bak"]);
  expect([mode(dir()), mode(join(dir(), "2026-12-22T10.bak"))]).toEqual(["700", "600"]);

  restore(`${file()}.bak`, file());
  expect(tasks()).toEqual([]);
  restore(join(dir(), "2026-12-22T10.bak"), file());
  expect(tasks()).toEqual(["good"]);
});

test("a failed backup keeps the last one and every generation", () => {
  openHubDb(file()).close();
  backupAt("2026-12-22T10:05:00Z");
  backupAt("2026-12-22T11:05:00Z");
  writeFileSync(file(), "");
  expect(() => backup(file())).toThrow("not a tender store");
  expect(readdirSync(dir())).toEqual(["2026-12-22T10.bak"]);
  expect(statSync(`${file()}.bak`).mtime).toEqual(new Date("2026-12-22T11:05:00Z"));
});

test.skipIf(process.getuid!() === 0)("a backup that cannot keep the last one as a generation leaves it in place", () => {
  openHubDb(file()).close();
  backupAt("2026-12-22T10:05:00Z");
  mkdirSync(dir());
  chmodSync(dir(), 0o500);
  try {
    expect(() => backup(file())).toThrow("EACCES");
  } finally {
    chmodSync(dir(), 0o700);
  }
  expect(statSync(`${file()}.bak`).mtime).toEqual(new Date("2026-12-22T10:05:00Z"));
});

test("the newest 24 generations and the first of each of the newest 7 days are kept, and no other file is touched", () => {
  openHubDb(file()).close();
  mkdirSync(dir());
  const two = (n: number) => String(n).padStart(2, "0");
  for (let day = 1; day <= 10; day++) for (let hour = 0; hour < 24; hour++) writeFileSync(join(dir(), `2026-12-${two(day)}T${two(hour)}.bak`), "");
  writeFileSync(join(dir(), "2026-12-01-before-cleanup.bak"), "");
  backup(file());
  const left = readdirSync(dir()).sort();
  expect(left.filter((f) => !f.startsWith("2026-12-10"))).toEqual(["2026-12-01-before-cleanup.bak", "2026-12-04T00.bak", "2026-12-05T00.bak", "2026-12-06T00.bak", "2026-12-07T00.bak", "2026-12-08T00.bak", "2026-12-09T00.bak"]);
  expect(left.filter((f) => f.startsWith("2026-12-10"))).toHaveLength(24);
});
