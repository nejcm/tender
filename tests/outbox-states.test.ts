import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";
import { memoryDb, openHubDb, tx } from "../src/db";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { ALERT_AFTER, BACKOFF, drain, enqueue, filing, heldFindings, mirror, parkQueued, readyHead, release, type Route, settle, trackerWrite } from "../src/hub/outbox";
import { status } from "../src/hub/status";
import { claim, exited, propose, report, type Task } from "../src/hub/tasks";
import { why } from "../src/hub/why";
import { loadPlugins } from "../src/trackers/plugins";
import type { Ticket } from "../src/types";
import { fakeTracker, root, ROOT_UNMAPPED, useTempRoot } from "./helpers";
import { T0 } from "./lifecycle";

useTempRoot();

const TICKET: Ticket = { id: "gh-12", ref: "12", repo: "acme/web", externalId: "acme/web#12", title: "", body: "", url: "" };
const URL = "https://x/acme/web/issues/5";

function setup(db: Database = memoryDb(), system = "github") {
  ownerToken(db, T0, "nejc");
  const { agentId } = join(db, T0, newAgent(db, T0, "claude"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Fix it", refs: [{ system, externalId: TICKET.externalId!, kind: "ticket" }] });
  const c = claim(db, T0, agentId, task.id);
  const f = fakeTracker({ comments: {} });
  const route: Route = (s) => (s === system ? { tracker: f.tr, ticket: TICKET } : undefined);
  return { db, agentId, f, route, hold: { taskId: task.id, attemptId: c.attemptId, fence: c.fence } };
}
type Rig = ReturnType<typeof setup>;
const finding = (s: Rig, title: string, triage = false) => tx(s.db, () => mirror(s.db, T0, s.agentId, { ...s.hold, kind: "finding", body: { title } }, triage));
const phase = (s: Rig, status: string) => tx(s.db, () => mirror(s.db, T0, s.agentId, { ...s.hold, kind: "phases", body: { phases: [{ key: "plan", title: "Plan", body: "", status }] } }));
const rows = (db: Database) => db.query<{ op: string; attempts: number; done_at: number | null; outcome: string | null; result: string | null }, []>("SELECT op, attempts, done_at, outcome, result FROM outbox WHERE op <> 'comment' ORDER BY id").all();
const ended = (db: Database) => rows(db).map((r) => `${r.outcome ?? "queued"} ${r.attempts}`);
const nextTry = (db: Database) => db.query<{ at: number }, []>("SELECT next_try_at AS at FROM outbox WHERE done_at IS NULL ORDER BY id LIMIT 1").get()?.at;
const step = (db: Database, route: Route) => {
  const at = nextTry(db)!;
  return drain(db, () => at, route, () => {});
};

const POINTS = ["before the call", "before the request leaves", "after the request, before its ref is stored", "after its ref is stored"] as const;
type Point = (typeof POINTS)[number];
type Lookup = "finds" | "misses" | "gone";

// The tracker, which outlives the hub: a killed hub reads no clock, so it writes nothing more, and the store is opened again.
async function crashed(kind: "file" | "phase", point: Point, lookup: Lookup, plugin = false) {
  const file = path(root, "hub.db");
  for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });
  const s = setup(openHubDb(file), plugin ? "plug" : "github");
  const { tr } = s.f;
  const made: string[] = [];
  let killAt: Point | undefined = point;
  let dead = false;
  const die = () => {
    dead = true;
    throw new Error("killed");
  };
  const create = async (body: string, go?: () => void) => {
    if (killAt === POINTS[0]) die();
    if (!plugin) go?.();
    if (killAt === POINTS[1]) die();
    made.push(body);
    if (killAt === POINTS[2]) die();
    if (killAt) dead = true;
    return `ref-${made.length}`;
  };
  tr.createTicket = (_t, _title, body, go) => create(body, go);
  tr.createPhase = (_t, _title, body, go) => create(body, go);
  tr.listPhases = async () => (lookup === "misses" ? [] : made.map((body, i) => ({ ref: `ref-${i + 1}`, title: "", body })));
  tr.markerTickets = async (_t, m) => (lookup === "misses" ? [] : made.flatMap((body, i) => (body.includes(m) ? [{ url: `ref-${i + 1}`, body, own: true }] : [])));
  if (kind === "file") finding(s, "Flaky");
  else for (const st of ["todo", "in-progress"]) phase(s, st);
  await expect(drain(s.db, () => (dead ? die() : T0), s.route, () => {})).rejects.toThrow("killed");
  s.db.close();
  killAt = undefined;
  if (lookup === "gone") for (const k of ["findMarker", "markerTickets", "listPhases"] as const) delete (tr as Partial<typeof tr>)[k];
  const db = openHubDb(file);
  try {
    expect(rows(db)[0]).toMatchObject({ attempts: 1, done_at: null });
    for (let i = 0; nextTry(db) !== undefined && i < 20; i++) await step(db, s.route);
    return `${made.length} made: ${ended(db).join(", ")}`;
  } finally {
    db.close();
  }
}

