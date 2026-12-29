import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import type { Pr } from "../src/forges/forge";
import { prFeedback } from "../src/hub/feedback";
import { MAX_PHASES, MAX_STEPS, parsePhases, type Phase, phaseProgress, type PhaseStatus, readPhaseTimes, recordPhaseTimes, ROUND_KEYS, savedType, saveType, syncPhases } from "../src/review/phases";
import type { TaskType } from "../src/types";
import { config, fakeIo, hubTracker as fakeTracker, fakeTracker as nodeTracker, mirrors, noPr, phase, root, ticket, useTempRoot, web, windowsOut, worktree, writePhases, hubPass as pass, tenderFixture, prBranch, prRows } from "./helpers";
import { nodeSetup, PR, t1 } from "./lifecycle";

useTempRoot();

test("phases: validation rejects bad files", () => {
  expect(parsePhases(JSON.stringify([phase("a", "todo", { body: undefined })]))).toEqual([{ key: "a", title: "Do a", body: "", status: "todo" }]);
  const bad: unknown[] = [
    "not json",
    "{}",
    Array.from({ length: 21 }, (_, i) => phase(`p${i}`, "todo")),
    [phase("Bad_Key", "todo")],
    [phase("constructor", "todo"), phase("constructor", "done")],
    [phase("a", "blocked")],
    [phase("a", ["done"])],
    [phase("-a", "todo")],
    [phase("a", "todo", { title: "" })],
    [phase("a", "todo", { title: "x".repeat(121) })],
    [phase("a", "todo", { title: "two\nlines" })],
    [phase("a", "todo", { title: "\u202e\u200b \u2066" })],
    [phase("a", "todo", { body: "x".repeat(4001) })],
    [phase("a", "todo", { body: "\u001b[2J" })],
    [phase("a", "todo", { id: "42" })],
    [null],
  ];
  for (const b of bad) expect(() => parsePhases(typeof b === "string" ? b : JSON.stringify(b))).toThrow();
});

const step = (title: string, status: unknown, over: object = {}) => ({ title, status, ...over });

test("phases: valid steps are kept; a bad steps list is dropped from its phase, which stands with the rest of the file", () => {
  const steps = [step(" Build ", "done"), step("Review", "in-progress"), step("Fix", "todo")];
  expect(parsePhases(JSON.stringify([phase("a", "in-progress", { steps }), phase("b", "todo")]))).toEqual([
    { key: "a", title: "Do a", body: "b", status: "in-progress", steps: [{ title: "Build", status: "done" }, { title: "Review", status: "in-progress" }, { title: "Fix", status: "todo" }] },
    { key: "b", title: "Do b", body: "b", status: "todo" },
  ]);
  expect(parsePhases(JSON.stringify([phase("a", "todo")]))[0]).not.toHaveProperty("steps");
  expect(parsePhases(JSON.stringify([phase("a", "todo", { steps: [] })]))[0]!.steps).toEqual([]);
  expect(parsePhases(JSON.stringify([phase("a", "todo", { steps: Array.from({ length: MAX_STEPS }, (_, i) => step(`S${i}`, "todo")) })]))[0]!.steps).toHaveLength(MAX_STEPS);
  expect(parsePhases(JSON.stringify([phase("a", "todo", { steps: [step("x".repeat(80), "todo")] })]))[0]!.steps).toHaveLength(1);
  const bad: unknown[] = [
    Array.from({ length: MAX_STEPS + 1 }, (_, i) => step(`S${i}`, "todo")),
    [step("Build", "todo", { key: "build" })],
    [step("Build", "blocked")],
    [step("x".repeat(81), "todo")],
    [step(" ", "todo")],
    [step("\u202e\u200b \u2066", "todo")],
    [step("two\nlines", "todo")],
    [{ title: 7, status: "todo" }],
    [null],
    "Build",
    { title: "Build", status: "todo" },
  ];
  for (const steps of bad) expect(parsePhases(JSON.stringify([phase("a", "done", { steps }), phase("b", "todo")]))).toEqual([{ key: "a", title: "Do a", body: "b", status: "done" }, { key: "b", title: "Do b", body: "b", status: "todo" }]);
});

