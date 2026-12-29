import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, recorder } from "../src/db";
import { notifyEvent, notifying, notifyTest } from "../src/notify";
import { card, detail, sortRows } from "../src/ui/dash/view";
import { palette } from "../src/ui/spans";
import { label, rows, table } from "../src/ui/status";
import { ticketTree, treeLive } from "../src/ui/tree";
import type { EventKind } from "../src/types";
import { config, FAKE_TOKEN, fakeIo, hubTracker as fakeTracker, noPr, root, statusRow, ticket, useTempRoot, windowsOut, worktree, hubPass as pass, tenderFixture } from "./helpers";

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
  expect(got).toEqual([{ kind: "park", host: "box", repo: "acme/web", ticket: "gh-1", title: "", url: "", message: "parked (stall): acme/web gh-1", at: expect.any(String), data: { why: "stall" } }]);
  expect(Date.parse(got[0].at)).toBeGreaterThan(0);

  expect(notifying(undefined, { host: "box", notify: ["true"] }, () => {})).toBeUndefined();
  const failing = notifying(() => {}, { host: "box", notify: ["sh", "-c", "exit 3"] }, (m) => logs.push(m))!;
  failing("ready-to-merge", "acme/web", "gh-1", { pr: "u", head: "h" });
  notifying(() => {}, { host: "box", notify: [join(root, "missing")] }, (m) => logs.push(m))!("question", "acme/web", "gh-1", { round: 1 });
  await until(() => logs.length === 2);
  expect(logs.sort()).toEqual([expect.stringMatching(/^notify question acme\/web\/gh-1 failed: /), "notify ready-to-merge acme/web/gh-1 failed: exit 3"]);
});

test("notify: agent-paused runs the command with the agent, its end in local time and the cause", async () => {
  const out = join(root, "paused");
  const end = new Date(2026, 11, 23, 14, 30).getTime();
  notifying(() => {}, { host: "box", notify: ["sh", "-c", `printf '%s\\n' "$1" > ${out}`, "sh", "{message}"] }, () => {})!("agent-paused", "acme/web", "gh-1", { agent: "claude", cause: "quota", until: end }, `claude:${end}`, { title: "Fix it" });
  await until(() => existsSync(out) && readFileSync(out, "utf8").endsWith("\n"));
  expect(readFileSync(out, "utf8")).toBe("claude paused until 14:30 (quota): acme/web gh-1 Fix it\n");
});