const never = `unconfirmed ${ALERT_AFTER}`;
test.each<["file" | "phase", Point, Record<Lookup, string>]>([
  ["file", POINTS[0], { finds: "1 made: sent 2", misses: "1 made: sent 2", gone: "1 made: sent 2" }],
  ["file", POINTS[1], { finds: `0 made: ${never}`, misses: `0 made: ${never}`, gone: "0 made: unconfirmed 2" }],
  ["file", POINTS[2], { finds: "1 made: sent 2", misses: `1 made: ${never}`, gone: "1 made: unconfirmed 2" }],
  ["file", POINTS[3], { finds: "1 made: sent 2", misses: "1 made: sent 2", gone: "1 made: sent 2" }],
  ["phase", POINTS[0], { finds: "1 made: sent 2, sent 1", misses: "1 made: sent 2, sent 1", gone: "0 made: unsupported 2, unsupported 1" }],
  ["phase", POINTS[1], { finds: "0 made: unconfirmed 2, unconfirmed 1", misses: "0 made: unconfirmed 2, unconfirmed 1", gone: "0 made: unconfirmed 2, unconfirmed 1" }],
  ["phase", POINTS[2], { finds: "1 made: sent 2, sent 1", misses: "1 made: unconfirmed 2, unconfirmed 1", gone: "1 made: unconfirmed 2, unconfirmed 1" }],
  ["phase", POINTS[3], { finds: "1 made: sent 2, sent 1", misses: "1 made: sent 2, sent 1", gone: "1 made: unsupported 2, unsupported 1" }],
])("a hub killed during a %s create, %s, creates it once if it never may have, and never twice after a restart", async (kind, point, want) => {
  for (const lookup of ["finds", "misses", "gone"] as const) expect([lookup, await crashed(kind, point, lookup)]).toEqual([lookup, want[lookup]]);
});

test.skipIf(ROOT_UNMAPPED)("a hub killed inside a plugin's create, which never calls go, creates nothing more after a restart", async () => {
  const dir = path(root, "trackers");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path(dir, "plug.ts"), 'export default { apiVersion: 1, system: "plug", parse: () => ({}), make: () => ({}), ticket: () => undefined, ownsId: () => false, label: (t) => t.id, secretEnv: [] };\n');
  await loadPlugins(dir, ["plug"]);
  try {
    const all: string[] = [];
    for (const point of POINTS) all.push(await crashed("file", point, "finds", true));
    expect(all).toEqual([`0 made: ${never}`, `0 made: ${never}`, "1 made: sent 2", "1 made: sent 2"]);
  } finally {
    await loadPlugins(undefined, []);
  }
});

test("an answer with no ref from a create that never called go, and a marker hit with no URL, are never taken as sent or as unsent", async () => {
  const s = setup();
  let made = 0;
  s.f.tr.createTicket = async () => (made++, "");
  s.f.tr.markerTickets = async (_t, m) => [{ url: "", body: m, own: true }];
  finding(s, "Flaky");
  for (let i = 0; nextTry(s.db) !== undefined && i < 20; i++) await step(s.db, s.route);
  expect([made, ...ended(s.db)]).toEqual([1, never]);
});

