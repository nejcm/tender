import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb, recorder, tx } from "../src/db";
import { guardrails } from "../src/guardrail";
import { createIdentity, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { adapterIdentity } from "../src/hub/intake";
import { reportResult } from "../src/hub/intake-rules";
import { attach } from "../src/hub/messages";
import { cancel, claim, claimNext, findTask, propose, requeue } from "../src/hub/tasks";
import { judgeRule } from "../src/judge";
import { INTAKE_KIND, type JudgeResult } from "../src/protocol";
import { triage } from "../src/triage";
import type { IntakeRule, Session } from "../src/types";
import { config, fakeIo, fakeTracker, gh, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const ID = "acme/web:errs";
const PR = "https://github.com/acme/web/pull/1";
const KINDS = ["judge", "guardrail", "triage"] as const;
type Kind = (typeof KINDS)[number];

const REPLY: Record<Kind, object> = {
  judge: { worth: 0.8, fixable: 0.7, size: "s", duplicateOf: null, reason: "small" },
  guardrail: { propose: true, kind: "lint", title: "Ban floating promises", body: "Lint it.", reason: "caught" },
  triage: { decisions: [{ finding: 1, action: "skip", ref: "5", reason: "same" }] },
};

let dbs = 0;
function rig(kind: Kind) {
  const file = join(root, `${kind}-${++dbs}.db`);
  const db = openHubDb(file);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["op"] }], hub: { db: file, intake: { enabled: [ID] }, judge: { agent: "claude", model: "sonnet", maxPerRun: 10, guardrails: true } } });
  let now = Date.now();
  const view = { state: "MERGED", headRefName: "agent/gh-1", mergedAt: new Date(now - 86_400_000).toISOString(), isCrossRepository: false, files: [], reviews: [{ id: 1, body: "await this", state: "COMMENTED", submittedAt: "2026-02-28T00:00:00Z", author: { login: "op" } }], comments: [] };
  const { io, logs } = fakeIo((argv) => (argv[1] === "pr" ? { out: JSON.stringify(view) } : argv[1] === "api" ? { out: "[]" } : undefined));
  io.event = recorder(file, "box", io.log);
  const { tr, calls } = fakeTracker({ recent: [{ ref: "5", externalId: "acme/web#5", url: "https://github.com/acme/web/issues/5", title: "Five", body: "", labels: [], open: true }] });
  tr.comments = async () => [];
  tr.ownComments = async () => [];
  ownerToken(db, now, "nejc");
  if (kind === "judge") db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, state, facts) VALUES (?, 'k1', 'https://github.com/acme/web/issues/1', '2026-01-01T00:00:00Z', 'open', '{}')", [ID]);
  if (kind === "guardrail") {
    io.event("feedback-round", "acme/web", "gh-1", { pr: PR, task: "T-1", comments: ["1"] });
    io.event("merged", "acme/web", "gh-1", { pr: PR, auto: false }, PR);
  }
  if (kind === "triage") {
    const { agentId } = redeem(db, now, newAgent(db, now, "claude"));
    const { task } = propose(db, now, agentId, { repo: "acme/web", title: "Fix 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
    const c = claim(db, now, agentId, task.id);
    tx(db, () => attach(db, now, agentId, { taskId: task.id, attemptId: c.attemptId, fence: c.fence, kind: "finding", body: { title: "A", body: "about A" } }, true));
  }
  const node = createIdentity(db, now, "node", "intake-runner");
  const take = () => claimNext(db, now, node, { repos: ["*"], kinds: [INTAKE_KIND], intake: true })!;
  const rule = { name: "errs", judge: { minWorth: 0.5, minFixable: 0.5 } } as IntakeRule;
  const asks = () => db.query<{ id: number; state: string }, [string]>("SELECT id, state FROM tasks WHERE kind = ? ORDER BY id").all(INTAKE_KIND);
  const mask = (s: string) => asks().reduce((m, a, i) => m.replaceAll(`T-${a.id}`, `ask ${i + 1}`), s.replace(/, got .*/, ""));
  return {
    db,
    asks,
    take,
    last: () => asks().at(-1)!.id,
    say: (verdict: JudgeResult) => {
      const c = take();
      reportResult(db, now, node, { taskId: c.task.id, attemptId: c.attemptId, fence: c.fence, verdict });
    },
    cancel: (id: number) => cancel(db, now, adapterIdentity(db, now, "intake"), id, true),
    stall: () => tx(db, () => requeue(db, now, null, findTask(db, `T-${take().task.id}`)!, "stalled")),
    async pass(left = 5) {
      now += 60_000;
      const from = { logs: logs.length, calls: calls.length, events: db.query<{ n: number }, []>("SELECT ifnull(max(id), 0) AS n FROM events").get()!.n };
      const budget = { left };
      if (kind === "judge") await judgeRule(cfg, io, db, ID, { key: "acme/web" } as Session, rule, gh(cfg), tr, budget, now);
      if (kind === "guardrail") await guardrails(cfg, io, db, budget, () => tr, now);
      if (kind === "triage") await triage(cfg, io, db, budget, (_, id) => ({ tracker: tr, ticket: { ...ticket(Number(id.split("#")[1])), externalId: id } }), now);
      const decided = db.query<{ kind: string }, [number]>("SELECT kind FROM events WHERE id > ? AND kind IN ('judge', 'guardrail', 'triage')").all(from.events).map((e) => `event ${e.kind}`);
      return {
        logs: logs.slice(from.logs).filter((l) => !l.startsWith("git ")).map(mask),
        did: [...calls.slice(from.calls).filter((c) => /^(comment|label|intake|file) /.test(c)).map((c) => c.split(" ")[0]!), ...decided],
        spent: left - budget.left,
        asks: asks().map((a) => a.state),
        held: db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM outbox WHERE op = 'file' AND done_at IS NULL AND next_try_at > ?").get(now)!.n,
      };
    },
  };
}
type Rig = ReturnType<typeof rig>;

const NAME: Record<Kind, string> = { judge: `judge ${ID} gh-1`, guardrail: "guardrail acme/web#1", triage: "triage T-1" };
const SHAPE: Record<Kind, string> = {
  judge: 'verdict: must be { worth: 0-1, fixable: 0-1, size: "s" | "m" | "l", duplicateOf?: ref, reason: ≤ 300 chars }',
  guardrail: "proposal: must be { propose, kind, title: ≤ 120 chars, body: ≤ 2000 chars, reason: ≤ 300 chars }",
  triage: 'triage: must be { decisions: one { finding: 1-1, action: "new" | "update" | "skip", ref, reason: ≤ 300 chars } per finding }',
};
const asked = (kind: Kind, n: number) => `${NAME[kind]}: asked ask ${n}${kind === "triage" ? " about 1 finding(s)" : ""}`;
const APPLIED: Record<Kind, { logs: string[]; did: string[] }> = {
  judge: { logs: [`${NAME.judge}: worth 0.8, fixable 0.7, size s`, `${NAME.judge}: labelled agent`], did: ["comment", "label", "event judge"] },
  guardrail: { logs: [`${NAME.guardrail}: filed https://github.com/acme/web/issues/101`], did: ["intake", "event guardrail"] },
  triage: { logs: [`${NAME.triage}: finding 1 skip https://github.com/acme/web/issues/5: same`], did: ["event triage"] },
};

test("an ask never made is made once, and only with budget left", async () => {
  for (const kind of KINDS) {
    const s = rig(kind);
    expect(await s.pass(0), kind).toMatchObject({ did: [], spent: 0, asks: [] });
    expect(await s.pass(), kind).toMatchObject({ logs: [asked(kind, 1)], did: [], spent: 1, asks: ["open"] });
    s.db.close();
  }
});

const WAITING: [string, (s: Rig) => void][] = [
  ["open", () => {}],
  ["claimed", (s) => void s.take()],
  ["requeued", (s) => s.say({ error: "slow", timeout: true })],
];
test("an ask no runner has finished is left alone, whatever its task's state", async () => {
  for (const kind of KINDS)
    for (const [state, to] of WAITING) {
      const s = rig(kind);
      await s.pass();
      to(s);
      expect(await s.pass(), `${kind} ${state}`).toEqual({ logs: [], did: [], spent: 0, asks: [state], held: kind === "triage" ? 1 : 0 });
      s.db.close();
    }
});

test("a valid answer is applied once, without budget", async () => {
  for (const kind of KINDS) {
    const s = rig(kind);
    await s.pass();
    s.say({ reply: REPLY[kind] });
    expect(await s.pass(0), kind).toEqual({ ...APPLIED[kind], spent: 0, asks: ["done"], held: 0 });
    expect(await s.pass(), kind).toEqual({ logs: [], did: [], spent: 0, asks: ["done"], held: 0 });
    s.db.close();
  }
});

// `ended` is what triage says of the ask, `why` what the judge and guardrails say, `detail` whether triage says why too.
const ENDED: { how: string; to: (s: Rig) => void; state: string; ended: string; why: (kind: Kind) => string; detail?: true }[] = [
  { how: "the runner's error", to: (s) => s.say({ error: "claude exited 1" }), state: "done", ended: "failed", why: () => "claude exited 1", detail: true },
  { how: "a reply of another shape", to: (s) => s.say({ reply: { nope: 1 } }), state: "done", ended: "failed", why: (k) => SHAPE[k], detail: true },
  { how: "no verdict stored", to: (s) => s.db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [s.last()]), state: "done", ended: "failed", why: () => "ask 1 ended with no verdict", detail: true },
  // The hub requeues a timeout before it stores a verdict, so only the store can hold this one.
  { how: "a timeout stored as the verdict", to: (s) => (s.say({ error: "slow" }), s.db.run(`UPDATE artifacts SET body = '{"error":"slow","timeout":true}' WHERE kind = 'verdict'`)), state: "done", ended: "timed out", why: (k) => (k === "triage" ? "slow" : "timed out: slow"), detail: true },
  { how: "canceled", to: (s) => s.cancel(s.last()), state: "canceled", ended: "canceled", why: () => "ask 1 canceled" },
  { how: "stalled twice", to: (s) => (s.stall(), s.stall()), state: "failed", ended: "failed", why: () => "ask 1 failed" },
  { how: "timed out twice", to: (s) => (s.say({ error: "slow", timeout: true }), s.say({ error: "slow", timeout: true })), state: "failed", ended: "timed out", why: () => "timed out: ask 1 failed" },
];
test("an ask that ended with no valid answer is asked again by the judge and guardrails, and files triage's findings as new", async () => {
  for (const { how, to, state, ended, why, detail } of ENDED) {
    for (const kind of ["judge", "guardrail"] as const) {
      const s = rig(kind);
      await s.pass();
      to(s);
      const failed = `${NAME[kind]}: failed, retried next run: ${why(kind)}`;
      const broke = await s.pass(0);
      expect(broke, `${kind} ${how}`).toMatchObject({ did: [], spent: 0, asks: [state] });
      expect(broke.logs, `${kind} ${how}`).toEqual([failed, expect.stringContaining("maxPerRun 10 reached")]);
      expect(await s.pass(), `${kind} ${how}`).toEqual({ logs: [failed, asked(kind, 2)], did: [], spent: 1, asks: [state, "open"], held: 0 });
      expect(await s.pass(), `${kind} ${how}`).toEqual({ logs: [], did: [], spent: 0, asks: [state, "open"], held: 0 });
      s.say({ reply: REPLY[kind] });
      const logs = APPLIED[kind].logs;
      expect(await s.pass(0), `${kind} ${how}`).toEqual({ logs, did: APPLIED[kind].did, spent: 0, asks: [state, "done"], held: 0 });
      s.db.close();
    }
    const s = rig("triage");
    await s.pass();
    to(s);
    expect(await s.pass(), `triage ${how}`).toEqual({ logs: [`${NAME.triage}: ask 1 ${ended}, 1 finding(s) filed as new${detail ? `: ${why("triage")}` : ""}`], did: [], spent: 0, asks: [state], held: 0 });
    expect(await s.pass(), `triage ${how}`).toEqual({ logs: [], did: [], spent: 0, asks: [state], held: 0 });
    s.db.close();
  }
});

