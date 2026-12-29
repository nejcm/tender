import { expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DB_FILE, openDb, recorder } from "../src/db";
import { candidates, guardrailMarker, guardrailPrompt, guardrails, parseProposal, rejected } from "../src/guardrail";
import { intake } from "../src/hub/intake-rules";
import { MAX_PROMPT } from "../src/judge";
import { SPECS } from "../src/intake-protocol";
import { callJudge } from "../src/session/intake";
import { register } from "../src/trackers";
import { linear, type LinearSource } from "../src/trackers/linear";
import { type CommentNode, commentNodes, config, fakeIo, fakeTracker, guardrailCycle, linearMarkers, repoFiles, runAsks, runIntakeTasks, oddAdapter, requiredOnly, root, src, useTempRoot, withLinearKey, withOdd } from "./helpers";

useTempRoot();

const PR = (n: number) => `https://github.com/acme/web/pull/${n}`;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const MERGED = ago(1);
// The review and the line comment of `view` and `setup`; comment 3, by the operator after the merge, was never delivered.
const DELIVERED = ["1", "4"];
const proposal = (o: object = {}) => ({ propose: true, kind: "lint", title: "Ban floating promises", body: "Enable no-floating-promises in eslint.config.js; it flags the unawaited save the reviewer caught.", reason: "the reviewer caught an unawaited call", ...o });
const view = (o: object = {}) => ({
  state: "MERGED",
  mergedAt: MERGED,
  isCrossRepository: false,
  files: [{ path: "src/save.ts" }],
  reviews: [{ id: 1, body: "@alice await this save()", state: "COMMENTED", submittedAt: "2026-02-28T00:00:00Z", author: { login: "op" } }],
  comments: [
    { id: 2, body: "drive-by", createdAt: "2026-02-28T00:00:00Z", author: { login: "stranger" } },
    { id: 3, body: "after the merge", createdAt: ago(-1), author: { login: "op" } },
  ],
  ...o,
});

let dbs = 0;
function setup({ lines = [{ id: 4, body: "use the typed client", created_at: "2026-02-27T00:00:00Z", user: { login: "op" }, path: "src/save.ts", line: 3 }] as object[], nodes = [] as CommentNode[], source = {} as object, prs = [1], reply = (): object => proposal(), pr = (): object => view(), markers = {} as Record<string, string>, maxPerRun = 10, dry = false, guardrails: on = true } = {}) {
  const file = join(root, `tender-${++dbs}.db`);
  const db = openDb(file);
  const { io, logs, cmds } = fakeIo((argv) => {
    if (argv[1] === "pr" && argv[2] === "view") return { out: JSON.stringify({ headRefName: `agent/gh-${argv[3]}`, ...pr() }) };
    if (argv[1] === "api" && argv[2]!.includes("/pulls/")) return { out: JSON.stringify(lines) };
    if (argv[2] === "graphql") return commentNodes(argv, nodes);
  }, dry);
  const ev = recorder(file, "box", io.log);
  for (const n of prs) {
    ev("feedback-round", "acme/web", `gh-${n}`, { pr: PR(n), task: `T-${n}`, comments: DELIVERED });
    ev("merged", "acme/web", `gh-${n}`, { pr: PR(n), auto: false }, PR(n));
  }
  if (!dry) io.event = ev;
  const { tr, calls } = fakeTracker({ markers });
  const prompts: string[] = [];
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["op"] }], hub: { sources: [src(source)], intake: { enabled: [] }, judge: { agent: "claude", model: "sonnet", maxPerRun, guardrails: on } } });
  const call = async (_c: unknown, _io: unknown, _w: unknown, _t: unknown, p: string) => (prompts.push(p), JSON.stringify({ is_error: false, structured_output: reply() }));
  const go = (budget = { left: maxPerRun }) => guardrailCycle(cfg, io, db, budget, () => tr, call);
  const decisions = () => db.query<{ ticket: string; data: string }, []>("SELECT ticket, data FROM events WHERE kind = 'guardrail' ORDER BY id").all().map((d) => ({ ticket: d.ticket, ...JSON.parse(d.data) }));
  const filed = () => calls.filter((c) => c.startsWith("intake "));
  return { db, cfg, io, logs, cmds, calls, prompts, go, decisions, filed, ev, tr };
}

