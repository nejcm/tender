import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { notifying } from "../src/notify";
import { pass } from "../src/pass";
import { card, detail, palette, sortRows } from "../src/ui/dash-view";
import { label, rows, table } from "../src/ui/status";
import { ticketTree, treeLive } from "../src/ui/tree";
import type { Worker } from "../src/node/worker";
import type { EventKind } from "../src/types";
import { config, fakeIo, fakeTracker, noPr, root, statusRow, ticket, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10);
};

test("notify: park, question and ready-to-merge run the argv once with the event JSON on stdin; other kinds, dry runs and failures do not block", async () => {
  const out = join(root, "notified");
  const seen: string[] = [];
  const logs: string[] = [];
  const event = notifying((k) => void seen.push(k), { host: "box", notify: ["sh", "-c", `cat >> ${out}; echo >> ${out}`] }, (m) => logs.push(m))!;
  event("park", "acme/web", "gh-1", { why: "stall" });
  event("stall", "acme/web", "gh-1", { quietMinutes: 31 });
  await until(() => existsSync(out) && readFileSync(out, "utf8").endsWith("\n"));
  expect(seen).toEqual(["park", "stall"]);
  const got = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(got).toEqual([{ kind: "park", host: "box", repo: "acme/web", ticket: "gh-1", at: expect.any(String), data: { why: "stall" } }]);
  expect(Date.parse(got[0].at)).toBeGreaterThan(0);

  expect(notifying(undefined, { host: "box", notify: ["true"] }, () => {})).toBeUndefined();
  const failing = notifying(() => {}, { host: "box", notify: ["sh", "-c", "exit 3"] }, (m) => logs.push(m))!;
  failing("ready-to-merge", "acme/web", "gh-1", { pr: "u", head: "h" });
  notifying(() => {}, { host: "box", notify: [join(root, "missing")] }, (m) => logs.push(m))!("question", "acme/web", "gh-1", { round: 1 });
  await until(() => logs.length === 2);
  expect(logs.sort()).toEqual([expect.stringMatching(/^notify question acme\/web\/gh-1 failed: /), "notify ready-to-merge acme/web/gh-1 failed: exit 3"]);
});

