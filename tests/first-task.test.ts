import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, NODE_DB } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { record } from "../src/hub/runs";
import { propose } from "../src/hub/tasks";
import { firstTask, leading, progress } from "../src/first-task";
import { INTAKE_KIND, PLANNER } from "../src/protocol";
import type { EventKind } from "../src/types";
import { config, fakeIo, nodeStore, src, useTempRoot, windowsOut } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 11, 23);
const CLOSING = "Setup works. Next: review the PR, or label more issues agent.";
const TAIL = "  ok  session started     tender runner tail T-1";
const row = (id: number, over: object = {}) => ({ id, title: `Task ${id}`, state: "open", created_at: T0, ...over });
const event = (kind: string, task: number, mins = 0) => ({ kind, repo: "acme/web", ticket: `T-${task}`, at: new Date(T0 + mins * 60_000).toISOString(), task });

const store = () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : undefined));
  const clock = { at: T0 };
  const hub = { db, owner: { hub: "http://h", tokenFile: "", token: "t" } };
  const cfg = config();
  return {
    db,
    io,
    logs,
    clock,
    printer: (c = cfg) => firstTask(c, io, hub, () => clock.at),
    add: (title: string, over: object = {}) => propose(db, T0, 1, { repo: "acme/web", title, ...over }).task.id,
    event: (kind: EventKind, taskId?: number, ticket = `T-${taskId}`) => record(db, T0, "box", null, { kind, repo: "acme/web", ticket, taskId }),
  };
};

test("the lines come in order, one per change, and the closing line once", () => {
  const events = [event("start", 1), event("claim", 1), event("review", 1)];
  const out: string[][] = [];
  let was: ReturnType<typeof leading>;
  for (const n of [0, 0, 1, 2, 3]) {
    const t = leading([row(1)], events.slice(0, n))!;
    out.push(progress(t, was));
    was = t;
  }
  expect(out).toEqual([["First task: T-1 Task 1", "  ..  claimed"], [], ["  ok  claimed", TAIL], [], ["  ok  PR opened", CLOSING]]);
});

test("a first look at a started task shows its whole state", () => {
  expect(progress(leading([row(1)], [event("start", 1), event("claim", 1)])!)).toEqual(["First task: T-1 Task 1", "  ok  claimed", TAIL, "  ..  PR opened"]);
});

test("the title is printed redacted", () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  expect(progress(leading([row(1, { title: `Rotate ${token} \x1b[1mnow` })], [])!)[0]).toBe("First task: T-1 Rotate [redacted] now");
});

test("a task in review leads, then the furthest that is not stopped; a done one without a review never does", () => {
  const events = [event("start", 2, 1), event("start", 3, 2)];
  const lead = (tasks: ReturnType<typeof row>[], es = events) => leading(tasks, es)?.id;
  expect(lead([row(1), row(2), row(3)])).toBe(2);
  expect(lead([row(1), row(2, { state: "failed" }), row(3)])).toBe(3);
  expect(lead([row(1), row(2, { state: "blocked" })])).toBe(1);
  expect(lead([row(1, { state: "canceled" })])).toBe(1);
  expect(lead([row(2), row(3, { state: "done" })], [...events, event("review", 3, 3)])).toBe(3);
  expect(lead([row(1, { state: "done" })])).toBeUndefined();
});

test("the task shown stays while it can move, so other tasks that overtake it print no new header", () => {
  const events = [event("start", 2, 1)];
  const lead = (tasks: ReturnType<typeof row>[], was?: number, es = events) => leading(tasks, es, was)?.id;
  expect(lead([row(1), row(2)], 1)).toBe(1);
  expect(lead([row(1, { state: "blocked" }), row(2)], 1)).toBe(2);
  expect(lead([row(1), row(2)], 1, [...events, event("review", 2, 2)])).toBe(2);
});

test("an intake ticket's task that waits for its ready label is no first task", async () => {
  const h = store();
  const show = h.printer();
  h.add("Filed by intake", { untilReady: true, dedupeKey: "contract:a" });
  await show();
  expect(h.logs).toEqual([]);
  h.add("Labelled");
  await show();
  expect(h.logs[0]).toContain("First task: T-2 Labelled");
});

