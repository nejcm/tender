import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { CANDIDATES, DECIDED } from "../src/guardrail";
import { JUDGED } from "../src/judge";
import { LAST_OF_KIND, RECHECKS } from "../src/ui/intake";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

// The intake reads of guardrail candidates, judge verdicts and the dashboard's history.
const BY_KIND = [CANDIDATES, JUDGED, RECHECKS, LAST_OF_KIND, DECIDED];

test("intake's reads of one kind's events search the kind index instead of scanning events", () => {
  const db = openHubDb(join(root, "hub.db"));
  for (const sql of BY_KIND) {
    expect(plan(db, sql)).toMatch(/SEARCH (events|f) USING (COVERING )?INDEX events_kind/);
    expect(plan(db, sql)).not.toMatch(/SCAN (events|f|m)\b/);
  }
  db.close();
});
