import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { record } from "../src/hub/runs";
import { propose } from "../src/hub/tasks";
import { firstTask, leading, progress } from "../src/first-task";
import { INTAKE_KIND } from "../src/protocol";
import type { EventKind } from "../src/types";
import { fakeIo } from "./helpers";

const T0 = Date.UTC(2026, 11, 23);
const CLOSING = "Setup works. Next: review the PR, or label more issues agent.";
const TAIL = "  ok  session started     tender runner tail T-1";
const row = (id: number, over: object = {}) => ({ id, title: `Task ${id}`, state: "open", created_at: T0, ...over });
const event = (kind: string, task: number, mins = 0) => ({ kind, repo: "acme/web", ticket: `T-${task}`, at: new Date(T0 + mins * 60_000).toISOString(), task });

const store = () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const { io, logs } = fakeIo();
  return {
    db,
    io,
    logs,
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

test("a task in review leads, then the furthest that is not stopped; a done one without a review never does", () => {
  const events = [event("start", 2, 1), event("start", 3, 2)];
  const lead = (tasks: ReturnType<typeof row>[], es = events) => leading(tasks, es)?.id;
  expect(lead([row(1), row(2), row(3)])).toBe(2);
  expect(lead([row(1), row(2, { state: "failed" }), row(3)])).toBe(3);
  expect(lead([row(1, { state: "canceled" })])).toBe(1);
  expect(lead([row(2), row(3, { state: "done" })], [...events, event("review", 3, 3)])).toBe(3);
  expect(lead([row(1, { state: "done" })])).toBeUndefined();
});

test("a later attempt's events do not move a step's time", () => {
  expect(leading([row(1)], [event("start", 1, 2), event("start", 1, 9)])).toMatchObject({ steps: 2, movedAt: T0 + 2 * 60_000 });
});

test("the printer follows the store until its first review, then never shows again", () => {
  const h = store();
  const show = firstTask(h.io, h);
  show();
  h.add("Judge", { kind: INTAKE_KIND, body: "{}", dedupeKey: "intake:judge:a@1" });
  show();
  expect(h.logs).toEqual([]);
  const id = h.add("Fix \u001b[31mthe\u202e typo");
  show();
  h.event("start", id, "PER-7");
  h.event("claim", id, "PER-7");
  show();
  show();
  h.event("review", undefined, "PER-7");
  show();
  h.add("Another");
  show();
  expect(h.logs).toEqual([`First task: T-${id} Fix the typo`, "  ..  claimed", "  ok  claimed", "  ok  session started     tender runner tail PER-7", "  ok  PR opened", CLOSING]);
});

test("a store that already has a review prints nothing", () => {
  const h = store();
  h.event("review", h.add("Old"));
  h.add("New");
  const show = firstTask(h.io, h);
  show();
  show();
  expect(h.logs).toEqual([]);
});

test("a store it cannot read is logged once, never thrown", () => {
  const h = store();
  h.db.close();
  const show = firstTask(h.io, h);
  show();
  show();
  expect(h.logs).toEqual([expect.stringMatching(/^first task progress not shown: /)]);
});