test("a later attempt's events do not move a step's time", () => {
  expect(leading([row(1)], [event("start", 1, 2), event("start", 1, 9)])).toMatchObject({ steps: 2, movedAt: T0 + 2 * 60_000 });
});

test("the printer follows the store until its first review, then never shows again", async () => {
  const h = store();
  const show = h.printer();
  await show();
  h.add("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1" });
  h.add("Plan", { kind: PLANNER });
  await show();
  expect(h.logs).toEqual([]);
  const id = h.add("Fix the typo");
  h.db.run("UPDATE tasks SET title = ? WHERE id = ?", ["Fix \u001b[31mthe\u202e typo", id]);
  await show();
  h.event("start", id, "PER-7");
  h.event("claim", id, "PER-7");
  await show();
  await show();
  h.event("review", undefined, "PER-7");
  await show();
  h.add("Another");
  await show();
  expect(h.logs).toEqual([`First task: T-${id} Fix the typo`, "  ..  claimed", "  ok  claimed", "  ok  session started     tender runner tail PER-7", "  ok  PR opened", CLOSING]);
});

test("a store that already has a review prints nothing", async () => {
  const h = store();
  h.event("review", h.add("Old"));
  h.add("New");
  const show = h.printer();
  await show();
  await show();
  expect(h.logs).toEqual([]);
});

test("a store it cannot read is logged once, never thrown", async () => {
  const h = store();
  h.db.close();
  const show = h.printer();
  await show();
  await show();
  expect(h.logs).toEqual([expect.stringMatching(/^first task progress not shown: /)]);
});

// A `why` answer whose times and counts move on each read, as a renewed lease's do.
const answers = (h: ReturnType<typeof store>) => {
  const said = { code: "claimable", text: "nothing holds it back", asked: 0, fail: false };
  h.io.fetch = (async () => {
    said.asked++;
    if (said.fail) throw new Error("no answer");
    return Response.json({ task: "T-1", repo: "acme/web", state: "open", reasons: [{ code: said.code, text: `${said.text}, lease until ${new Date(h.clock.at).toISOString()}, seen ${said.asked} times` }], runners: [] });
  }) as unknown as typeof fetch;
  return said;
};
const MIN = 60_000;

test("a step stuck for 5 minutes prints the reasons of tender why once, and again only when they change", async () => {
  const h = store();
  const said = answers(h);
  h.add("Stuck");
  const show = h.printer();
  const after = async (mins: number) => {
    h.clock.at = T0 + mins * MIN;
    h.logs.length = 0;
    await show();
    return h.logs.map((l) => l.replace(/, lease.*/, ""));
  };
  await show();
  expect(await after(4.9)).toEqual([]);
  expect(said.asked).toBe(0);
  const host = ["  this host:", "    sessions: this host runs 0 sessions (maxConcurrent 2), 0 in acme/web (no cap)", expect.stringContaining("in_review: ")];
  expect(await after(5)).toEqual(["First task: T-1 has not moved for 5m, next step: claimed", "  T-1 acme/web open", "    claimable: nothing holds it back", ...host]);
  expect(await after(6)).toEqual([]);
  expect(await after(30)).toEqual([]);
  Object.assign(said, { code: "needs_open", text: "waits on T-2 \u001b[31mred\u202e" });
  expect(await after(31)).toEqual(["First task: T-1 has not moved for 31m, next step: claimed", "  T-1 acme/web open", expect.stringMatching(/^ {4}needs_open: waits on T-2 red *$/), ...host]);
  expect(await after(32)).toEqual([]);
  said.text = "paused until 2026-12-23 05:09 UTC (usage limit)";
  expect(await after(32.1)).toHaveLength(6);
  said.text = "paused until 2027-01-01 16:11 UTC (usage limit)";
  expect(await after(32.2)).toEqual([]);
  said.text = "waits on T-3 red";
  expect(await after(33)).toHaveLength(6);
});