test("phases: a malformed step leaves progress, mirroring and the WIP push working", async () => {
  const dir = join(root, "acme/web");
  writePhases("gh-1", [phase("a", "done", { steps: [step("Build", "nope")] }), phase("b", "in-progress", { steps: [step("Build", "done"), step("Review", "in-progress")] })]);
  expect(phaseProgress(dir, "gh-1")).toEqual({
    done: 1,
    total: 2,
    items: [
      { key: "a", title: "Do a", status: "done", startedAt: null, endedAt: null },
      { key: "b", title: "Do b", status: "in-progress", startedAt: null, endedAt: null, steps: [{ title: "Build", status: "done" }, { title: "Review", status: "in-progress" }] },
    ],
  });
  const { sent, worker } = sink();
  mirrors("gh-1");
  await syncPhases(mirrored(), fakeIo().io, dir, false, worker);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ a: "in-progress", b: "in-progress" });
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const tip = "b".repeat(40);
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a.includes("rev-list") ? { out: a.includes("HEAD") ? "" : `${"c".repeat(40)}\n` } : a.includes("for-each-ref") ? { out: `${tip}\n` } : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect(cmds.filter((x) => x.includes(" push origin refs/heads/agent/gh-1:refs/heads/agent/gh-1"))).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.pushed"), "utf8"))).toEqual(["a"]);
});

test("phases: a file with steps reads up to the 64 KiB cap and not past it", () => {
  const dir = join(root, "acme/web");
  const file = (bodyLen: number) => JSON.stringify(Array.from({ length: 16 }, (_, i) => phase(`p${i}`, "todo", { body: "x".repeat(bodyLen), steps: Array.from({ length: MAX_STEPS }, (_, j) => step(`Step ${j}`, "todo")) })));
  let len = 3000;
  while (Buffer.byteLength(file(len + 1)) <= 64 * 1024) len++;
  writePhases("gh-1", file(len));
  expect(Buffer.byteLength(file(len))).toBeLessThanOrEqual(64 * 1024);
  expect(phaseProgress(dir, "gh-1")?.items.every((p) => p.steps?.length === MAX_STEPS)).toBe(true);
  writePhases("gh-1", file(len + 1));
  expect(phaseProgress(dir, "gh-1")).toBeNull();
});

test("phases: created once, status synced forward only, survives restart", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "todo")]);
  mirrors("gh-1");
  await pass(c, io, () => tr, tenderFixture());
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["create gh-1 gh-1: Do a", "set sub-1 in-progress", "create gh-1 gh-1: Do b"]);
  calls.length = 0;
  writePhases("gh-1", [phase("a", "todo"), phase("b", "done"), phase("c", "todo")]);
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["set sub-3 in-progress", "create gh-1 gh-1: Do c"]);
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.phases.json"), "utf8"))).toEqual({ a: "in-progress", b: "in-progress", c: "todo" });
  expect(existsSync(join(root, "acme/web/gh-1.phases.json.tmp"))).toBe(false);
});

test("phases: done is held at in-progress until the PR exists, then closed before review", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  let prs = prRows();
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : prBranch(a) ? prs : undefined));
  writePhases("gh-1", [phase("a", "done")]);
  mirrors("gh-1");
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["create gh-1 gh-1: Do a", "set sub-1 in-progress"]);
  prs = prRows("https://pr/1");
  await pass(c, io, () => tr, tenderFixture());
  expect(calls.slice(2)).toEqual(["set sub-1 done", "review gh-1 PR: https://pr/1"]);
});

test("phases: a sub-ticket created before a lost sidecar write is adopted by its marker, not duplicated; an unmarked one never is", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-unmarked", title: "gh-1: Do b" }, { ref: "sub-old", title: "gh-1: Do a", body: "tender-phase: a" });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "todo")]);
  mirrors("gh-1");
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["set sub-old in-progress", "create gh-1 gh-1: Do b"]);
});

test("phases: same-titled phases adopt by key marker, never each other's sub-ticket", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-b", title: "gh-1: Same", body: "b\n\ntender-phase: b" });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress", { title: "Same" }), phase("b", "todo", { title: "Same" })]);
  mirrors("gh-1");
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["create gh-1 gh-1: Same", "set sub-1 in-progress"]);
  expect(subs.at(-1)!.body).toBe("b\n\ntender-phase: a");
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.phases.json"), "utf8"))).toEqual({ a: "in-progress", b: "todo" });
});

