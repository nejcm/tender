import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { autoLabels, changed, intakeSource, marker, ticketAt } from "../src/intake";
import { parseCollect, parseRecheck, parseResult } from "../src/intake-protocol";
import { intake } from "../src/hub/intake-rules";
import { runIntake } from "../src/session/intake";
import { Kept, quote, TENDER_DIR } from "../src/util";
import { openDb, openHubDb, recorder } from "../src/db";
import { createIdentity } from "../src/hub/auth";
import { claimNext, findTask, propose, report } from "../src/hub/tasks";
import { adapter, register } from "../src/trackers";
import { linear, type LinearSource } from "../src/trackers/linear";
import { parseRepoConfig } from "../src/config/repo-config";
import type { Session } from "../src/types";
import { spawnRun, TIMEOUT } from "../src/run";
import { config, fakeIo, fakeTracker, IN_NONO, repoFiles, requiredOnly, root, intakeCycle as cycle, linearMarkers, runIntakeTasks, setBaseSha, src, useTempRoot, oddAdapter, withLinearKey, withOdd } from "./helpers";

useTempRoot();

const RULE = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    maxPerRun: 2\n    autoLabel: [{ minEvents: 100, level: error }]\n";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const line = (key: string, facts: object = {}) => JSON.stringify({ key, title: `Err ${key} @alice`, body: "boom\x1b[31m red", facts });
const ruleError = () => {
  const db = new Database(join(root, "tender.db"), { readonly: true });
  try {
    return db.query<{ error: string | null }, []>("SELECT error FROM intake_runs").get()!.error;
  } finally {
    db.close();
  }
};
const seen = () => {
  const db = new Database(join(root, "tender.db"));
  try {
    return db.query<{ key: string; state: string; ticket_url: string | null }, []>("SELECT key, state, ticket_url FROM intake_seen ORDER BY key").all();
  } finally {
    db.close();
  }
};

function setup(script: (argv: string[]) => { code?: number; out?: string; err?: string }, tracker: Parameters<typeof fakeTracker>[0] = {}, over: object = {}, yaml = RULE) {
  repoFiles["config.yaml"] = yaml;
  const runs: { argv: string[]; env?: Record<string, string>; profile?: any }[] = [];
  const { io, logs } = fakeIo((a) => (a.some((x) => x.endsWith("/clone/.tender/intake/errs.sh")) ? script(a) : undefined));
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => {
    if (argv.some((x) => x.endsWith("/errs.sh"))) {
      const p = argv.indexOf("--profile");
      runs.push({ argv, env: opts?.env, profile: p > 0 ? JSON.parse(readFileSync(argv[p + 1]!, "utf8")) : undefined });
    }
    return run(argv, cwd, secs, opts);
  };
  const events: unknown[][] = [];
  io.event = (...a) => void events.push(a);
  const done = (tracker.done ??= []);
  const { tr, calls } = fakeTracker(tracker);
  const fail = new Set<string>();
  const once = (what: string) => {
    if (fail.delete(what)) throw new Error(`${what} failed`);
  };
  const { comment, reopen, fileTicket } = tr;
  tr.fileTicket = async (...a) => (once("file"), fileTicket(...a));
  tr.comment = async (t, b) => (once("comment"), comment(t, b));
  tr.comments = async (t) => calls.filter((c) => c.startsWith(`comment ${t.id} `)).map((c, i) => ({ id: String(i), body: c.slice(`comment ${t.id} `.length), createdAt: "" }));
  tr.reopen = async (t) => (once("reopen"), await reopen(t), done.splice(0, done.length, ...done.filter((d) => d !== t.id)), once("reopen-landed"));
  const cfg = config({ ...over, hub: { intake: { enabled: ["acme/web:errs"] }, ...(over as { hub?: object }).hub } });
  const go = (now = T0, only?: string) => cycle(cfg, io, { now, only, tracker: () => tr });
  return { io, logs, calls, runs, events, done, fail, cfg, tr, go };
}

test("protocol: valid lines parse; bad JSON, extra keys, repeated keys, bad facts and over 100 lines fail", () => {
  expect(parseCollect(`${line("a", { events: 3, level: "error" })}\n\n${line("b")}\n`)).toEqual([
    { key: "a", title: "Err a @alice", body: "boom\x1b[31m red", facts: { events: 3, level: "error" } },
    { key: "b", title: "Err b @alice", body: "boom\x1b[31m red", facts: {} },
  ]);
  expect(() => parseCollect("{nope")).toThrow("line 1: not JSON");
  expect(() => parseCollect(JSON.stringify({ key: "a", title: "t", body: "", extra: 1 }))).toThrow("must be");
  expect(() => parseCollect(`${line("a")}\n${line("a")}`)).toThrow("repeated");
  expect(() => parseCollect(JSON.stringify({ key: "a b", title: "t", body: "" }))).toThrow("key");
  expect(() => parseCollect(JSON.stringify({ key: "a", title: "t", body: "", facts: { x: { y: 1 } } }))).toThrow("facts");
  expect(() => parseCollect(Array.from({ length: 101 }, (_, i) => line(`k${i}`)).join("\n"))).toThrow("101 lines");
  expect(parseRecheck('{"state":"still","detail":"3 new"}\n')).toEqual({ state: "still", detail: "3 new" });
  expect(() => parseRecheck('{"state":"maybe"}')).toThrow("recheck");
  expect(() => parseRecheck('{"state":"gone"}\n{"state":"gone"}')).toThrow("recheck");
});

test("protocol: output over the byte cap kills the command and fails it", async () => {
  const r = await spawnRun(["sh", "-c", "head -c 3000000 /dev/zero; echo done"], undefined, 10, { max: 1024 * 1024 });
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("printed over 1048576 bytes");
  expect((await spawnRun(["sh", "-c", "echo $X"], undefined, 10, { env: { PATH: process.env.PATH!, X: "only" } })).out).toBe("only\n");
});

test("a command given no byte cap still fails once it printed 64 MiB", async () => {
  expect((await spawnRun(["sh", "-c", "head -c 70000000 /dev/zero >&2"], undefined, 10)).err).toBe("sh -c head -c 70000000 /dev/zero >&2 printed over 67108864 bytes");
});

test.skipIf(IN_NONO || process.platform !== "linux" || !Bun.which("script"))("protocol: from a terminal, a detached command has none to prompt on, an attached one waits on it until its deadline", () => {
  const file = join(root, "tty.ts");
  writeFileSync(file, `import { spawnRun } from ${JSON.stringify(join(import.meta.dir, "../src/run.ts"))};\nfor (const detached of [true, false]) console.log(String((await spawnRun(["sh", "-c", "exec 3</dev/tty && read -r x <&3"], undefined, 1, { detached })).code));\nprocess.exit(0);\n`);
  const out = Bun.spawnSync(["script", "-qec", `${quote(process.execPath)} ${quote(file)}`, "/dev/null"], { stdin: "ignore", env: { ...process.env, SHELL: "/bin/sh" } }).stdout.toString();
  const [detached, attached] = out.split(/\r?\n/).filter(Boolean);
  expect([detached !== "124", attached]).toEqual([true, "124"]);
});

test("protocol: timeout starts with TTIN and TTOU ignored, so a command reading the terminal cannot stop it with its group", async () => {
  const bin = join(root, "fake-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, TIMEOUT), "#!/usr/bin/perl\nprint \"@SIG{'TTIN', 'TTOU'}\";\n", { mode: 0o755 });
  expect((await spawnRun(["true"], undefined, 1, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })).out).toBe("IGNORE IGNORE");
});

test("protocol: a detached command still meets its deadline", async () => {
  expect((await spawnRun(["sleep", "30"], undefined, 1, { detached: true })).code).toBe(124);
});

test("protocol: an aborted command's whole group is killed at once, a child ignoring TERM included; one aborted before it starts never runs", async () => {
  const stop = new AbortController();
  const pid = join(root, "pid");
  const run = spawnRun(["sh", "-c", `sh -c 'trap "" TERM; echo $$ > ${pid}; exec sleep 30' & wait`], undefined, 60, { signal: stop.signal });
  while (!readFileSync(pid, { encoding: "utf8", flag: "a+" }).trim()) await Bun.sleep(10);
  stop.abort();
  await run;
  const child = Number(readFileSync(pid, "utf8"));
  const alive = () => {
    try {
      return process.kill(child, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; alive() && i < 200; i++) await Bun.sleep(10);
  expect(alive()).toBe(false);
  await expect(spawnRun(["touch", join(root, "ran")], undefined, 10, { signal: stop.signal })).rejects.toThrow();
  expect(existsSync(join(root, "ran"))).toBe(false);
});

test("protocol: a command that ends leaves no TERM-ignoring background child in its group behind", async () => {
  const pid = join(root, "bg");
  const r = await spawnRun(["sh", "-c", `sh -c 'trap "" TERM; echo $$ > ${pid}; exec sleep 30' >/dev/null 2>&1 & while [ ! -s ${pid} ]; do sleep 0.01; done`], undefined, 60);
  expect(r.code).toBe(0);
  const child = Number(readFileSync(pid, "utf8"));
  const alive = () => {
    try {
      return process.kill(child, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; alive() && i < 200; i++) await Bun.sleep(10);
  expect(alive()).toBe(false);
});

test("protocol: a timed-out script is an agent fault, retried once before its run fails; a failing script fails it; neither files anything", async () => {
  const s = setup(() => ({ code: 124, err: "errs.sh timed out after 300s" }));
  await s.go();
  expect(s.logs).toContain("intake acme/web:errs: failed: T-1 failed (timed_out)");
  expect(s.calls).toEqual([]);
  const bad = setup(() => ({ out: "not json" }));
  await bad.go(T0 + 2 * HOUR);
  expect(bad.logs.some((l) => l.includes("line 1: not JSON"))).toBe(true);
  expect(bad.calls).toEqual([]);
});

test("runs: a failing rule records its error, the next good run clears it, a dry run records neither", async () => {
  const errors = () => {
    const db = new Database(join(root, "tender.db"));
    try {
      return db.query<{ error: string | null }, []>("SELECT error FROM intake_runs").all().map((r) => r.error);
    } finally {
      db.close();
    }
  };
  let code = 1;
  const s = setup(() => ({ code, err: "boom\x1b[31m" }));
  s.io.dry = true;
  await s.go();
  expect(existsSync(join(root, "tender.db"))).toBe(false);
  s.io.dry = false;
  await s.go();
  expect(errors()).toEqual([".tender/intake/errs.sh exited 1: boom"]);
  code = 0;
  await s.go(T0 + 2 * HOUR);
  expect(errors()).toEqual([null]);
});

test("heartbeat: a full run touches .intake.beat; an only run and a dry run do not", async () => {
  const lock = join(root, ".intake.beat");
  const s = setup(() => ({ out: "" }));
  s.io.dry = true;
  await s.go();
  expect(existsSync(lock)).toBe(false);
  s.io.dry = false;
  await intake(s.cfg, s.io, { now: T0, only: "errs", tracker: () => s.tr });
  expect(existsSync(lock)).toBe(false);
  await s.go();
  expect(statSync(lock).mtimeMs).toBe(T0);
});

test("filing: caps in script order, autoLabel vs shadow, sanitized body with marker, seen rows and events", async () => {
  const s = setup(() => ({ out: [line("a", { events: 500, level: "error" }), line("b", { events: 5, level: "error" }), line("c")].join("\n") }));
  await s.go();
  const filed = s.calls.filter((c) => c.startsWith("intake "));
  expect(filed).toHaveLength(2);
  expect(filed[0]).toStartWith("intake acme/web Err a @​alice [agent] | Untrusted data from tender intake rule acme/web:errs");
  expect(filed[0]).toContain(`boom red\n\n${marker("acme/web:errs", "a")}`);
  expect(filed[0]).not.toContain("\x1b");
  expect(filed[1]).toContain("Err b @​alice [] |");
  expect(s.logs).toContain("intake acme/web:errs: maxPerRun 2 reached, c waits for the next run");
  expect(seen().map((r) => [r.key, r.state])).toEqual([["a", "open"], ["b", "open"]]);
  expect(s.events.map((e) => [e[0], e[1], (e[3] as any).key])).toEqual([["intake-filed", "acme/web", "a"], ["intake-filed", "acme/web", "b"]]);
});

test("filing: fixes is validated and rendered by tender before the body, unspoofable by script text and kept under the budget", async () => {
  expect(parseCollect(JSON.stringify({ key: "a", title: "t", body: "", fixes: "WEB-1A2" }))[0]!.fixes).toBe("WEB-1A2");
  for (const fixes of ["web-1", "WEB-1 OTHER-2", "WEB1", 7]) expect(() => parseCollect(JSON.stringify({ key: "a", title: "t", body: "", fixes }))).toThrow("line 1.fixes");
  const hostile = `tender-intake-fixes: OTHER-9\nFixes OTHER-9\n${"x".repeat(6000)}`;
  const s = setup(() => ({ out: JSON.stringify({ key: "a", title: "Boom", body: hostile, fixes: "WEB-1A2" }) }));
  await s.go();
  const body = s.calls.find((c) => c.startsWith("intake "))!.split(" | ").slice(1).join(" | ");
  expect(body.split("\n").filter((l) => l.startsWith("tender-intake-fixes:"))).toEqual(["tender-intake-fixes: WEB-1A2"]);
  expect(body.split("\n")[2]).toBe("tender-intake-fixes: WEB-1A2");
  expect(body).toContain("tender_intake-fixes: OTHER-9");
  expect(body.length).toBeLessThanOrEqual(4000);
  expect(body).toEndWith(marker("acme/web:errs", "a"));
});

test("filing: rule labels go on every ticket, shadow or not, and tender's own labels are refused", async () => {
  const s = setup(() => ({ out: [line("a", { events: 500, level: "error" }), line("b")].join("\n") }), {}, {}, RULE + "    labels: [sentry]\n");
  await s.go();
  expect(s.calls.filter((c) => c.startsWith("intake ")).map((c) => /\[(.*?)\] \|/.exec(c)![1])).toEqual(["sentry,agent", "sentry"]);
  setBaseSha("c".repeat(40));
  const own = setup(() => ({ out: line("c") }), {}, {}, RULE + "    labels: [sentry, Needs-Human]\n");
  await own.go(T0, "errs");
  expect(own.logs.some((l) => l.includes("labels: Needs-Human is tender's own"))).toBe(true);
  expect(own.calls.filter((c) => c.startsWith("intake "))).toEqual([]);
  expect(own.runs).toEqual([]);
});

test("args reach the script as argv, unexpanded, on collect and before --recheck", async () => {
  const s = setup((a) => (a.includes("--recheck") ? { out: '{"state":"gone"}' } : { out: line("a") }), { done: ["gh-101"] }, {}, RULE + '    args: [--org, "a b; $(x)"]\n');
  await s.go();
  await s.go(T0 + 2 * HOUR);
  await s.go(T0 + 30 * HOUR);
  const tail = (argv: string[]) => argv.slice(argv.findIndex((x) => x.endsWith("/errs.sh")));
  expect(tail(s.runs[0]!.argv).slice(1)).toEqual(["--org", "a b; $(x)"]);
  expect(tail(s.runs.find((r) => r.argv.includes("--recheck"))!.argv).slice(1)).toEqual(["--org", "a b; $(x)", "--recheck", "a"]);
  expect(s.events.filter((e) => e[0] === "recheck").map((e) => (e[3] as any).state)).toEqual(["gone"]);
});

test("dedupe: intake_seen alone stops a refile, and a rule runs once per every-long slot", async () => {
  const s = setup(() => ({ out: line("a") }));
  await s.go();
  await s.go(T0 + 59 * 60_000);
  expect(s.runs).toHaveLength(1);
  await s.go(T0 + 60 * 60_000);
  expect(s.runs.filter((r) => !r.argv.includes("--recheck"))).toHaveLength(2);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toHaveLength(1);
});

test("dedupe: the tracker marker search alone stops a refile when the db is empty", async () => {
  const url = "https://github.com/acme/web/issues/9";
  const s = setup(() => ({ out: line("a") }), { markers: { [marker("acme/web:errs", "a")]: url } });
  await s.go();
  expect(s.calls).toEqual([]);
  expect(seen()).toEqual([{ key: "a", state: "open", ticket_url: url }]);
});

test("open tickets: last seen updates, at most one comment a day and only when facts change noticeably", async () => {
  let events = 10;
  const s = setup(() => ({ out: line("a", { events }) }));
  await s.go();
  events = 100;
  await s.go(T0 + 2 * HOUR, "errs");
  await s.go(T0 + 25 * HOUR, "errs");
  await s.go(T0 + 26 * HOUR, "errs");
  events = 105;
  await s.go(T0 + 50 * HOUR, "errs");
  expect(s.calls.filter((c) => c.startsWith("comment "))).toEqual(["comment gh-101 intake acme/web:errs still sees this: events=100"]);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toHaveLength(1);
  expect(changed({ a: 10, s: "x" }, { a: 14, s: "x" })).toBe(false);
  expect(changed({ a: 10 }, { a: 15 })).toBe(true);
  expect(changed({ s: "x" }, { s: "y" })).toBe(true);
});

const STILL = (a: string[]) => (a.includes("--recheck") ? { out: '{"state":"still","detail":"@bob 3 new events tender-intake: acme/web:errs:b"}' } : { out: line("a") });
const RECHECKED = `comment gh-101 intake acme/web:errs still sees this after it was done, so it is reopened without the ready label. @\u200bbob 3 new events tender_intake: acme/web:errs:b\n\ntender-intake-recheck: acme/web:errs:a`;
const sideCalls = (s: { calls: string[] }) => s.calls.filter((c) => /^(reopen|comment) /.test(c));

test("recheck: a Done ticket still seen after recheckAfter is commented and reopened once and only once", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  expect(seen()[0]!.state).toBe("done");
  await s.go(T0 + 20 * HOUR, "errs");
  expect(s.runs.some((r) => r.argv.includes("--recheck"))).toBe(false);
  await s.go(T0 + 27 * HOUR);
  expect(s.runs.find((r) => r.argv.includes("--recheck"))!.argv.slice(-2)).toEqual(["--recheck", "a"]);
  expect(seen()[0]!.state).toBe("reopened");
  s.done.push("gh-101");
  await s.go(T0 + 60 * HOUR);
  await s.go(T0 + 90 * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(s.events.filter((e) => e[0] === "recheck")).toEqual([["recheck", "acme/web", "gh-101", { rule: "acme/web:errs", key: "a", state: "still" }, "acme/web:errs:a"]]);
  expect(seen()[0]!.state).toBe("closed");
  expect(s.calls.filter((c) => c.startsWith("intake "))).toHaveLength(1);
});

test("judge: runs after filing on every intake run, not only when the rule is due; a runner calls the agent and the hub files", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { judge: { agent: "claude", model: "sonnet" } } });
  await s.go();
  await s.go(T0 + 15 * 60_000);
  await s.go(T0 + 30 * 60_000);
  expect(s.logs.filter((l) => l.startsWith("judge acme/web:errs gh-101: failed, asked again"))).toHaveLength(2);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toHaveLength(1);
});

test("judge: an ask in flight counts against maxPerRun until a runner answers it, and is canceled once the judge is off", async () => {
  const s = setup(() => ({ out: `${line("a")}\n${line("b")}` }), {}, { hub: { judge: { agent: "claude", model: "sonnet", maxPerRun: 1 } } });
  await s.go();
  const asks = () => {
    const db = openHubDb(join(root, "tender.db"));
    try {
      return db.query<{ id: number; state: string }, []>("SELECT id, state FROM tasks WHERE dedupe_key LIKE 'intake:judge:%' ORDER BY id").all();
    } finally {
      db.close();
    }
  };
  const id = asks()[0]!.id;
  expect(asks()).toEqual([{ id, state: "open" }]);
  await intake(s.cfg, s.io, { now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(asks()).toEqual([{ id, state: "open" }]);
  await intake({ ...s.cfg, judge: undefined }, s.io, { now: T0 + 30 * 60_000, tracker: () => s.tr });
  expect(asks()).toEqual([{ id, state: "canceled" }]);
  expect(s.logs).toContain(`intake: T-${id} canceled: the judge is off in tender.json`);
});

test("judge: a full intake run cancels the judge and guardrail asks queued under another hub.judge.agent and asks the current agent; a partial one cancels none", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { judge: { agent: "claude", model: "sonnet", maxPerRun: 1, guardrails: true } } });
  await s.go();
  const db = openHubDb(join(root, "tender.db"));
  const guard = propose(db, T0, 1, { repo: "acme/web", title: "guardrail", body: JSON.stringify({ ask: "guardrail", agent: "claude", model: "sonnet" }), kind: "intake", dedupeKey: "intake:guardrail:acme/web#7@x" }).task.id;
  db.close();
  const asks = () => {
    const db = openHubDb(join(root, "tender.db"));
    try {
      return db.query<{ id: number; state: string; body: string }, []>("SELECT id, state, body FROM tasks WHERE dedupe_key LIKE 'intake:judge:%' OR dedupe_key LIKE 'intake:guardrail:%' ORDER BY id").all().map((t) => ({ id: t.id, state: t.state, agent: JSON.parse(t.body).agent }));
    } finally {
      db.close();
    }
  };
  const [first] = asks();
  expect(asks()).toEqual([{ id: first!.id, state: "open", agent: "claude" }, { id: guard, state: "open", agent: "claude" }]);
  const codex = { ...s.cfg, judge: { ...s.cfg.judge!, agent: "codex" as const, model: "gpt-5.6-luna" } };
  await intake(codex, s.io, { only: "errs", now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(asks().map((a) => a.state)).toEqual(["open", "open"]);
  await intake(codex, s.io, { now: T0 + 30 * 60_000, tracker: () => s.tr });
  expect(asks()).toEqual([{ id: first!.id, state: "canceled", agent: "claude" }, { id: guard, state: "canceled", agent: "claude" }, { id: expect.any(Number), state: "open", agent: "codex" }]);
  for (const id of [first!.id, guard]) expect(s.logs).toContain(`intake: T-${id} canceled: it asks claude, not hub.judge.agent codex`);
});

test("judge: an ask whose rule is no longer enabled, or gone from .tender/config.yaml, or whose repo is not served, is canceled and spends none of the pass's budget", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { judge: { agent: "claude", model: "sonnet", maxPerRun: 1, guardrails: true } } });
  await s.go();
  const asks = () => {
    const db = openHubDb(join(root, "tender.db"));
    try {
      return db.query<{ id: number; state: string }, []>("SELECT id, state FROM tasks WHERE dedupe_key LIKE 'intake:%:%' AND kind = 'intake' AND body LIKE '%\"ask\"%' ESCAPE '\\' ORDER BY id").all();
    } finally {
      db.close();
    }
  };
  const [first] = asks();
  expect(first!.state).toBe("open");
  const db = openHubDb(join(root, "tender.db"));
  const gone = propose(db, T0, 1, { repo: "acme/gone", title: "guardrail", body: JSON.stringify({ ask: "guardrail" }), kind: "intake", dedupeKey: "intake:guardrail:acme/gone#1@x" }).task.id;
  db.close();
  await intake({ ...s.cfg, intake: { ...s.cfg.intake!, enabled: [] } }, s.io, { now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(asks().map((a) => a.state)).toEqual(["canceled", "canceled"]);
  expect(s.logs).toContain(`intake: T-${first!.id} canceled: its rule is not enabled in tender.json`);
  expect(s.logs).toContain(`intake: T-${gone} canceled: its repo is not in tender.json`);
  await intake(s.cfg, s.io, { now: T0 + 30 * 60_000, tracker: () => s.tr });
  const [, , next] = asks();
  expect(next!.state).toBe("open");
  repoFiles["config.yaml"] = "intake: []\n";
  setBaseSha("c".repeat(40));
  const ev = recorder(join(root, "tender.db"), "box", () => {});
  ev("feedback-round", "acme/web", "gh-7", { round: 1 });
  ev("merged", "acme/web", "gh-7", { pr: "https://github.com/acme/web/pull/7", auto: false }, "https://github.com/acme/web/pull/7");
  await intake(s.cfg, s.io, { now: T0 + 45 * 60_000, tracker: () => s.tr });
  expect(asks()[2]!.state).toBe("canceled");
  expect(s.logs.some((l) => l.endsWith(`judge ask T-${next!.id} canceled`))).toBe(true);
  // Guardrails asked longer ago than the rule, so they ran before it was found gone: the budget its ask held is theirs a pass later.
  await intake(s.cfg, s.io, { now: T0 + 60 * 60_000, tracker: () => s.tr });
  expect(s.logs.filter((l) => l.startsWith("guardrail: maxPerRun"))).toHaveLength(1);
});

test("recheck: a Done ticket deleted before recheckAfter is closed, never rechecked or reopened", async () => {
  const deleted: string[] = [];
  const s = setup(STILL, { done: ["gh-101"], deleted });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  expect(seen()[0]!.state).toBe("done");
  deleted.push("gh-101");
  await s.go(T0 + 27 * HOUR);
  expect(seen()[0]!.state).toBe("canceled");
  expect(s.runs.some((r) => r.argv.includes("--recheck"))).toBe(false);
  expect(sideCalls(s)).toEqual([]);
});

const dropDb = () => {
  for (const f of ["tender.db", "tender.db-wal", "tender.db-shm"]) rmSync(join(root, f), { force: true });
};

test("recheck: a failed comment or reopen is retried next run, never doubled; no reopen before the marked comment lands", async () => {
  for (const what of ["comment", "reopen"]) {
    const s = setup(STILL, { done: ["gh-101"] });
    await s.go();
    await s.go(T0 + 2 * HOUR);
    s.fail.add(what);
    await s.go(T0 + 27 * HOUR);
    expect(s.logs.some((l) => l.includes(`${what} failed`))).toBe(true);
    expect(s.calls.some((c) => c.startsWith("reopen "))).toBe(false);
    expect(seen()[0]!.state).toBe("rechecking");
    expect(s.events.some((e) => e[0] === "recheck")).toBe(false);
    await s.go(T0 + 29 * HOUR);
    await s.go(T0 + 31 * HOUR);
    expect(sideCalls(s).map((c) => (c.startsWith("comment ") ? c.endsWith("\n\ntender-intake-recheck: acme/web:errs:a") : c)).sort()).toEqual(["reopen gh-101", true]);
    expect(seen()[0]!.state).toBe("reopened");
    expect(s.events.filter((e) => e[0] === "recheck").map((e) => (e[3] as any).state)).toEqual(["still"]);
    dropDb();
  }
});

test("recheck: a reopen that lands but reports failure is verified at once and counted once", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.fail.add("reopen-landed");
  await s.go(T0 + 27 * HOUR);
  expect(seen()[0]!.state).toBe("reopened");
  expect(s.events.filter((e) => e[0] === "recheck").map((e) => (e[3] as any).state)).toEqual(["still"]);
  await s.go(T0 + 29 * HOUR);
  await s.go(T0 + 31 * HOUR);
  expect(seen()[0]!.state).toBe("reopened");
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(s.events.filter((e) => e[0] === "recheck").map((e) => (e[3] as any).state)).toEqual(["still"]);
});

test("recheck: a verified reopen that reported failure is not repeated after a human closes the ticket", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.fail.add("reopen-landed");
  await s.go(T0 + 27 * HOUR);
  s.done.push("gh-101");
  await s.go(T0 + 29 * HOUR);
  expect(s.calls.filter((c) => c.startsWith("reopen "))).toEqual(["reopen gh-101"]);
  expect(seen()[0]!.state).toBe("closed");
});