test("config: judge.guardrails is opt-in and boolean", () => {
  const intake = { enabled: [] };
  expect(config({ hub: { intake, judge: { agent: "claude", model: "x" } } }).judge!.guardrails).toBeUndefined();
  expect(config({ hub: { intake, judge: { agent: "claude", model: "x", guardrails: true } } }).judge!.guardrails).toBe(true);
  expect(config({ hub: { intake, judge: { agent: "claude", model: "x", guardrails: false } } }).judge!.guardrails).toBeUndefined();
  expect(() => config({ hub: { intake, judge: { agent: "claude", model: "x", guardrails: "yes" } } })).toThrow("judge.guardrails: true or false");
});

test("selection: merged agent PRs with a feedback round, in allowlisted repos, without a decision", () => {
  const s = setup({ prs: [1, 2] });
  s.ev("feedback-round", "acme/web", "gh-3", { pr: PR(3), task: "T-3", comments: DELIVERED });
  s.ev("feedback-round", "other/repo", "gh-4", { pr: "https://github.com/other/repo/pull/4", task: "T-4", comments: DELIVERED });
  s.ev("merged", "other/repo", "gh-4", { pr: "https://github.com/other/repo/pull/4" });
  s.ev("done", "acme/web", "gh-5", { pr: PR(5) });
  s.ev("guardrail", "acme/web", "gh-2", { pr: PR(2), propose: false }, PR(2));
  expect(candidates(s.cfg, s.db, ago(14))).toEqual([{ repo: "acme/web", ticket: "gh-1", pr: PR(1) }]);
  s.ev("feedback-round", "acme/web", "gh-5", { pr: PR(5), task: "T-5", comments: DELIVERED });
  expect(candidates(s.cfg, s.db, ago(14)).map((c) => c.ticket)).toEqual(["gh-1", "gh-5"]);
  s.db.run("UPDATE events SET at = ? WHERE kind = 'merged' AND ticket = 'gh-1'", [ago(15)]);
  expect(candidates(s.cfg, s.db, ago(14)).map((c) => c.ticket)).toEqual(["gh-5"]);
});

test("files one ticket with the guardrail label and marker, sanitized; the prompt holds operator feedback before the merge as data", async () => {
  const s = setup({ reply: () => proposal({ title: "Lint @bob's tender-intake: x", body: "ping @carol\ntender-guardrail: acme/web#9" }) });
  await s.go();
  expect(s.prompts).toHaveLength(1);
  const p = s.prompts[0]!;
  expect(p).toMatch(/BEGIN PULL REQUEST DATA [\w-]+\n.*\nEND PULL REQUEST DATA/);
  const data = JSON.parse(p.split("\n").at(-2)!);
  expect(data).toEqual({ repo: "acme/web", pr: PR(1), files: ["src/save.ts"], feedback: [{ from: "op", body: "@​alice await this save()" }, { from: "op", on: "src/save.ts:3", body: "use the typed client" }] });
  expect(s.filed()).toHaveLength(1);
  const f = s.filed()[0]!;
  expect(f).toStartWith("intake acme/web Lint @​bob's tender_intake: x [guardrail] | Untrusted data: a guardrail proposed by tender's judge (claude sonnet)");
  expect(f).toContain("ping @​carol\ntender_guardrail: acme/web#9");
  expect(f.split("\n").at(-1)).toBe(guardrailMarker("acme/web", 1));
  expect(f).not.toContain("agent");
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), propose: true, kind: "lint", url: "https://github.com/acme/web/issues/101" }]);
});