test("phases: only the last body line is the key marker", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-b", title: "gh-1: Same", body: "```\ntender-phase: a\n```\n\ntender-phase: b\n" });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "todo", { title: "Same", body: "  indented" }), phase("b", "todo", { title: "Same" })]);
  mirrors("gh-1");
  await pass(c, io, () => tr, tenderFixture());
  expect(calls).toEqual(["create gh-1 gh-1: Same"]);
  expect(subs[1]!.body).toBe("  indented\n\ntender-phase: a");
});

test("phases: bad or symlinked file is logged and the parent still moves to review", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1", "acme/web/gh-2", "acme/web/gh-3"]) : prBranch(a) ? prRows(`https://pr/${prBranch(a)!.replace("agent/gh-", "")}`) : undefined));
  writePhases("gh-1", "x".repeat(70 * 1024));
  worktree("gh-2");
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/phases.json"), JSON.stringify([phase("a", "todo")]));
  mkdirSync(join(root, "acme/web/gh-2/.tender"));
  symlinkSync(join(root, "outside"), join(root, "acme/web/gh-2/.tender/run"));
  writePhases("gh-3", "[]");
  rmSync(join(root, "acme/web/gh-3/.tender/run/phases.json"));
  symlinkSync(join(root, "outside/phases.json"), join(root, "acme/web/gh-3/.tender/run/phases.json"));
  for (const id of ["gh-1", "gh-2", "gh-3"]) mirrors(id);
  await pass(c, io, () => tr, tenderFixture());
  expect(logs.some((l) => l.includes("phases gh-1 failed: phases.json: must be a regular file"))).toBe(true);
  expect(logs.some((l) => l.includes("phases gh-2 failed: .tender/run must be a directory, not a symlink"))).toBe(true);
  expect(logs.some((l) => l.includes("phases gh-3 failed: phases.json: must be a regular file, not a symlink"))).toBe(true);
  expect(calls).toEqual([1, 2, 3].map((n) => `review gh-${n} PR: https://pr/${n}`));
});

test("phases: a bad file is logged once per write of it, naming the entry and field", async () => {
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  const poll = () => pass(config(), io, () => tr, tenderFixture());
  const file = join(root, "acme/web/gh-1/.tender/run/phases.json");
  const bad = () => logs.filter((l) => l.includes("phases[") || l.includes("phases.json: "));
  writePhases("gh-1", JSON.stringify([phase("a", "todo"), phase("b", "todo", { title: "x".repeat(121) })]));
  utimesSync(file, 1000, 1000);
  await poll();
  await poll();
  expect(bad()).toEqual(["[tender] phases gh-1 failed: phases[1].title: must be one line of 1-120 characters"]);
  writePhases("gh-1", "{");
  utimesSync(file, 2000, 2000);
  await poll();
  await poll();
  expect(bad().slice(1)).toEqual(["[tender] phases gh-1 failed: phases.json: must be JSON"]);
});

test("phases: start git-ignores .tender/run; cleanup removes the sidecar", async () => {
  const c = config();
  const { tr } = fakeTracker({ ready: [ticket(1)], done: ["gh-2"] });
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.phases.json"), "{}");
  writeFileSync(join(root, "acme/web/gh-2.phase-times.json"), "{}");
  const { io } = fakeIo(noPr);
  await pass(c, io, () => tr, tenderFixture());
  expect(readFileSync(join(root, "acme/web/gh-1/.tender/run/.gitignore"), "utf8")).toBe("*\n");
  expect(existsSync(join(root, "acme/web/gh-2.phases.json"))).toBe(false);
  expect(existsSync(join(root, "acme/web/gh-2.phase-times.json"))).toBe(false);
});