test("a store that cannot be read stops each reader where it did, and an ask's body is read only where it is needed", async () => {
  const body = (s: Rig) => s.db.run("UPDATE tasks SET body = '{' WHERE id = ?", [s.last()]);
  const verdict = (s: Rig) => s.db.run("UPDATE artifacts SET body = '{' WHERE kind = 'verdict'");
  const start = async (kind: Kind, reply: object | null, ...broken: ((s: Rig) => void)[]) => {
    const s = rig(kind);
    await s.pass();
    if (reply) s.say({ reply });
    else s.cancel(s.last());
    for (const f of broken) f(s);
    return s;
  };
  for (const kind of ["judge", "guardrail"] as const)
    expect(await (await start(kind, null, body)).pass(), kind).toMatchObject({ logs: [`${NAME[kind]}: failed, retried next run: ask 1 canceled`, asked(kind, 2)], asks: ["canceled", "open"] });
  expect(await (await start("guardrail", { ...REPLY.guardrail, propose: false }, body)).pass(0)).toMatchObject({ logs: [`${NAME.guardrail}: none filed, declined`], did: ["event guardrail"] });
  expect(await (await start("triage", null, body)).pass()).toMatchObject({ logs: [expect.stringContaining("failed, retried next run: JSON Parse error")], asks: ["canceled"], held: 1 });

  await expect((await start("judge", REPLY.judge, verdict)).pass()).rejects.toThrow("JSON Parse error");
  expect(await (await start("guardrail", REPLY.guardrail, verdict)).pass()).toMatchObject({ logs: [expect.stringContaining("failed, retried next run: JSON Parse error")], did: [], asks: ["done"] });
  expect(await (await start("triage", REPLY.triage, verdict)).pass()).toMatchObject({ logs: [expect.stringContaining("ask 1 failed, 1 finding(s) filed as new: JSON Parse error")], asks: ["done"], held: 0 });

  const lookup = (s: Rig) => s.db.run("ALTER TABLE tasks RENAME COLUMN dedupe_key TO gone");
  for (const kind of ["judge", "guardrail"] as const) await expect((await start(kind, REPLY[kind], lookup)).pass(), kind).rejects.toThrow("dedupe_key");
  expect(await (await start("triage", REPLY.triage, lookup)).pass()).toMatchObject({ logs: [expect.stringContaining("failed, retried next run: no such column: dedupe_key")], held: 1 });
});