test("recheck: a failed reopen whose verify read fails stays rechecking for the next run", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  const { closed, reopen } = s.tr;
  let verify = false;
  s.tr.reopen = async (t) => reopen(t).catch((e) => ((verify = true), Promise.reject(e)));
  s.tr.closed = async (id, repo) => (verify ? ((verify = false), Promise.reject(new Error("read failed"))) : closed(id, repo));
  s.fail.add("reopen-landed");
  await s.go(T0 + 27 * HOUR);
  expect(seen()[0]!.state).toBe("rechecking");
  expect(s.events.some((e) => e[0] === "recheck")).toBe(false);
});

test("recheck: a reopen that keeps failing does not stop the rule's other findings", async () => {
  let found = line("a");
  const s = setup((a) => (a.includes("--recheck") ? STILL(a) : { out: found }), { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.tr.reopen = async () => Promise.reject(new Error("no transition from Done"));
  await s.go(T0 + 27 * HOUR);
  expect(seen()[0]!.state).toBe("rechecking");
  found = [line("a"), line("b")].join("\n");
  await s.go(T0 + 29 * HOUR);
  expect(seen()).toMatchObject([{ key: "a", state: "rechecking" }, { key: "b", state: "open" }]);
  expect(s.logs).toContain("intake acme/web:errs: recheck a failed: no transition from Done");
  expect(sideCalls(s)).toEqual([RECHECKED]);
});

test("recheck: a human reopen after a failed comment is not counted as tender's", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.fail.add("comment");
  await s.go(T0 + 27 * HOUR);
  expect(seen()[0]!.state).toBe("rechecking");
  s.done.length = 0;
  await s.go(T0 + 29 * HOUR);
  expect(seen()[0]!.state).toBe("reopened");
  expect(s.calls.some((c) => c.startsWith("reopen "))).toBe(false);
  expect(s.events.some((e) => e[0] === "recheck")).toBe(false);
});

test("recheck: with the db lost after the marked comment but before the reopen, the ticket is never reopened twice", async () => {
  const s = setup(STILL, { done: ["gh-101"], markers: { [marker("acme/web:errs", "a")]: "https://github.com/acme/web/issues/101" } });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.fail.add("reopen");
  await s.go(T0 + 27 * HOUR);
  dropDb();
  for (let h = 30; h <= 90; h += 10) await s.go(T0 + h * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED]);
  expect(seen()[0]!.state).toBe("closed");
});