test("phases: a feedback round's fresh clone drops the sidecar, so no progress shows until the round writes; its stable keys are sent once, and a later round re-sending them creates nothing", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const { tr, calls } = nodeTracker({ ready: [t1()] });
  h.db.run(`UPDATE tasks SET labels = '["type:planned"]' WHERE id = 1`);
  await a.run(tr);
  const dir = repoDir(a.cfg, "acme/web");
  const write = (ps: unknown[]) => writeFileSync(join(dir, "gh-1/.tender/run/phases.json"), JSON.stringify(ps));
  const openRound = (headSha: string) => {
    const conflict = { number: 7, url: PR, state: "open", base: "main", headSha, mergeState: "dirty", checks: [] } as unknown as Pr;
    const attempt = h.db.query<{ a: number }, []>("SELECT attempt_id AS a FROM tasks WHERE id = 1").get()!.a;
    return prFeedback(h.db, h.now, fakeIo(() => undefined).io, { id: 1, slug: "acme/web", attempt }, web(config()), conflict, { rounds: async () => 3 });
  };
  const keys = () => h.db.query<{ n: number }, []>("SELECT count(DISTINCT json_extract(payload, '$.key')) AS n FROM outbox WHERE op = 'phase'").get()!.n;
  const roundPhases = [phase("feedback", "done"), phase("review", "done", { title: "Skipped review: no reviewer of another family" })];
  write([phase("plan", "done")]);
  a.live.wins = ["acme/web/gh-1"];
  a.live.pr = PR;
  await a.run(tr);
  a.live.wins = [];
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ plan: "done" });
  expect(await openRound("a")).toBe("round");
  await a.run(tr);
  expect(a.starts()).toBe(2);
  expect(readFileSync(join(dir, "gh-1.prompt.md"), "utf8")).toContain("Record the round as phases `feedback` and, if those instructions have a review, `review`");
  expect(existsSync(join(dir, "gh-1.phases.json"))).toBe(false);
  expect(existsSync(join(dir, "gh-1.phase-times.json"))).toBe(false);
  expect(phaseProgress(dir, "gh-1")).toBeNull();
  calls.length = 0;
  const sent = a.fetched.length;
  write(roundPhases);
  a.live.wins = ["acme/web/gh-1"];
  await a.run(tr);
  await a.run(tr);
  expect(phaseProgress(dir, "gh-1")?.items.map((p) => p.title)).toEqual(["Do feedback", "Skipped review: no reviewer of another family"]);
  expect(a.fetched.slice(sent).filter((p) => p.endsWith("/artifacts"))).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ feedback: "done", review: "done" });
  expect(calls.filter((c) => c.startsWith("create "))).toEqual(["create gh-1 gh-1: Do feedback", "create gh-1 gh-1: Skipped review: no reviewer of another family"]);
  expect(keys()).toBe(3);
  writeFileSync(join(dir, "gh-1/.tender/run/pr.md"), "title\n\nbody\n");
  await a.run(tr);
  a.live.wins = [];
  expect(h.state()).toBe("in_review");
  expect(await openRound("b")).toBe("round");
  await a.run(tr);
  expect([a.starts(), existsSync(join(dir, "gh-1.phases.json"))]).toEqual([3, false]);
  calls.length = 0;
  write(roundPhases);
  a.live.wins = ["acme/web/gh-1"];
  await a.run(tr);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ feedback: "done", review: "done" });
  expect([calls.filter((c) => c.startsWith("create ") || c.startsWith("set ")), keys()]).toEqual([[], 3]);
});

test("phases: the keys a hub drops past its cap reach the runner's log through the worker", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const { tr } = nodeTracker({ ready: [t1()] });
  h.db.run(`UPDATE tasks SET labels = '["type:planned"]' WHERE id = 1`);
  await a.run(tr);
  const write = (ps: unknown[]) => writeFileSync(join(repoDir(a.cfg, "acme/web"), "gh-1/.tender/run/phases.json"), JSON.stringify(ps));
  const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => phase(`k${from + i}`, "todo"));
  a.live.wins = ["acme/web/gh-1"];
  write(keys(0, 20));
  await a.run(tr);
  write([...keys(0, 18), ...keys(20, 2)]);
  await a.run(tr);
  expect(a.logs).toContain("[tender] phases gh-1: the hub mirrors at most 20 phase keys a task, dropped: k20, k21");
});

