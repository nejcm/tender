import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { ownerToken } from "../src/hub/auth";
import { claim, exited, follow, propose, RETRIES, reopen } from "../src/hub/tasks";
import { kinds, stateOf, T0 } from "./lifecycle";

function setup() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const orphan = () => {
    const c = claim(db, T0, 1, 1);
    exited(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence });
    return stateOf(db);
  };
  return { db, orphan };
}

const budget = Array(RETRIES.infra).fill("orphaned");

test("a tracker taken and ready does not reset the retry budget: the orphaning past it blocks the task", () => {
  const { db, orphan } = setup();
  expect(budget.map(() => orphan())).toEqual(budget);
  expect([follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  expect(orphan()).toBe("blocked");
  expect(kinds(db).at(-1)).toBe("task.blocked");
});

test("a task past its retries whose ticket is closed and reopened gets one more claim; only the owner's reopen resets the budget", () => {
  const { db, orphan } = setup();
  expect([...budget, "blocked"].map(() => orphan())).toEqual([...budget, "blocked"]);
  expect([follow(db, T0, 1, 1, "closed"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  expect(orphan()).toBe("blocked");
  reopen(db, T0, 1, 1);
  expect([...budget, "blocked"].map(() => orphan())).toEqual([...budget, "blocked"]);
});

test("task ls --state open lists a requeued orphan, which is claimable, but not one still waiting for proof", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  for (const n of [1, 2]) propose(db, T0, 1, { repo: "acme/web", title: `Fix thing ${n}` });
  const c1 = claim(db, T0, 1, 1);
  exited(db, T0, 1, { taskId: 1, attemptId: c1.attemptId, fence: c1.fence });
  db.run("UPDATE tasks SET state = 'orphaned' WHERE id = 2");
  const api = hub(db, () => T0, [], () => {});
  const res = await api.fetch(new Request("http://hub/v1/tasks?state=open", { headers: { authorization: `Bearer ${owner}` } }));
  expect(((await res.json()).tasks as { id: string; state: string }[]).map((t) => [t.id, t.state])).toEqual([["T-1", "orphaned"]]);
});
