import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, type Grant, issue, join, linkExternal, newAgent, ownerToken, SESSION_LIFE } from "../src/hub/auth";
import { adapterIdentity } from "../src/hub/intake";
import { enqueue, type Route } from "../src/hub/outbox";
import { type Pace, propose, reportAuth, UNREAD } from "../src/hub/tasks";
import { enroll, newPool } from "../src/hub/pools";
import { type Reason, untasked } from "../src/hub/why";
import { GONE, INTAKE_KIND, PLANNER } from "../src/protocol";
import type { Tracker } from "../src/types";
import { fakeTracker, ticket } from "./helpers";

const T0 = Date.UTC(2026, 10, 1);

const setup = (o: { pace?: Pace; route?: Route; log?: (m: string) => void; started?: number } = {}) => {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = (name: string, g: Grant = {}, by = "nejc") => join(db, T0, newAgent(db, T0, name, by, g)).token;
  const runner = agent("claude");
  const api = hub(db, () => clock, [], o.log ?? (() => {}), { pace: () => o.pace ?? {}, route: o.route, started: o.started });
  let n = 0;
  const call = async (token: string, method: string, url: string, body?: object) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (method === "POST") headers["idempotency-key"] = `k${++n}`;
    const res = await api.fetch(new Request(`http://hub${url}`, { method, headers, body: body && JSON.stringify(body) }));
    return { status: res.status, body: JSON.parse((await res.text()) || "{}") };
  };
  const claim = async (token: string, task = "T-1", body: object = {}) => (await call(token, "POST", `/v1/tasks/${task}/claim`, body)).body.error ?? "granted";
  const why = async (ref = "T-1", token = owner) => (await call(token, "GET", `/v1/why?ref=${encodeURIComponent(ref)}`)).body;
  const codes = (w: { reasons: { code: string }[] }) => w.reasons.map((r) => r.code);
  const runnerCodes = (w: { runners: { name: string; reasons: { code: string }[] }[] }, name = "claude") => w.runners.find((r) => r.name === name)?.reasons.map((r) => r.code);
  const task = (title = "Fix it", over: object = {}) => propose(db, clock, 1, { repo: "acme/web", title, ...over }).task.id;
  return { db, owner, runner, agent, call, claim, why, codes, runnerCodes, task, step: (ms: number) => (clock += ms) };
};

const ticketed = (labels: string[] | null) => {
  const { tr } = fakeTracker({});
  const route: Route = (system, id) => (system === "github" && id === "acme/web#12" ? { tracker: { ...tr, blockers: undefined }, ticket: ticket(12), label: "needs-human", readyLabel: "agent" } : undefined);
  const h = setup({ route });
  const id = h.task("Ticketed", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET labels = ? WHERE id = ?", [labels && JSON.stringify(labels), id]);
  return h;
};

test("why reads a ticket with no task by its <system>:<id>, and a source that throws reads as unknown", async () => {
  const { tr } = fakeTracker({});
  const h = setup({
    route: (system, id) => {
      if (system === "bad") throw new Error("boom");
      return `${system}:${id}` === "github:acme/web#12" ? { tracker: tr, ticket: ticket(12), label: "needs-human", readyLabel: "agent" } : undefined;
    },
  });
  expect(await h.why("github:acme/web#12")).toMatchObject({ task: null, ref: "github:acme/web#12", repo: "acme/web" });
  for (const ref of ["bad:1", "gh-12"]) expect(await h.why(ref)).toMatchObject({ error: "not_found", message: expect.stringContaining(`no task ${ref}, and no tracker source`) });
});

test("an open task nothing holds back is claimable and lists the runners that may claim it", async () => {
  const h = setup();
  h.task();
  const w = await h.why();
  expect(w).toMatchObject({ task: "T-1", repo: "acme/web", state: "open" });
  expect(h.codes(w)).toEqual(["claimable"]);
  expect(w.runners).toMatchObject([{ name: "claude", owner: "nejc", reasons: [] }]);
  expect(await h.claim(h.runner)).toBe("granted");
});

// Each case arranges a refusal and names the task it is on; `where` says whether why shows it for the task or for the runner.
const AGREE: [string, (h: ReturnType<typeof setup>) => Promise<unknown>, "task" | "runner", string?][] = [
  ["not_claimable", async (h) => (h.task(), await h.claim(h.owner)), "task"],
  ["paused", async (h) => (h.task(), await h.call(h.owner, "POST", "/v1/tasks/T-1/park")), "task"],
  ["needs_open", async (h) => h.db.run("UPDATE tasks SET blocked = 'blocked by #3' WHERE id = ?", [h.task()]), "task"],
  ["needs_open", async (h) => h.task("Later", { needs: [h.task("First")] }), "task", "T-2"],
  ["intake_runner", async (h) => h.task("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1" }), "task"],
  ["reserved", async (h) => (h.task(), await h.call(h.owner, "POST", "/v1/tasks/T-1/reserve")), "runner"],
  ["scope_denied", async (h) => (h.task(), h.db.run("UPDATE tokens SET scopes = json_set(scopes, '$.kinds', json('[\"bug\"]')) WHERE id = ?", [authenticate(h.db, T0, h.runner).tokenId])), "runner"],
];