test("notify: only the kinds on the list run the command, and one merge recorded twice runs it once", async () => {
  const out = join(root, "kinds");
  const seen: string[] = [];
  const cfg = { host: "box", notify: ["sh", "-c", `printf '%s\\n' "$1" >> ${out}`, "sh", "{message}"] };
  const lines = () => (existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").sort() : []);
  const unlisted = notifying((k) => void seen.push(k), cfg, () => {})!;
  for (const k of ["park", "question", "ready-to-merge", "merged"] as const) unlisted(k, "acme/web", "gh-1", {}, "u1");
  unlisted("agent-paused", "acme/web", "gh-1", { agent: "claude", cause: "auth", until: 0 });
  await until(() => lines().length === 4);
  await Bun.sleep(100);
  expect(seen).toEqual(["park", "question", "ready-to-merge", "merged", "agent-paused"]);
  expect(lines()).toEqual([expect.stringMatching(/^claude paused until \d\d:\d\d \(auth\): acme\/web gh-1$/), "parked: acme/web gh-1", "question: acme/web gh-1", "ready to merge: acme/web gh-1"]);

  writeFileSync(out, "");
  const listed = notifying(() => {}, { ...cfg, notifyOn: ["merged", "ready-to-merge"] }, () => {})!;
  listed("park", "acme/web", "gh-1");
  for (const once of ["u1", "u1", "u2"]) listed("merged", "acme/web", "gh-1", { pr: once }, once);
  for (const head of ["h", "h"]) listed("ready-to-merge", "acme/web", "gh-1", { head }, head);
  await until(() => lines().length === 4);
  await Bun.sleep(100);
  expect(lines()).toEqual(["merged: acme/web gh-1", "merged: acme/web gh-1", "ready to merge: acme/web gh-1", "ready to merge: acme/web gh-1"]);
});

test.each([true, false])("notify: with notifyQuestion %p, the command gets the question's redacted first line or no text; the store and the log get none", async (on) => {
  worktree("gh-1");
  const out = join(root, "asked");
  const db = join(root, "events.db");
  const f = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  const cfg = config({ runner: { notifyQuestion: on, notify: ["sh", "-c", `cat > ${out}; echo "$1" >&2; exit 3`, "sh", "{message}"] } });
  io.event = notifying(recorder(db, "box", io.log), cfg, io.log);
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  // The token starts before the 160-character cut and ends after it.
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), `Which ${"x".repeat(140)} ${FAKE_TOKEN} DB?\nSecond line`);
  await pass(cfg, io, () => f.tr, tenderFixture());
  await until(() => logs.some((l) => l.includes("notify question")));
  const got = readFileSync(out, "utf8");
  expect(JSON.parse(got).message).toBe(`question: acme/web gh-1 Fix thing 1${on ? ` - Which ${"x".repeat(140)} [redacted] DB` : ""}`);
  expect(got).not.toContain(FAKE_TOKEN.slice(0, 8));
  expect(got).not.toContain("Second line");
  expect(logs.filter((l) => l.includes("notify question"))).toEqual([`notify question acme/web/gh-1 failed: exit 3${on ? " (stderr not logged: it may hold the question)" : ": question: acme/web gh-1 Fix thing 1"}`]);
  expect(logs.join("\n")).not.toContain("Which");
  expect(openDb(db).query("SELECT data FROM events WHERE kind = 'question'").all()).toEqual([{ data: expect.stringMatching(/^\{"round":\d+\}$/) }]);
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

test("notify: the ticket's title, URL and PR reach stdin as one clean line each, with a message that also replaces a {message} argument", async () => {
  const out = join(root, "about");
  const args = join(root, "args");
  const argv = ["sh", "-c", `cat > ${out}; printf '%s' "$1" > ${args}`, "sh", "{message}"];
  const title = `\x1b[31mFix\u202e it\n\tnow ${"x".repeat(200)}`;
  notifying(() => {}, { host: "box", notify: argv }, () => {})!("ready-to-merge", "acme/web", "gh-1", { pr: "p", head: "h" }, "h", { title, url: "https://x/1\r\n", pr: "https://x/pull/2" });
  await until(() => existsSync(args) && readFileSync(args, "utf8").startsWith("ready to merge: ") && readFileSync(args, "utf8").endsWith("x"));
  const got = JSON.parse(readFileSync(out, "utf8"));
  const clean = `Fix it now ${"x".repeat(109)}`;
  expect(got).toEqual({ kind: "ready-to-merge", host: "box", repo: "acme/web", ticket: "gh-1", title: clean, url: "https://x/1", pr: "https://x/pull/2", message: `ready to merge: acme/web gh-1 ${clean}`, at: expect.any(String), data: { pr: "p", head: "h" } });
  expect(readFileSync(args, "utf8")).toBe(got.message);
  expect(notifyEvent("question", "box", "acme/web", "gh-1", { round: 1 }).message).toBe("question: acme/web gh-1");
  expect(notifyEvent("park", "box", "acme/web", "gh-1", {}, { title: `${"a".repeat(119)}😀b` }).title).toBe(`${"a".repeat(119)}😀`);
  const secret = notifyEvent("park", "box", "acme/web", "gh-1", {}, { title: `Rotate ghp_${"a".repeat(36)}` });
  expect([secret.title, secret.message]).toEqual(["Rotate [redacted]", "parked: acme/web gh-1 Rotate [redacted]"]);
  expect(notifyEvent("park", "box", "acme/web", "gh-1", { why: "feedback rounds" }, { title: "T" }).message).toBe("parked (feedback rounds): acme/web gh-1 T");
});

test("notify: a failing command's log names its first stderr line", async () => {
  const logs: string[] = [];
  notifying(() => {}, { host: "box", notify: ["sh", "-c", "printf '\\033[0m\\n\\n  jq: error: syntax\\033[0m\\nmore\\n' >&2; exit 5"] }, (m) => logs.push(m))!("park", "acme/web", "gh-1");
  await until(() => logs.length > 0);
  expect(logs).toEqual(["notify park acme/web/gh-1 failed: exit 5: jq: error: syntax"]);
  // The worker holds stderr open past the deadline, which must not hide the leader's exit.
  notifying(() => {}, { host: "box", notify: ["sh", "-c", "sleep 5 & exit 4"] }, (m) => logs.push(m), 100)!("park", "acme/web", "gh-2");
  await until(() => logs.length > 1);
  await Bun.sleep(600);
  expect(logs.slice(1)).toEqual(["notify park acme/web/gh-2 failed: exit 4"]);
});

test("runner notify-test: sends a sample park through runner.notify and reports how it went", async () => {
  const out = join(root, "sample");
  const said: string[] = [];
  const cfg = { host: "box", repos: { "acme/web": {} } } as unknown as Parameters<typeof notifyTest>[0];
  expect(await notifyTest(cfg, (m) => said.push(m), (m) => said.push(m))).toBe(false);
  expect(await notifyTest({ ...cfg, notify: ["sh", "-c", `cat > ${out}`] }, (m) => said.push(m), (m) => said.push(m))).toBe(true);
  expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ kind: "park", repo: "acme/web", ticket: "notify-test", data: { why: "notify-test" } });
  expect(await notifyTest({ ...cfg, notify: ["sh", "-c", "echo nope >&2; exit 2"] }, (m) => said.push(m), (m) => said.push(m))).toBe(false);
  expect(await notifyTest({ ...cfg, notify: [join(root, "missing")] }, (m) => said.push(m), (m) => said.push(m))).toBe(false);
  expect(said.pop()).toStartWith(`notify-test: ${join(root, "missing")} failed: `);
  expect(said).toEqual([
    "notify-test: runner.notify is not set",
    'notify-test: sh exited 0 with message "parked (notify-test): acme/web notify-test sample event from tender runner notify-test"; a command that exits 0 can still show nothing, so check that it arrived',
    "notify-test: sh failed: exit 2: nope",
  ]);
});

