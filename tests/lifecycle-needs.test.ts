import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { drain, notifyOwners } from "../src/hub/outbox";
import { cancel, claim, claimNext, propose } from "../src/hub/tasks";
import { fakeTracker } from "./helpers";
import { T0, t1 } from "./lifecycle";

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

function hubOnly() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const f = fakeTracker({ inProgress: [t1()] });
  return { db, f, flush: () => drain(db, () => T0 + 10, () => ({ tracker: f.tr, ticket: t1() }), () => {}) };
}

test("a need_closed alert names the closed prerequisite and its state", () => {
  const { db } = hubOnly();
  propose(db, T0, 1, { repo: "acme/web", title: "Base", refs: [{ system: "github", externalId: "acme/web#2", kind: "ticket" }] });
  cancel(db, T0, 1, 2);
  db.run("INSERT INTO task_needs (task_id, needs_task_id) VALUES (1, 2)");
  claim(db, T0, 1, 1);
  notifyOwners(db, T0);
  const body = db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE op = 'comment'").get()!.payload;
  expect(JSON.parse(body).body).toBe("T-1: it was claimed though work it needs will not be done: #2 (T-2) canceled");
});