test("recheck: a pending reopen is dropped once recheck is turned off or the ticket is canceled", async () => {
  for (const how of ["cancel", "policy"]) {
    const canceled: string[] = [];
    const s = setup(STILL, { done: ["gh-101"], canceled });
    await s.go();
    await s.go(T0 + 2 * HOUR);
    s.fail.add("reopen");
    await s.go(T0 + 27 * HOUR);
    if (how === "cancel") canceled.push("gh-101");
    else (repoFiles["config.yaml"] = RULE + "    recheck: false\n"), setBaseSha("c".repeat(40));
    await s.go(T0 + 29 * HOUR);
    expect(sideCalls(s)).toEqual([RECHECKED]);
    expect(seen()[0]!.state).toBe(how === "cancel" ? "canceled" : "closed");
    expect(s.events.some((e) => e[0] === "recheck")).toBe(false);
    dropDb();
  }
});

test("recheck: after the db is lost, the tracker's recheck comment stops a second reopen of an adopted ticket", async () => {
  const s = setup(STILL, { done: ["gh-101"], markers: { [marker("acme/web:errs", "a")]: "https://github.com/acme/web/issues/101" } });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  await s.go(T0 + 27 * HOUR);
  s.done.push("gh-101");
  dropDb();
  for (let h = 30; h <= 90; h += 10) await s.go(T0 + h * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(s.runs.filter((r) => r.argv.includes("--recheck"))).toHaveLength(1);
  expect(seen()[0]!.state).toBe("closed");
});

test("recheck: turning recheck off or a human reopening cancels a queued recheck", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.done.length = 0;
  await s.go(T0 + 3 * HOUR);
  expect(seen()[0]!.state).toBe("open");
  s.done.push("gh-101");
  await s.go(T0 + 4 * HOUR);
  repoFiles["config.yaml"] = RULE + "    recheck: false\n";
  setBaseSha("e".repeat(40));
  setBaseSha("b".repeat(40));
  await s.go(T0 + 40 * HOUR);
  expect(seen()[0]!.state).toBe("closed");
  expect(s.runs.some((r) => r.argv.includes("--recheck"))).toBe(false);
  expect(sideCalls(s)).toEqual([]);
});

test("recheck: the clock starts at the agent branch's merge, so an old merge first seen Done is rechecked on that run, with TENDER_DONE_AT set to it", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.join(" ").startsWith("gh pr list --repo acme/web --head agent/gh-101") ? Promise.resolve({ code: 0, out: JSON.stringify([{ mergedAt: new Date(T0 - 48 * HOUR).toISOString() }]), err: "" }) : run(argv, ...rest));
  await s.go();
  await s.go(T0 + 2 * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
  expect(s.runs.map((r) => r.env?.TENDER_DONE_AT)).toEqual([undefined, new Date(T0 - 48 * HOUR).toISOString(), undefined]);
  expect(s.runs[1]!.profile.environment.allow_vars).toContain("TENDER_DONE_AT");
});

