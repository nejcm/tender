import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { drain, trackerWrite } from "../src/hub/outbox";
import { claim, exited, propose, report } from "../src/hub/tasks";
import { jira } from "../src/trackers/jira";
import type { JiraSource } from "../src/types";
import { config, fakeIo, fakeTracker, src, useTempRoot } from "./helpers";
import { T0, t1 } from "./lifecycle";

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

test("a park and to_review queued before the same attempt reported its PR are still sent", async () => {
  const { db, f, flush } = hubOnly();
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  trackerWrite(db, T0, 1, { ...h, op: "to_review", note: "ready" });
  trackerWrite(db, T0, 1, { ...h, op: "park" });
  report(db, T0, 1, { ...h, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
  await flush();
  expect([f.calls.length, outcomes(db)]).toEqual([2, ["to_review:null", "park:null"]]);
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