test("why shows each refusal claim gives, under the same code", async () => {
  for (const [code, arrange, where, target = "T-1"] of AGREE) {
    const h = setup();
    await arrange(h);
    expect([code, await h.claim(h.runner, target)]).toEqual([code, code]);
    const w = await h.why(target);
    expect([code, where === "task" ? h.codes(w) : h.runnerCodes(w)]).toEqual([code, expect.arrayContaining([code])]);
    expect([code, h.codes(w).includes("claimable")]).toEqual([code, code === "intake_runner"]);
  }
});

test("an interactive token is refused an unreserved task, in claim and in why", async () => {
  const h = setup();
  const dev = h.agent("dev", { interactive: true });
  h.task();
  expect(await h.claim(dev)).toBe("not_reserved");
  expect(h.runnerCodes(await h.why(), "dev")).toEqual(["not_reserved"]);
});

test("the CAS-side refusals agree: backpressure, staggered and an area conflict", async () => {
  const pressed = setup({ pace: { maxInReview: 0 } });
  pressed.task();
  expect(await pressed.claim(pressed.runner)).toBe("backpressure");
  expect(pressed.codes(await pressed.why())).toContain("backpressure");

  const staggered = setup({ pace: { staggerMs: 60_000 } });
  const parent = staggered.task("Parent");
  staggered.task("A", { parentId: parent });
  staggered.task("B", { parentId: parent });
  expect(await staggered.claim(staggered.runner, "T-2")).toBe("granted");
  expect(await staggered.claim(staggered.runner, "T-3")).toBe("staggered");
  expect(staggered.codes(await staggered.why("T-3"))).toContain("staggered");

  const area = setup();
  area.task("Holder");
  area.task("Same paths", { paths: ["src/**"] });
  area.task("Declares them");
  expect(await area.claim(area.owner, "T-1", { paths: ["src/**"], session: true })).toBe("granted");
  expect(area.codes(await area.why("T-2"))).toEqual(["claimable"]);
  expect((await area.call(area.runner, "POST", "/v1/claim-next", {})).body.grants[0].task.id).toBe("T-2");
  expect(await area.claim(area.owner, "T-3", { paths: ["src/**"], session: true })).toBe("scope_conflict");
  const blocked = await area.why("T-3");
  expect(blocked.state).toBe("blocked");
  expect(blocked.reasons.find((r: { code: string }) => r.code === "scope_conflict").text).toContain("T-1");

  const reserved = setup({ pace: { maxInReview: 0 } });
  reserved.task();
  await reserved.call(reserved.owner, "POST", "/v1/tasks/T-1/reserve");
  expect(reserved.codes(await reserved.why())).not.toContain("backpressure");
});

test("ticket holds agree: a needs-human label and unread labels", async () => {
  const parked = ticketed(["needs-human"]);
  expect(await parked.claim(parked.runner)).toBe("paused");
  expect(parked.codes(await parked.why())).toContain("paused");

  const unread = ticketed(null);
  expect(await unread.claim(unread.runner)).toBe("needs_open");
  expect((await unread.why()).reasons.find((r: { code: string }) => r.code === "needs_open").text).toContain(UNREAD);
});

