import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { cancel, claim, exited, handOff, handedOver, propose, resumeHold } from "../src/hub/tasks";
import { jira } from "../src/trackers/jira";
import type { JiraSource } from "../src/types";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { config, fakeIo, fakeTracker, src, useTempRoot } from "./helpers";
import { gateSetup, nodeSetup, T0, t1 } from "./lifecycle";

useTempRoot();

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
  expect(handOff(g.db, T0, 1, { ...g.hold, stamp: 1 }).handed_off).toBe(true);
  await g.round();
  expect([g.state(), g.merges(), outcomes(g.db)]).toEqual(["in_review", [], []]);
  resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 });
  await g.round();
  expect(g.merges().length).toBe(1);
});

test("a resume for an older hand-off leaves a newer one held, and a resent hand-off stays resumed", () => {
  const g = gateSetup();
  handOff(g.db, T0, 1, { ...g.hold, stamp: 2 });
  resumeHold(g.db, T0, 1, { ...g.hold, stamp: 1 });
  expect(handedOver(g.db, 1)).toBe(true);
  handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
  expect(handedOver(g.db, 1)).toBe(true);
  resumeHold(g.db, T0, 1, { ...g.hold, stamp: 2 });
  expect(handedOver(g.db, 1)).toBe(false);
  handOff(g.db, T0, 1, { ...g.hold, stamp: 2 });
  expect(handedOver(g.db, 1)).toBe(false);
});

test("a canceled task in review is not held", () => {
  const g = gateSetup();
  handOff(g.db, T0, 1, { ...g.hold, stamp: 1 });
  cancel(g.db, T0, 1, 1);
  expect(handedOver(g.db, 1)).toBe(false);
});

async function handedOffNode() {
  const h = nodeSetup();
  const a = h.node("a");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  writeFileSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"), "claude\n");
  expect(await a.w.handoff("acme/web", "gh-1")).toBe(true);
  const t = () => h.db.query<{ attempt_id: number; fence: number; claimed_by: number }, []>("SELECT attempt_id, fence, claimed_by FROM tasks").get()!;
  const later = () => handOff(h.db, T0, t().claimed_by, { taskId: 1, attemptId: t().attempt_id, fence: t().fence, stamp: 9e12 });
  const recover = () => rmSync(join(repoDir(a.cfg, "acme/web"), "gh-1.handoff"));
  return { h, a, later, recover };
}

test("a recovery resume ends the hand-off the hub holds now, each time it is run", async () => {
  const { h, a, later, recover } = await handedOffNode();
  recover();
  expect(await a.w.resume("acme/web", "gh-1")).toBe(true);
  expect(handedOver(h.db, 1)).toBe(false);
  later();
  expect(await a.w.resume("acme/web", "gh-1")).toBe(true);
  expect(handedOver(h.db, 1)).toBe(false);
});

test("a recovery resume leaves a hand-off that arrives after it read the hub, and says so", async () => {
  const { h, a, later, recover } = await handedOffNode();
  recover();
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    if (r.method === "POST" && new URL(r.url).pathname.endsWith("/tracker")) later();
    return real(r);
  }) as typeof fetch;
  expect(await a.w.resume("acme/web", "gh-1")).toBe(false);
  expect(handedOver(h.db, 1)).toBe(true);
});

test("each hand-off send has its own idempotency key, so a refusal cached by an older hub does not stick", async () => {
  const { a } = await handedOffNode();
  const keys: string[] = [];
  const real = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/tracker") && keys.push(r.headers.get("idempotency-key")!), real(r))) as typeof fetch;
  await a.w.handoff("acme/web", "gh-1");
  await a.w.handoff("acme/web", "gh-1");
  expect(new Set(keys).size).toBe(2);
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