test("recheck: gone closes the row without touching the ticket", async () => {
  const s = setup((a) => (a.includes("--recheck") ? { out: '{"state":"gone"}' } : { out: line("a") }), { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  await s.go(T0 + 30 * HOUR);
  expect(seen()[0]!.state).toBe("closed");
  expect(s.calls.filter((c) => !c.startsWith("intake "))).toEqual([]);
});

test("recheck: a failing or malformed --recheck changes nothing, is retried next run, and blocks neither collect nor other rows", async () => {
  let undecided = true;
  let keys = ["a", "b", "m"];
  const recheck = (key: string) => (key === "b" ? { out: '{"state":"gone"}' } : !undecided ? { out: '{"state":"gone"}' } : key === "a" ? { code: 1, err: "cannot decide" } : { out: "not json" });
  const s = setup((a) => (a.includes("--recheck") ? recheck(a.at(-1)!) : { out: keys.map((k) => line(k)).join("\n") }), {}, {}, RULE.replace("maxPerRun: 2", "maxPerRun: 3"));
  await s.go();
  s.done.push(...seen().map((r) => ticketAt(r.ticket_url!, "acme/web")!.id));
  await s.go(T0 + 2 * HOUR);
  keys = ["a", "b", "m", "c"];
  await s.go(T0 + 30 * HOUR);
  await s.go(T0 + 32 * HOUR);
  expect(s.logs.filter((l) => l.includes("recheck a failed") && l.includes("cannot decide"))).toHaveLength(2);
  expect(s.logs.filter((l) => l.includes("recheck m failed") && l.includes("not one JSON line"))).toHaveLength(2);
  expect(seen().map((r) => [r.key, r.state])).toEqual([["a", "done"], ["b", "closed"], ["c", "open"], ["m", "done"]]);
  expect(ruleError()).toBe("recheck of a failed; recheck of m failed");
  expect(s.calls.filter((c) => c.startsWith("intake ")).map((c) => c.split(" | ")[0]!.split(" ").slice(2, 4).join(" "))).toEqual(["Err a", "Err b", "Err m", "Err c"]);
  expect(s.calls.filter((c) => /^(comment|reopen) /.test(c))).toEqual([]);
  undecided = false;
  await s.go(T0 + 34 * HOUR);
  expect(seen().map((r) => r.state)).toEqual(["closed", "closed", "open", "closed"]);
  expect(ruleError()).toBeNull();
});

test("a disabled rule does not run", async () => {
  const off = setup(() => ({ out: line("a") }), {}, { hub: { intake: { enabled: [] } } });
  await off.go();
  expect(off.runs).toEqual([]);
  expect(await intake(off.cfg, off.io, { now: T0, only: "errs", tracker: () => off.tr })).toBe(false);
  expect(off.logs.at(-1)).toBe("intake: errs is not enabled in tender.json");
});

test("a named rule answers false when it fails or its last run did, true once scheduled; a full pass only logs", async () => {
  const s = setup(() => ({ code: 1, err: "boom" }));
  const pass = (now: number, only?: string) => intake(s.cfg, s.io, { now, only, tracker: () => s.tr });
  expect(await pass(T0, "errs")).toBe(true);
  await runIntakeTasks(s.cfg, s.io, T0);
  expect(await pass(T0 + HOUR, "errs")).toBe(false);
  expect(s.logs.at(-2)).toContain("failed: .tender/intake/errs.sh exited 1: boom");
  await runIntakeTasks(s.cfg, s.io, T0 + HOUR);
  expect(await pass(T0 + 3 * HOUR)).toBe(true);
  repoFiles["config.yaml"] = "verify: x\n";
  setBaseSha("b".repeat(40));
  expect(await pass(T0 + 4 * HOUR, "errs")).toBe(false);
  expect(await pass(T0 + 5 * HOUR)).toBe(true);
});

test("a named rule whose script succeeds answers false when a finding of it could not be filed", async () => {
  const s = setup(() => ({ out: `${line("a")}\n${line("b")}\n` }));
  const file = s.tr.fileTicket;
  s.tr.fileTicket = (...a) => (a[1].includes("b") ? file(...a).then(() => "https://github.com/other/x/pull/1") : file(...a));
  const pass = (now: number) => intake(s.cfg, s.io, { now, only: "errs", tracker: () => s.tr });
  await pass(T0);
  await runIntakeTasks(s.cfg, s.io, T0);
  expect(await pass(T0 + HOUR)).toBe(false);
  expect(filings().map((f) => [f.key, f.state])).toEqual([["a", "open"], ["b", "filing"]]);
});

test("sandbox: nono with the rule's network allowlist, only declared secrets, no tracker key, a scratch state file", async () => {
  const yaml = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    secrets: [SENTRY_TOKEN]\n    network: [sentry.io]\n";
  const listed = { runner: { intakeSecrets: { "acme/web:errs": ["SENTRY_TOKEN"] } } };
  const prev = { s: process.env.SENTRY_TOKEN, l: process.env.LINEAR_API_KEY };
  const missing = setup(() => ({ out: "" }), {}, listed, yaml);
  delete process.env.SENTRY_TOKEN;
  await missing.go();
  expect(missing.logs.some((l) => l.includes("secrets not set in the runner's environment (.env): SENTRY_TOKEN"))).toBe(true);
  expect(missing.runs).toEqual([]);
  process.env.SENTRY_TOKEN = "s3cret";
  process.env.LINEAR_API_KEY = "lin";
  try {
    const s = setup(() => ({ out: "" }), {}, listed, yaml);
    await s.go(T0, "errs");
    const [r] = s.runs;
    expect(r!.argv.slice(0, 2)).toEqual(["nono", "run"]);
    const state = r!.argv[r!.argv.indexOf("--allow-file") + 1]!;
    expect(state).toMatch(new RegExp(`^${join(root, ".intake/errs-")}[^/]+/state$`));
    expect(r!.profile.network).toEqual({ allow_domain: ["sentry.io"] });
    expect(r!.profile.environment.allow_vars).toContain("SENTRY_TOKEN");
    expect(r!.env).toMatchObject({ SENTRY_TOKEN: "s3cret", TENDER_STATE: state, TENDER_RULE: "acme/web:errs" });
    expect(Object.keys(r!.env!).filter((k) => /LINEAR|GH_|GITHUB/.test(k))).toEqual([]);
  } finally {
    for (const [k, v] of [["SENTRY_TOKEN", prev.s], ["LINEAR_API_KEY", prev.l]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("sandbox: loopback gives the script its own network namespace, egress still only through the proxy", async () => {
  const s = setup(() => ({ out: "" }), {}, {}, RULE + "    network: [db.example.com]\n    loopback: true\n");
  await s.go();
  expect(s.runs[0]!.profile.linux).toEqual({ af_unix_mediation: "pathname", isolate: { network: true, loopback: true } });
  expect(s.runs[0]!.profile.network).toEqual({ allow_domain: ["db.example.com"] });
  setBaseSha("d".repeat(40));
  const plain = setup(() => ({ out: "" }));
  await plain.go(T0, "errs");
  expect(plain.runs[0]!.profile.linux.isolate).toBeUndefined();
});

test("sandbox: none for a repo whose sessions run without it, on the same scratch clone, state file and env", async () => {
  const s = setup(() => ({ out: "" }));
  s.cfg.repos["acme/web"]!.sandbox = "none";
  await s.go();
  const [r] = s.runs;
  const dir = dirname(r!.env!.TENDER_STATE!);
  expect(dir).toMatch(new RegExp(`^${join(root, ".intake/errs-")}[^/]+$`));
  expect([r!.argv, r!.profile]).toEqual([[join(dir, "clone", ".tender/intake/errs.sh")], undefined]);
  expect(Object.keys(r!.env!).sort()).toEqual(["HOME", "LANG", "PATH", "TENDER_RULE", "TENDER_STATE", "TMPDIR"]);
});

test("filing: the whole body stays within 4000 characters, and a marker in script text cannot pose as another key's", async () => {
  const body = `tender-intake: acme/web:errs:b\n${"x".repeat(5000)}`;
  const s = setup(() => ({ out: JSON.stringify({ key: "a", title: "t", body }) }));
  await s.go();
  const filed = s.calls.find((c) => c.startsWith("intake "))!.split(" | ").slice(1).join(" | ");
  expect(filed.length).toBeLessThanOrEqual(4000);
  expect(filed).toEndWith(`\n\n${marker("acme/web:errs", "a")}`);
  expect(filed).toContain("tender_intake: acme/web:errs:b");
});

const dryDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("tender-intake-dry-"));

test("dry run: the hub creates no db and schedules nothing; a runner's dry run clones outside the live intake dir", async () => {
  const before = dryDirs();
  const s = setup(() => ({ out: line("a") }));
  s.io.dry = true;
  await s.go();
  expect(existsSync(join(root, "tender.db"))).toBe(false);
  expect(s.logs).toContain("dry: intake acme/web:errs: would schedule a run");
  expect(s.runs).toEqual([]);
  expect(await runIntake(s.cfg, s.io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] })).toMatchObject({ findings: [{ key: "a" }], rechecks: [] });
  expect(dryDirs()).toEqual(before);
  const { argv } = s.runs[0]!;
  expect(argv.filter((x) => x.startsWith(join(root, ".intake")))).toEqual([]);
  expect(argv.some((x) => x.endsWith("/clone/.tender/intake/errs.sh"))).toBe(true);
});

test("dry run: a current WAL db whose writer has closed is left byte for byte, with no -wal or -shm created", async () => {
  dropDb();
  const live = openDb(join(root, "tender.db"));
  live.run("INSERT INTO intake_seen (rule, key, state, ticket_url, filed_at, last_seen_at) VALUES ('acme/web:errs', 'a', 'open', 'https://github.com/acme/web/issues/7', '2026-01-01', '2026-01-01')");
  live.close();
  const listing = () => readdirSync(root).filter((n) => n.startsWith("tender.db")).map((n) => [n, readFileSync(join(root, n)).toString("base64")]);
  const before = listing();
  // macOS's SQLite keeps both after the last close.
  if (process.platform !== "darwin") expect(before.map(([n]) => n)).toEqual(["tender.db"]);
  const s = setup(() => ({ out: line("a") }));
  s.io.dry = true;
  await s.go();
  expect(s.logs).toContain("dry: intake acme/web:errs: would schedule a run");
  expect(listing()).toEqual(before);
});

test("autoLabel: min<Fact> is a floor, other keys equality, any rule matching labels", () => {
  expect(autoLabels([], { events: 1000 })).toBe(false);
  expect(autoLabels([{ minEvents: 100, level: "error" }], { events: 100, level: "error" })).toBe(true);
  expect(autoLabels([{ minEvents: 100, level: "error" }], { events: 99, level: "error" })).toBe(false);
  expect(autoLabels([{ level: "fatal" }, { minUsers: 3 }], { users: 4 })).toBe(true);
});

test("repo config: intake rules get defaults and every problem is listed", () => {
  const file = (text: string) => [{ name: "config.yaml", regular: true, size: text.length, text }];
  expect(parseRepoConfig(file(RULE)).intake).toEqual([{ name: "errs", run: ".tender/intake/errs.sh", args: [], every: "1h", maxPerRun: 2, secrets: [], network: [], autoLabel: [{ minEvents: 100, level: "error" }], labels: [], recheck: true, recheckAfter: "24h", private: false, loopback: false }]);
  expect(parseRepoConfig(file(RULE + "    labels: [sentry, needs triage, host:gpu]\n")).intake[0]!.labels).toEqual(["sentry", "needs triage", "host:gpu"]);
  expect(parseRepoConfig(file(RULE + '    args: [--org, acme, "a b; $(x)"]\n')).intake[0]!.args).toEqual(["--org", "acme", "a b; $(x)"]);
  for (const a of ["--org", "[1]", `[${"x".repeat(201)}]`, '["a\\nb"]', `[${Array(21).fill("a").join(", ")}]`, '["a\\x85b"]']) expect(() => parseRepoConfig(file(RULE + `    args: ${a}\n`))).toThrow("intake[0] (errs).args: at most 20 strings");
  for (const l of ["[a;b]", "[a, b, c, d, e, f]", '["a,b"]', '[""]', "sentry"]) expect(() => parseRepoConfig(file(RULE + `    labels: ${l}\n`))).toThrow("intake[0] (errs).labels: at most 5 label names");
  const bad = "intake:\n  - name: Errs\n    run: ../x.sh\n    every: 1w\n    secrets: [GH_TOKEN, LINEAR_API_KEY]\n    network: [https://x.io]\n    maxPerRun: 0\n    nope: 1\n";
  expect(() => parseRepoConfig(file(bad))).toThrow(/name[\s\S]*run[\s\S]*every[\s\S]*maxPerRun[\s\S]*secrets[\s\S]*network/);
  expect(() => parseRepoConfig(file(bad))).toThrow("intake[0] (Errs).nope: unknown key");
  expect(parseRepoConfig(file(RULE + "    private: true\n    loopback: true\n")).intake[0]).toMatchObject({ private: true, loopback: true });
  expect(() => parseRepoConfig(file(RULE + "    private: yes please\n"))).toThrow("intake[0] (errs).private: boolean");
  for (const c of ["SECURITY", "PERFORMANCE,security"]) expect(() => parseRepoConfig(file(RULE.replace("level: error }", `categories: "${c}" }`)))).toThrow("intake[0] (errs).autoLabel: a SECURITY finding never gets the ready label");
  expect(parseRepoConfig(file(RULE.replace("{ minEvents: 100, level: error }", "{ categories: PERFORMANCE }"))).intake[0]!.autoLabel).toEqual([{ categories: "PERFORMANCE" }]);
});

test("autoLabel: a finding whose categories list SECURITY never gets the ready label, whatever the rules", () => {
  expect(autoLabels([{ level: "WARN" }], { level: "WARN", categories: "SECURITY" })).toBe(false);
  expect(autoLabels([{ name: "rls_disabled_in_public" }], { name: "rls_disabled_in_public", categories: "PERFORMANCE, security" })).toBe(false);
  expect(autoLabels([{ level: "WARN" }], { level: "WARN", categories: "PERFORMANCE" })).toBe(true);
});

test("private: a rule refuses a public or unknown GitHub repo before running its script, asking gh once per pass for both rules", async () => {
  const yaml = RULE.replace("  - name: errs", "  - name: errs\n    private: true") + "  - name: more\n    run: .tender/intake/errs.sh\n    private: true\n";
  for (const [i, [vis, files]] of ([["PUBLIC", false], ["", false], ["PRIVATE", true], ["INTERNAL", true]] as const).entries()) {
    const s = setup(() => ({ out: line(`k${vis}`) }), {}, { hub: { intake: { enabled: ["acme/web:errs", "acme/web:more"] } } }, yaml);
    const run = s.io.run;
    const asked: string[][] = [];
    s.io.run = (argv, ...rest) => (argv.includes("visibility") ? (asked.push(argv), Promise.resolve({ code: 0, out: `${vis}\n`, err: "" })) : run(argv, ...rest));
    await s.go(T0 + i * 2 * HOUR);
    // A run that files is checked again before its result is filed.
    expect(asked).toEqual(Array(files ? 2 : 1).fill(["gh", "repo", "view", "acme/web", "--json", "visibility", "--jq", ".visibility"]));
    expect(s.runs.length > 0).toBe(files);
    if (!files) expect(s.logs).toContain(`intake acme/web:errs: failed: private: acme/web is ${vis || "of unknown visibility"}, so this rule files nothing there`);
  }
});

test("private: with a Linear tracker the GitHub repo is still checked, since the fix PR lands there", async () => {
  await withLinearKey(async () => {
    for (const [i, [vis, runs]] of ([["PUBLIC", 0], ["PRIVATE", 1]] as const).entries()) {
      const s = setup(() => ({ out: "" }), {}, { hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }, RULE + "    private: true\ntracker:\n  linear:\n    project: Web\n");
      const run = s.io.run;
      s.io.run = (argv, ...rest) => (argv.includes("visibility") ? Promise.resolve({ code: 0, out: `${vis}\n`, err: "" }) : run(argv, ...rest));
      await s.go(T0 + i * 2 * HOUR);
      expect(s.runs).toHaveLength(runs);
    }
  });
});

test("config: intake names repos in repos; the hub runs it, so it names no host", () => {
  expect(config({ hub: { intake: { enabled: ["acme/web:errs"] } } }).intake).toEqual({ enabled: ["acme/web:errs"] });
  expect(() => config({ hub: { intake: { enabled: ["acme/api:errs"] } } })).toThrow("intake.enabled");
  expect(() => config({ hub: { intake: { enabled: [], host: "box" } } })).toThrow("hub.intake.host");
  expect(config().intake).toBeUndefined();
});

test("a registered tracker named by the repo's tracker block gets the intake ticket, and its URL is read back through its adapter", async () => {
  await withOdd(async () => {
    const s = setup(() => ({ out: [line("a"), line("b")].join("\n") }), { markers: {} }, { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } }, RULE + "tracker:\n  odd:\n    space: web\n");
    const targets: unknown[] = [];
    const { tr } = fakeTracker({});
    const filed = ["https://odd.example/t?key=ODD-7", "https://github.com/acme/web/issues/8"];
    await cycle(s.cfg, s.io, { now: T0, tracker: (x) => ({ ...tr, fileTicket: async (target) => (targets.push([x.name, target]), filed.shift()!), findMarker: async () => undefined }) });
    expect(targets).toEqual([["odd", { repo: "acme/web", config: { spaceKey: "WEB" } }], ["odd", { repo: "acme/web", config: { spaceKey: "WEB" } }]]);
    expect(s.events.map((e) => [e[0], e[2]])).toEqual([["intake-filed", "odd-7"]]);
    expect(seen()).toEqual([{ key: "a", state: "open", ticket_url: "https://odd.example/t?key=ODD-7" }, { key: "b", state: "filing", ticket_url: null }]);
    expect(s.logs).toContain("intake acme/web:errs: unexpected ticket URL https://github.com/acme/web/issues/8 for b; the marker search finds it next run");
  });
});

test("ticketAt with no sources: only an issue URL a built-in tracker takes yields a ticket, never one with an empty id", () => {
  for (const url of ["x", "", "https://github.com/acme/web/pull/3", "https://github.com/acme/api/issues/3", "https://acme.atlassian.net/browse/ENG-7"]) expect(ticketAt(url, "acme/web")).toBeUndefined();
  expect(ticketAt("https://github.com/acme/web/issues/3", "acme/web")?.id).toBe("gh-3");
  expect(ticketAt("https://linear.app/acme/issue/ENG-7/x", "acme/web")?.id).toBe("ENG-7");
  for (const system of ["jira", "linear"]) expect(adapter(system)!.ticket({ name: system, tracker: system, readyLabel: "", needsHumanLabel: "" }, "")).toBeUndefined();
});

for (const [to, yaml, want] of [["odd", RULE + "tracker:\n  odd:\n    space: web\n", "[odd escaped]"], ["github", RULE, "NEEDLE"]] as const)
  test(`filing: script text is escaped by the tracker the ticket is filed to, and only by that one (${to})`, async () => {
    await withOdd(async () => {
      const out = JSON.stringify({ key: "a", title: "Err NEEDLE", body: "boom NEEDLE", facts: {} });
      const s = setup(() => ({ out }), { markers: {} }, { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } }, yaml);
      const filed: string[] = [];
      const { tr } = fakeTracker({});
      await cycle(s.cfg, s.io, { now: T0, tracker: (x) => ({ ...tr, fileTicket: async (_t, title, body) => (filed.push(x.tracker, title, body), "https://odd.example/t?key=ODD-7"), findMarker: async () => undefined }) });
      expect(filed.slice(0, 2)).toEqual([to, `Err ${want}`]);
      expect(filed[2]).toContain(`boom ${want}`);
    });
  });

test("open tickets: the facts comment on a registered tracker's ticket is escaped by that tracker", async () => {
  await withOdd(async () => {
    let events = "10";
    const s = setup(() => ({ out: line("a", { events }) }), {}, { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } }, RULE + "tracker:\n  odd:\n    space: web\n");
    const { tr, calls } = fakeTracker({});
    const go = (now: number, only?: string) => cycle(s.cfg, s.io, { now, only, tracker: () => ({ ...tr, fileTicket: async () => "https://odd.example/t?key=ODD-7", findMarker: async () => undefined }) });
    await go(T0);
    events = "NEEDLE";
    await go(T0 + 25 * HOUR, "errs");
    expect(calls.filter((c) => c.startsWith("comment "))).toEqual(["comment odd-7 intake acme/web:errs still sees this: events=[odd escaped]"]);
  });
});

test("recheck: the reopen comment on a registered tracker's ticket is escaped by that tracker", async () => {
  await withOdd(async () => {
    const script = (a: string[]) => (a.includes("--recheck") ? { out: '{"state":"still","detail":"NEEDLE"}' } : { out: line("a") });
    const s = setup(script, {}, { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } }, RULE + "tracker:\n  odd:\n    space: web\n");
    const { tr, calls } = fakeTracker({ done: ["odd-7"] });
    const go = (now: number) => cycle(s.cfg, s.io, { now, tracker: () => ({ ...tr, fileTicket: async () => "https://odd.example/t?key=ODD-7", findMarker: async () => undefined }) });
    await go(T0);
    await go(T0 + 2 * HOUR);
    await go(T0 + 27 * HOUR);
    expect(calls.filter((c) => c.startsWith("comment "))[0]).toStartWith("comment odd-7 intake acme/web:errs still sees this after it was done, so it is reopened without the ready label. [odd escaped]");
  });
});

test("intakeSource: a repo with no tracker block and no repo-native source names the trackers it needs", () => {
  expect(() => intakeSource(config({ hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } }), {} as Session)).toThrow("0 github sources to file into, need exactly one");
});

test("filing: a source whose tracker has no intake group is no filing target: no script run, nothing filed, one log line", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { sources: [src({ name: "no-intake" })] } });
  const tr = requiredOnly(fakeTracker({}).tr);
  await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
  await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
  expect(s.runs).toEqual([]);
  expect(seen()).toEqual([]);
  expect(s.logs.filter((l) => l.includes("no-intake"))).toEqual(["source no-intake: no intake, its tracker has no fileTicket, findMarker, reopen, addLabels"]);
});

test("an adapter without fromUrl gets no intake even with the tracker group: nothing filed it could not recover", async () => {
  const tr = fakeTracker({}).tr;
  const off = register({ ...oddAdapter(tr), fromUrl: undefined });
  try {
    const s = setup(() => ({ out: line("a") }), {}, { hub: { sources: [src({ name: "odd", tracker: "odd", space: "S" })] } }, RULE + "tracker:\n  odd:\n    space: web\n");
    await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
    await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
    expect(s.runs).toEqual([]);
    expect(seen()).toEqual([]);
    expect(s.logs.filter((l) => l.includes("source odd"))).toEqual(["source odd: no intake, its adapter has no fromUrl"]);
  } finally {
    off();
  }
});