test("phases: a restart in the kept clone keeps the sidecar", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const { tr } = nodeTracker({ ready: [t1()] });
  await a.run(tr);
  await a.run(tr);
  const dir = repoDir(a.cfg, "acme/web");
  writeFileSync(join(dir, "gh-1.phases.json"), '{"plan":"done"}');
  writeFileSync(join(dir, "gh-1.phase-times.json"), '{"plan":{"startedAt":1000,"endedAt":2000}}');
  writeFileSync(join(dir, "gh-1/.tender/run/phases.json"), JSON.stringify([phase("plan", "done", { steps: [{ title: "Draft", status: "done" }] })]));
  await a.run(tr);
  expect(a.starts()).toBe(2);
  expect(phaseProgress(dir, "gh-1")?.items[0]?.steps).toEqual([{ title: "Draft", status: "done" }]);
  expect(a.logs).toContain(`[tender] reuse ${join(dir, "gh-1")}`);
  expect(readFileSync(join(dir, "gh-1.phases.json"), "utf8")).toBe('{"plan":"done"}');
  expect(readFileSync(join(dir, "gh-1.phase-times.json"), "utf8")).toBe('{"plan":{"startedAt":1000,"endedAt":2000}}');
});

test("phases: a FIFO phases file is rejected without blocking the poller", async () => {
  const c = config();
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  worktree("gh-1");
  mirrors("gh-1");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", join(root, "acme/web/gh-1/.tender/run/phases.json")]).exitCode).toBe(0);
  await pass(c, io, () => tr, tenderFixture());
  expect(logs.some((l) => l.includes("phases gh-1 failed: phases.json: must be a regular file"))).toBe(true);
});

test("phaseProgress: agent file, sidecar fallback titled by key, invalid either way is null", () => {
  const dir = join(root, "acme/web");
  const side = (id: string, v: unknown) => writeFileSync(join(dir, `${id}.phases.json`), JSON.stringify(v));
  writePhases("gh-1", [phase("a", "done"), phase("b", "todo")]);
  side("gh-1", { z: "done" });
  expect(phaseProgress(dir, "gh-1")).toEqual({ done: 1, total: 2, items: [{ key: "a", title: "Do a", status: "done", startedAt: null, endedAt: null }, { key: "b", title: "Do b", status: "todo", startedAt: null, endedAt: null }] });
  worktree("gh-2");
  expect(phaseProgress(dir, "gh-2")).toBeNull();
  side("gh-2", { a: "done", b: "in-progress" });
  expect(phaseProgress(dir, "gh-2")).toEqual({ done: 1, total: 2, items: [{ key: "a", title: "a", status: "done", startedAt: null, endedAt: null }, { key: "b", title: "b", status: "in-progress", startedAt: null, endedAt: null }] });
  for (const bad of [{ a: { ref: "1", status: "done" } }, { a: "blocked" }, { "Bad key": "done" }, [], null]) {
    side("gh-2", bad);
    expect(phaseProgress(dir, "gh-2")).toBeNull();
  }
  writePhases("gh-3", "[not json");
  side("gh-3", { a: "done" });
  expect(phaseProgress(dir, "gh-3")).toBeNull();
});

const sink = () => {
  const sent: unknown[][] = [];
  return { sent, worker: { attach: async (...a: unknown[]) => void sent.push(a) } as any };
};
const mirrored = (phases = true) => ({ ...ticket(1), repo: "acme/web", hub: { system: "github", phases, filing: 0 } });

test("syncPhases: sends all phases once a phase is new or moved forward, done held at in-progress until final", async () => {
  const { sent, worker } = sink();
  const { io } = fakeIo();
  const dir = join(root, "acme/web");
  const ps = [phase("a", "done"), phase("b", "todo")];
  writePhases("gh-1", ps);
  mirrors("gh-1");
  await syncPhases(mirrored(), io, dir, false, worker);
  await syncPhases(mirrored(), io, dir, false, worker);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ a: "in-progress", b: "todo" });
  writePhases("gh-1", [phase("a", "todo"), phase("b", "todo")]);
  await syncPhases(mirrored(), io, dir, false, worker);
  writePhases("gh-1", ps);
  await syncPhases(mirrored(), io, dir, true, worker);
  await syncPhases(mirrored(), io, dir, true, worker);
  const want = parsePhases(JSON.stringify(ps));
  expect(sent).toEqual([["acme/web", "gh-1", "phases", { phases: want, final: false }], ["acme/web", "gh-1", "phases", { phases: want, final: true }]]);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phases.json"), "utf8"))).toEqual({ a: "done", b: "todo" });
});

