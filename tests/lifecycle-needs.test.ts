import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { cancel, claim, claimNext, propose } from "../src/hub/tasks";
import { T0 } from "./lifecycle";

test("a task whose need was canceled is claimable, and the claim alerts the owner once", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "a")).agentId;
  const base = propose(db, T0, 1, { repo: "acme/web", title: "Base" }).task.id;
  const next = propose(db, T0, 1, { repo: "acme/web", title: "Next", needs: [base] }).task.id;
  cancel(db, T0, 1, base);
  expect(claimNext(db, T0, agent, { repos: ["*"] })?.task.id).toBe(next);
  const alerts = db.query<{ kind: string; subject_id: number; data: string }, []>("SELECT kind, subject_id, data FROM events WHERE kind LIKE 'alert.%'").all();
  expect(alerts.map((a) => [a.kind, a.subject_id, JSON.parse(a.data)])).toEqual([["alert.need_closed", 1, { task: `T-${next}`, needs: [{ task: `T-${base}`, state: "canceled" }] }]]);
  expect(() => claim(db, T0, agent, next)).toThrow();
});