test("a held, reviewed or stopped task says where it stands; unsent tracker writes always show", async () => {
  const h = setup();
  h.task("Ticketed", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const g = (await h.call(h.runner, "POST", "/v1/tasks/T-1/claim", {})).body;
  expect((await h.why()).reasons.map((r: { code: string }) => r.code)).toEqual(["not_claimable", "claimed"]);
  expect((await h.why()).reasons[1].text).toMatch(/^held by claude since .*, attempt 1, lease until /);
  await h.call(h.runner, "POST", "/v1/tasks/T-1/report", { attempt_id: g.attempt_id, fence: g.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  const review = await h.why();
  expect(h.codes(review)).toEqual(["not_claimable", "in_review", "outbox"]);
  expect(review.reasons[1].text).toContain("https://github.com/acme/web/pull/7");

  h.task("Two");
  h.db.run("INSERT INTO task_needs VALUES (1, 2)");
  expect((await h.why()).reasons.find((r: { code: string }) => r.code === "needs_open").text).toBe("not auto-merged before T-2 (open) closes: it needs it, or its older PR changes the same files");
  await h.call(h.owner, "POST", "/v1/tasks/T-2/cancel");
  expect((await h.why("T-2")).reasons.at(-1)).toEqual({ code: "stopped", text: expect.stringMatching(/^canceled by nejc at .*; it is closed for good/) });
  const unsent = h.codes(await h.why()).filter((c) => c === "outbox").length;
  tx(h.db, () => enqueue(h.db, T0, null, 1, { op: "comment", body: "hi" }, "k-extra"));
  expect(h.codes(await h.why()).filter((c) => c === "outbox")).toHaveLength(unsent + 1);
});

test("an open task shows its last three give-backs, and no_runner when no live runner may claim it", async () => {
  const h = setup();
  h.task();
  for (let i = 0; i < 4; i++) {
    const g = (await h.call(h.runner, "POST", "/v1/tasks/T-1/claim", {})).body;
    await h.call(h.runner, "POST", "/v1/tasks/T-1/release", { attempt_id: g.attempt_id, fence: g.fence, reason: `full ${i}` });
  }
  const w = await h.why();
  expect(w.reasons.filter((r: { code: string }) => r.code === "given_back").map((r: { text: string }) => r.text.replace(/.*: /, ""))).toEqual(["full 3", "full 2", "full 1"]);
  expect(h.codes(w)[0]).toBe("claimable");
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE id = ?", [T0, authenticate(h.db, T0, h.runner).tokenId]);
  const none = await h.why();
  expect(none.runners).toEqual([]);
  expect(h.codes(none)).toContain("no_runner");
});

test("a runner's credential states show, with another owner's reason left out", async () => {
  const h = setup();
  ownerToken(h.db, T0, "ana");
  h.agent("codex", {}, "ana");
  const id = (name: string) => h.db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE name = ?").get(name)!.id;
  const paused = { source: "token", status: "paused" as const, reason: "usage limit in /home/x/.claude", until: T0 + 3_600_000 };
  reportAuth(h.db, T0, id("claude"), { claude: paused });
  reportAuth(h.db, T0, id("codex"), { claude: paused });
  h.task();
  const w = await h.why();
  expect(w.runners.find((r: { name: string }) => r.name === "claude").auth).toEqual({ claude: paused });
  expect(w.runners.find((r: { name: string }) => r.name === "codex").auth).toEqual({ claude: { source: "token", status: "paused", until: T0 + 3_600_000 } });
});

test("a runner with several live tokens is listed once, with its least refused token and its latest use", async () => {
  const h = setup();
  h.task();
  issue(h.db, T0 + 60_000, idOf(h.db, "claude"), SESSION_LIFE, null, { repos: ["acme/web"], actions: ["*"], kinds: ["docs"] });
  expect((await h.why()).runners).toMatchObject([{ name: "claude", last_seen_at: T0 + 60_000, reasons: [] }]);
});

const say = (db: Database, kind: string, subject: "task" | "run", id: number, actor: number | null, data: object = {}) =>
  db.run("INSERT INTO events (at, host, repo, ticket, kind, actor_id, subject_type, subject_id, data) VALUES (?, 'hub', 'acme/web', 'gh-12', ?, ?, ?, ?, ?)", [new Date(T0 + 1).toISOString(), kind, actor, subject, id, JSON.stringify(data)]);
const idOf = (db: Database, name: string) => db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE name = ?").get(name)!.id;

test("a planner shows the runner it passes over; claim-next leaves it to a human", async () => {
  const h = setup();
  h.task("Plan it", { kind: PLANNER });
  expect(h.runnerCodes(await h.why())).toEqual(["planner"]);
  expect((await h.call(h.runner, "POST", "/v1/claim-next", {})).body.grants ?? []).toEqual([]);
  await h.call(h.owner, "POST", "/v1/tasks/T-1/reserve");
  expect([h.runnerCodes(await h.why()), await h.claim(h.runner)]).toEqual([["reserved"], "reserved"]);
});

test("a planner in review waits for its children only, not for a merge", async () => {
  const h = setup();
  h.task("Plan it", { kind: PLANNER });
  h.task("Two");
  h.db.run("INSERT INTO task_needs VALUES (1, 2)");
  h.db.run("UPDATE tasks SET state = 'in_review' WHERE id = 1");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "in_review"]);
});

test("runners whose tokens cover another repo, and pool instances gone past their grace, are not listed", async () => {
  const h = setup();
  h.agent("api-only", { repos: ["acme/api"] });
  enroll(h.db, T0, newPool(h.db, T0, "pods", "nejc", { max: 2 }), "pod-1");
  h.task();
  expect((await h.why()).runners.map((r: { name: string }) => r.name).sort()).toEqual(["claude", "pod-1"]);
  h.step(GONE + 60_000);
  expect((await h.why()).runners.map((r: { name: string }) => r.name)).toEqual(["claude"]);
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE id = ?", [T0, authenticate(h.db, T0, h.runner).tokenId]);
  expect(h.codes(await h.why())).toEqual(["no_runner"]);
});

test("an open ask shows its question only to the asker and the owner asked; anyone else sees that it waits", async () => {
  const h = setup();
  const ana = ownerToken(h.db, T0, "ana");
  h.task();
  const g = (await h.call(h.runner, "POST", "/v1/tasks/T-1/claim", {})).body;
  await h.call(h.runner, "POST", "/v1/tasks/T-1/report", { attempt_id: g.attempt_id, fence: g.fence, outcome: "working" });
  expect((await h.call(h.runner, "POST", "/v1/asks", { task: "T-1", attempt_id: g.attempt_id, fence: g.fence, question: "may I rotate the prod key?" })).status).toBe(200);
  const mine = (await h.why()).reasons.find((r: { code: string }) => r.code === "ask_open");
  expect(mine.text).toContain("may I rotate the prod key?");
  expect(mine.text).toContain("tender asks answer 1");
  const theirs = (await h.why("T-1", ana)).reasons.find((r: { code: string }) => r.code === "ask_open");
  expect(theirs).toEqual({ code: "ask_open", text: "waits on its owner's answer to ask 1" });
});

test("a stalled task without a ticket names the PR file tender refused, and nothing else of the stall's note", async () => {
  const h = setup();
  h.task();
  const g = (await h.call(h.runner, "POST", "/v1/tasks/T-1/claim", {})).body;
  await h.call(h.runner, "POST", "/v1/tasks/T-1/report", { attempt_id: g.attempt_id, fence: g.fence, outcome: "working" });
  const stall = (once: string, note: string) => h.call(h.runner, "POST", "/v1/events", { kind: "stall", repo: "acme/web", ticket: "T-1", task: "T-1", attempt_id: g.attempt_id, once, data: { quietMinutes: 20, at: "idle", note } });
  const said = async () => (await h.why()).reasons.find((r: { code: string }) => r.code === "stalled").text;
  await stall("a", "PRIVATE SCREEN");
  expect(await said()).toBe("its runner reported the session stalled");
  await stall("b", "PRIVATE SCREEN\n\ntender refused its PR file: pr.md: it is empty\n\nA second pane is open");
  expect(await said()).toBe("its runner reported the session stalled: tender refused its PR file: pr.md: it is empty");
  await stall("c", "tender refused its PR file: pr.md: no title\n\ntender refused its PR file: pr.md: a symlink");
  expect(await said()).toBe("its runner reported the session stalled: tender refused its PR file: pr.md: a symlink");
  h.db.run("UPDATE events SET data = json_set(data, '$.attempt_id', 99) WHERE kind = 'alert.stall'");
  expect(await said()).toBe("its runner reported the session stalled");
});

test("held, stalled, feedback, gate, orphaned, verifying and done each say so", async () => {
  const h = setup();
  h.task("Ticketed", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  const g = (await h.call(h.runner, "POST", "/v1/tasks/T-1/claim", {})).body;
  await h.call(h.runner, "POST", "/v1/tasks/T-1/report", { attempt_id: g.attempt_id, fence: g.fence, outcome: "working" });
  expect(h.codes(await h.why())).toEqual(["not_claimable", "working"]);
  expect((await h.why()).runners).toEqual([]);
  say(h.db, "stall", "run", 1, idOf(h.db, "claude"));
  h.db.run("UPDATE tasks SET feedback = '{}' WHERE id = 1");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "working", "feedback", "stalled"]);

  h.db.run("UPDATE tasks SET state = 'in_review', feedback = NULL, feedback_cursor = ? WHERE id = 1", [JSON.stringify({ rounds: 2, gate: { attempt: 1, at: T0, text: "not auto-merged: 1 check(s) failed" } })]);
  say(h.db, "task.bounced", "task", 1, null, { reason: "adds an escape hatch" });
  const review = await h.why();
  expect(h.codes(review)).toEqual(["not_claimable", "in_review", "gate", "feedback"]);
  expect(review.reasons[2].text).toBe("the gate's last look, at 2026-11-01T00:00:00.000Z: not auto-merged: 1 check(s) failed");
  h.db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = 1", [JSON.stringify({ rounds: 3, hold: { by: "cap" } })]);
  expect((await h.why()).reasons[2].text).toContain("a human is needed");
  h.db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = 1", [JSON.stringify({ rounds: 1 })]);
  expect((await h.why()).reasons[2].text).toBe("1 PR feedback round used; it waits for new feedback");
  h.db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = 1", [JSON.stringify({ rounds: 1, hold: { by: "cap" } })]);
  expect((await h.why()).reasons[2].text).toBe("PR feedback stopped after 1 round: a human is needed");
  h.db.run("UPDATE tasks SET feedback_cursor = ? WHERE id = 1", [JSON.stringify({ rounds: 1, hold: { by: "red" } })]);
  expect((await h.why()).reasons[2].text).toContain("no further feedback round is scheduled: a human is needed");
  h.db.run("UPDATE tasks SET state = 'verifying' WHERE id = 1");
  expect(h.codes(await h.why())[1]).toBe("verifying");

  h.db.run("UPDATE tasks SET state = 'orphaned' WHERE id = 1");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "orphaned"]);
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = 1");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "done"]);

  h.task("Round");
  h.db.run("UPDATE tasks SET feedback = '{}' WHERE id = 2");
  expect(h.codes(await h.why("T-2"))).toEqual(["claimable", "feedback"]);
});