test("syncPhases: nothing is sent or recorded when the hub mirrors no phases for the ticket's tracker, or a send fails", async () => {
  const { sent, worker } = sink();
  const dir = join(root, "acme/web");
  writePhases("gh-1", [phase("a", "done")]);
  mirrors("gh-1");
  await syncPhases(mirrored(false), fakeIo().io, dir, true, worker);
  await syncPhases({ ...ticket(1), repo: "acme/web" }, fakeIo().io, dir, true, worker);
  worker.attach = async () => Promise.reject(new Error("hub down"));
  await expect(syncPhases(mirrored(), fakeIo().io, dir, true, worker)).rejects.toThrow("hub down");
  expect(sent).toEqual([]);
  expect(existsSync(join(dir, "gh-1.phases.json"))).toBe(false);
});

test("syncPhases: only a type recorded with mirrorPhases mirrors; no key, no file or an unreadable file is false", async () => {
  const { sent, worker } = sink();
  const dir = join(root, "acme/web");
  const type = (v: string) => writeFileSync(join(dir, "gh-1.type"), v);
  writePhases("gh-1", [phase("a", "todo")]);
  await syncPhases(mirrored(), fakeIo().io, dir, false, worker);
  for (const v of [JSON.stringify({ name: "default", instructions: "default.md" }), JSON.stringify({ name: "x", instructions: "x.md", mirrorPhases: "yes" }), JSON.stringify({ mirrorPhases: true }), JSON.stringify({ instructions: "x.md", mirrorPhases: true }), JSON.stringify({ name: "x", mirrorPhases: true }), "{not json", JSON.stringify({ name: "x", instructions: "x.md", mirrorPhases: true, pad: "x".repeat(128 * 1024) })]) {
    type(v);
    await syncPhases(mirrored(), fakeIo().io, dir, false, worker);
  }
  expect([sent, existsSync(join(dir, "gh-1.phases.json"))]).toEqual([[], false]);
  mirrors("gh-1");
  await syncPhases(mirrored(), fakeIo().io, dir, false, worker);
  expect(sent).toHaveLength(1);
});

test("saveType: the largest valid merged types round-trip with their finding labels; labels too big for the file are logged and left out, the type kept", () => {
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  const typed = (n: number, label: string): TaskType[] => [...Array.from({ length: n }, (_, i) => ({ name: `t${i}`.padEnd(32, "x"), match: { labels: [label] }, instructions: "/p/x.md", output: "pr" as const })), { name: "default", instructions: "/p/default.md", output: "pr" }];
  const worst = typed(99, "\x01".repeat(100));
  const { io, logs } = fakeIo();
  saveType(io, join(dir, "gh-1.type"), { ...worst[0]!, mirrorPhases: true }, worst);
  expect(readFileSync(join(dir, "gh-1.type")).length).toBeGreaterThan(16 * 1024);
  const saved = savedType(dir, "gh-1")!;
  expect([saved.mirrorPhases, Object.keys(saved.labels).length, saved.labels[worst[98]!.name]]).toEqual([true, 99, "\x01".repeat(100)]);
  saveType(io, join(dir, "gh-2.type"), { ...worst[0]!, mirrorPhases: true }, typed(300, "\x01".repeat(100)));
  expect(savedType(dir, "gh-2")).toEqual({ name: worst[0]!.name, instructions: "/p/x.md", mirrorPhases: true, labels: {} });
  expect(logs.filter((l) => l.endsWith("findings are filed without a label"))).toHaveLength(1);
});

test("syncPhases: logs the phase keys the hub dropped past its cap", async () => {
  const dir = join(root, "acme/web");
  const { io, logs } = fakeIo();
  const worker = { attach: async () => ({ artifact_id: 1, dropped: ["b", "c"] }) } as any;
  writePhases("gh-1", [phase("a", "todo"), phase("b", "todo"), phase("c", "todo")]);
  mirrors("gh-1");
  await syncPhases(mirrored(), io, dir, false, worker);
  expect(logs).toContain("phases gh-1: the hub mirrors at most 20 phase keys a task, dropped: b, c");
});