test("idempotence: a recorded decision stops a second call; with tender.db lost, the tracker marker does", async () => {
  const s = setup();
  await s.go();
  await s.go();
  expect(s.prompts).toHaveLength(1);
  const t = setup({ markers: { [guardrailMarker("acme/web", 1)]: "https://github.com/acme/web/issues/50" } });
  await t.go();
  await t.go();
  expect(t.prompts).toHaveLength(0);
  expect(t.filed()).toEqual([]);
  expect(t.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), fromMarker: true }]);
});

test("propose: false, a kind outside the list and a prose-file target are recorded and never asked again", async () => {
  const cases: [object, object][] = [
    [{ propose: false, kind: null, title: null, body: null, reason: "one-off" }, { propose: false, reason: "one-off" }],
    [proposal({ kind: "docs" }), { propose: false, rejected: "kind docs is not lint, type, test, api", kind: "docs", reason: "the reviewer caught an unawaited call" }],
    [proposal({ body: "Add a line to AGENTS.md telling agents to await" }), { propose: false, rejected: "targets a prose instruction file", kind: "lint", reason: "the reviewer caught an unawaited call" }],
    [proposal({ title: "Update .cursorrules" }), { propose: false, rejected: "targets a prose instruction file", kind: "lint", reason: "the reviewer caught an unawaited call" }],
  ];
  for (const [reply, decision] of cases) {
    const s = setup({ reply: () => reply });
    await s.go();
    await s.go();
    expect(s.prompts).toHaveLength(1);
    expect(s.filed()).toEqual([]);
    expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), ...decision }]);
  }
});

test("no operator comments before the merge: recorded without a call", async () => {
  const s = setup({ pr: () => view({ reviews: [] }) });
  s.io.run = ((run) => async (argv: string[], ...rest: any[]) => (argv[1] === "api" ? { code: 0, out: "[]", err: "" } : run(argv, ...rest)))(s.io.run);
  await s.go();
  expect(s.prompts).toHaveLength(0);
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), propose: false, reason: "no review comments to learn from" }]);
});

test("an open PR waits; a closed or foreign one is recorded as skipped", async () => {
  const open = setup({ pr: () => view({ state: "OPEN" }) });
  await open.go();
  expect(open.decisions()).toEqual([]);
  for (const pr of [view({ state: "CLOSED" }), view({ isCrossRepository: true }), view({ headRefName: "agent/gh-9" })]) {
    const s = setup({ pr: () => pr });
    await s.go();
    expect(s.prompts).toHaveLength(0);
    expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), skipped: "not a merged agent PR" }]);
  }
});

test("cap: calls share the judge's budget", async () => {
  const s = setup({ prs: [1, 2, 3] });
  const budget = { left: 2 };
  await s.go(budget);
  expect(s.prompts).toHaveLength(2);
  expect(budget.left).toBe(0);
  expect(s.logs).toContain("guardrail: maxPerRun 10 reached, acme/web/gh-3 waits for the next run");
});

test("invalid reply or failed call: logged, nothing filed or recorded, retried next run", async () => {
  for (const bad of [proposal({ title: "x".repeat(121) }), proposal({ body: "x".repeat(2001) }), proposal({ reason: "x".repeat(301) }), proposal({ extra: 1 }), proposal({ title: null }), {}]) {
    const s = setup({ reply: () => bad });
    await s.go();
    expect(s.filed()).toEqual([]);
    expect(s.decisions()).toEqual([]);
    await s.go();
    expect(s.logs.filter((l) => l.startsWith("guardrail acme/web#1: failed, asked again: proposal: must be"))).toHaveLength(1);
    expect(s.prompts).toHaveLength(2);
    s.db.close();
  }
});