test("an unsent tracker write's error is redacted", async () => {
  const h = setup();
  h.task("Ticketed", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  tx(h.db, () => enqueue(h.db, T0, null, 1, { op: "comment", body: "hi" }, "k-1"));
  h.db.run("UPDATE outbox SET attempts = 2, error = 'failed with ghp_1234567890abcdefghij1234567890abcdef'");
  const w = await h.why();
  expect(h.codes(w)).toEqual(["claimable", "outbox"]);
  const sent = w.reasons.find((r: { code: string }) => r.code === "outbox");
  expect(sent.text).not.toContain("ghp_1234567890");
});

test("a ticket with no task: unreadable, closed, needs-human, not ready, or none of those", async () => {
  const view = (v: Partial<Awaited<ReturnType<Tracker["view"]>>> | Error) => ({
    tracker: { view: async () => (v instanceof Error ? Promise.reject(v) : { title: "t", body: "", labels: [], open: true, ...v }) },
    ticket: ticket(12),
    label: "needs-human",
    readyLabel: "agent",
  });
  const codes = async (v: Parameters<typeof view>[0]) => (await untasked(view(v))).map((r) => r.code);
  expect(await untasked(view(new Error("401 for ghp_1234567890abcdefghij1234567890abcdef")))).toEqual([{ code: "ticket_unread", text: expect.not.stringContaining("ghp_1234567890") }]);
  expect(await codes({ open: false })).toEqual(["ticket_closed"]);
  expect(await codes({ labels: ["agent", "needs-human"] })).toEqual(["paused"]);
  expect(await codes({ labels: [] })).toEqual(["not_ready"]);
  expect(await codes({ labels: ["agent"] })).toEqual(["no_task"]);
});

test("a ref whose route throws answers not_found and is logged; a T-<n> ref never reaches a route", async () => {
  const logs: string[] = [];
  const routed: string[] = [];
  const h = setup({ log: (m) => logs.push(m), route: (system, id) => {
    routed.push(`${system}:${id}`);
    throw new Error("plugin broke");
  } });
  const res = await h.call(h.owner, "GET", "/v1/why?ref=github%3Aacme%2Fweb%2312");
  expect([res.status, res.body.error]).toEqual([404, "not_found"]);
  expect(logs.some((l) => l.includes("plugin broke"))).toBe(true);
  expect((await h.call(h.owner, "GET", "/v1/why?ref=tender%3AT-99")).status).toBe(404);
  expect(routed).toEqual(["github:acme/web#12"]);
});

test("a reserved task shows no ticket hold: only a runner's claim gets one, and a runner is refused reserved first", async () => {
  const h = setup();
  h.task();
  await h.call(h.owner, "POST", "/v1/tasks/T-1/reserve");
  h.db.run("UPDATE tasks SET blocked = 'blocked by #3' WHERE id = 1");
  const w = await h.why();
  expect(h.codes(w)).toEqual(["no_runner"]);
  expect(h.runnerCodes(w)).toEqual(["reserved"]);
  expect(await h.claim(h.runner)).toBe("reserved");
  expect(await h.claim(h.owner)).toBe("granted");

  h.task("Closed");
  await h.call(h.owner, "POST", "/v1/tasks/T-2/cancel");
  expect(h.codes(await h.why("T-2"))).toEqual(["not_claimable", "stopped"]);
});

test("a judge task whose agent's login is broken on every runner gives that as its reason, never no_runner", async () => {
  const h = setup();
  h.task("Judge", { kind: INTAKE_KIND, body: JSON.stringify({ ask: "verdict", agent: "claude" }), dedupeKey: "intake:judge:a@1" });
  tx(h.db, () => reportAuth(h.db, T0, authenticate(h.db, T0, h.runner).identityId, { claude: { source: "token", status: "broken", reason: "no token" } }));
  expect((await h.why()).reasons.slice(1)).toEqual([{ code: "agent_unavailable", text: "T-1 is run by claude, whose login claude reports broken or paused" }]);
});

test("a judge task says its runner is silent, not that a login is broken, when one that may take it has a working login", async () => {
  const h = setup();
  h.task("Judge", { kind: INTAKE_KIND, body: JSON.stringify({ ask: "verdict", agent: "claude" }), dedupeKey: "intake:judge:a@1" });
  tx(h.db, () => reportAuth(h.db, T0, authenticate(h.db, T0, h.runner).identityId, { claude: { source: "token", status: "broken", reason: "no token" } }));
  h.agent("other");
  h.step(15 * 60_000);
  expect((await h.why()).reasons.slice(1)).toEqual([{ code: "no_runner", text: "every runner that may claim T-1 in acme/web has been silent for over 15 minutes" }]);
});

test("a judge task names the runners whose login for its agent is broken, and is not claimable while no other may take it", async () => {
  const h = setup();
  h.task("Judge", { kind: INTAKE_KIND, body: JSON.stringify({ ask: "verdict", agent: "claude" }), dedupeKey: "intake:judge:a@1" });
  h.task("Rule", { kind: INTAKE_KIND, body: JSON.stringify({ rule: "acme/web:sentry", rechecks: [] }), dedupeKey: "intake:sentry@1" });
  tx(h.db, () => reportAuth(h.db, T0, authenticate(h.db, T0, h.runner).identityId, { claude: { source: "token", status: "broken", reason: "no token" } }));
  const w = await h.why();
  expect([h.runnerCodes(w), h.codes(w)]).toEqual([["agent_unavailable"], ["intake_runner", "agent_unavailable"]]);
  expect(h.runnerCodes(await h.why("T-2"))).toEqual([]);
  h.agent("other");
  expect(h.codes(await h.why())).toContain("claimable");
});

test("a stopped task names its gate reason, its duplicates and how it reopens; a planner in review waits on its children", async () => {
  const h = setup();
  const dev = h.agent("dev", { interactive: true });
  h.task("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1" });
  expect(h.runnerCodes(await h.why(), "dev")).toEqual(["intake_runner"]);
  expect(await h.claim(dev, "T-1", { session: true })).toBe("intake_runner");

  h.task("Ticketed", { refs: [{ system: "github", externalId: "acme/web#12", kind: "ticket" }] });
  h.db.run("UPDATE tasks SET state = 'canceled' WHERE id = 2");
  say(h.db, "task.canceled", "task", 2, null, { by: "tracker", reason: "ticket closed" });
  expect((await h.why("T-2")).reasons.at(-1).text).toMatch(/^canceled by tracker at .*: ticket closed; make its ticket ready again to reopen it$/);

  h.task("Twin");
  h.db.run("UPDATE tasks SET state = 'blocked', block_cause = 'possible_duplicate' WHERE id = 3");
  say(h.db, "task.blocked", "task", 3, null, { by: "hub", cause: "possible_duplicate", duplicate_of: [2] });
  expect((await h.why("T-3")).reasons.at(-1).text).toContain("possible_duplicate of T-2");

  h.task("Model");
  h.db.run("UPDATE tasks SET state = 'blocked', block_cause = 'agent_model' WHERE id = 4");
  say(h.db, "task.blocked", "task", 4, null, { by: "hub", cause: "agent_model", end_reason: "agent_model" });
  expect((await h.why("T-4")).reasons.at(-1).text).toMatch(/^blocked by hub at .*: agent_model; reopen: tender task reopen T-4$/);

  h.task("Plan", { kind: PLANNER });
  h.db.run("UPDATE tasks SET state = 'in_review' WHERE id = 5");
  expect((await h.why("T-5")).reasons.find((r: { code: string }) => r.code === "in_review").text).toBe("waits for its child tasks to close");
});

