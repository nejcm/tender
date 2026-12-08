import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { SCOPE_WAITING } from "../src/hub/areas";
import { REPLACED } from "../src/hub/auth";
import { VISIBLE } from "../src/hub/feed";
import { LAST_REVIEW, LAST_STOP, SINCE } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

const HOT = [LAST_REVIEW, LAST_STOP, SCOPE_WAITING, SINCE, REPLACED];

test("queries for one subject's events search the subject index instead of scanning events", () => {
  const db = openHubDb(join(root, "hub.db"));
  for (const sql of HOT) {
    expect(plan(db, sql)).toMatch(/SEARCH e(vents)? USING (COVERING )?INDEX events_subject/);
    expect(plan(db, sql)).not.toMatch(/SCAN e(vents)?\b/);
  }
  expect(plan(db, HOT[0]!)).not.toContain("TEMP B-TREE");
  expect(plan(db, VISIBLE)).toContain("USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
  db.close();
});