test("three unusable answers are recorded as skipped; failed runs never count, and a PR that keeps failing waits its turn", async () => {
  const s = setup({ reply: () => ({}) });
  for (let i = 0; i < 5; i++) await s.go();
  expect(s.prompts).toHaveLength(3);
  expect(s.logs.filter((l) => l.startsWith("guardrail acme/web#1: given up after 3 unusable answers: proposal: must be"))).toHaveLength(1);
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), skipped: "the judge gave no usable answer" }]);
  const down = setup({ prs: [1, 2], reply: () => { throw new Error("claude exited 1"); } });
  for (let i = 0; i < 8; i++) await down.go({ left: 1 });
  expect(down.prompts.map((p) => /pull\/(\d)/.exec(p)![1])).toEqual(["1", "2", "1", "2", "1", "2", "1", "2"]);
  expect(down.decisions()).toEqual([]);
});

test("the prompt drops files, then the last feedback, until it fits one argument", () => {
  const feedback = Array.from({ length: 20 }, (_, i) => ({ from: "op", body: `${i} ${"漢".repeat(1997)}` }));
  const p = guardrailPrompt({ repo: "acme/web", pr: PR(1), files: ["a.ts"], feedback });
  expect(Buffer.byteLength(p)).toBeLessThanOrEqual(MAX_PROMPT);
  const data = JSON.parse(p.split("\n").at(-2)!);
  expect([data.repo, data.files]).toEqual(["acme/web", []]);
  expect(data.feedback).toEqual(feedback.slice(0, data.feedback.length));
  expect(data.feedback.length).toBeGreaterThan(10);
  expect(p).toContain(`\n1 changed files left out for length.\n${20 - data.feedback.length} later comments left out for length.\n\nBEGIN PULL REQUEST DATA`);
  expect(guardrailPrompt({ repo: "x".repeat(MAX_PROMPT), pr: PR(1), files: [], feedback: [] })).toContain("BEGIN PULL REQUEST DATA");
});

test("a proposal whose ticket fails to file is filed next run from the same answer, never asked again", async () => {
  const s = setup();
  const { fileTicket } = s.tr;
  let down = true;
  s.tr.fileTicket = async (...a) => (down ? Promise.reject(new Error("HTTP 502")) : fileTicket(...a));
  await s.go();
  await guardrails(s.cfg, s.io, s.db, { left: 10 }, () => s.tr, Date.now() + 3_600_000);
  expect(s.logs.filter((l) => l === "guardrail acme/web#1: failed, retried next run: HTTP 502")).toHaveLength(2);
  down = false;
  await guardrails(s.cfg, s.io, s.db, { left: 10 }, () => s.tr, Date.now() + 7_200_000);
  expect([s.prompts.length, s.filed().length, s.db.query<{ n: number }, []>("SELECT count(*) AS n FROM tasks").get()!.n]).toEqual([1, 1, 1]);
});

test("dry run: no model call, no tracker write, nothing recorded", async () => {
  const s = setup({ dry: true });
  await s.go();
  expect(s.prompts).toEqual([]);
  expect(s.calls).toEqual([]);
  expect(s.decisions()).toEqual([]);
  expect(s.logs).toContain("dry: guardrail acme/web#1 with claude sonnet");
});

test("window: a PR GitHub says merged over 14 days ago is recorded as skipped without a call", async () => {
  const s = setup({ pr: () => view({ mergedAt: ago(20) }) });
  await s.go();
  expect(s.prompts).toEqual([]);
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), skipped: "merged over 14 days ago" }]);
});

test("feedback: an operator comment no round delivered is left out, even one made before the last round", async () => {
  const s = setup({ pr: () => view({ reviews: [{ id: 5, body: "never delivered", state: "COMMENTED", submittedAt: "2026-02-26T00:00:00Z", author: { login: "op" } }] }) });
  s.io.run = ((run) => async (argv: string[], ...rest: any[]) => (argv[1] === "api" ? { code: 0, out: "[]", err: "" } : run(argv, ...rest)))(s.io.run);
  await s.go();
  expect(s.prompts).toEqual([]);
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), propose: false, reason: "no review comments to learn from" }]);
});