test("a hub killed in every lookup of a create that may have landed still counts its tries from the create", async () => {
  const file = path(root, "hub.db");
  const s = setup(openHubDb(file));
  let made = 0;
  s.f.tr.createTicket = async (_t, _title, _body, go) => (go?.(), made++, Promise.reject(new Error("socket hang up")));
  finding(s, "Flaky");
  // One try with no route sends nothing, so the count starts at the second.
  await drain(s.db, () => T0, () => undefined, () => {});
  await step(s.db, s.route);
  s.db.close();
  for (let i = 2; i < ALERT_AFTER; i++) {
    const db = openHubDb(file);
    const at = nextTry(db)!;
    let dead = false;
    s.f.tr.markerTickets = async () => ((dead = true), Promise.reject(new Error("killed")));
    const clock = () => {
      if (dead) throw new Error("killed");
      return at;
    };
    await expect(drain(db, clock, s.route, () => {})).rejects.toThrow("killed");
    db.close();
  }
  const db = openHubDb(file);
  s.f.tr.markerTickets = async () => [];
  expect(ended(db)).toEqual([`queued ${ALERT_AFTER}`]);
  await step(db, s.route);
  expect([made, ended(db)]).toEqual([1, [`unconfirmed ${ALERT_AFTER + 1}`]]);
  db.close();
});

test("a create that begins after a ref was stored restarts the count of its tries", async () => {
  const s = setup();
  const { tr } = s.f;
  phase(s, "in-progress");
  let again: (() => void) | undefined;
  const lost = async () => Promise.reject(new Error("HTTP 503"));
  tr.createPhase = async (_t, _title, _body, go) => ((again = go), go?.(), lost());
  await step(s.db, s.route);
  tr.listPhases = lost;
  for (let i = 0; i < 2; i++) await step(s.db, s.route);
  tr.listPhases = async () => [{ ref: "sub-1", title: "", body: "tender-phase: plan" }];
  tr.setPhase = async () => (again!(), lost());
  await step(s.db, s.route);
  tr.listPhases = lost;
  for (let i = 5; i < 8; i++) await step(s.db, s.route);
  expect(ended(s.db)).toEqual(["queued 7"]);
  await step(s.db, s.route);
  expect(ended(s.db)).toEqual(["unconfirmed 8"]);
});

const SCOPES = { repos: ["*"], actions: ["*"] };
test("what each reader says of a move and a park in every state", async () => {
  const say = async (end?: "tried" | "sent" | "superseded" | "unsupported") => {
    const s = setup();
    report(s.db, T0, s.agentId, { ...s.hold, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" });
    trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "to_ready", note: "ok", head: "abc" });
    trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "park" });
    if (end !== "unsupported") s.f.tr.toReadyToMerge = async () => {};
    if (end === "superseded") s.db.run("UPDATE tasks SET state = 'canceled'");
    if (end) await drain(s.db, () => T0, end === "tried" ? () => undefined : s.route, () => {});
    const t = s.db.query<Task, []>("SELECT * FROM tasks").get()!;
    const unsent = status(s.db, T0, { identityId: 1, scopes: SCOPES }, new Set()).outbox;
    const told = why(s.db, T0, { ...t, state: "in_review" }, "acme/web", { viewer: 1, pace: {} }).reasons.filter((r) => r.code === "outbox").length;
    return { ended: ended(s.db), unsent, told, park: parkQueued(s.db, 1), head: readyHead(s.db, 1) };
  };
  const waits = { unsent: 2, told: 2, park: true, head: "abc" };
  const over = { unsent: 0, told: 0, park: false };
  expect(await say()).toEqual({ ended: ["queued 0", "queued 0"], ...waits });
  expect(await say("tried")).toEqual({ ended: ["queued 1", "queued 1"], ...waits });
  expect(await say("sent")).toEqual({ ended: ["sent 1", "sent 1"], ...over, head: "abc" });
  expect(await say("superseded")).toEqual({ ended: ["superseded 0", "superseded 0"], ...over, head: null });
  expect(await say("unsupported")).toEqual({ ended: ["unsupported 1", "sent 1"], ...over, head: "abc" });
});

