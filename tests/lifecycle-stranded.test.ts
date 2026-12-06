import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { authenticate, ownerToken } from "../src/hub/auth";
import { answer, ask } from "../src/hub/asks";
import { claim, LEASE, propose, report, sweep } from "../src/hub/tasks";
import { fakeTracker, useTempRoot } from "./helpers";
import { kinds, nodeSetup, PR, stateOf, T0, t1 } from "./lifecycle";

useTempRoot();

test("a claim whose answer was lost before a worker restart is replayed, and its expired grant is given back", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.drop = "/claim";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.drop = "";
  a.restart();
  h.step(LEASE + 1);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.count("task.claimed"), h.count("task.requeued")]).toEqual([0, 1, 1]);
  expect(a.rows().map((r) => r.state)).toEqual(["lost"]);
  expect(a.ndb.query("SELECT * FROM claim_keys").all()).toEqual([]);
});

for (const status of [401, 429]) {
  test(`a lost claim answer is still replayed after a retry refused with ${status} before reaching the claim`, async () => {
    const h = nodeSetup();
    const a = h.node("a");
    a.live.drop = "/claim";
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.drop = "";
    const fetch0 = a.io.fetch;
    a.io.fetch = (async () => Response.json({ error: "x", message: "refused" }, { status })) as unknown as typeof fetch;
    await a.run(fakeTracker({ ready: [t1()] }).tr).catch(() => {});
    a.io.fetch = fetch0;
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect([a.starts(), h.count("task.claimed"), a.rows().map((r) => r.state)]).toEqual([1, 1, ["held"]]);
  });
}

for (const [kind, body, type] of [
  ["page", "<html>not found</html>", "text/html"],
  ["JSON not_found", '{"error":"not_found"}', "application/json"],
]) {
  test(`a lost claim answer is still replayed after a 404 ${kind} from before the claim`, async () => {
    const h = nodeSetup();
    const a = h.node("a");
    a.live.drop = "/claim";
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    a.live.drop = "";
    const fetch0 = a.io.fetch;
    a.io.fetch = (async () => new Response(body, { status: 404, headers: { "content-type": type } })) as unknown as typeof fetch;
    await a.run(fakeTracker({ ready: [t1()] }).tr).catch(() => {});
    a.io.fetch = fetch0;
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect([a.starts(), h.count("task.claimed"), a.rows().map((r) => r.state)]).toEqual([1, 1, ["held"]]);
  });
}

test("a task goes to review only with its PR, so a PR-less report can be repaired", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1" });
  const c = claim(db, T0, 1, 1);
  const hold = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  expect(() => report(db, T0, 1, { ...hold, outcome: "in_review" })).toThrow("only with its PR");
  expect(stateOf(db)).toBe("claimed");
  report(db, T0, 1, { ...hold, outcome: "in_review", pr: PR });
  expect(stateOf(db)).toBe("in_review");
});

test("an answer after its question's lease ran out, before the sweep, orphans the task rather than reviving a dead claim", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1" });
  const c = claim(db, T0, 1, 1);
  const { ask_id } = ask(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, question: "Which DB?" });
  answer(db, T0 + LEASE + 1, 1, ask_id, "Postgres");
  expect(stateOf(db)).toBe("orphaned");
  expect(kinds(db).slice(-2)).toEqual(["task.unblocked", "task.orphaned"]);
  expect(sweep(db, T0 + 3 * LEASE + 2).requeued).toEqual([1]);
});

test("a claim refused scope_denied, its task relabelled after the listing, is skipped and drops its key, so the task is claimed once its labels match again", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["*"], actions: ["*"], labels: ["gpu"] }), authenticate(h.db, T0, a.token).tokenId]);
  const relabel = (labels: string[]) => h.db.run("UPDATE tasks SET labels = ?", [JSON.stringify(labels)]);
  const fetch0 = a.io.fetch;
  let onClaim: () => unknown = () => relabel(["cpu"]);
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/claim") && onClaim(), fetch0(r))) as typeof fetch;
  relabel(["gpu"]);
  await a.run(fakeTracker({ ready: [t1(["gpu"])] }).tr);
  expect([a.starts(), h.count("task.claimed"), a.ndb.query("SELECT * FROM claim_keys").all(), h.db.query("SELECT count(*) AS n FROM idempotency WHERE body LIKE '%scope_denied%'").get()]).toEqual([0, 0, [], { n: 1 }]);
  onClaim = () => {};
  relabel(["gpu"]);
  await a.run(fakeTracker({ ready: [t1(["gpu"])] }).tr);
  expect([a.starts(), h.count("task.claimed")]).toEqual([1, 1]);
});
