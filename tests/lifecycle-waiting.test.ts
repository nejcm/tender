import { beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { ticketFeedback } from "../src/hub/feedback";
import { LEASE } from "../src/hub/tasks";
import { fakeTracker, onPath, ticketComment, useTempRoot } from "./helpers";
import { nodeSetup, PR, t1 } from "./lifecycle";

useTempRoot();
beforeEach(() => void onPath("claude"));

const WIN = "acme/web/gh-1";
const { tr } = fakeTracker({});

// gh-1's session on node a, stopped while its question waits on the hub.
async function waiting() {
  const h = nodeSetup();
  const a = h.node("a");
  a.cfg.releaseWaitingAfter = 15;
  a.cfg.maxConcurrent = 1;
  const dir = repoDir(a.cfg, "acme/web");
  const file = (name: string) => join(dir, name);
  const pass = () => a.run(tr, async () => "idle");
  const task = () => h.db.query<{ state: string; attempt_id: number | null }, []>("SELECT state, attempt_id FROM tasks WHERE id = 1").get()!;
  const asks = () => h.db.query<{ id: number; question: string; state: string }, []>("SELECT id, question, state FROM asks ORDER BY id").all();
  const ask = async (question: string) => {
    writeFileSync(file("gh-1/.tender/run/question.md"), question);
    await pass();
    const q = JSON.parse(readFileSync(file("gh-1.question"), "utf8"));
    writeFileSync(file("gh-1.question"), JSON.stringify({ ...q, postedAt: Date.now() - 15 * 60_000 }));
    await pass();
    a.live.wins = [];
  };
  const reply = async (answer: string) => expect((await h.send(h.owner, `/v1/asks/${asks().at(-1)!.id}/answer`, { answer })).status).toBe(200);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  a.live.wins = [WIN];
  writeFileSync(file("gh-1/uncommitted.txt"), "work");
  await ask("Which DB?");
  expect([existsSync(file("gh-1.waiting")), a.starts(), task()]).toEqual([true, 1, { state: "blocked", attempt_id: 1 }]);
  return { h, a, file, pass, task, asks, ask, reply };
}

test("a session waiting for an answer gives its slot to the next ticket, keeps its claim across renews and a runner restart, and goes on once answered", async () => {
  const { h, a, file, pass, task, reply } = await waiting();
  expect((await h.send(h.owner, "/v1/tasks/propose", { repo: "acme/web", title: "Next" })).status).toBe(200);
  await pass();
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).at(-1)).toContain("acme/web/T-2");
  a.live.wins = ["acme/web/T-2"];
  for (let i = 0; i < 4; i++) {
    h.step(LEASE / 2);
    if (i === 2) a.restart();
    await a.w.tick();
    await pass();
    h.sweep();
    expect(task()).toEqual({ state: "blocked", attempt_id: 1 });
  }
  await reply("Postgres");
  await pass();
  expect([a.starts(), existsSync(file("gh-1.waiting")), task()]).toEqual([1, true, { state: "working", attempt_id: 1 }]);
  a.cfg.maxConcurrent = 2;
  await pass();
  a.live.wins = [WIN, "acme/web/T-2"];
  expect([a.starts(), existsSync(file("gh-1.waiting")), existsSync(file("gh-1/uncommitted.txt")), task()]).toEqual([2, false, true, { state: "working", attempt_id: 1 }]);
  expect(readFileSync(file("gh-1/.tender/run/answer.md"), "utf8")).toContain("Which DB?\n</question>\n<answer from=\"nejc\" ticket=\"gh-1\">\nPostgres\n");
  expect(readFileSync(file("gh-1.sh"), "utf8")).toContain("TENDER_SESSION");
  await pass();
  expect([a.starts(), h.count("task.exited"), task()]).toEqual([2, 0, { state: "working", attempt_id: 1 }]);
});