test("question: one event per posted round, carrying the round and never the question text", async () => {
  worktree("gh-1");
  const f = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  const events: { kind: EventKind; data?: object; once?: string; about?: object }[] = [];
  io.event = (kind, _r, _t, data, once, about) => void events.push({ kind, data, once, about });
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), "Secret DB password?");
  await pass(config(), io, () => f.tr, tenderFixture());
  await pass(config(), io, () => f.tr, tenderFixture());
  const q = events.filter((e) => e.kind === "question");
  const { postedAt } = JSON.parse(readFileSync(join(root, "acme/web/gh-1.question"), "utf8"));
  expect(q).toEqual([{ kind: "question", data: { round: postedAt }, once: String(postedAt), about: { title: "Fix thing 1", url: "https://x/1" } }]);
  expect(JSON.stringify(q)).not.toContain("Secret");
});

const parkedFile = () => join(root, "acme/web/gh-1.parked");
const parkedPass = (labels: string[]) => {
  worktree("gh-1");
  const t = { ...ticket(1), labels };
  const f = fakeTracker({ inProgress: [t] });
  // A live window: one gone would end the session and requeue its task once unlabelled.
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  return { t, f, run: () => pass(config(), io, () => f.tr, tenderFixture()) };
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
  d.t.labels = ["Needs-Human"];
  await d.run();
  expect(JSON.parse(readFileSync(parkedFile(), "utf8")).reason).toBe("stall");
});

