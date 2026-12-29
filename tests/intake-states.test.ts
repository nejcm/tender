import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { move, type Save, SEEN, settle, sweep } from "../src/hub/intake-rules/filing";
import { recheckMarker, returnMarker } from "../src/intake";
import type { IntakeResult } from "../src/protocol";
import type { IntakeRule, Session, Tracker } from "../src/types";
import { config, fakeIo, fakeTracker, gh, useTempRoot } from "./helpers";

useTempRoot();

const ID = "acme/web:errs";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const NOW = T0 + 48 * HOUR;
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
const MARKS = { recheck: recheckMarker(ID, "a"), return: returnMarker(ID, "a", at(0)) };
const RULES = { recheck: { recheck: true }, reopen: { recheck: false, onReturn: "reopen" }, new: { recheck: false, onReturn: "new" }, ignore: { recheck: false } } as const;
const STATES = Object.keys(SEEN) as (keyof typeof SEEN)[];
type RuleName = keyof typeof RULES;
type Ticket = "open" | "done" | "canceled";

function box(state: string, how: RuleName, ticket: Ticket, mark?: keyof typeof MARKS) {
  const { io, logs } = fakeIo(() => ({ out: "[]" }));
  const events: string[] = [];
  io.event = (kind, _repo, _ticket, data, once) => void events.push(`${kind} ${(data as { state: string }).state}${once!.includes("@") ? " of return" : ""}`);
  const db = memoryDb();
  const url = ["filing", "quarantined"].includes(state) ? null : "https://github.com/acme/web/issues/101";
  db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at) VALUES (?, 'a', ?, ?, ?, ?, '{}', ?)", [ID, url, at(0), at(0), state, at(0)]);
  db.run("INSERT INTO intake_runs (rule, ran_at) VALUES (?, ?)", [ID, at(0)]);
  const { tr, calls } = fakeTracker({ [ticket]: ["gh-101"], comments: { "gh-101": mark ? [{ id: "m", body: MARKS[mark], createdAt: at(1) }] : [] } });
  const save: Save = (sql, ...params) => db.run(sql, params).changes;
  const rule = { name: "errs", run: "x", every: "1h", recheckAfter: "24h", maxPerRun: 5, labels: [], ...RULES[how] } as unknown as IntakeRule;
  const row = () => db.query<{ state: string; done_at: string | null }, []>("SELECT state, done_at FROM intake_seen").get()!;
  const outcome = () => {
    const did = calls.map((c) => (c.startsWith("comment ") ? `comment ${Object.entries(MARKS).find(([, m]) => c.endsWith(m))![0]}` : c.split(" ")[0]!));
    return [row().state, ...(row().done_at === at(48) ? ["done now"] : []), ...did, ...events].join(", ");
  };
  return { db, io, logs, tr, save, rule, row, outcome, r: { key: "acme/web" } as Session };
}

// Each row: what the ticket's marker is, then the outcome with that ticket open and Done.
const SWEPT: [string, RuleName[], keyof typeof MARKS | undefined, string, string][] = [
  ["open", ["recheck"], undefined, "open", "done, done now"],
  ["open", ["reopen", "new", "ignore"], undefined, "open", "closed, done now"],
  ["reopened", ["recheck", "reopen", "new", "ignore"], undefined, "reopened", "closed, done now"],
  ["done", ["recheck"], undefined, "open", "done, due"],
  ["done", ["recheck"], "recheck", "open", "closed"],
  ["done", ["reopen", "new", "ignore"], undefined, "open", "closed"],
  ["rechecking", ["recheck"], undefined, "reopened", "reopened, comment recheck, reopen, recheck still"],
  ["rechecking", ["recheck"], "recheck", "reopened, recheck still", "reopened, reopen, recheck still"],
  ["rechecking", ["reopen"], "recheck", "reopened, recheck still", "reopened, comment return, reopen, recheck still of return"],
  ["rechecking", ["new", "ignore"], "recheck", "reopened, recheck still", "closed"],
  ["returning", ["reopen"], undefined, "reopened", "reopened, comment return, reopen, recheck still of return"],
  ["returning", ["reopen"], "return", "reopened, recheck still of return", "reopened, reopen, recheck still of return"],
  ["returning", ["recheck"], "return", "reopened, recheck still of return", "reopened, comment recheck, reopen, recheck still"],
  ["returning", ["new", "ignore"], "return", "reopened, recheck still of return", "closed"],
];

test.each(SWEPT)("sweep: a %s row under %j, its ticket marked %s, ends %s when open and %s when Done", async (state, rules, mark, open, done) => {
  for (const how of rules)
    for (const [ticket, want] of [["open", open], ["done", done], ["canceled", "canceled"]] as const) {
      const s = box(state, how, ticket, mark);
      const due = await sweep(s.io, s.save, s.db, s.tr as never, gh(), "acme/web", ID, s.rule, NOW);
      expect([how, ticket, s.outcome() + (due.length ? ", due" : ""), s.logs]).toEqual([how, ticket, want, []]);
    }
});

const run = (s: ReturnType<typeof box>, rechecks: IntakeResult["rechecks"], happened?: string) =>
  settle({ cfg: config(), io: s.io, db: s.db, save: s.save, id: ID, r: s.r, rule: s.rule, now: NOW, tracker: () => s.tr as Tracker }, { label: "T-1", result: { findings: happened ? [{ key: "a", title: "t", body: "b", facts: {}, happened }] : [], rechecks } }, new Map());