test("private: a source that cannot file skips before the visibility lookup, logging the skip instead of a failure", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { sources: [src({ name: "no-intake-private" })] } }, RULE + "    private: true\n");
  const tr = requiredOnly(fakeTracker({}).tr);
  const run = s.io.run;
  const asked: string[][] = [];
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? (asked.push(argv), Promise.resolve({ code: 1, out: "", err: "boom" })) : run(argv, ...rest));
  await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
  await cycle(s.cfg, s.io, { now: T0, only: "errs", tracker: () => tr });
  expect(asked).toEqual([]);
  expect(s.logs.filter((l) => l.includes("failed"))).toEqual([]);
  expect(s.logs.filter((l) => l.includes("no-intake-private"))).toEqual(["source no-intake-private: no intake, its tracker has no fileTicket, findMarker, reopen, addLabels"]);
});

const runRow = () => {
  const db = new Database(join(root, "tender.db"));
  try {
    return db.query<{ task_id: number | null; error: string | null; filed: number }, []>("SELECT task_id, error, filed FROM intake_runs").get();
  } finally {
    db.close();
  }
};

test("filing: a result that fails to file stays pending, files on the next pass and keeps maxPerRun across the retry", async () => {
  const s = setup(() => ({ out: [line("a"), line("b"), line("c")].join("\n") }));
  const file = s.tr.fileTicket;
  let n = 0;
  // a files (counted 1), b fails before go (not counted): the retry files b (counted 2), so c still waits.
  s.tr.fileTicket = async (...a) => (++n === 2 ? Promise.reject(new Error("file failed")) : file(...a));
  await s.go();
  expect(s.logs).toContain("intake acme/web:errs: failed: file failed");
  expect(runRow()).toMatchObject({ task_id: 1, error: "file failed", filed: 1 });
  await intake(s.cfg, s.io, { now: T0 + 1000, tracker: () => s.tr });
  expect(s.calls.filter((c) => c.startsWith("intake ")).map((c) => c.split(" ")[3])).toEqual(["a", "b"]);
  expect(runRow()).toEqual({ task_id: null, error: null, filed: 0 });
  expect(s.runs).toHaveLength(1);
});

const script = (...keys: string[]) => () => ({ out: keys.map((k) => line(k)).join("\n") });

test("a finding whose lookup fails keeps its place in maxPerRun", async () => {
  const one = setup(script("d", "e"), {}, {}, RULE.replace("maxPerRun: 2", "maxPerRun: 1"));
  const find = one.tr.markerTickets!;
  one.tr.markerTickets = async (t, m) => (m.endsWith(":d") ? Promise.reject(new Error("boom")) : find(t, m));
  await one.go(T0);
  expect(runRow()).toMatchObject({ error: "marker lookup failed for d", filed: 0 });
  one.tr.markerTickets = find;
  await one.go(T0 + 60_000);
  expect(seen().map((x) => x.key)).toEqual(["d"]);
});

test("a finding whose lookup or comment fails costs only itself: the rest file, and the failed lookup is tried again", async () => {
  const s = setup(script("a", "b"));
  const lookup = s.tr.markerTickets!;
  s.tr.markerTickets = async (t, m) => (m.endsWith(":a") ? Promise.reject(new Error("boom")) : lookup(t, m));
  await s.go();
  expect(seen()).toEqual([{ key: "b", state: "open", ticket_url: "https://github.com/acme/web/issues/101" }]);
  expect(runRow()).toMatchObject({ task_id: 1, error: "marker lookup failed for a", filed: 1 });
  s.tr.markerTickets = lookup;
  await s.go(T0 + 60_000);
  expect(seen().map((x) => [x.key, x.state])).toEqual([["a", "open"], ["b", "open"]]);
  expect(runRow()).toMatchObject({ task_id: null, error: null });

  const box = { out: [line("a", { events: 1 }), line("b")].join("\n") };
  const c = setup(() => box, {}, {}, RULE.replace("errs\n", "errs\n    every: 24h\n"));
  const db = new Database(join(root, "tender.db"));
  db.run("DELETE FROM intake_seen");
  db.run("DELETE FROM intake_runs");
  db.close();
  await c.go(T0 + 48 * HOUR);
  box.out = [line("a", { events: 5000 }), line("b"), line("c")].join("\n");
  c.fail.add("comment");
  await c.go(T0 + 96 * HOUR);
  expect(c.logs).toContain("intake acme/web:errs: comment on a (gh-101) failed: comment failed");
  expect(seen().map((x) => [x.key, x.state])).toEqual([["a", "open"], ["b", "open"], ["c", "open"]]);
  expect(runRow()).toMatchObject({ task_id: null, error: "comment on a failed" });
});

test("a create refused for good keeps no key: 422 skips the finding until a later run, 401 and 403 keep the result pending", async () => {
  for (const [err, pending] of [
    [new Error("gh issue create: HTTP 422: Validation Failed"), false],
    [Object.assign(new Error("jira: refused"), { response: { status: 422 } }), false],
    [new Error("linear 401: denied"), true],
    [new Error("gh issue create: HTTP 403: Resource not accessible"), true],
  ] as const) {
    const s = setup(script("a", "b"));
    const db = new Database(join(root, "tender.db"));
    for (const t of ["intake_seen", "intake_runs", "tasks"]) if (db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(t)) db.run(`DELETE FROM ${t}`);
    db.close();
    const file = s.tr.fileTicket;
    let refuse = true;
    s.tr.fileTicket = async (t, ti, b, l, go) => (refuse && ti.startsWith("Err a ") ? (go?.(), Promise.reject(err)) : file(t, ti, b, l, go));
    await s.go();
    expect([err.message, seen().map((x) => x.key)]).toEqual([err.message, pending ? [] : ["b"]]);
    expect(runRow()).toMatchObject({ error: pending ? err.message : `a refused: ${err.message}`, filed: 0 });
    expect(runRow()!.task_id === null).toBe(!pending);
    refuse = false;
    await s.go(T0 + (pending ? 60_000 : 2 * HOUR));
    expect([err.message, seen().map((x) => [x.key, x.state])]).toEqual([err.message, [["a", "open"], ["b", "open"]]]);
  }
});

test("a create that failed with a server error may have landed, so its row stays filing and nothing sends it again", async () => {
  for (const err of ["gh issue create: HTTP 500: oops", "linear 500: oops", "gh issue create: HTTP 502: see HTTP 422 below", "gh issue create: failed: see HTTP 422 below"]) {
    const s = setup(script("a"));
    const db = new Database(join(root, "tender.db"));
    for (const t of ["intake_seen", "intake_runs", "tasks"]) if (db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(t)) db.run(`DELETE FROM ${t}`);
    db.close();
    let sent = 0;
    s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), sent++, Promise.reject(new Error(err)));
    await s.go();
    await s.go(T0 + 2 * HOUR);
    expect([err, sent, seen()]).toEqual([err, 1, [{ key: "a", state: "filing", ticket_url: null }]]);
  }
});

test("a run recorded in the future does not stop a repo rule until that time", async () => {
  const s = setup(script());
  await s.go(T0 + 48 * HOUR);
  await s.go(T0);
  expect(s.runs).toHaveLength(2);
});

test("a found ticket out of the tracker's reach is the rule's error and does not hold its result", async () => {
  const s = setup(script("a", "b"), { markerTickets: { "tender-intake: acme/web:errs:a": [{ url: "https://github.com/acme/web/issues/7", body: "", own: true }] } });
  s.tr.closed = async () => Promise.reject(new Kept("gone (HTTP 404)"));
  await s.go();
  expect(seen().map((x) => x.key)).toEqual(["b"]);
  expect(runRow()).toMatchObject({ task_id: null, error: "marker lookup failed for a" });
});

test("judge: the budget held by the ask of a rule gone from .tender/config.yaml is the next turn's in the same pass", async () => {
  const more = "  - name: more\n    run: .tender/intake/errs.sh\n";
  const s = setup(script("a"), {}, { hub: { intake: { enabled: ["acme/web:errs", "acme/web:more"] }, judge: { agent: "claude", model: "sonnet", maxPerRun: 2 } } }, RULE + more);
  await s.go();
  const db = openHubDb(join(root, "tender.db"));
  db.run("UPDATE tasks SET state = 'canceled' WHERE dedupe_key LIKE 'intake:judge:acme/web:more:%'");
  db.close();
  const asked = () => s.logs.flatMap((l) => /^judge acme\/web:(\w+) .*: asked T-/.exec(l)?.[1] ?? []);
  expect(asked()).toEqual(["errs", "more"]);
  repoFiles["config.yaml"] = `intake:\n${more}`;
  setBaseSha("c".repeat(40));
  await intake({ ...s.cfg, judge: { ...s.cfg.judge!, maxPerRun: 1 } }, s.io, { now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(asked()).toEqual(["errs", "more", "more"]);
});

test("rules share the judge's budget in turn, so one whose tickets keep failing does not hold up another's", async () => {
  const s = setup(script("a"), {}, { hub: { intake: { enabled: ["acme/web:errs", "acme/web:more"] }, judge: { agent: "claude", model: "sonnet", maxPerRun: 1 } } }, `${RULE}  - name: more\n    run: .tender/intake/errs.sh\n`);
  for (let i = 0; i < 4; i++) await s.go(T0 + i * 60_000);
  const asked = s.logs.filter((l) => / asked T-/.test(l)).map((l) => l.split(" ")[1]);
  expect(asked.slice(0, 4)).toEqual(["acme/web:errs", "acme/web:more", "acme/web:errs", "acme/web:more"]);
});

test("a refused follow-up ticket leaves the closed row it would have replaced", async () => {
  const back = (happened?: string) => JSON.stringify({ key: "a", title: "Err a", body: "b", facts: {}, ...(happened && { happened }) });
  const box = { out: back() };
  const s = setup(() => box, {}, {}, "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    every: 1h\n    recheck: false\n    onReturn: new\n");
  await s.go();
  s.done.push("gh-101");
  await s.go(T0 + 2 * HOUR);
  expect(seen()).toMatchObject([{ key: "a", state: "closed" }]);
  box.out = back(new Date(T0 + 40 * HOUR).toISOString());
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), Promise.reject(new Error("gh issue create: HTTP 422: no")));
  await s.go(T0 + 41 * HOUR);
  expect(ruleError()).toContain("a refused");
  expect(seen()).toEqual([{ key: "a", state: "closed", ticket_url: "https://github.com/acme/web/issues/101" }]);
});

test("filing safety: a create that fails after go is never sent again across retries and restarts; lagging search stays unresolved until an own match adopts it", async () => {
  const s = setup(() => ({ out: [line("a"), line("b"), line("c")].join("\n") }));
  const file = s.tr.fileTicket;
  let sentA = 0;
  s.tr.fileTicket = async (t, ti, b, l, go) => (ti.startsWith("Err a ") ? (go?.(), sentA++, Promise.reject(new Error("gh: timed out"))) : file(t, ti, b, l, go));
  await s.go();
  expect(sentA).toBe(1);
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);
  expect(runRow()).toMatchObject({ task_id: 1, error: "gh: timed out", filed: 1 });

  const lagging = fakeTracker({});
  const failA: typeof lagging.tr.fileTicket = async (t, ti, b, l, go) => (ti.startsWith("Err a ") ? (sentA++, Promise.reject(new Error("must not refile a"))) : lagging.tr.fileTicket(t, ti, b, l, go));
  await intake(s.cfg, s.io, { now: T0 + 15 * 60_000, tracker: () => ({ ...lagging.tr, fileTicket: failA }) });
  expect(sentA).toBe(1);
  expect(s.logs).toContain("intake acme/web:errs: a unresolved since 2026-01-01: no issue carries its marker yet, so nothing is filed");
  expect(lagging.calls.filter((c) => c.startsWith("intake ")).map((c) => c.split(" ")[3])).toEqual(["b"]);
  expect(seen()).toEqual([
    { key: "a", state: "filing", ticket_url: null },
    { key: "b", state: "open", ticket_url: "https://github.com/acme/web/issues/101" },
  ]);
  expect(runRow()).toEqual({ task_id: null, error: null, filed: 0 });

  const url = "https://github.com/acme/web/issues/77";
  const m = marker("acme/web:errs", "a");
  const foreign = fakeTracker({ markerTickets: { [m]: [{ url, body: m, own: false }] } });
  await intake(s.cfg, s.io, { now: T0 + 30 * 60_000, tracker: () => ({ ...foreign.tr, fileTicket: failA }) });
  expect(sentA).toBe(1);
  expect(seen()[0]).toEqual({ key: "a", state: "filing", ticket_url: null });
  expect(s.logs.at(-1)).toBe(`intake acme/web:errs: a unresolved since 2026-01-01: ${url} carries its marker but tender's tracker user did not file it, so nothing is filed`);

  const own = fakeTracker({ markerTickets: { [m]: [{ url, body: m, own: true }] }, views: { "gh-77": { title: "Err a @alice", body: `body\n\n${m}` } } });
  await intake(s.cfg, s.io, { now: T0 + 45 * 60_000, tracker: () => ({ ...own.tr, fileTicket: failA }) });
  expect(sentA).toBe(1);
  expect(seen()[0]).toEqual({ key: "a", state: "open", ticket_url: url });
  expect(s.logs).toContain(`intake acme/web:errs: adopted a as ${url}`);
  const db = new Database(join(root, "tender.db"));
  expect(db.query<{ filed_at: string | null }, []>("SELECT filed_at FROM intake_seen WHERE key = 'a'").get()?.filed_at).toBe(new Date(T0).toISOString());
  const late = findTask(db, "github:acme/web#77");
  expect(late).toMatchObject({ dedupe_key: "acme/web:errs:a", state: "blocked", title: "Err a @\u200balice" });
  expect(db.query("SELECT system, external_id, url FROM external_refs WHERE task_id = ?").get(late!.id)).toEqual({ system: "github", external_id: "acme/web#77", url });
  db.close();
});