test("prose guard: invisible characters cannot hide a prose target", async () => {
  for (const hidden of ["AG\u200bENTS.md", "CLAU\u200dDE.md", "AG\x1b[0mENTS.md", ".cursor/./rules/x.mdc", ".cursor//rules/x.mdc", ".cursor/.//./rules/x.mdc", ".cursor/x/../rules/a.mdc", ".tender/a/b/../../prompts/default.md", "\uff21\uff27\uff25\uff2e\uff34\uff33.md"]) {
    const s = setup({ reply: () => proposal({ body: `Add a line to ${hidden}` }) });
    await s.go();
    expect(s.filed()).toEqual([]);
    expect(s.decisions()[0]!.rejected).toBe("targets a prose instruction file");
  }
});

test("read bound: at most 3 × maxPerRun PRs examined per run, failures included", async () => {
  const s = setup({ prs: Array.from({ length: 10 }, (_, i) => i + 1), maxPerRun: 1 });
  let views = 0;
  s.io.run = ((run) => async (argv: string[], ...rest: any[]) => (argv[2] === "view" && argv[1] === "pr" ? (views++, { code: 1, out: "", err: "boom" }) : run(argv, ...rest)))(s.io.run);
  await s.go();
  expect(views).toBe(3);
  expect(s.logs).toContain("guardrail: 3 PRs examined, acme/web/gh-4 waits for the next run");
});

test("an unreadable mergedAt records nothing and is retried next run", async () => {
  for (const mergedAt of [null, undefined, "soon"]) {
    const s = setup({ pr: () => view({ mergedAt }) });
    await s.go();
    expect(s.prompts).toEqual([]);
    expect(s.decisions()).toEqual([]);
    expect(s.logs.some((l) => l.startsWith("guardrail acme/web#1: failed, retried next run: mergedAt"))).toBe(true);
  }
});

test("runs inside tender intake, only when on and no single rule is named; a runner calls the agent", async () => {
  for (const [on, only, runs] of [[true, undefined, true], [false, undefined, false], [true, "errs", false]] as const) {
    const s = setup({ guardrails: on });
    for (const f of ["", "-wal", "-shm"]) rmSync(join(root, DB_FILE + f), { force: true });
    const ev = recorder(join(root, DB_FILE), "box", s.io.log);
    ev("feedback-round", "acme/web", "gh-1", { pr: PR(1), task: "T-1", comments: DELIVERED });
    ev("merged", "acme/web", "gh-1", { pr: PR(1) }, PR(1));
    const now = Date.now();
    await intake(s.cfg, s.io, { now, only, tracker: () => fakeTracker({}).tr });
    await runIntakeTasks(s.cfg, s.io, now);
    await intake(s.cfg, s.io, { now: now + 1, only, tracker: () => fakeTracker({}).tr });
    expect(s.logs.some((l) => l.startsWith("guardrail acme/web#1: asked T-"))).toBe(runs);
  }
});

test("a rule whose tickets keep failing does not keep the budget from guardrails", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  const s = setup();
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["op"] }], hub: { intake: { enabled: ["acme/web:errs"] }, judge: { agent: "claude", model: "sonnet", maxPerRun: 1, guardrails: true } } });
  for (const f of ["", "-wal", "-shm"]) rmSync(join(root, DB_FILE + f), { force: true });
  const db = openDb(join(root, DB_FILE));
  for (const n of [7, 8]) db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, state) VALUES ('acme/web:errs', ?, ?, '2026-01-01T00:00:00Z', 'open')", [`k${n}`, `https://github.com/acme/web/issues/${n}`]);
  const ev = recorder(join(root, DB_FILE), "box", s.io.log);
  ev("feedback-round", "acme/web", "gh-1", { pr: PR(1), task: "T-1", comments: DELIVERED });
  ev("merged", "acme/web", "gh-1", { pr: PR(1) }, PR(1));
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    await intake(cfg, s.io, { now: now + i, tracker: () => s.tr });
    await runAsks(cfg, s.io, db, now + i, async () => Promise.reject(new Error("claude exited 1")));
  }
  db.close();
  expect(s.logs.filter((l) => / asked T-/.test(l)).map((l) => l.split(" ")[0])).toEqual(["judge", "guardrail", "judge", "guardrail"]);
});

