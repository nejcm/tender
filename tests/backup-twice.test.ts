import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { backup, restore } from "../src/hub/backup";
import { feed } from "../src/hub/feed";
import { propose } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("restoring the same backup twice never hands out an id the first restore already gave out", () => {
  const file = join(root, "hub.db");
  let db = openHubDb(file);
  ownerToken(db, Date.now(), "nejc");
  const task = (title: string) => propose(db, Date.now(), 1, { repo: "acme/web", title });
  task("a");
  backup(file);
  db.close();

  const first = restore(`${file}.bak`, file, 0);
  db = openHubDb(file);
  task("after first 1");
  task("after first 2");
  const seen = db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  db.close();

  const second = restore(`${file}.bak`, file, 0);
  expect(second).toBeGreaterThan(seen);
  db = openHubDb(file);
  task("after second 1");
  task("after second 2");
  const caller = { identityId: 1, scopes: { repos: ["*"], actions: ["*"] } } as never;
  expect(() => feed(db, caller, seen)).toThrow(`no event ${seen}`);
  expect(feed(db, caller, second).events.map((e) => e.id)).toEqual([second + 1, second + 2]);
  expect(first).toBeLessThan(second);
  db.close();
});

test("a second restore of the same backup onto a lost store still lands past every id the first gave out, by the clock", () => {
  const file = join(root, "hub.db");
  let db = openHubDb(file);
  propose(db, Date.now(), 1, { repo: "acme/web", title: "a" });
  backup(file);
  db.close();
  const T = Date.UTC(2026, 10, 1);
  restore(`${file}.bak`, file, T);
  db = openHubDb(file);
  propose(db, Date.now(), 1, { repo: "acme/web", title: "after first" });
  const seen = db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  db.close();
  for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
  expect(restore(`${file}.bak`, file, T + 60_000)).toBeGreaterThan(seen);
});