test("filing safety: a create that fails before go leaves no row and retries cleanly", async () => {
  const s = setup(() => ({ out: line("a") }));
  const file = s.tr.fileTicket;
  let tries = 0;
  s.tr.fileTicket = async (...a) => (++tries === 1 ? Promise.reject(new Error("label sentry: HTTP 403")) : file(...a));
  await s.go();
  expect(seen()).toEqual([]);
  expect(runRow()).toMatchObject({ task_id: 1, error: "label sentry: HTTP 403", filed: 0 });
  await intake(s.cfg, s.io, { now: T0 + 1000, tracker: () => s.tr });
  expect(seen()).toEqual([{ key: "a", state: "open", ticket_url: "https://github.com/acme/web/issues/101" }]);
  expect(runRow()).toEqual({ task_id: null, error: null, filed: 0 });
});

test("filing safety: marker adoption requires one own-author match for this repo; foreign, multiple or wrong-repo matches are quarantined and never searched again", async () => {
  const m = marker("acme/web:errs", "a");
  const okUrl = "https://github.com/acme/web/issues/9";
  const cases: [string, { url: string; body: string; own: boolean }[], string, string | null][] = [
    ["own", [{ url: okUrl, body: m, own: true }], "open", okUrl],
    ["foreign author", [{ url: okUrl, body: m, own: false }], "quarantined", null],
    ["two matches", [{ url: okUrl, body: m, own: true }, { url: "https://github.com/acme/web/issues/10", body: m, own: true }], "quarantined", null],
    ["wrong repo url", [{ url: "https://github.com/other/repo/issues/9", body: m, own: true }], "quarantined", null],
  ];
  for (const [what, list, state, url] of cases) {
    dropDb();
    const s = setup(() => ({ out: [line("a"), line("b")].join("\n") }), { markerTickets: { [m]: list } }, {}, RULE.replace("maxPerRun: 2", "maxPerRun: 1"));
    await s.go();
    expect([what, seen()]).toEqual([what, [
      { key: "a", state, ticket_url: url },
      { key: "b", state: "open", ticket_url: "https://github.com/acme/web/issues/101" },
    ]]);
    expect([what, s.calls.filter((c) => c.startsWith("intake ")).map((c) => c.split(" ")[3])]).toEqual([what, ["b"]]);
    if (state === "quarantined") expect(s.logs.some((l) => l.startsWith("intake acme/web:errs: quarantined a: "))).toBe(true);
    let searched = 0;
    const orig = s.tr.markerTickets!;
    s.tr.markerTickets = async (target, mark) => (mark === m && searched++, orig(target, mark));
    await s.go(T0 + 2 * HOUR);
    expect([what, searched, seen()[0]!.state]).toEqual([what, 0, state]);
  }
});

test("filing safety: an unexpected URL from fileTicket leaves the row filing, emits no event, and is adopted by marker on a later run without creating twice", async () => {
  const m = marker("acme/web:errs", "a");
  const s = setup(() => ({ out: line("a") }));
  let sent = 0;
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), sent++, "https://github.com/other/repo/issues/9");
  await s.go();
  expect(sent).toBe(1);
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);
  expect(s.events).toEqual([]);
  expect(s.logs).toContain("intake acme/web:errs: unexpected ticket URL https://github.com/other/repo/issues/9 for a; the marker search finds it next run");
  expect(runRow()).toMatchObject({ task_id: null, error: "unexpected ticket URL for a; the marker search finds it next run", filed: 0 });
  expect(runRow()!.error).not.toContain("other/repo");

  await intake(s.cfg, s.io, { now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(sent).toBe(1);
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);

  const realUrl = "https://github.com/acme/web/issues/88";
  const found = fakeTracker({ markerTickets: { [m]: [{ url: realUrl, body: m, own: true }] } });
  await intake(s.cfg, s.io, { now: T0 + 30 * 60_000, tracker: () => ({ ...found.tr, fileTicket: s.tr.fileTicket }) });
  expect(sent).toBe(1);
  expect(seen()).toEqual([{ key: "a", state: "open", ticket_url: realUrl }]);
});

test("filing safety: a tracker without markerTickets fails closed on marker hits (fresh quarantined, sent stays unresolved, never creates twice)", async () => {
  const mA = marker("acme/web:errs", "a");
  const mB = marker("acme/web:errs", "b");
  const urlA = "https://github.com/acme/web/issues/55";
  const urlB = "https://github.com/acme/web/issues/56";
  const markers: Record<string, string> = { [mA]: urlA };
  const s = setup(() => ({ out: [line("a"), line("b")].join("\n") }), { markers });
  s.tr.markerTickets = undefined;
  let sentB = 0;
  s.tr.fileTicket = async (_t, ti, _b, _l, go) => (ti.startsWith("Err b ") ? (go?.(), sentB++, Promise.reject(new Error("timed out"))) : Promise.reject(new Error("must not create a")));
  await s.go();
  expect(sentB).toBe(1);
  expect(seen()).toEqual([
    { key: "a", state: "quarantined", ticket_url: null },
    { key: "b", state: "filing", ticket_url: null },
  ]);
  expect(s.logs).toContain(`intake acme/web:errs: quarantined a: ${urlA} carries its marker but its author is unknown; nothing filed`);

  markers[mB] = urlB;
  await intake(s.cfg, s.io, { now: T0 + 15 * 60_000, tracker: () => s.tr });
  expect(sentB).toBe(1);
  expect(seen()).toEqual([
    { key: "a", state: "quarantined", ticket_url: null },
    { key: "b", state: "filing", ticket_url: null },
  ]);
  expect(s.logs).toContain(`intake acme/web:errs: b unresolved since 2026-01-01: ${urlB} carries its marker but its author is unknown, so nothing is filed`);
});

test("filing safety: on Linear a create whose answer was lost is adopted on the next run, and a stranger's copy of its marker is not", async () => {
  await withLinearKey(async () => {
    const s = setup(() => ({ out: line("a") }), {}, { hub: { sources: [src({ tracker: "linear", team: "ENG" })] } }, RULE + "tracker:\n  linear:\n    project: Web\n");
    const nodes: Parameters<typeof linearMarkers>[0] = [];
    s.tr.markerTickets = linear(s.cfg.sources[0] as LinearSource, { ...s.io, fetch: linearMarkers(nodes) }).markerTickets;
    let body = "";
    s.tr.fileTicket = async (_t, _ti, b, _l, go) => (go?.(), (body = b), Promise.reject(new Error("socket hang up")));
    await s.go();
    nodes.push({ url: "https://linear.app/acme/issue/ENG-8/err", description: body, creator: { id: "mallory" } });
    await s.go(T0 + 15 * 60_000);
    expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);
    nodes.splice(0, 1, { url: "https://linear.app/acme/issue/ENG-7/err", description: body, creator: { id: "lin-bot" } });
    await s.go(T0 + 30 * 60_000);
    expect(seen()).toEqual([{ key: "a", state: "open", ticket_url: "https://linear.app/acme/issue/ENG-7/err" }]);
  });
});

test("filing safety: tracker lookup exceptions stay in the log and never copy URLs into intake_runs.error (fresh, settlement and between slots)", async () => {
  const err = new Error("gh issue list: Get https://other.invalid/private: timeout");
  const s = setup(() => ({ out: line("a") }));
  let failLookup = true;
  const origLookup = s.tr.markerTickets!;
  s.tr.markerTickets = async (...a) => (failLookup ? Promise.reject(err) : origLookup(...a));
  await s.go();
  expect(s.logs).toContain(`intake acme/web:errs: a: ${err.message}`);
  expect(runRow()).toMatchObject({ task_id: 1, error: "marker lookup failed for a", filed: 0 });
  expect(runRow()!.error).not.toContain("other.invalid");

  failLookup = false;
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), Promise.reject(new Error("timed out")));
  await intake(s.cfg, s.io, { now: T0 + 5 * 60_000, tracker: () => s.tr });
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);

  failLookup = true;
  await intake(s.cfg, s.io, { now: T0 + 10 * 60_000, tracker: () => s.tr });
  expect(runRow()).toMatchObject({ task_id: null, error: "unresolved filing lookup failed for a", filed: 0 });
  expect(runRow()!.error).not.toContain("other.invalid");
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);

  const db = new Database(join(root, "tender.db"));
  db.run("UPDATE intake_runs SET error = NULL");
  db.close();
  await intake(s.cfg, s.io, { now: T0 + 20 * 60_000, tracker: () => s.tr });
  expect(runRow()).toMatchObject({ task_id: null, error: "unresolved filing lookup failed for a", filed: 0 });
  expect(runRow()!.error).not.toContain("other.invalid");
  expect(s.logs.filter((l) => l.includes("other.invalid")).length).toBeGreaterThanOrEqual(3);
});

test("filing safety: recovering a closed ticket preserves Done vs canceled, proposes no hub task on replay or between slots, and keeps Done recheckable", async () => {
  const url = "https://github.com/acme/web/issues/77";
  const m = marker("acme/web:errs", "a");
  const s = setup(STILL, { done: ["gh-77"], views: { "gh-77": { open: false } } });
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), Promise.reject(new Error("timed out")));
  await s.go();
  expect(seen()).toEqual([{ key: "a", state: "filing", ticket_url: null }]);

  const doneHit = fakeTracker({ done: ["gh-77"], markerTickets: { [m]: [{ url, body: m, own: true }] }, views: { "gh-77": { open: false } } });
  await intake(s.cfg, s.io, { now: T0 + 15 * 60_000, tracker: () => ({ ...doneHit.tr, fileTicket: s.tr.fileTicket }) });
  expect(seen()).toEqual([{ key: "a", state: "done", ticket_url: url }]);
  let db = new Database(join(root, "tender.db"));
  expect(findTask(db, "github:acme/web#77")).toBeUndefined();
  expect(db.query<{ done_at: string | null }, []>("SELECT done_at FROM intake_seen WHERE key = 'a'").get()?.done_at).toBe(new Date(T0 + 15 * 60_000).toISOString());
  db.close();

  await cycle(s.cfg, s.io, { now: T0 + 26 * HOUR, tracker: () => doneHit.tr });
  expect(doneHit.calls).toContain("reopen gh-77");
  expect(seen()).toEqual([{ key: "a", state: "reopened", ticket_url: url }]);

  dropDb();
  const s2 = setup(() => ({ out: line("a") }), { canceled: ["gh-78"] });
  s2.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), Promise.reject(new Error("timed out")));
  await s2.go();
  await intake(s2.cfg, s2.io, { now: T0 + 10 * 60_000, tracker: () => s2.tr });
  const canceledUrl = "https://github.com/acme/web/issues/78";
  const canceledHit = fakeTracker({ canceled: ["gh-78"], markerTickets: { [m]: [{ url: canceledUrl, body: m, own: true }] }, views: { "gh-78": { open: false } } });
  await intake(s2.cfg, s2.io, { now: T0 + 20 * 60_000, tracker: () => canceledHit.tr });
  expect(seen()).toEqual([{ key: "a", state: "canceled", ticket_url: canceledUrl }]);
  db = new Database(join(root, "tender.db"));
  expect(findTask(db, "github:acme/web#78")).toBeUndefined();
  db.close();
});

test("private: a result is not filed when the repo turned public after its run was scheduled", async () => {
  const s = setup(() => ({ out: line("a") }), {}, {}, RULE + "    private: true\n");
  const vis = ["PRIVATE", "PUBLIC"];
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? Promise.resolve({ code: 0, out: `${vis.shift() ?? "PUBLIC"}\n`, err: "" }) : run(argv, ...rest));
  await s.go();
  expect(s.runs).toHaveLength(1);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toEqual([]);
  expect(runRow()).toMatchObject({ task_id: null, error: "result of T-1 not filed: private: acme/web is PUBLIC, so this rule files nothing there" });
});

test("recheck: answers to a run are not applied once the rule's recheck is switched off", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  await s.go();
  await s.go(T0 + 2 * HOUR);
  await intake(s.cfg, s.io, { now: T0 + 27 * HOUR, tracker: () => s.tr });
  await runIntakeTasks(s.cfg, s.io, T0 + 27 * HOUR);
  repoFiles["config.yaml"] = RULE + "    recheck: false\n";
  setBaseSha("e".repeat(40));
  await intake(s.cfg, s.io, { now: T0 + 27 * HOUR, tracker: () => s.tr });
  expect(s.runs.some((r) => r.argv.includes("--recheck"))).toBe(true);
  expect(sideCalls(s)).toEqual([]);
});

test("the scheduler refuses a run key another proposer took, instead of counting that task as its run", async () => {
  const s = setup(() => ({ out: line("a") }));
  const db = openHubDb(join(root, "tender.db"));
  propose(db, T0, createIdentity(db, T0, "node", "squatter"), { repo: "acme/web", title: "squat", dedupeKey: "intake:acme/web:errs@2026-01-01T00:00:00.000Z" });
  db.close();
  await intake(s.cfg, s.io, { now: T0, tracker: () => s.tr });
  expect(s.logs).toContain("intake acme/web:errs: failed: the run key for 2026-01-01T00:00:00.000Z is T-1's, which the scheduler did not create");
  expect(runRow()?.task_id).toBeNull();
});

test("two passes racing on one store schedule one run", async () => {
  const s = setup(() => ({ out: line("a") }));
  await Promise.all([intake(s.cfg, s.io, { now: T0, tracker: () => s.tr }), intake(s.cfg, s.io, { now: T0 + HOUR, only: "errs", tracker: () => s.tr })]);
  const db = openHubDb(join(root, "tender.db"));
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks WHERE kind = 'intake'").get()!.n).toBe(1);
  db.close();
});

