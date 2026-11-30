import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { claim, exited, follow, propose, reopen } from "../src/hub/tasks";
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

test("a tracker taken and ready does not reset the orphan budget: the next orphaning blocks the task", () => {
  const { db, orphan } = setup();
  expect(orphan()).toBe("orphaned");
  expect([follow(db, T0, 1, 1, "taken"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  expect(orphan()).toBe("blocked");
  expect(kinds(db).at(-1)).toBe("task.blocked");
});

test("a twice-orphaned task whose ticket is closed and reopened gets one more claim; only the owner's reopen resets the budget", () => {
  const { db, orphan } = setup();
  expect([orphan(), orphan()]).toEqual(["orphaned", "blocked"]);
  expect([follow(db, T0, 1, 1, "closed"), follow(db, T0, 1, 1, "ready")]).toEqual([true, true]);
  expect(orphan()).toBe("blocked");
  reopen(db, T0, 1, 1);
  expect([orphan(), orphan()]).toEqual(["orphaned", "blocked"]);
});
