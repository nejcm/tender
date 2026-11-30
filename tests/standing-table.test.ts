import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { ask } from "../src/hub/asks";
import { ownerToken } from "../src/hub/auth";
import { cancel, claim, exited, type Hold, propose, release, report, type Standing, standing, sweep } from "../src/hub/tasks";
import { T0 } from "./lifecycle";

const PR = "https://github.com/acme/web/pull/7";
const LATER = T0 + 3_600_000;
const leaseEnd = (db: Db) => db.query<{ at: number }, []>("SELECT lease_expires_at AS at FROM tasks WHERE id = 1").get()!.at;
type Db = ReturnType<typeof memoryDb>;
const set = (db: Db, state: string) => db.run("UPDATE tasks SET state = ? WHERE id = 1", [state]);
const reviewed = (db: Db, h: Hold) => report(db, T0, 1, { ...h, outcome: "in_review", pr: PR });

// Each path drives T-1's first attempt through the hub's own calls; only the gate's moves and a planner's plan are set directly.
const PATHS = {
  claimed: () => {},
  working: (db: Db, h: Hold) => report(db, T0, 1, { ...h, outcome: "working" }),
  awaiting: (db: Db, h: Hold) => ask(db, T0, 1, { ...h, question: "which?" }),
  orphaned: (db: Db) => sweep(db, leaseEnd(db)),
  exited: (db: Db, h: Hold) => exited(db, T0, 1, h),
  released: (db: Db, h: Hold) => release(db, T0, 1, { ...h, reason: "not mine" }),
  in_review: reviewed,
  planned: (db: Db) => db.run("UPDATE tasks SET state = 'in_review', lease_expires_at = NULL WHERE id = 1"),
  verifying: (db: Db, h: Hold) => (reviewed(db, h), set(db, "verifying")),
  done: (db: Db, h: Hold) => (reviewed(db, h), set(db, "done")),
  failed: (db: Db, h: Hold) => report(db, T0, 1, { ...h, outcome: "failed" }),
  canceled: (db: Db) => cancel(db, T0, 1, 1),
  reclaimed: (db: Db, h: Hold) => (exited(db, T0, 1, h), claim(db, T0, 1, 1)),
};

function after(path: keyof typeof PATHS, opts: { kind?: string; actor?: number; at?: number } = {}) {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  ownerToken(db, T0, "ana");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing", kind: opts.kind });
  const c = claim(db, T0, 1, 1);
  const h = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  PATHS[path](db, h);
  return standing(db, opts.at ?? T0, opts.actor ?? 1, h);
}

const shape = (s: Standing) => ({ as: s.as, mine: s.mine, ...(s.as === "holder" && { live: s.live }), ...(s.as === "orphan" && { ended: s.ended }), ...(s.as === "review" && { of: s.of, ...(s.of === "work" && { pr: s.pr() }) }) });

const TABLE: [string, () => Standing, ReturnType<typeof shape>][] = [
  ["claimed under a live lease holds", () => after("claimed"), { as: "holder", mine: true, live: true }],
  ["working holds", () => after("working"), { as: "holder", mine: true, live: true }],
  ["blocked on an open question still holds", () => after("awaiting"), { as: "holder", mine: true, live: true }],
  ["a lease past its end before the sweep holds, not live", () => after("claimed", { at: LATER }), { as: "holder", mine: true, live: false }],
  ["swept is an orphan not yet requeued", () => after("orphaned"), { as: "orphan", mine: true, ended: false }],
  ["exited is an ended orphan", () => after("exited"), { as: "orphan", mine: true, ended: true }],
  ["released is stale and no longer mine", () => after("released"), { as: "stale", mine: false }],
  ["in review on its PR", () => after("in_review"), { as: "review", mine: true, of: "work", pr: PR }],
  ["verifying on its PR", () => after("verifying"), { as: "review", mine: true, of: "work", pr: PR }],
  ["a planner in review", () => after("planned", { kind: "plan" }), { as: "review", mine: true, of: "plan" }],
  ["done is stale", () => after("done"), { as: "stale", mine: true }],
  ["failed is stale", () => after("failed"), { as: "stale", mine: true }],
  ["canceled", () => after("canceled"), { as: "canceled", mine: true }],
  ["a later attempt makes the old hold stale", () => after("reclaimed"), { as: "stale", mine: true }],
  ["another identity sees the holder's standing, not mine", () => after("claimed", { actor: 2 }), { as: "holder", mine: false, live: true }],
];

test.each(TABLE)("standing(): %s", (_, got, want) => {
  expect(shape(got())).toEqual(want);
});