test("notify: a worker the command backgrounds is killed with its process group at the deadline", async () => {
  const pidFile = join(root, "worker.pid");
  notifying(() => {}, { host: "box", notify: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}`] }, () => {}, 200)!("park", "acme/web", "gh-1");
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  expect(alive()).toBe(true);
  await until(() => !alive());
  expect(alive()).toBe(false);
});

test("notify: a command that exits 0 but leaves a worker past the deadline logs one timeout", async () => {
  const logs: string[] = [];
  notifying(() => {}, { host: "box", notify: ["sh", "-c", "sleep 5 &"] }, (m) => logs.push(m), 100)!("park", "acme/web", "gh-1");
  await until(() => logs.length > 0);
  await Bun.sleep(100);
  expect(logs).toEqual(["notify park acme/web/gh-1 failed: timed out after 0.1s"]);
});

test("question: one event per posted round, carrying the round and never the question text", async () => {
  worktree("gh-1");
  const f = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  const events: { kind: EventKind; data?: object; once?: string }[] = [];
  io.event = (kind, _r, _t, data, once) => void events.push({ kind, data, once });
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), "Secret DB password?");
  await pass(config(), io, () => f.tr, "/tender");
  await pass(config(), io, () => f.tr, "/tender");
  const q = events.filter((e) => e.kind === "question");
  const { postedAt } = JSON.parse(readFileSync(join(root, "acme/web/gh-1.question"), "utf8"));
  expect(q).toEqual([{ kind: "question", data: { round: postedAt }, once: String(postedAt) }]);
  expect(JSON.stringify(q)).not.toContain("Secret");
});

const parkedFile = () => join(root, "acme/web/gh-1.parked");
const parkedPass = (labels: string[]) => {
  worktree("gh-1");
  const t = { ...ticket(1), labels };
  const f = fakeTracker({ inProgress: [t] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  return { t, f, run: () => pass(config(), io, () => f.tr, "/tender") };
};

test("parked: a poll that sees needs-human writes <ID>.parked with the newest park sidecar's reason, keeps since, and removes it with the label", async () => {
  const d = parkedPass(["needs-human"]);
  await d.run();
  const first = JSON.parse(readFileSync(parkedFile(), "utf8"));
  expect(first).toEqual({ reason: "label", since: expect.any(Number) });
  writeFileSync(join(root, "acme/web/gh-1.stall"), "1");
  await d.run();
  expect(JSON.parse(readFileSync(parkedFile(), "utf8"))).toEqual(first);
  d.t.labels = [];
  await d.run();
  expect(existsSync(parkedFile())).toBe(false);

  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(root, "acme/web/gh-1.stall"), old, old);
  writeFileSync(join(root, "acme/web/gh-1.feedback"), JSON.stringify({ seenAt: 0, rounds: 3, capped: true }));
  d.t.labels = ["Needs-Human"];
  await d.run();
  expect(JSON.parse(readFileSync(parkedFile(), "utf8")).reason).toBe("feedback rounds");
  d.t.labels = [];
  await d.run();
  writeFileSync(join(root, "acme/web/gh-1.feedback"), JSON.stringify({ seenAt: 0, rounds: 0 }));
  d.t.labels = ["needs-human"];
  await d.run();
  expect(JSON.parse(readFileSync(parkedFile(), "utf8")).reason).toBe("stall");
});

test("parked: a labelled ticket with no clone on this host gets no <ID>.parked", async () => {
  const f = fakeTracker({ inProgress: [{ ...ticket(1), labels: ["needs-human"] }] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), io, () => f.tr, "/tender");
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: a reassigned or canceled ticket loses <ID>.parked, even with <ID>.ended already there", async () => {
  worktree("gh-1");
  const t = { ...ticket(1), labels: ["needs-human"] };
  const s: { inProgress: typeof t[]; canceled: string[] } = { inProgress: [t], canceled: [] };
  const f = fakeTracker(s);
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const run = () => pass(config(), io, () => f.tr, "/tender");
  await run();
  expect(existsSync(parkedFile())).toBe(true);
  t.otherAssignee = "someone";
  await run();
  expect(existsSync(parkedFile())).toBe(false);

  writeFileSync(parkedFile(), JSON.stringify({ reason: "label", since: 1 }));
  expect(existsSync(join(root, "acme/web/gh-1.ended"))).toBe(true);
  s.inProgress = [];
  s.canceled = ["gh-1"];
  await run();
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: a canceled ticket a stale listing still shows in progress, or a node claim that ended, gets no <ID>.parked", async () => {
  worktree("gh-1");
  const t = { ...ticket(1), labels: ["needs-human"] };
  const f = fakeTracker({ inProgress: [t], inReview: [{ ...t, id: "gh-2" }], canceled: ["gh-1"] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  writeFileSync(parkedFile(), JSON.stringify({ reason: "label", since: 1 }));
  await pass(config(), io, () => f.tr, "/tender");
  expect(existsSync(join(root, "acme/web/gh-1.ended"))).toBe(true);
  expect(existsSync(parkedFile())).toBe(false);

  const g = fakeTracker({ inProgress: [t], inReview: [{ ...t, id: "gh-2" }] });
  worktree("gh-2");
  for (const id of ["gh-1", "gh-2"]) writeFileSync(join(root, `acme/web/${id}.parked`), JSON.stringify({ reason: "label", since: 1 }));
  rmSync(join(root, "acme/web/gh-1.ended"));
  const w = { check: async () => undefined, mine: () => false } as unknown as Worker;
  await pass(config(), io, () => g.tr, "/tender", undefined, w);
  expect(existsSync(parkedFile())).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-2.parked"))).toBe(false);
});

test("parked: an open ticket in neither listing keeps <ID>.parked while a fresh read finds needs-human, and loses it once not", async () => {
  worktree("gh-1");
  const s = { inProgress: [{ ...ticket(1), labels: ["needs-human"] }] };
  const f = fakeTracker(s);
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const run = () => pass(config(), io, () => f.tr, "/tender");
  await run();
  expect(existsSync(parkedFile())).toBe(true);
  s.inProgress = [];
  const refs: string[] = [];
  f.tr.parked = async (t) => (refs.push(t.ref), true);
  await run();
  expect(existsSync(parkedFile())).toBe(true);
  f.tr.parked = async (t) => (refs.push(t.ref), false);
  await run();
  expect(existsSync(parkedFile())).toBe(false);
  expect(refs).toEqual(["1", "1"]);
});

test("parked: a listing that shows needs-human gets no fresh read, so a lagging one keeps <ID>.parked and its since until it catches up", async () => {
  const d = parkedPass(["needs-human"]);
  let reads = 0;
  await d.run();
  const first = readFileSync(parkedFile(), "utf8");
  d.f.tr.parked = async () => (reads++, false);
  for (let i = 0; i < 3; i++) {
    await d.run();
    expect(readFileSync(parkedFile(), "utf8")).toBe(first);
  }
  expect(reads).toBe(0);
  d.t.labels = [];
  await d.run();
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: the dashboard card shows the park reason in both heights at the exact width, not for a waiting ticket", () => {
  const P = palette({});
  const text = (r: ReturnType<typeof statusRow>, n: number, two: boolean) => card(r, n, two, false, P).map((l) => l.map((x) => x.t).join(""));
  const parked = statusRow({ id: "P", parked: { reason: "feedback rounds", since: 0 } });
  for (const two of [true, false]) expect(text(parked, 60, two)[0]).toContain("P  feedback rounds  acme/web");
  for (const n of [20, 40, 60]) for (const two of [true, false]) for (const l of text(parked, n, two)) expect(Bun.stringWidth(l)).toBe(n);
  expect(text(statusRow({ id: "W", state: "waiting", parked: { reason: "stall", since: 0 } }), 60, false)[0]).not.toContain("stall");
});

test("parked: the reason survives a long repo at the list widths a 110-column and a 40-column dashboard give a card", () => {
  const P = palette({});
  const r = statusRow({ id: "gh-1234", repo: "acme/payments-service", parked: { reason: "feedback rounds", since: 0 } });
  for (const n of [36, 38]) for (const two of [true, false]) expect(card(r, n, two, false, P, 7)[0]!.map((x) => x.t).join("")).toContain("gh-1234  feedback rounds  acme/");
});

test("parked: status and the dashboard show ⏸ parked with its reason and age, after waiting and question; a bad file is not parked", () => {
  for (const id of ["gh-1", "gh-2", "gh-3"]) worktree(id);
  const since = Date.now() - 5 * 60_000;
  writeFileSync(parkedFile(), JSON.stringify({ reason: "feedback rounds", since }));
  writeFileSync(join(root, "acme/web/gh-2.parked"), "{not json");
  writeFileSync(join(root, "acme/web/gh-3.parked"), JSON.stringify({ reason: "stall", since: "yesterday" }));
  const rs = rows(config(), new Map(), root);
  expect(rs.map((r) => [r.id, r.parked, label(r)])).toEqual([["gh-1", { reason: "feedback rounds", since }, "parked"], ["gh-2", null, "orphan"], ["gh-3", null, "orphan"]]);
  expect(JSON.parse(JSON.stringify(rs[0])).parked).toEqual({ reason: "feedback rounds", since });
  expect(table(rs).split("\n")[1]).toMatch(/^gh-1\s+acme\/web\s+claude\s+orphan\s+parked: feedback rounds\s/);

  const parked = statusRow({ id: "P", parked: { reason: "stall", since } });
  const order = [statusRow({ id: "W", state: "working" }), parked, statusRow({ id: "Q", state: "question" }), statusRow({ id: "A", state: "waiting" })];
  expect(sortRows(order).map((r) => `${r.id}:${label(r)}`)).toEqual(["A:waiting", "Q:question", "P:parked", "W:working"]);
  const head = detail(parked, 80, Infinity, { now: since + 5 * 60_000, wt: "/w", home: "/h" }, palette({})).map((l) => l.map((x) => x.t).join(""))[0];
  expect(head).toBe("P  acme/web   claude   ⏸ parked  stall 5m");
});

test("parked: the tree still moves with a working session, and an ended or orphan session still shows on the card and in the detail", () => {
  const P = palette({});
  const working = statusRow({ id: "P", parked: { reason: "stall", since: 0 } });
  expect([label(working), treeLive(working), ticketTree(working).motion]).toEqual(["parked", true, "spin"]);
  for (const [session, glyph] of [["ended", "✕"], ["orphan", "◌"]] as const) {
    const r = statusRow({ id: "P", session, state: "ended", parked: { reason: "stall", since: 0 } });
    expect([label(r), treeLive(r), ticketTree(r).motion]).toEqual(["parked", false, undefined]);
    expect(card(r, 40, false, false, P)[0]!.find((x) => x.t === "P")!.fg).toBe(P.dim);
    expect(detail(r, 80, Infinity, { now: 0, wt: "/w", home: "/h" }, P)[0]!.map((x) => x.t).join("")).toContain(`⏸ parked  stall 0s  ${glyph} ${session} `);
  }
  expect(card(working, 40, false, false, P)[0]!.find((x) => x.t === "P")!.fg).toBe(P.fg);
});