test("a restart waits its own 5 minutes, and a step that moved starts the count again", async () => {
  const h = store();
  const said = answers(h);
  const id = h.add("Old");
  h.clock.at = T0 + 60 * MIN;
  const show = h.printer();
  await show();
  expect(said.asked).toBe(0);
  h.db.run("INSERT INTO events (at, host, repo, ticket, kind, subject_type, subject_id) VALUES (?, 'box', 'acme/web', 'T-1', 'start', 'run', ?)", [new Date(T0 + 64 * MIN).toISOString(), id]);
  h.clock.at = T0 + 66 * MIN;
  await show();
  expect(said.asked).toBe(0);
  h.clock.at = T0 + 69 * MIN;
  await show();
  expect(h.logs).toContain("First task: T-1 has not moved for 5m, next step: PR opened");
});

test("a reason still being worked out is not asked for twice, and is dropped once the step moved; a failed one is logged once", async () => {
  const h = store();
  const said = answers(h);
  const id = h.add("Slow");
  const show = h.printer();
  await show();
  h.clock.at = T0 + 5 * MIN;
  const slow = show();
  await show();
  h.event("start", id);
  await show();
  await slow;
  expect(said.asked).toBe(1);
  expect(h.logs.filter((l) => l.includes("has not moved"))).toEqual([]);
  said.fail = true;
  h.clock.at = T0 + 11 * MIN;
  await show();
  await show();
  expect(h.logs.filter((l) => l.includes("no answer"))).toEqual(["first task progress not shown: no answer"]);
});

test("a reason still being worked out is dropped once another task leads or the store has a review", async () => {
  const cases: ((h: ReturnType<typeof store>, id: number) => void)[] = [
    (h, id) => (h.db.run("UPDATE tasks SET state = 'canceled' WHERE id = ?", [id]), h.add("Next")),
    (h) => h.event("review", undefined, "PER-9"),
  ];
  for (const change of cases) {
    const h = store();
    const said = answers(h);
    const id = h.add("Slow");
    const show = h.printer();
    await show();
    h.clock.at = T0 + 5 * MIN;
    const slow = show();
    change(h, id);
    await show();
    await slow;
    expect(said.asked).toBe(1);
    expect(h.logs.filter((l) => l.includes("has not moved"))).toEqual([]);
  }
});

test("with no task for 5 minutes it says once how to add one, naming the ready label only with a tracker", async () => {
  for (const [sources, tail] of [[[], ""], [[src({ readyLabel: "go" })], ", or label an issue go"]] as const) {
    const h = store();
    const show = h.printer(config({ hub: { sources } }));
    await show();
    h.clock.at = T0 + 4 * MIN;
    await show();
    expect(h.logs).toEqual([]);
    h.clock.at = T0 + 5 * MIN;
    await show();
    await show();
    expect(h.logs).toEqual([`First task: none yet. Add one with: tender task new owner/repo "..."${tail}`]);
  }
});

test("a first task whose session is stopped until its answer says so, and again once it is answered", async () => {
  const h = store();
  Object.assign(answers(h), { code: "ask_open", text: "waits on your answer to ask 1" });
  h.add("Asks");
  const { workspaceRoot } = config();
  const dir = join(workspaceRoot, "acme/web");
  const question = (over: object = {}) => writeFileSync(join(dir, "gh-12.question"), JSON.stringify({ hash: "h", postedAt: T0, askId: 1, ...over }));
  mkdirSync(dir, { recursive: true });
  nodeStore(join(workspaceRoot, NODE_DB)).run("INSERT INTO attempts (repo, ticket, task, attempt_id, fence, state) VALUES ('acme/web', 'gh-12', 'T-1', 1, 1, 'held')");
  writeFileSync(join(dir, "gh-12.waiting"), "2026-12-23T00:00:00.000Z");
  question();
  const show = h.printer();
  await show();
  h.clock.at = T0 + 5 * MIN;
  await show();
  expect(h.logs).toContain("    awaiting: waiting for your answer (session stopped, slot free)");
  question({ answerId: "7" });
  h.clock.at = T0 + 6 * MIN;
  await show();
  expect(h.logs).toContain("    answered: answered, waiting for a slot");
});