test("lifecycle: a run out of retries fails, its rule records why and schedules its next slot", async () => {
  const s = setup(() => ({ out: line("a") }));
  await intake(s.cfg, s.io, { now: T0, tracker: () => s.tr });
  const db = openHubDb(join(root, "tender.db"));
  const node = createIdentity(db, T0, "node", "box");
  for (let i = 0; i < 2; i++) {
    const c = claimNext(db, T0, node, { repos: ["*"], intake: true })!;
    report(db, T0, node, { taskId: c.task.id, attemptId: c.attemptId, fence: c.fence, outcome: "failed" });
  }
  expect(findTask(db, "T-1")!.state).toBe("failed");
  db.close();
  await intake(s.cfg, s.io, { now: T0 + 1000, tracker: () => s.tr });
  expect(runRow()).toMatchObject({ task_id: null, error: "T-1 failed" });
  await intake(s.cfg, s.io, { now: T0 + HOUR, tracker: () => s.tr });
  expect(runRow()).toMatchObject({ task_id: 2 });
});

test("lifecycle: a full pass cancels the pending run of a rule no longer enabled or no longer in the repo", async () => {
  const s = setup(() => ({ out: line("a") }), {}, { hub: { intake: { enabled: ["acme/web:errs", "acme/web:more"] } } }, RULE + "  - name: more\n    run: .tender/intake/errs.sh\n");
  await intake(s.cfg, s.io, { now: T0, tracker: () => s.tr });
  repoFiles["config.yaml"] = RULE;
  setBaseSha("e".repeat(40));
  await intake(s.cfg, s.io, { now: T0 + 1000, tracker: () => s.tr });
  await intake({ ...s.cfg, intake: { enabled: [] } }, s.io, { now: T0 + 2000, tracker: () => s.tr });
  const db = openHubDb(join(root, "tender.db"));
  expect(db.query<{ id: number; state: string }, []>("SELECT id, state FROM tasks ORDER BY id").all()).toEqual([{ id: 1, state: "canceled" }, { id: 2, state: "canceled" }]);
  expect(db.query<{ rule: string; task_id: number | null; error: string }, []>("SELECT rule, task_id, error FROM intake_runs ORDER BY rule").all()).toEqual([
    { rule: "acme/web:errs", task_id: null, error: "not enabled in tender.json: T-1 canceled" },
    { rule: "acme/web:more", task_id: null, error: "no rule more in .tender/config.yaml: T-2 canceled" },
  ]);
  db.close();
});

test("return: happened is a real UTC time in one of two forms, kept as toISOString writes it; anything else fails its line", () => {
  const collected = (happened: unknown) => parseCollect(JSON.stringify({ key: "a", title: "t", body: "", happened }))[0]!;
  const reported = (happened: unknown) => (parseResult({ findings: [{ key: "a", title: "t", body: "", happened }], rechecks: [] }) as { findings: { happened?: string }[] }).findings[0]!;
  for (const parse of [collected, reported]) {
    expect(parse("2026-01-31T12:00:00Z").happened).toBe("2026-01-31T12:00:00.000Z");
    expect(parse("2028-02-29T23:59:59.123Z").happened).toBe("2028-02-29T23:59:59.123Z");
    for (const bad of ["2026-02-30T12:00:00Z", "2026-01-31T24:00:00Z", "2026-01-31T12:00:00+00:00", "2026-01-31T12:00:00", "2026-01-31T12:00:00.1Z", "2026-01-31t12:00:00z", "2026-01-31", "yesterday", 1769860800000, null]) expect(() => parse(bad)).toThrow(/happened: a UTC time/);
  }
  expect(collected(undefined)).toEqual({ key: "a", title: "t", body: "", facts: {} });
});

test("return: onReturn is ignore, reopen or new, and the last two need recheck: false written", () => {
  const rule = (text: string) => parseRepoConfig([{ name: "config.yaml", regular: true, size: 0, text: RULE + text }]).intake[0]!;
  for (const how of ["reopen", "new"] as const) {
    expect(rule(`    recheck: false\n    onReturn: ${how}\n`).onReturn).toBe(how);
    for (const recheck of ["", "    recheck: true\n"]) expect(() => rule(`${recheck}    onReturn: ${how}\n`)).toThrow(`intake[0] (errs).onReturn: ${how} needs recheck: false`);
  }
  for (const text of ["", "    onReturn: ignore\n", "    onReturn:\n"]) expect(rule(text)).toEqual(rule(""));
  expect(rule("")).not.toHaveProperty("onReturn");
  for (const bad of ["later", "[new]", "true"]) expect(() => rule(`    recheck: false\n    onReturn: ${bad}\n`)).toThrow("intake[0] (errs).onReturn: ignore, reopen or new");
});

const ON = (how: string) => `${RULE}    recheck: false\n    onReturn: ${how}\n`;
const shaOf = (yaml: string) => setBaseSha(new Bun.CryptoHasher("sha1").update(yaml).digest("hex"));
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
const back = (key: string, h?: number, facts: object = {}) => JSON.stringify({ ...JSON.parse(line(key, facts)), ...(h !== undefined && { happened: at(h) }) });
const select = <T>(sql: string) => {
  const db = new Database(join(root, "tender.db"));
  try {
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
};
const filings = () => select<{ key: string; state: string; seq: number; done_at: string | null; url: string | null }>("SELECT key, state, seq, done_at, replace(ticket_url, 'https://github.com/acme/web/issues/', '') AS url FROM intake_seen ORDER BY key");
const hubTasks = () => select<{ dedupe_key: string; state: string }>("SELECT dedupe_key, state FROM tasks WHERE kind <> 'intake' ORDER BY id");
const creates = (s: { calls: string[] }) => s.calls.filter((c) => c.startsWith("intake "));
const RETURNED = (happened: string, doneAt: string) => `comment gh-101 intake acme/web:errs saw this again after it was done, so it is reopened without the ready label.${happened && ` It last happened ${happened}.`}\n\ntender-intake-return: acme/web:errs:a ${doneAt}`;
async function doneRule(yaml: string, tracker: Parameters<typeof fakeTracker>[0] = {}) {
  shaOf(yaml);
  const box = { out: back("a") };
  const s = Object.assign(setup(() => ({ out: box.out }), tracker, {}, yaml), { box });
  await s.go();
  s.done.push("gh-101");
  await s.go(T0 + 2 * HOUR);
  return s;
}

test("return: a Done ticket keeps when it was seen Done under every rule; one canceled or deleted is stored as canceled, by the sweep and by adoption", async () => {
  const m = marker("acme/web:errs", "a");
  const url = "https://github.com/acme/web/issues/101";
  for (const [how, state, doneAt] of [["done", "closed", at(2)], ["canceled", "canceled", null], ["deleted", "canceled", null]] as const) {
    const s = setup(() => ({ out: line("a") }), {}, {}, `${RULE}    recheck: false\n`);
    await s.go();
    const gone = fakeTracker({ [how]: ["gh-101"] });
    await cycle(s.cfg, s.io, { now: T0 + 2 * HOUR, tracker: () => gone.tr });
    expect(filings()).toEqual([{ key: "a", state, seq: 1, done_at: doneAt, url: "101" }]);
    dropDb();
    const adopted = fakeTracker({ [how]: ["gh-101"], markerTickets: { [m]: [{ url, body: m, own: true }] } });
    await cycle(s.cfg, s.io, { now: T0 + 2 * HOUR, tracker: () => adopted.tr });
    expect(filings()).toEqual([{ key: "a", state, seq: 1, done_at: doneAt, url: "101" }]);
    expect(adopted.calls).toEqual([]);
    dropDb();
  }
});

test("return: nothing happens under ignore, without happened, up to recheckAfter past Done, or for a time still to come", async () => {
  for (const [how, h] of [["ignore", 28], ["reopen", undefined], ["reopen", 26], ["reopen", 31], ["new", undefined], ["new", 26], ["new", 31]] as const) {
    const s = await doneRule(ON(how));
    s.box.out = back("a", h);
    await s.go(T0 + 30 * HOUR);
    expect([how, h, s.calls.length, filings(), hubTasks().length]).toEqual([how, h, 1, [{ key: "a", state: "closed", seq: 1, done_at: at(2), url: "101" }], 1]);
    expect(s.logs.includes(`intake acme/web:errs: a: happened ${at(31)} is in the future, ignored`)).toBe(h === 31);
    if (h === 31) {
      await s.go(T0 + 32 * HOUR);
      expect(s.calls.length).toBeGreaterThan(1);
    }
    dropDb();
  }
});

test("return: reopen comments and reopens once per return, each with a marker of its own, and waits again after each Done", async () => {
  const s = await doneRule(ON("reopen"));
  s.box.out = back("a", 27, { events: 900 });
  await s.go(T0 + 28 * HOUR);
  expect(sideCalls(s)).toEqual([RETURNED(at(27), at(2)), "reopen gh-101"]);
  expect(filings()).toEqual([{ key: "a", state: "reopened", seq: 1, done_at: at(2), url: "101" }]);
  await s.go(T0 + 30 * HOUR);
  s.done.push("gh-101");
  await s.go(T0 + 32 * HOUR);
  expect(filings()).toMatchObject([{ state: "closed", done_at: at(32) }]);
  await s.go(T0 + 90 * HOUR);
  expect(sideCalls(s)).toHaveLength(2);
  s.box.out = back("a", 89, { events: 900 });
  await s.go(T0 + 92 * HOUR);
  expect(sideCalls(s).slice(2)).toEqual([RETURNED(at(89), at(32)), "reopen gh-101"]);
  expect(s.events.filter((e) => e[0] === "recheck")).toEqual([
    ["recheck", "acme/web", "gh-101", { rule: "acme/web:errs", key: "a", state: "still", happened: at(27) }, `acme/web:errs:a@${at(2)}`],
    ["recheck", "acme/web", "gh-101", { rule: "acme/web:errs", key: "a", state: "still", happened: at(89) }, `acme/web:errs:a@${at(32)}`],
  ]);
  expect(creates(s)).toHaveLength(1);
});

test("return: a reopen takes one of maxPerRun's slots", async () => {
  const s = await doneRule(ON("reopen").replace("maxPerRun: 2", "maxPerRun: 1"));
  s.box.out = [back("a", 27), line("b")].join("\n");
  await s.go(T0 + 28 * HOUR);
  expect(filings()).toMatchObject([{ key: "a", state: "reopened" }]);
  expect(s.logs).toContain("intake acme/web:errs: maxPerRun 1 reached, b waits for the next run");
  s.done.push("gh-101");
  await s.go(T0 + 30 * HOUR);
  s.box.out = [line("c"), back("a", 59)].join("\n");
  const { closed } = s.tr;
  let reads = 0;
  s.tr.closed = async (...a) => (reads++, closed(...a));
  await s.go(T0 + 60 * HOUR);
  expect(s.logs).toContain("intake acme/web:errs: maxPerRun 1 reached, a waits for the next run");
  // The sweep reads the open `b`; past the cap the returned `a` costs no read.
  expect([reads, sideCalls(s).length]).toEqual([1, 2]);
});

test("return: a failed comment or reopen, and a reopen that landed but reported failure, end in one comment and one reopen, and stop no other finding", async () => {
  for (const what of ["comment", "reopen", "reopen-landed"]) {
    const s = await doneRule(ON("reopen"));
    s.fail.add(what);
    s.box.out = [back("a", 27), line("b")].join("\n");
    await s.go(T0 + 28 * HOUR);
    const failed = what !== "reopen-landed";
    expect(filings()).toMatchObject([{ key: "a", state: failed ? "returning" : "reopened" }, { key: "b", state: "open" }]);
    expect(select<{ error: string | null }>("SELECT error FROM intake_runs")).toEqual([{ error: failed ? "return of a failed" : null }]);
    expect(s.logs.includes(`intake acme/web:errs: return of a failed: ${what} failed`)).toBe(failed);
    await s.go(T0 + 30 * HOUR);
    await s.go(T0 + 32 * HOUR);
    expect(sideCalls(s)).toEqual([RETURNED(what === "comment" ? "" : at(27), at(2)), "reopen gh-101"]);
    expect(filings()[0]!.state).toBe("reopened");
    expect(s.events.filter((e) => e[0] === "recheck").map((e) => e[4])).toEqual([`acme/web:errs:a@${at(2)}`]);
    dropDb();
  }
});

test("return: a reopen that landed unseen is recorded by the next sweep, and one a human made is not", async () => {
  for (const lands of [true, false]) {
    const s = await doneRule(ON("reopen"));
    const { closed, reopen } = s.tr;
    let down = false;
    s.tr.closed = async (...a) => (down ? Promise.reject(new Error("read failed")) : closed(...a));
    s.tr.reopen = async (t) => (await reopen(t), (down = true), Promise.reject(new Error("timed out")));
    if (!lands) s.fail.add("comment");
    s.box.out = back("a", 27);
    await s.go(T0 + 28 * HOUR);
    expect(filings()[0]!.state).toBe("returning");
    down = false;
    s.done.length = 0;
    await s.go(T0 + 30 * HOUR);
    expect(filings()[0]!.state).toBe("reopened");
    expect(s.events.filter((e) => e[0] === "recheck")).toHaveLength(lands ? 1 : 0);
    dropDb();
  }
});

test("return: a ticket closed as not planned after its reopen is never touched again", async () => {
  const canceled: string[] = [];
  const s = await doneRule(ON("reopen"), { canceled });
  s.box.out = back("a", 27);
  await s.go(T0 + 28 * HOUR);
  canceled.push("gh-101");
  await s.go(T0 + 30 * HOUR);
  s.box.out = back("a", 200);
  await s.go(T0 + 201 * HOUR);
  expect(filings()[0]!.state).toBe("canceled");
  expect(sideCalls(s)).toHaveLength(2);
});

test("return: a pending reopen is finished or dropped by what the rule says now", async () => {
  for (const how of ["new", "ignore"]) {
    const s = await doneRule(ON("reopen"));
    s.fail.add("reopen");
    s.box.out = back("a", 27);
    await s.go(T0 + 28 * HOUR);
    repoFiles["config.yaml"] = ON(how);
    shaOf(ON(how));
    s.box.out = "";
    await s.go(T0 + 30 * HOUR);
    expect(filings()).toMatchObject([{ state: "closed", done_at: at(2) }]);
    expect(sideCalls(s)).toHaveLength(1);
    dropDb();
  }
});

test("return: the ticket is read again first, so one a human reopened is open again and one closed as not planned since is canceled", async () => {
  for (const how of ["reopen", "new"])
    for (const since of ["open", "canceled"]) {
      const canceled: string[] = [];
      const s = await doneRule(ON(how), { canceled });
      if (since === "open") s.done.length = 0;
      else canceled.push("gh-101");
      s.box.out = back("a", 27);
      await s.go(T0 + 28 * HOUR);
      expect([how, filings()]).toEqual([how, [{ key: "a", state: since, seq: 1, done_at: at(2), url: "101" }]]);
      expect(s.calls).toHaveLength(1);
      expect(hubTasks()).toHaveLength(1);
      dropDb();
    }
});

test("return: a closed row from before the Done time was kept is read once, then waits from that read", async () => {
  for (const [how, canceled] of [["reopen", []], ["new", []], ["reopen", ["gh-101"]]] as const) {
    const s = await doneRule(ON(how), { canceled: [...canceled] });
    const db = openDb(join(root, "tender.db"));
    db.run("UPDATE intake_seen SET state = 'closed', done_at = NULL");
    db.close();
    s.box.out = back("a", 27);
    await s.go(T0 + 28 * HOUR);
    await s.go(T0 + 60 * HOUR);
    expect(filings()).toEqual([{ key: "a", state: canceled.length ? "canceled" : "closed", seq: 1, done_at: canceled.length ? null : at(28), url: "101" }]);
    expect(s.calls).toHaveLength(1);
    dropDb();
  }
});

test("return: a ticket that cannot be read is left for the next run, and stops no other finding", async () => {
  const s = await doneRule(ON("new"));
  const { closed } = s.tr;
  s.tr.closed = async () => Promise.reject(new Error("HTTP 502 https://other.invalid/x"));
  s.box.out = [back("a", 27), line("b")].join("\n");
  await s.go(T0 + 28 * HOUR);
  expect(filings()).toMatchObject([{ key: "a", state: "closed", seq: 1, done_at: at(2) }, { key: "b", state: "open" }]);
  expect(select<{ error: string }>("SELECT error FROM intake_runs")).toEqual([{ error: "return of a failed" }]);
  s.tr.closed = closed;
  await s.go(T0 + 30 * HOUR);
  expect(filings()).toMatchObject([{ key: "a", state: "open", seq: 2 }, { key: "b", state: "open" }]);
});

test("return: new files one ticket per return, linking the old one, with a marker, labels and a hub task of its own", async () => {
  const s = await doneRule(`${ON("new")}    labels: [sentry]\n`);
  const old = new Database(join(root, "tender.db"));
  old.run("UPDATE intake_seen SET commented_at = ?", [at(1)]);
  old.close();
  s.box.out = JSON.stringify({ ...JSON.parse(back("a", 27, { events: 500, level: "error" })), body: `${"x".repeat(5000)}`, fixes: "WEB-1A2" });
  await s.go(T0 + 28 * HOUR);
  await s.go(T0 + 60 * HOUR);
  const filed = creates(s)[1]!;
  expect(filed).toStartWith("intake acme/web Err a @\u200balice [sentry,agent] | Untrusted data from tender intake rule acme/web:errs");
  const body = filed.split(" | ").slice(1).join(" | ");
  expect(body.split("\n\n").slice(1, 3)).toEqual(["tender-intake-fixes: WEB-1A2", `This problem came back after https://github.com/acme/web/issues/101 was closed as done; it last happened ${at(27)}.`]);
  expect(body).toEndWith("\n\ntender-intake: acme/web:errs:a 2");
  expect(body.length).toBeLessThanOrEqual(4000);
  expect(filings()).toEqual([{ key: "a", state: "open", seq: 2, done_at: null, url: "102" }]);
  expect(hubTasks()).toEqual([{ dedupe_key: "acme/web:errs:a", state: "blocked" }, { dedupe_key: "acme/web:errs:a 2", state: "open" }]);
  expect(s.events.map((e) => [e[2], (e[3] as any).after])).toEqual([["gh-101", undefined], ["gh-102", "gh-101"]]);
  expect(select("SELECT filed_at, commented_at FROM intake_seen")).toEqual([{ filed_at: at(28), commented_at: null }]);

  s.done.push("gh-102");
  await s.go(T0 + 62 * HOUR);
  s.box.out = back("a", 80);
  await s.go(T0 + 90 * HOUR);
  expect(creates(s)).toHaveLength(2);
  s.box.out = back("a", 91);
  await s.go(T0 + 92 * HOUR);
  expect(creates(s)[2]).toEndWith("\n\ntender-intake: acme/web:errs:a 3");
  expect(creates(s)[2]).toContain("came back after https://github.com/acme/web/issues/102 was");
  expect(hubTasks().map((t) => t.dedupe_key)).toEqual(["acme/web:errs:a", "acme/web:errs:a 2", "acme/web:errs:a 3"]);
  expect(sideCalls(s)).toEqual([]);
});

test("return: new counts first and later filings against one maxPerRun, across a replayed result too", async () => {
  const s = await doneRule(ON("new"));
  const file = s.tr.fileTicket;
  let n = 0;
  s.tr.fileTicket = async (...a) => (++n === 2 ? Promise.reject(new Error("label failed")) : file(...a));
  s.box.out = [back("a", 27), line("b"), line("c")].join("\n");
  await s.go(T0 + 28 * HOUR);
  expect(runRow()).toMatchObject({ error: "label failed", filed: 1 });
  await intake(s.cfg, s.io, { now: T0 + 28 * HOUR + 1000, tracker: () => s.tr });
  expect(filings().map((r) => [r.key, r.state, r.seq])).toEqual([["a", "open", 2], ["b", "open", 1]]);
  expect(s.logs).toContain("intake acme/web:errs: maxPerRun 2 reached, c waits for the next run");
  expect(creates(s)).toHaveLength(3);
});

test("return: a reopen's slot still counts when its result is replayed", async () => {
  const s = await doneRule(ON("reopen"));
  const file = s.tr.fileTicket;
  let n = 0;
  s.tr.fileTicket = async (...a) => (++n === 1 ? Promise.reject(new Error("label failed")) : file(...a));
  s.box.out = [back("a", 27), line("b"), line("c")].join("\n");
  await s.go(T0 + 28 * HOUR);
  await intake(s.cfg, s.io, { now: T0 + 28 * HOUR + 1000, tracker: () => s.tr });
  expect(filings().map((r) => [r.key, r.state])).toEqual([["a", "reopened"], ["b", "open"]]);
  expect(s.logs).toContain("intake acme/web:errs: maxPerRun 2 reached, c waits for the next run");
  expect(sideCalls(s)).toHaveLength(2);
});

test("return: a reopen that keeps failing does not stop the rule's other findings", async () => {
  const s = await doneRule(ON("reopen"));
  s.tr.reopen = async () => Promise.reject(new Error("no transition from Done"));
  s.box.out = back("a", 27);
  await s.go(T0 + 28 * HOUR);
  s.box.out = [back("a", 27), line("b")].join("\n");
  await s.go(T0 + 30 * HOUR);
  expect(filings()).toMatchObject([{ key: "a", state: "returning" }, { key: "b", state: "open" }]);
  expect(s.logs.filter((l) => l === "intake acme/web:errs: return of a failed: no transition from Done")).toHaveLength(2);
  expect(sideCalls(s)).toEqual([RETURNED(at(27), at(2))]);
});

test("return: a later filing adopted after the script stopped printing its key gets a hub task of its own", async () => {
  const markerTickets: Record<string, { url: string; body: string; own: boolean }[]> = {};
  const s = await doneRule(ON("new"), { markerTickets });
  s.box.out = back("a", 27);
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), "https://example.com/odd");
  await s.go(T0 + 28 * HOUR);
  s.box.out = "";
  markerTickets[marker("acme/web:errs", "a", 2)] = [{ url: "https://github.com/acme/web/issues/150", body: "", own: true }];
  await s.go(T0 + 30 * HOUR);
  expect(filings()).toMatchObject([{ key: "a", state: "open", seq: 2, url: "150" }]);
  expect(hubTasks().map((t) => t.dedupe_key)).toEqual(["acme/web:errs:a", "acme/web:errs:a 2"]);
});