test("a second question after the restart is a new ask, whose own answer restarts the session again with one note", async () => {
  const { a, file, pass, asks, ask, reply, task } = await waiting();
  await reply("Postgres");
  await pass();
  a.live.wins = [WIN];
  await ask("Which cache?");
  expect([asks().map((q) => [q.question, q.state]), existsSync(file("gh-1.waiting")), a.starts()]).toEqual([[["Which DB?", "answered"], ["Which cache?", "open"]], true, 2]);
  await reply("Redis");
  await pass();
  expect([a.starts(), existsSync(file("gh-1.waiting")), task()]).toEqual([3, false, { state: "working", attempt_id: 1 }]);
  const answer = readFileSync(file("gh-1/.tender/run/answer.md"), "utf8");
  expect([answer.includes("Which cache?"), answer.includes("Redis"), answer.includes("Postgres")]).toEqual([true, true, false]);
  expect(readFileSync(file("gh-1.prompt.md"), "utf8").split("You are continuing ticket gh-1.").length).toBe(2);
});

test("a ticket comment that is no answer starts nothing while the session is stopped, waits for the restarted one, and is PR feedback when that one never took it", async () => {
  const { h, a, file, pass, task } = await waiting();
  ticketComment(h.db, h.now(), "k1", "also add a test");
  await pass();
  expect([a.starts(), existsSync(file("gh-1.waiting")), task().state]).toEqual([1, true, "blocked"]);
  h.db.run("UPDATE outbox SET done_at = ?, outcome = 'sent', result = ? WHERE idempotency_key = 'ask:1'", [h.now(), new Date(h.now()).toISOString()]);
  ticketComment(h.db, h.now(), "k2", "Postgres", "op", h.now() + 1000);
  await pass();
  a.live.wins = [WIN];
  expect([a.starts(), task()]).toEqual([2, { state: "working", attempt_id: 1 }]);
  const { seq } = JSON.parse(readFileSync(file("gh-1.steer"), "utf8"));
  expect((await a.w.comments("acme/web", "gh-1", seq)).filter((c) => c.trust !== "hub").map((c) => [c.body, !!c.answer])).toEqual([["also add a test", false], ["Postgres", true]]);
  a.live.pr = PR;
  await pass();
  expect(task().state).toBe("in_review");
  expect(ticketFeedback(h.db, 1, 1).items.map((c) => c.body)).toEqual(["also add a test"]);
});

test.each(["the runner's renew", "a pass"])("a ticket canceled while its question waits, seen first by %s, drops the marker, keeps the clone, and a late answer starts nothing", async (first) => {
  const { h, a, file, pass, task } = await waiting();
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  if (first === "the runner's renew") await a.w.tick();
  await pass();
  expect([task().state, existsSync(file("gh-1.waiting")), existsSync(file("gh-1/uncommitted.txt"))]).toEqual(["canceled", false, true]);
  await pass();
  expect(a.starts()).toBe(1);
});

test("a lease lost while the question waits drops the marker and keeps the clone; the late answer does not restart the session here", async () => {
  const { h, a, file, pass, reply } = await waiting();
  h.step(LEASE + 1);
  h.sweep();
  h.db.run("UPDATE tasks SET state = 'open', attempt_id = NULL, claimed_by = NULL, lease_expires_at = NULL, paused = 1 WHERE id = 1");
  await a.w.tick();
  expect([a.rows()[0]!.state, existsSync(file("gh-1.waiting")), existsSync(file("gh-1/uncommitted.txt"))]).toEqual(["lost", false, true]);
  await reply("Postgres").catch(() => {});
  await pass();
  expect(a.starts()).toBe(1);
});

test("a PR opened while the question waits keeps its claim renewed when the report fails, and the next pass reports it", async () => {
  const { h, a, file, pass, task } = await waiting();
  const lease = () => h.db.query<{ at: number }, []>("SELECT lease_expires_at AS at FROM tasks WHERE id = 1").get()!.at;
  const send = a.io.fetch!;
  a.io.fetch = (async (r: Request) => (r.url.endsWith("/report") ? Promise.reject(new Error("connection refused")) : send(r))) as typeof fetch;
  a.live.pr = PR;
  await pass();
  expect([task().state, existsSync(file("gh-1.waiting"))]).toEqual(["blocked", true]);
  h.step(LEASE / 2);
  await a.w.tick();
  expect(lease()).toBe(h.now() + LEASE);
  a.io.fetch = send;
  await pass();
  expect([task().state, existsSync(file("gh-1.waiting")), a.starts()]).toEqual(["in_review", false, 1]);
});