test("an unreserved task counts only runners heard from in the last 15 minutes; a reserved one waits for its owner's machine", async () => {
  const h = setup();
  h.agent("laptop", { interactive: true });
  h.task();
  h.task("Mine", { reservedFor: 1 });
  h.step(15 * 60_000 - 1);
  expect(h.codes(await h.why("T-1"))).toEqual(["claimable"]);
  h.step(1);
  const silent = await h.why("T-1");
  expect(silent.reasons).toEqual([{ code: "no_runner", text: "every runner that may claim T-1 in acme/web has been silent for over 15 minutes" }]);
  expect(silent.runners.map((r: { name: string }) => r.name)).toEqual(["claude", "laptop"]);
  expect(h.codes(await h.why("T-2"))).toEqual(["claimable"]);
  await h.call(h.runner, "POST", "/v1/renew", { holds: [] });
  expect(h.codes(await h.why("T-1"))).toEqual(["claimable"]);
});

test("a routed-only runner shows routed_only for unrouted work and intake runs, none for work routed to it, until a renew sends no accept", async () => {
  const h = setup();
  const bob = h.agent("bob-1");
  h.task("Unrouted");
  h.task("To bob", { labels: ["runner:bob-1"] });
  expect((await h.call(bob, "POST", "/v1/renew", { holds: [], accept: { routed_only: true } })).status).toBe(200);
  expect((await h.why("T-1")).runners.find((r: { name: string }) => r.name === "bob-1").reasons).toEqual([{ code: "routed_only", text: "this runner takes only tickets routed to it (runner.accept.routedOnly), and T-1 is not" }]);
  expect(h.runnerCodes(await h.why("T-1"))).toEqual([]);
  expect(h.runnerCodes(await h.why("T-2"), "bob-1")).toEqual([]);
  h.task("Judge", { kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" });
  expect(h.runnerCodes(await h.why("T-3"), "bob-1")).toEqual(["routed_only"]);
  await h.call(bob, "POST", "/v1/renew", { holds: [] });
  expect(h.runnerCodes(await h.why("T-1"), "bob-1")).toEqual([]);
  h.agent("dev", { interactive: true });
  h.db.run(`UPDATE identities SET accept = '{"routed_only":true}' WHERE name = 'dev'`);
  h.task("Mine", { reservedFor: 1 });
  expect(h.runnerCodes(await h.why("T-4"), "dev")).toEqual([]);
});

test("a from-owner runner shows not_owner for a task not by its owner, naming its author, that it is not linked, who filed it or that it has none, through a child's parent, until a hub link or a renew with no accept", async () => {
  const h = setup();
  ownerToken(h.db, T0, "bob");
  const bob = h.agent("bob-1", {}, "bob");
  const intake = adapterIdentity(h.db, T0, "intake");
  linkExternal(h.db, T0, 1, h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'bob'").get()!.id, "github", "404", "allowlisted");
  const byTicket = (title: string, n: number, author: string, over: object = {}, by?: number) => {
    const id = h.task(title, { refs: [{ system: "github", externalId: `acme/web#${n}`, kind: "ticket" }], ...over });
    h.db.run("UPDATE tasks SET author_tracker = 'github', author_id = ?, created_by = ifnull(?, created_by) WHERE id = ?", [author, by ?? null, id]);
    return id;
  };
  h.task("Mine");
  byTicket("Unlinked", 2, "202");
  byTicket("Bob's", 3, "404", { kind: PLANNER }, intake);
  h.task("Child", { parentId: 3 });
  byTicket("Bob's, filed by nejc", 5, "404");
  propose(h.db, T0, intake, { repo: "acme/web", title: "Judge", body: "{}", kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" });
  expect((await h.call(h.runner, "POST", "/v1/renew", { holds: [], accept: { from: "owner" } })).status).toBe(200);
  const reasons = async (ref: string) => (await h.why(ref)).runners.find((r: { name: string }) => r.name === "claude").reasons;
  const said = "claude takes only nejc's tickets (runner.accept.from); ";
  expect(await reasons("T-1")).toEqual([]);
  expect(await reasons("T-2")).toEqual([{ code: "not_owner", text: `${said}its author github:202 is not linked as owner or allowlisted (hub link)` }]);
  expect(await reasons("T-3")).toEqual([{ code: "not_owner", text: `${said}this one is bob's` }]);
  expect(await reasons("T-4")).toEqual([{ code: "not_owner", text: `${said}this one is bob's (through T-3)` }]);
  expect(await reasons("T-5")).toEqual([{ code: "not_owner", text: `${said}nejc filed this one, not its ticket's author github:404` }]);
  expect(await reasons("T-6")).toContainEqual({ code: "not_owner", text: `${said}it has no author` });
  expect(h.runnerCodes(await h.why("T-2"), "bob-1")).toEqual([]);
  expect((await h.call(bob, "POST", "/v1/renew", { holds: [], accept: { from: "owner" } })).status).toBe(200);
  expect(h.runnerCodes(await h.why("T-4"), "bob-1")).toEqual([]);
  expect(h.runnerCodes(await h.why("T-5"), "bob-1")).toEqual(["not_owner"]);
  expect(h.codes(await h.why("T-2"))).toContain("no_runner");
  linkExternal(h.db, T0, 1, 1, "github", "202", "owner");
  expect(await reasons("T-2")).toEqual([]);
  await h.call(h.runner, "POST", "/v1/renew", { holds: [] });
  expect(await reasons("T-4")).toEqual([]);
  h.agent("dev", { interactive: true });
  h.db.run(`UPDATE identities SET accept = '{"from":"owner"}' WHERE name = 'dev'`);
  byTicket("Bob's, reserved for nejc", 8, "404", { reservedFor: 1 }, intake);
  expect(h.runnerCodes(await h.why("T-7"), "dev")).toEqual([]);
});

test("a routed task: routed_elsewhere for each runner it is not routed to, route_unknown when no runner: label names a runner, both through a child's parent", async () => {
  const h = setup();
  h.agent("bob-1");
  enroll(h.db, T0, newPool(h.db, T0, "gpu", "nejc", { max: 1 }), "box-1");
  const route = (w: { runners: { name: string; pool: string | null; reasons: Reason[] }[] }) => w.runners.map((r) => [r.name, r.pool, r.reasons.map((x) => `${x.code}: ${x.text}`)]);
  h.task("Routed", { labels: ["Runner: Bob-1 "] });
  expect(route(await h.why())).toEqual([
    ["bob-1", null, []],
    ["box-1", "gpu", ["routed_elsewhere: T-1 is routed to Bob-1"]],
    ["claude", null, ["routed_elsewhere: T-1 is routed to Bob-1"]],
  ]);
  expect(h.codes(await h.why())).toEqual(["claimable"]);
  expect(await h.claim(h.runner)).toBe("routed");
  h.task("To the pool", { labels: ["runner:GPU"] });
  expect(h.runnerCodes(await h.why("T-2"), "box-1")).toEqual([]);

  h.task("Nobody", { labels: ["runner:alce"] });
  expect((await h.why("T-3")).reasons).toEqual([
    { code: "route_unknown", text: "runner:alce names no runner on this hub" },
    { code: "no_runner", text: "no live runner token may claim T-3 in acme/web" },
  ]);
  await h.call(h.owner, "POST", "/v1/tasks/T-3/reserve");
  expect(h.codes(await h.why("T-3"))).not.toContain("route_unknown");

  h.task("Child", { parentId: 1 });
  expect(h.runnerCodes(await h.why("T-4"))).toEqual(["routed_elsewhere"]);
  expect((await h.why("T-4")).runners.find((r: { name: string }) => r.name === "claude").reasons[0].text).toBe("T-4 is routed to Bob-1 through T-1");
  h.db.run("UPDATE tasks SET labels = '[\"runner:alce\"]' WHERE id = 1");
  expect((await h.why("T-4")).reasons[0]).toEqual({ code: "route_unknown", text: "runner:alce names no runner on this hub (through T-1)" });

  h.task("Instance or agent", { labels: ["runner:box-1", "runner:bob-1"] });
  expect(h.runnerCodes(await h.why("T-5"), "box-1")).toEqual(["routed_elsewhere"]);
  expect(h.codes(await h.why("T-5"))).toEqual(["claimable"]);
  h.agent("dev", { interactive: true });
  h.task("Reserved", { labels: ["runner:bob-1"], reservedFor: 1 });
  expect(h.runnerCodes(await h.why("T-6"), "dev")).toEqual([]);
});

test("an ordinary task is not claimable while every login of its only runner is down, and a runner with one down says so", async () => {
  const h = setup();
  h.task();
  const id = authenticate(h.db, T0, h.runner).identityId;
  const report = (codex: "ok" | "broken") => tx(h.db, () => reportAuth(h.db, T0, id, { claude: { source: "token", status: "paused", reason: "quota", until: T0 + 3_600_000 }, codex: { source: "login", status: codex } }));
  report("broken");
  const down = await h.why();
  expect(down.reasons).toEqual([{ code: "agent_unavailable", text: "claude starts nothing: it reports each of its agents' logins broken or paused (claude, codex)" }]);
  expect(h.runnerCodes(down)).toEqual(["agent_unavailable"]);
  report("ok");
  expect((await h.why()).reasons).toEqual([{ code: "claimable", text: "nothing holds it back: a runner below whose tender.json lists acme/web takes it on its next pull, unless it needs an agent whose login is broken or paused there" }]);
  report("broken");
  h.step(3_600_000);
  expect(h.codes(await h.why())).toContain("no_runner");
});

test("a reserved task names its owner's session as its taker, never a runner", async () => {
  const h = setup();
  h.agent("dev", { interactive: true });
  h.task();
  await h.call(h.owner, "POST", "/v1/tasks/T-1/reserve");
  expect((await h.why()).reasons).toEqual([{ code: "claimable", text: "nothing holds it back, but it is reserved: no runner takes it, only its owner's interactive session, with `tender task claim T-1`" }]);
});

test("a held task's ticket label shows, and an orphaned one says when it is requeued", async () => {
  const h = ticketed([]);
  expect(await h.claim(h.runner)).toBe("granted");
  h.db.run("UPDATE tasks SET labels = '[\"needs-human\"]'");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "paused", "claimed"]);
  h.db.run("UPDATE tasks SET state = 'orphaned', lease_expires_at = ?", [T0]);
  expect((await h.why()).reasons.slice(1).map((r: Reason) => r.text)).toEqual(["T-1 is held for a human by its ticket's needs-human label", "its holder stopped renewing its lease (ran out 2026-11-01T00:00:00.000Z); the hub requeues it at 2026-11-01T00:10:00.000Z at the earliest"]);
});

test("a task in review shows its ticket's hold at once and no older verdict beside it; a lifted pause is not quoted as one", async () => {
  const h = ticketed([]);
  await h.claim(h.runner);
  const cursor = (gate: object) => h.db.run("UPDATE tasks SET state = 'in_review', feedback_cursor = ?", [JSON.stringify({ rounds: 0, gate: { attempt: 1, at: T0, ...gate } })]);
  const pending = "not merged yet: checks pending";
  cursor({ text: pending, head: "a".repeat(40) });
  expect((await h.why()).reasons.at(-1)).toEqual({ code: "gate", text: `the gate's last look, at 2026-11-01T00:00:00.000Z on commit ${"a".repeat(12)}: ${pending}` });
  h.db.run("UPDATE tasks SET labels = '[\"needs-human\"]'");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "paused", "in_review"]);
  h.db.run("UPDATE tasks SET labels = '[]', paused = 1");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "paused", "in_review"]);
  cursor({ text: "held for a human", held: "pause" });
  expect(h.codes(await h.why())).toEqual(["not_claimable", "paused", "in_review", "gate"]);
  h.db.run("UPDATE tasks SET paused = 0");
  expect(h.codes(await h.why())).toEqual(["not_claimable", "in_review"]);
});