test("syncPhases: a hub 400 is final: logged and recorded, so it is not sent every pass", async () => {
  const dir = join(root, "acme/web");
  const { io, logs } = fakeIo();
  let calls = 0;
  const worker = { attach: async () => (calls++, Promise.reject(Object.assign(new Error("hub: bad_request: T-1 holds at most 100 artifacts"), { status: 400 }))) } as any;
  writePhases("gh-1", [phase("a", "todo")]);
  mirrors("gh-1");
  await syncPhases(mirrored(), io, dir, false, worker);
  await syncPhases(mirrored(), io, dir, false, worker);
  expect([calls, logs.filter((l) => l.includes("phases gh-1: the hub refused it")).length]).toEqual([1, 1]);
});

test("phase timestamps: untimed done phases emit nothing, timed phases emit once, kept on backwards moves and without mirrorPhases", async () => {
  const dir = join(root, "acme/web");
  const recorded: unknown[][] = [];
  const { io } = fakeIo();
  io.event = (...args) => void recorded.push(args);
  worktree("gh-1");
  writeFileSync(join(dir, "gh-1.type"), JSON.stringify({ name: "bug", instructions: "bug.md" }));
  const { sent, worker } = sink();

  writePhases("gh-1", [phase("clarify", "todo"), phase("fix", "todo"), phase("review", "todo")]);
  await syncPhases({ ...ticket(1), repo: "acme/web" }, io, dir, false, worker, 1_000);
  expect(existsSync(join(dir, "gh-1.phase-times.json"))).toBe(false);

  writePhases("gh-1", [phase("clarify", "done"), phase("fix", "in-progress"), phase("review", "todo")]);
  await syncPhases({ ...ticket(1), repo: "acme/web" }, io, dir, false, worker, 2_000);
  expect(sent).toEqual([]);
  expect(existsSync(join(dir, "gh-1.phases.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phase-times.json"), "utf8"))).toEqual({
    clarify: { startedAt: null, endedAt: 2_000 },
    fix: { startedAt: 2_000 },
  });
  expect(phaseProgress(dir, "gh-1")?.items).toEqual([
    { key: "clarify", title: "Do clarify", status: "done", startedAt: null, endedAt: 2_000 },
    { key: "fix", title: "Do fix", status: "in-progress", startedAt: 2_000, endedAt: null },
    { key: "review", title: "Do review", status: "todo", startedAt: null, endedAt: null },
  ]);
  expect(recorded).toEqual([]);

  writePhases("gh-1", [phase("clarify", "in-progress"), phase("fix", "todo"), phase("review", "todo")]);
  await syncPhases({ ...ticket(1), repo: "acme/web" }, io, dir, false, worker, 5_000);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phase-times.json"), "utf8"))).toEqual({
    clarify: { startedAt: null, endedAt: 2_000 },
    fix: { startedAt: 2_000 },
  });
  expect(recorded).toEqual([]);

  writePhases("gh-1", [phase("clarify", "done"), phase("fix", "done"), phase("review", "in-progress")]);
  await syncPhases({ ...ticket(1), repo: "acme/web" }, io, dir, false, worker, 122_000);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phase-times.json"), "utf8"))).toEqual({
    clarify: { startedAt: null, endedAt: 2_000 },
    fix: { startedAt: 2_000, endedAt: 122_000 },
    review: { startedAt: 122_000 },
  });
  expect(recorded).toEqual([
    ["phase", "acme/web", "gh-1", { key: "fix", startedAt: 2_000, endedAt: 122_000, durationMs: 120_000, type: "bug" }, "fix:2000"],
  ]);

  writePhases("gh-1", [phase("clarify", "done"), phase("fix", "done"), phase("review", "done")]);
  recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir, parsePhases(readFileSync(join(dir, "gh-1/.tender/run/phases.json"), "utf8")), 100_000);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.phase-times.json"), "utf8")).review).toEqual({ startedAt: 122_000, endedAt: 122_000 });
  expect(recorded[1]).toEqual(["phase", "acme/web", "gh-1", { key: "review", startedAt: 122_000, endedAt: 122_000, durationMs: 0, type: "bug" }, "review:122000"]);
});