test("a failed recheck is on the rule's error, also beside a failed collect, but not in the errors a run in the same pass repeats", async () => {
  const s = box("done", "recheck", "done");
  const error = () => s.db.query<{ error: string | null }, []>("SELECT error FROM intake_runs").get()!.error;
  expect([await run(s, [{ key: "a", error: "HTTP 403" }]), error()]).toEqual([[], "recheck of a failed"]);
  const c = { cfg: config(), io: s.io, db: s.db, save: s.save, id: ID, r: s.r, rule: s.rule, now: NOW, tracker: () => s.tr as Tracker };
  expect([await settle(c, { label: "T-1", result: { error: "boom", rechecks: [{ key: "a", error: "HTTP 403" }] } }, new Map()), error()]).toEqual([false, "boom; recheck of a failed"]);
  expect([await run(s, [{ key: "a", state: "gone", detail: "" }]), error(), s.row().state]).toEqual([[], null, "closed"]);
});

test("filing: a recheck's answer moves only a row still Done, and a return only a closed one; every other state stays", async () => {
  for (const state of STATES)
    for (const ticket of ["open", "done", "canceled"] as const) {
      const sent = state === "done" && ticket === "done";
      for (const [answer, want] of [["gone", "closed, recheck gone"], ["still", "reopened, comment recheck, reopen, recheck still"]] as const) {
        const s = box(state, "recheck", ticket);
        await run(s, [{ key: "a", state: answer, detail: "" }]);
        expect([state, ticket, s.outcome()]).toEqual([state, ticket, sent ? want : state]);
      }
      const s = box(state, "reopen", ticket);
      await run(s, [], at(40));
      const back = { open: "open", done: "reopened, comment return, reopen, recheck still of return", canceled: "canceled" }[ticket];
      expect([state, ticket, s.outcome()]).toEqual([state, ticket, state === "closed" ? back : state]);
    }
});

test("a row moves only as SEEN allows; a refused move throws and changes nothing", () => {
  for (const from of STATES)
    for (const to of STATES) {
      const s = box(from, "recheck", "open");
      const go = () => move(s.save, ID, "a", to, ", done_at = ?", at(48));
      const allowed = SEEN[from].includes(to);
      if (allowed) go();
      else expect(go).toThrow(`its row is gone or in a state that cannot become ${to}`);
      expect([from, to, s.row()]).toEqual([from, to, allowed ? { state: to, done_at: at(48) } : { state: from, done_at: at(0) }]);
    }
  expect(() => move(box("open", "recheck", "open").save, ID, "gone", "done")).toThrow("cannot become done");
});

test("a dry run's move changes nothing and throws nothing", () => {
  expect(() => move(() => undefined, ID, "a", "done")).not.toThrow();
});

test("a row changed by hand mid-sweep keeps that state and costs only its own key", async () => {
  const s = box("rechecking", "recheck", "done");
  s.db.run("INSERT INTO intake_seen (rule, key, ticket_url, state, done_at) VALUES (?, 'b', 'https://github.com/acme/web/issues/102', 'open', ?)", [ID, at(0)]);
  const { reopen } = s.tr;
  s.tr.reopen = async (t) => (await reopen(t), void s.db.run("UPDATE intake_seen SET state = 'canceled' WHERE key = 'a'"));
  await sweep(s.io, s.save, s.db, { ...s.tr, closed: async (id: string) => (id === "gh-101" ? "done" : "canceled") } as never, gh(), "acme/web", ID, s.rule, NOW);
  expect(s.db.query("SELECT key, state FROM intake_seen ORDER BY key").all()).toEqual([{ key: "a", state: "canceled" }, { key: "b", state: "canceled" }]);
  expect(s.logs).toEqual([`intake ${ID}: recheck a failed: its row is gone or in a state that cannot become reopened`]);
});

test("a recheck or return whose row was changed by hand meanwhile comments on and reopens nothing", async () => {
  for (const [state, how, happened] of [["done", "recheck", undefined], ["closed", "reopen", at(40)]] as const) {
    const s = box(state, how, "done");
    const { closed } = s.tr;
    s.tr.closed = async (...a) => (s.db.run("UPDATE intake_seen SET state = 'reopened'"), closed(...a));
    await run(s, happened ? [] : [{ key: "a", state: "still", detail: "" }], happened);
    expect(s.outcome()).toBe("reopened");
    expect(s.db.query("SELECT filed, error FROM intake_runs").get()).toEqual({ filed: 0, error: `${happened ? "return" : "recheck"} of a failed` });
  }
});

test("an unresolved filing's error says whether the lookup failed or its row could not take the ticket found", async () => {
  for (const [deleted, error] of [[false, "unresolved filing lookup failed for a"], [true, "found filing not adopted for a"]] as const) {
    const s = box("filing", "recheck", "open");
    s.tr.markerTickets = async (_target, m) => [{ url: "https://github.com/acme/web/issues/101", body: m, own: true }];
    s.tr.closed = async () => {
      if (!deleted) throw new Error("HTTP 502");
      s.db.run("DELETE FROM intake_seen");
    };
    await run(s, []);
    expect(s.db.query("SELECT error FROM intake_runs").get()).toEqual({ error });
  }
});

test("sweep: a ticket whose status cannot be read keeps its row and is not due, and the rows after it are swept", async () => {
  const s = box("done", "recheck", "done");
  s.db.run("INSERT INTO intake_seen (rule, key, ticket_url, state, done_at) VALUES (?, 'b', 'https://github.com/acme/web/issues/102', 'done', ?)", [ID, at(0)]);
  const closed = async (id: string) => (id === "gh-101" ? Promise.reject(new Error("HTTP 404: Not Found")) : "done");
  expect(await sweep(s.io, s.save, s.db, { ...s.tr, closed } as never, gh(), "acme/web", ID, s.rule, NOW)).toEqual([{ key: "b", done_at: at(0) }]);
  expect(s.row()).toEqual({ state: "done", done_at: at(0) });
  expect(s.logs).toEqual([`intake ${ID}: recheck a failed: HTTP 404: Not Found`]);
});