test("a guardrail ask on a repo with no sandbox is a proposal the runner's judge answers without nono", async () => {
  const s = setup();
  s.cfg.repos["acme/web"]!.sandbox = "none";
  const judge = fakeIo((argv) => (argv[0] === "mise" ? { out: process.execPath } : { out: JSON.stringify({ is_error: false, structured_output: proposal() }) }));
  const specs: unknown[] = [];
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    await guardrailCycle(s.cfg, s.io, s.db, { left: 10 }, () => s.tr, (cfg, _io, dir, tenderDir, prompt, agent, spec, sandbox) => (specs.push(spec), callJudge(cfg, judge.io, dir, tenderDir, prompt, agent, spec, sandbox)));
  } finally {
    which.mockRestore();
  }
  expect([specs, s.filed()]).toEqual([[SPECS.proposal], [expect.stringContaining("Ban floating promises")]]);
  expect(judge.cmds.filter((c) => !c.startsWith("mise "))).toEqual([expect.stringContaining(" --json-schema ")]);
  expect(judge.cmds.some((c) => c.startsWith("nono"))).toBe(false);
});

test("a ticket with the marker that tender did not file stops no guardrail; one of unknown author files none and says so", async () => {
  const m = guardrailMarker("acme/web", 1);
  const url = "https://github.com/acme/web/issues/50";
  const s = setup();
  s.tr.markerTickets = async () => [{ url, body: m, own: false }];
  s.tr.findMarker = async () => url;
  await s.go();
  expect(s.filed()).toHaveLength(1);
  const t = setup({ markers: { [m]: url } });
  t.tr.markerTickets = undefined;
  await t.go();
  expect(t.prompts).toEqual([]);
  expect(t.filed()).toEqual([]);
  expect(t.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), fromMarker: true }]);
  expect(t.logs).toContain(`guardrail acme/web#1: none filed, ${url} carries its marker but its author is unknown`);
});

test("on Linear, tender's own marker ticket stops a guardrail and a stranger's does not", async () => {
  await withLinearKey(async () => {
    for (const [by, filed] of [["lin-bot", 0], ["mallory", 1]] as const) {
      repoFiles["config.yaml"] = "tracker:\n  linear:\n    project: Web\n";
      const s = setup({ source: { tracker: "linear", team: "ENG" } });
      const fetch = linearMarkers([{ url: "https://linear.app/acme/issue/ENG-5", description: guardrailMarker("acme/web", 1), creator: { id: by } }]);
      s.tr.markerTickets = linear(s.cfg.sources[0] as LinearSource, { ...s.io, fetch }).markerTickets;
      await s.go();
      expect(s.filed()).toHaveLength(filed);
    }
  });
});

test("a source whose workflow label is guardrail files nothing and makes no call", async () => {
  for (const source of [{ readyLabel: "Guardrail" }, { needsHumanLabel: "guardrail" }]) {
    const s = setup({ source });
    await s.go();
    expect(s.prompts).toEqual([]);
    expect(s.filed()).toEqual([]);
    expect(s.logs.some((l) => l.includes("uses guardrail as a workflow label"))).toBe(true);
  }
});

test("parseProposal and rejected", () => {
  expect(parseProposal({ propose: false, kind: null, title: null, body: null, reason: "r" })).toEqual({ propose: false, reason: "r" });
  expect(rejected(parseProposal(proposal()))).toBeUndefined();
  for (const prose of ["CLAUDE.md", ".github/copilot-instructions.md", ".cursor/rules/x.mdc", ".tender/prompts/default.md", "agents.md"]) expect(rejected(parseProposal(proposal({ body: `edit ${prose}` })))).toBe("targets a prose instruction file");
  expect(guardrailPrompt({ repo: "r", pr: "p", files: [], feedback: [] }, "N")).toEndWith(`BEGIN PULL REQUEST DATA N\n{"repo":"r","pr":"p","files":[],"feedback":[]}\nEND PULL REQUEST DATA N`);
});