test("parked: a labelled ticket with no clone on this host gets no <ID>.parked", async () => {
  const f = fakeTracker({ inProgress: [{ ...ticket(1), labels: ["needs-human"] }] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config(), io, () => f.tr, tenderFixture());
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: a canceled ticket loses <ID>.parked, even with <ID>.ended already there", async () => {
  worktree("gh-1");
  const t = { ...ticket(1), labels: ["needs-human"] };
  const s: { inProgress: typeof t[]; canceled: string[] } = { inProgress: [t], canceled: [] };
  const f = fakeTracker(s);
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  const run = () => pass(config(), io, () => f.tr, tenderFixture());
  await run();
  expect(existsSync(parkedFile())).toBe(true);
  writeFileSync(join(root, "acme/web/gh-1.ended"), "");
  s.inProgress = [];
  s.canceled = ["gh-1"];
  await run();
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: a listing that shows needs-human gets no fresh read, so a lagging one keeps <ID>.parked and its since until it catches up", async () => {
  const d = parkedPass(["needs-human"]);
  let reads = 0;
  await d.run();
  const first = readFileSync(parkedFile(), "utf8");
  d.f.wire.cut = (r, send) => {
    const u = new URL(r.url);
    if (r.method === "GET" && u.pathname === "/v1/tasks/T-1" && !u.searchParams.has("attempt_id")) reads++;
    return send();
  };
  for (let i = 0; i < 3; i++) {
    await d.run();
    expect(readFileSync(parkedFile(), "utf8")).toBe(first);
  }
  // Each pass's one read is cleanup's closed(); a fresh parked() read would be a second.
  expect(reads).toBe(3);
  d.t.labels = [];
  await d.run();
  expect(existsSync(parkedFile())).toBe(false);
});

test("parked: the dashboard card shows the park reason in both heights at the exact width, not for a waiting ticket", () => {
  const P = palette({});
  const text = (r: ReturnType<typeof statusRow>, n: number, two: boolean) => card(r, n, two, false, P, { id: 1, pr: 0 }).map((l) => l.map((x) => x.t).join(""));
  const parked = statusRow({ id: "P", parked: { reason: "feedback rounds", since: 0 } });
  for (const two of [true, false]) expect(text(parked, 60, two)[0]).toContain("P  feedback rounds  acme/web");
  for (const n of [20, 40, 60]) for (const two of [true, false]) for (const l of text(parked, n, two)) expect(Bun.stringWidth(l)).toBe(n);
  expect(text(statusRow({ id: "W", state: "waiting", parked: { reason: "stall", since: 0 } }), 60, false)[0]).not.toContain("stall");
});

test("parked: the reason survives a long repo at the list widths a 110-column and a 40-column dashboard give a card", () => {
  const P = palette({});
  const r = statusRow({ id: "gh-1234", repo: "acme/payments-service", parked: { reason: "feedback rounds", since: 0 } });
  for (const n of [38, 40]) for (const [two, right] of [[true, "claude"], [false, "1/3"]] as const) {
    const line = card(r, n, two, false, P, { id: 7, pr: 0 })[0]!.map((x) => x.t).join("");
    expect(line).toContain("gh-1234  feedback rounds ");
    expect(line).toEndWith(` ${right} `);
  }
});

test("parked: status and the dashboard show ■ parked with its reason and age, after waiting and question; a bad file is not parked", () => {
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
  expect(head).toBe("P  acme/web   claude   ■ parked  stall 5m");
});

test("parked: the tree still moves with a working session, and an ended or orphan session still shows on the card and in the detail", () => {
  const P = palette({});
  const working = statusRow({ id: "P", parked: { reason: "stall", since: 0 } });
  expect([label(working), treeLive(working), ticketTree(working).motion]).toEqual(["parked", true, "spin"]);
  for (const [session, glyph] of [["ended", "✕"], ["orphan", "◌"]] as const) {
    const r = statusRow({ id: "P", session, state: "ended", parked: { reason: "stall", since: 0 } });
    expect([label(r), treeLive(r), ticketTree(r).motion]).toEqual(["parked", false, undefined]);
    expect(card(r, 40, false, false, P, { id: 1, pr: 0 })[0]!.find((x) => x.t === "P")!.fg).toBe(P.dim);
    expect(detail(r, 80, Infinity, { now: 0, wt: "/w", home: "/h" }, P)[0]!.map((x) => x.t).join("")).toContain(`■ parked  stall 0s  ${glyph} ${session} `);
  }
  expect(card(working, 40, false, false, P, { id: 1, pr: 0 })[0]!.find((x) => x.t === "P")!.fg).toBe(P.fg);
});

test("notify: a TERM-ignoring worker left by a leader that already exited is killed at the deadline, logged once", async () => {
  const logs: string[] = [];
  const pidFile = join(root, "stubborn.pid");
  notifying(() => {}, { host: "box", notify: ["sh", "-c", `sh -c 'trap "" TERM; exec sleep 30' >/dev/null 2>&1 & echo $! > ${pidFile}`] }, (m) => logs.push(m), 300)!("park", "acme/web", "gh-1");
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  await until(() => !alive());
  expect(logs).toEqual(["notify park acme/web/gh-1 failed: timed out after 0.3s"]);
});
