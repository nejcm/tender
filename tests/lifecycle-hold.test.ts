import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { cancel, claim, exited, handOff, handedOver, propose, resumeHold } from "../src/hub/tasks";
import { jira } from "../src/trackers/jira";
import type { JiraSource } from "../src/types";
import { config, fakeIo, fakeTracker, src } from "./helpers";
import { gateSetup, T0, t1 } from "./lifecycle";

function hubOnly() {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const f = fakeTracker({ inProgress: [t1()] });
  return { db, f, flush: () => drain(db, () => T0, () => ({ tracker: f.tr, ticket: t1() }), () => {}) };
}
const outcomes = (db: ReturnType<typeof memoryDb>) => db.query<{ op: string; outcome: string | null }, []>("SELECT op, outcome FROM outbox ORDER BY id").all().map((r) => `${r.op}:${r.outcome}`);

test("a park or to_review queued before its attempt exited is not sent", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  exited(db, T0, 1, h);
  await flush();
  expect([f.calls, outcomes(db)]).toEqual([[], ["park:superseded", "to_review:superseded"]]);
});

test("a hand-off holds the gate on the hub alone, with no label write, until its resume", async () => {
  const g = gateSetup();
  expect(handOff(g.db, T0, 1, { ...g.hold, stamp: 1 })).toBe(true);
  await g.round();
  expect([g.state(), g.merges(), outcomes(g.db)]).toEqual(["in_review", [], []]);
  resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 });
  await g.round();
  expect(g.merges().length).toBe(1);
});

test("a resume for an older hand-off leaves a newer one held; a resume with no stamp clears every one", () => {
  const g = gateSetup();
  handOff(g.db, T0, 1, { ...g.hold, stamp: 2 });
  resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 });
  expect(handedOver(g.db, 1)).toBe(true);
  handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
  expect(handedOver(g.db, 1)).toBe(true);
  resumeHold(g.db, T0, 1, g.hold);
  expect(handedOver(g.db, 1)).toBe(false);
  handOff(g.db, T0, 1, { ...g.hold, stamp: 2 });
  expect(handedOver(g.db, 1)).toBe(false);
});

test("a hand-off ends with its attempt", () => {
  const { db } = hubOnly();
  const c = claim(db, T0, 1, 1);
  handOff(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, stamp: 1 });
  expect(handedOver(db, 1)).toBe(true);
  cancel(db, T0, 1, 1);
  expect(handedOver(db, 1)).toBe(false);
});

test("jira's status comment is not sent when the write was superseded, even with the ticket already in review", async () => {
  const sent: string[] = [];
  const { io } = fakeIo();
  io.fetch = (async (url: string, init: any) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return Response.json({ fields: { status: { name: "In Review" } }, transitions: [] });
  }) as any;
  const env = { JIRA_EMAIL: process.env.JIRA_EMAIL, JIRA_API_TOKEN: process.env.JIRA_API_TOKEN };
  Object.assign(process.env, { JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jt" });
  try {
    const s = config({ sources: [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" })] }).sources[0] as JiraSource;
    const go = () => {
      throw new Error("superseded");
    };
    await expect(jira(s, "box", io, true).toReview({ ...t1(), id: "ENG-1", ref: "ENG-1" }, "pr", go)).rejects.toThrow("superseded");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(sent.filter((x) => x.startsWith("POST"))).toEqual([]);
});