test("a hub that has just started says so beside runners it has not heard yet, and a silent runner's good login promises nothing", async () => {
  const h = setup({ started: T0 + 5 * GONE });
  h.task();
  h.step(4 * GONE);
  expect((await h.why()).reasons[0].text).toContain("the hub started only 0 min ago");
  h.step(GONE + 60_000);
  expect((await h.why()).reasons).toEqual([{ code: "no_runner", text: "every runner that may claim T-1 in acme/web has been silent for over 15 minutes; the hub started only 1 min ago, so they may not have reached it yet" }]);
  const live = h.agent("live");
  await h.call(live, "GET", "/v1/tasks");
  const logins = { claude: { source: "login", status: "ok" }, codex: { source: "login", status: "ok" } };
  h.db.run("UPDATE identities SET auth = ? WHERE name = 'claude'", [JSON.stringify(logins)]);
  h.db.run("UPDATE identities SET auth = ? WHERE name = 'live'", [JSON.stringify({ ...logins, codex: { source: "login", status: "broken" } })]);
  expect((await h.why()).reasons[0].text).toContain("unless it needs an agent whose login is broken or paused there");
});

test("the gate's last look counts for the attempt it judged only", async () => {
  const h = setup();
  h.task();
  await h.claim(h.runner);
  h.db.run("UPDATE tasks SET state = 'in_review', feedback_cursor = ?", [JSON.stringify({ rounds: 0, gate: { attempt: 9, at: T0, text: "not auto-merged: adds an escape hatch" } })]);
  expect(h.codes(await h.why())).toEqual(["not_claimable", "in_review"]);
});

test("findings held for triage are no unsent writes, and a write not tried yet names no tries", async () => {
  const h = ticketed([]);
  const file = (key: string) => tx(h.db, () => enqueue(h.db, T0, null, 1, { op: "file", title: key, body: "b", triage: true }, key));
  for (const key of ["a", "b"]) file(key);
  h.db.run("UPDATE outbox SET next_try_at = ?", [T0 + 6 * 3_600_000]);
  tx(h.db, () => enqueue(h.db, T0, null, 1, { op: "comment", body: "hi" }, "k-1"));
  expect((await h.why()).reasons.slice(1)).toEqual([
    { code: "outbox", text: "tracker write comment waits to be sent" },
    { code: "triage", text: "2 findings wait for triage at the next `tender intake`; without one, filed as written from 2026-11-01T06:00:00.000Z" },
  ]);
});