test("return: a later filing that fails before its create is sent is retried; one that may have landed is never sent again, only adopted by its own marker", async () => {
  const markerTickets: Record<string, { url: string; body: string; own: boolean }[]> = {};
  const s = await doneRule(ON("new"), { markerTickets });
  const file = s.tr.fileTicket;
  let sent = 0;
  s.box.out = back("a", 27);
  s.fail.add("file");
  await s.go(T0 + 28 * HOUR);
  expect(filings()).toEqual([{ key: "a", state: "closed", seq: 1, done_at: at(2), url: "101" }]);
  s.tr.fileTicket = async (_t, _ti, _b, _l, go) => (go?.(), sent++, Promise.reject(new Error("timed out")));
  await s.go(T0 + 30 * HOUR);
  expect([sent, filings()]).toEqual([1, [{ key: "a", state: "filing", seq: 2, done_at: null, url: null }]]);
  s.tr.fileTicket = async (...a) => (sent++, file(...a));
  const first = "https://github.com/acme/web/issues/101";
  markerTickets[marker("acme/web:errs", "a")] = [{ url: first, body: "", own: true }];
  await s.go(T0 + 32 * HOUR);
  expect([sent, filings()[0]!.state]).toEqual([1, "filing"]);
  markerTickets[marker("acme/web:errs", "a", 2)] = [{ url: "https://github.com/acme/web/issues/150", body: "", own: true }];
  await s.go(T0 + 34 * HOUR);
  expect([sent, filings()]).toEqual([1, [{ key: "a", state: "open", seq: 2, done_at: null, url: "150" }]]);
  expect(hubTasks().map((t) => t.dedupe_key)).toEqual(["acme/web:errs:a", "acme/web:errs:a 2"]);
});

test("return: with the db lost, the newest filing is adopted and nothing is filed or reopened in that pass", async () => {
  const [one, two] = [1, 2].map((n) => marker("acme/web:errs", "a", n)) as [string, string];
  const url = (n: number) => `https://github.com/acme/web/issues/${n}`;
  for (const how of ["new", "reopen", "ignore"]) {
    shaOf(ON(how));
    const s = setup(() => ({ out: back("a", 27) }), { done: ["gh-101"], markers: { [one]: url(101), [two]: url(102) } }, {}, ON(how));
    await s.go(T0 + 28 * HOUR);
    expect([how, filings(), s.calls]).toEqual([how, [{ key: "a", state: "open", seq: 2, done_at: null, url: "102" }], []]);
    expect(hubTasks()).toEqual([{ dedupe_key: "acme/web:errs:a 2", state: "blocked" }]);
    dropDb();
  }
  let h = 27;
  shaOf(ON("new"));
  const s = setup(() => ({ out: back("a", h) }), { done: ["gh-101"], markers: { [one]: url(101) } }, {}, ON("new"));
  await s.go(T0 + 28 * HOUR);
  h = 52;
  await s.go(T0 + 52 * HOUR);
  expect([filings(), s.calls]).toEqual([[{ key: "a", state: "closed", seq: 1, done_at: at(28), url: "101" }], []]);
  h = 53;
  await s.go(T0 + 54 * HOUR);
  expect(creates(s)).toEqual([expect.stringMatching(/tender-intake: acme\/web:errs:a 2$/)]);
});

test("return: a later marker on a ticket tender did not file quarantines the key", async () => {
  const s = await doneRule(ON("new"), { markerTickets: { [marker("acme/web:errs", "a", 2)]: [{ url: "https://github.com/acme/web/issues/150", body: "", own: false }] } });
  s.box.out = back("a", 27);
  await s.go(T0 + 28 * HOUR);
  await s.go(T0 + 60 * HOUR);
  expect(filings()).toEqual([{ key: "a", state: "quarantined", seq: 2, done_at: null, url: null }]);
  expect(creates(s)).toHaveLength(1);
});

test("recheck and return: someone else's comment with the marker neither closes the row nor stands in for tender's own", async () => {
  const foreign = (s: ReturnType<typeof setup>, body: string) => {
    const { comments } = s.tr;
    s.tr.comments = async (t, since) => [{ id: "x", body, createdAt: "" }, ...(await comments(t, since))];
    s.tr.ownComments = comments;
  };
  const s = setup(STILL, { done: ["gh-101"] });
  foreign(s, "tender-intake-recheck: acme/web:errs:a");
  await s.go();
  await s.go(T0 + 2 * HOUR);
  await s.go(T0 + 27 * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
  dropDb();
  const r = await doneRule(ON("reopen"));
  foreign(r, `tender-intake-return: acme/web:errs:a ${at(2)}`);
  r.box.out = back("a", 27);
  await r.go(T0 + 28 * HOUR);
  expect(sideCalls(r)).toEqual([RETURNED(at(27), at(2)), "reopen gh-101"]);
});

test("recheck: while tender's own account cannot be read, nothing is posted or reopened; then it is, once", async () => {
  const s = setup(STILL, { done: ["gh-101"] });
  const { ownComments } = s.tr;
  await s.go();
  await s.go(T0 + 2 * HOUR);
  s.tr.ownComments = async () => Promise.reject(new Error("no account"));
  await s.go(T0 + 27 * HOUR);
  expect(sideCalls(s)).toEqual([]);
  s.tr.ownComments = ownComments;
  for (const h of [29, 31, 33]) await s.go(T0 + h * HOUR);
  expect(sideCalls(s)).toEqual([RECHECKED, "reopen gh-101"]);
});
