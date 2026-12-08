import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { RUN_EVENTS } from "../src/hub/runs";
import { OBSERVED } from "../src/hub/areas";
import { NEEDING } from "../src/hub/messages";
import { ROLLED_UP } from "../src/hub/planner";
import { DISMISS_QUESTIONS, DROP_SESSION_TOKENS, LAST_SIBLING, REVOKE_SESSION_TOKENS } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");

test("a claim's observed-area check, an ended attempt's question, sibling pacing, planner rollup and finding fan-out search an index", () => {
  const db = openHubDb(join(root, "hub.db"));
  const searches: [string, RegExp][] = [
    [OBSERVED, /SEARCH a USING INDEX areas_active/],
    [DISMISS_QUESTIONS, /SEARCH asks USING INDEX asks_task/],
    [LAST_SIBLING, /SEARCH s USING (COVERING )?INDEX tasks_parent/],
    [ROLLED_UP, /SEARCH c USING (COVERING )?INDEX tasks_parent/],
    [NEEDING, /SEARCH task_needs USING COVERING INDEX task_needs_needed/],
  ];
  for (const [sql, want] of searches) expect(plan(db, sql)).toMatch(want);
  db.close();
});

test("a task's run log reads its own and its attempts' events by subject, never by kind across the store", () => {
  const db = openHubDb(join(root, "hub.db"));
  const p = plan(db, RUN_EVENTS);
  expect(p.match(/USING INDEX events_subject/g)).toHaveLength(2);
  expect(p).not.toContain("events_kind");
  db.close();
});

test("revoking and dropping an attempt's session tokens search the partial attempt index", () => {
  const db = openHubDb(join(root, "hub.db"));
  for (const sql of [REVOKE_SESSION_TOKENS, DROP_SESSION_TOKENS]) expect(plan(db, sql)).toMatch(/SEARCH tokens USING INDEX tokens_attempt/);
  db.close();
});