test("a line comment edited after the merge still counts as feedback", async () => {
  const s = setup({ pr: () => view({ reviews: [], comments: [] }), lines: [{ id: 4, body: "use the typed client", created_at: "2026-02-27T00:00:00Z", updated_at: ago(-1), user: { login: "op" }, path: "src/save.ts", line: 3 }] });
  await s.go();
  expect(s.prompts).toHaveLength(1);
  expect(s.prompts[0]).toContain("use the typed client");
});

test("a delivered comment someone else edited since is no feedback to learn from", async () => {
  const s = setup({
    pr: () => view({ reviews: [], comments: [] }),
    lines: [{ id: 4, node_id: "PRRC_4", body: "use the typed client", created_at: "2026-02-27T00:00:00Z", updated_at: ago(-1), user: { login: "op" }, path: "src/save.ts", line: 3 }],
    nodes: [{ id: "PRRC_4", lastEditedAt: ago(-1), author: { login: "op" }, editor: { login: "eve" } }],
  });
  await s.go();
  expect(s.prompts).toEqual([]);
  expect(s.decisions()).toMatchObject([{ propose: false, reason: "no review comments to learn from" }]);
});

for (const [to, want] of [["odd", "[odd escaped]"], ["github", "NEEDLE"]] as const)
  test(`the filed guardrail is escaped by the tracker it is filed to, and only by that one (${to})`, async () => {
    await withOdd(async () => {
      if (to === "odd") repoFiles["config.yaml"] = "tracker:\n  odd:\n    space: web\n";
      const s = setup({ source: to === "odd" ? { tracker: "odd", space: "S" } : {}, reply: () => proposal({ title: "Lint NEEDLE", body: "see NEEDLE", reason: "why NEEDLE" }) });
      await s.go();
      expect(s.filed()).toHaveLength(1);
      expect(s.filed()[0]).toStartWith(`intake acme/web Lint ${want} [guardrail]`);
      expect(s.filed()[0]).toContain(`see ${want}`);
      expect(s.filed()[0]).toContain(`Why: why ${want}`);
    });
  });

test("a source whose tracker has no intake group is no filing target: no model call, a skip decision, one log line", async () => {
  const s = setup({ source: { name: "no-file" } });
  const tr = requiredOnly(fakeTracker({}).tr);
  const prompts: string[] = [];
  const go = () => guardrailCycle(s.cfg, s.io, s.db, { left: 10 }, () => tr, async (_c, _io, _w, _t, p: string) => (prompts.push(p), JSON.stringify({ is_error: false, structured_output: proposal() })));
  await go();
  await go();
  expect(prompts).toEqual([]);
  expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), skipped: "source no-file cannot file tickets" }]);
  expect(s.logs.filter((l) => l.includes("no-file"))).toEqual(["source no-file: no guardrails, its tracker has no fileTicket, findMarker, reopen, addLabels"]);
});

test("a source whose adapter has no fromUrl is no filing target either, even with the tracker group", async () => {
  const off = register({ ...oddAdapter(fakeTracker({}).tr), fromUrl: undefined });
  try {
    repoFiles["config.yaml"] = "tracker:\n  odd:\n    space: web\n";
    const s = setup({ source: { name: "odd", tracker: "odd", space: "S" } });
    await s.go();
    expect(s.prompts).toEqual([]);
    expect(s.filed()).toEqual([]);
    expect(s.decisions()).toEqual([{ ticket: "gh-1", pr: PR(1), skipped: "source odd cannot file tickets" }]);
    expect(s.logs.filter((l) => l.includes("source odd"))).toEqual(["source odd: no guardrails, its adapter has no fromUrl"]);
  } finally {
    off();
  }
});