test("recordPhaseTimes: caps recorded keys per ticket across 60 polls of 20 renamed phases without exceeding size or re-emitting", () => {
  const dir = join(root, "acme/web");
  const recorded: unknown[][] = [];
  const { io } = fakeIo();
  io.event = (...args) => void recorded.push(args);
  worktree("gh-1");
  const mk = (key: string, status: PhaseStatus): Phase => ({ key, title: `Do ${key}`, body: "", status });

  let now = 1_000;
  for (let poll = 0; poll < 60; poll++) {
    const batch = Array.from({ length: MAX_PHASES }, (_, i) => mk(`p${poll}-${i}`, "in-progress"));
    recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir, batch, now);
    now += 1_000;
    recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir, batch.map((p) => ({ ...p, status: "done" as const })), now);
    now += 1_000;
  }

  recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir, ROUND_KEYS.map((k) => mk(k, "in-progress")), now);
  now += 5_000;
  recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir, [mk("p0-0", "done"), ...ROUND_KEYS.map((k) => mk(k, "done"))], now);

  const file = join(dir, "gh-1.phase-times.json");
  expect(statSync(file).size).toBeLessThan(64 * 1024);
  const stored = readPhaseTimes(dir, "gh-1");
  expect(Object.keys(stored)).toHaveLength(MAX_PHASES + ROUND_KEYS.length);
  expect(recorded).toHaveLength(MAX_PHASES + ROUND_KEYS.length);
  const emittedKeys = recorded.map((e) => (e[3] as { key: string }).key);
  expect(new Set(emittedKeys).size).toBe(emittedKeys.length);
  expect(emittedKeys).toEqual([...Array.from({ length: MAX_PHASES }, (_, i) => `p0-${i}`), ...ROUND_KEYS]);
});

test("readPhaseTimes: invalid, oversize or symlinked phase-times sidecar reads as empty without breaking phaseProgress", () => {
  const dir = join(root, "acme/web");
  writePhases("gh-1", [phase("a", "done"), phase("b", "in-progress")]);
  const f = join(dir, "gh-1.phase-times.json");
  const oversizeValid = `{"a":{"startedAt":1000}${" ".repeat(64 * 1024)}}`;
  for (const bad of [
    "{not json",
    "[]",
    JSON.stringify({ a: { startedAt: 100, endedAt: 50 } }),
    JSON.stringify({ a: { startedAt: "x" } }),
    JSON.stringify({ a: { startedAt: null } }),
    JSON.stringify({ a: {} }),
    JSON.stringify({ a: { startedAt: 100, endedAt: "x" } }),
    JSON.stringify({ a: { startedAt: 100, endedAt: null } }),
    JSON.stringify({ Bad_Key: { startedAt: 100 } }),
    JSON.stringify({ a: { startedAt: 100, extra: 1 } }),
    oversizeValid,
  ]) {
    writeFileSync(f, bad);
    expect({ ...readPhaseTimes(dir, "gh-1") }).toEqual({});
    expect(phaseProgress(dir, "gh-1")?.items).toEqual([
      { key: "a", title: "Do a", status: "done", startedAt: null, endedAt: null },
      { key: "b", title: "Do b", status: "in-progress", startedAt: null, endedAt: null },
    ]);
  }
  writeFileSync(f, JSON.stringify({ a: { startedAt: null, endedAt: 200 }, b: { startedAt: 100 } }));
  expect({ ...readPhaseTimes(dir, "gh-1") }).toEqual({ a: { startedAt: null, endedAt: 200 }, b: { startedAt: 100 } });
  expect(phaseProgress(dir, "gh-1")?.items).toEqual([
    { key: "a", title: "Do a", status: "done", startedAt: null, endedAt: 200 },
    { key: "b", title: "Do b", status: "in-progress", startedAt: 100, endedAt: null },
  ]);
  const outside = join(root, "outside-times.json");
  writeFileSync(outside, JSON.stringify({ a: { startedAt: 100, endedAt: 200 } }));
  rmSync(f);
  symlinkSync(outside, f);
  expect({ ...readPhaseTimes(dir, "gh-1") }).toEqual({});
});
