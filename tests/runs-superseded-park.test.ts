import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { drain } from "../src/hub/outbox";
import { cancel, propose } from "../src/hub/tasks";

const T0 = Date.UTC(2026, 10, 8);

test("a park dropped as superseded never marks its run parked, and hides no other event", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const worker = join(db, T0, newAgent(db, T0, "w1")).token;
  const api = hub(db, () => T0);
  const call = async (token: string, method: string, url: string, body?: object) =>
    (await api.fetch(new Request(`http://hub${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": crypto.randomUUID() }) }, body: body && JSON.stringify(body) }))).text();
  propose(db, T0, 1, { repo: "acme/web", title: "Fix 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = JSON.parse(await call(worker, "POST", "/v1/tasks/T-1/claim", {}));
  const { outbox_id } = JSON.parse(await call(worker, "POST", "/v1/tasks/T-1/tracker", { attempt_id: c.attempt_id, fence: c.fence, op: "park" }));
  // A runner event whose data happens to name that row still counts.
  expect(JSON.parse(await call(worker, "POST", "/v1/events", { kind: "handoff", repo: "acme/web", ticket: "gh-1", data: { outbox_id }, task: "T-1" }))).toEqual({ ok: true });
  cancel(db, T0, 1, 1);
  await drain(db, () => T0, () => undefined, () => {});
  expect(db.query("SELECT outcome FROM outbox").all()).toEqual([{ outcome: "superseded" }]);
  const line = JSON.parse(await call(owner, "GET", "/v1/runs"));
  expect([line.end_reason, line.parked, line.handoff]).toEqual(["canceled", false, true]);
});