test("what each reader says of a finding in every state, and which ones triage may still settle", async () => {
  type Act = (s: Rig) => unknown;
  const go: Act = (s) => drain(s.db, () => T0 + 1, s.route, () => {});
  const lose: Act = async (s) => {
    s.f.tr.createTicket = async (_t, _title, _body, sent) => (sent?.(), Promise.reject(new Error("socket hang up")));
    await go(s);
  };
  const verdict = (action: "new" | "update" | "skip"): Act => (s) => tx(s.db, () => settle(s.db, T0, 9, [action === "new" ? { row: 1, action } : { row: 1, action, externalId: "acme/web#5", url: URL }]));
  const free: Act = (s) => release(s.db, T0, [1]);
  const say = async (...acts: Act[]) => {
    const s = setup();
    finding(s, "Flaky", true);
    for (const act of acts) await act(s);
    const state = ended(s.db)[0]!;
    const [held, busy] = [heldFindings(s.db, T0 + 1).length, filing(s.db, T0 + 1, "acme/web")];
    return `${state}: held ${held}, filing ${busy}, settled ${tx(s.db, () => settle(s.db, T0, 10, [{ row: 1, action: "new" }])).length}`;
  };
  expect(await say()).toBe("queued 0: held 1, filing false, settled 1");
  expect(await say(free)).toBe("queued 0: held 0, filing true, settled 1");
  expect(await say(verdict("new"))).toBe("queued 0: held 0, filing true, settled 0");
  expect(await say(free, (s) => drain(s.db, () => T0, () => undefined, () => {}))).toBe("queued 1: held 0, filing true, settled 0");
  expect(await say(free, lose)).toBe("queued 1: held 0, filing true, settled 0");
  expect(await say(free, go)).toBe("sent 1: held 0, filing false, settled 0");
  expect(await say(free, (s) => delete (s.f.tr as Partial<typeof s.f.tr>).createTicket, go)).toBe("unsupported 1: held 0, filing false, settled 0");
  expect(await say(free, lose, (s) => (delete (s.f.tr as Partial<typeof s.f.tr>).findMarker, drain(s.db, () => T0 + BACKOFF + 1, s.route, () => {})))).toBe("unconfirmed 2: held 0, filing false, settled 0");
  expect(await say(verdict("update"))).toBe("triaged 0: held 0, filing false, settled 0");
  expect(await say(verdict("skip"))).toBe("skipped 0: held 0, filing false, settled 0");
});

test("a write has an outcome exactly while it is done, also once its finding is filed as new after all", async () => {
  const s = setup();
  const apart = () => s.db.query<{ n: number }, []>("SELECT count(*) AS n FROM outbox WHERE (done_at IS NULL) <> (outcome IS NULL)").get()!.n;
  for (const title of ["A", "B", "C"]) finding(s, title, true);
  tx(s.db, () => settle(s.db, T0, 9, [{ row: 1, action: "new" }, { row: 2, action: "update", externalId: "acme/api#5", url: URL }, { row: 3, action: "skip", externalId: "acme/web#6", url: URL }]));
  expect([rows(s.db).map((r) => r.outcome), apart()]).toEqual([[null, "triaged", "skipped", null], 0]);
  const route: Route = (_system, id) => ({ tracker: s.f.tr, ticket: { ...TICKET, repo: id.split("#")[0] } });
  s.f.tr.createTicket = async (_t, _title, _body, go) => (go?.(), Promise.reject(new Error("socket hang up")));
  await drain(s.db, () => T0, route, () => {});
  expect([ended(s.db), apart()]).toEqual([["queued 1", "queued 1", "skipped 0", "superseded 1"], 0]);
  delete (s.f.tr as Partial<typeof s.f.tr>).findMarker;
  tx(s.db, () => enqueue(s.db, T0, null, 1, { op: "comment", body: "hi" }, "c"));
  tx(s.db, () => enqueue(s.db, T0, null, 1, { op: "to_ready", note: "", head: "" }, "r"));
  trackerWrite(s.db, T0, s.agentId, { ...s.hold, op: "park" });
  exited(s.db, T0, s.agentId, s.hold);
  await drain(s.db, () => T0 + BACKOFF, route, () => {});
  expect([ended(s.db), apart()]).toEqual([["unconfirmed 2", "unconfirmed 2", "skipped 0", "superseded 1", "unsupported 1", "superseded 0"], 0]);
  expect(s.db.query("SELECT DISTINCT outcome FROM outbox WHERE op = 'comment'").all()).toEqual([{ outcome: "sent" }]);
});
