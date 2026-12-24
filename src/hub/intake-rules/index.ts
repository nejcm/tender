import type { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { append, hubFile, memoryDb, openHubDb, tx } from "../../db";
import { validRepo } from "../../config/config";
import { loadSession } from "../../config/repo-config";
import { intakeSource } from "../../intake";
import { HEARTBEAT, isOperatorRule, MAX_RECHECKS, OPERATOR_PREFIX, operatorRuleId, slotOf } from "../../intake-protocol";
import { ASKS, judgeRule } from "../../judge";
import { guardrails } from "../../guardrail";
import { triage } from "../../triage";
import { adapter, makeTracker, refRouter } from "../../trackers";
import { CLOSED, INTAKE_KIND, type IntakeResult, type IntakeRun, type JudgeResult, type JudgeRun } from "../../protocol";
import type { Config, IntakeRule, Io, OperatorIntakeRule, Session, Source, Tracker } from "../../types";
import { clean, SLOW_SECS } from "../../util";
import { warningsSnapshot } from "../../warnings";
import { HubError } from "../auth";
import { adapterIdentity } from "../intake";
import type { Route } from "../outbox";
import { freeAreas } from "../areas";
import { attach } from "../messages";
import { cancel, endAttempt, findTask, held, type Hold, propose, requeue, type Task } from "../tasks";
import { hasFiling, type Pending, preflight, resolveRuleFiling, type Save, settle, sweep } from "./filing";

// Its own file, touched only by a full pass: the dashboard reads its mtime.
function heartbeat(cfg: Config, now: number) {
  const f = join(cfg.workspaceRoot, HEARTBEAT);
  appendFileSync(f, "");
  utimesSync(f, now / 1000, now / 1000);
}

export type OperatorRunner = (rule: OperatorIntakeRule, id: string, rechecks: IntakeRun["rechecks"], state: string, warnings?: string) => Promise<IntakeResult>;

const activeIds = (cfg: Config) => [...(cfg.intake?.enabled ?? []), ...(cfg.intake?.rules ?? []).map((r) => operatorRuleId(r.repo, r.name))];

const matchesOnly = (id: string, only: string) => {
  if (only === id) return true;
  const name = id.slice(id.lastIndexOf(":") + 1);
  return only === name || (isOperatorRule(id) && only === `${OPERATOR_PREFIX}${name}`);
};

/** `tender intake`: for each enabled repo rule (`only`: that rule now, by `owner/name:rule` or rule name), files the result of its last run and schedules one hub task of kind `intake` when due; for each operator rule (`host:owner/name:rule`, `host:rule` or rule name), runs its script directly via `runOperator` under the target repo's sandbox setting and files the result in-process; with `judge`, files verdicts and asks for new ones, then (on a full pass) runs `triage` and `guardrails`. A full pass also cancels runs of rules no longer enabled, and judge asks no longer active. */
export async function intake(
  cfg: Config,
  io: Io,
  {
    only,
    now = Date.now(),
    tracker = (s: Source) => makeTracker(s, io, Object.keys(cfg.repos)),
    route = refRouter(cfg, io),
    runOperator,
  }: { only?: string; now?: number; tracker?: (s: Source) => Tracker; route?: Route; runOperator?: OperatorRunner } = {},
) {
  const active = activeIds(cfg);
  const file = hubFile(cfg);
  if (!cfg.intake) {
    io.log("intake: no intake in tender.json");
    if (only !== undefined || io.dry || !existsSync(file)) return;
  }
  const ids = active.filter((id) => only === undefined || matchesOnly(id, only));
  if (only !== undefined && !ids.length) return io.log(`intake: ${only} is not enabled in tender.json`);
  if (!io.dry) for (const d of [cfg.workspaceRoot, dirname(file)]) mkdirSync(d, { recursive: true });
  if (!io.dry && only === undefined && cfg.intake) heartbeat(cfg, now);
  // A dry run starts from an empty store, so it writes nothing and sees every rule due.
  const db = io.dry ? memoryDb() : openHubDb(file);
  try {
    if (only === undefined && !io.dry)
      for (const { rule } of db.query<{ rule: string }, []>("SELECT rule FROM intake_runs WHERE task_id IS NOT NULL OR pending_state IS NOT NULL").all()) if (!active.includes(rule)) retire(io, db, now, rule, "not enabled in tender.json");
    // Asks still in flight spend this pass's budget, so slow runners never stack up more than maxPerRun agent calls.
    const budget = { left: (cfg.judge?.maxPerRun ?? 0) - asking(io, db, now, cfg, only === undefined && !io.dry) };
    const vis = new Map<string, string>();
    for (const id of ids) await rule(cfg, io, db, id, only !== undefined, now, tracker, vis, budget, runOperator).catch((e) => io.log(`intake ${id}: failed: ${e.message}`));
    if (only === undefined) await triage(cfg, io, db, budget, route, now).catch((e) => io.log(`triage: failed: ${e.message}`));
    if (cfg.judge?.guardrails && only === undefined) await guardrails(cfg, io, db, budget, tracker, now).catch((e) => io.log(`guardrail: failed: ${e.message}`));
  } finally {
    db.close();
  }
}

const openAsks = (db: Database, prefixes: readonly string[]) =>
  db.query<{ id: number; dedupe_key: string; body: string; repo: string }, [string, string]>("SELECT id, dedupe_key, body, (SELECT slug FROM repos WHERE repos.id = tasks.repo_id) AS repo FROM tasks WHERE kind = ? AND state NOT IN ('done', 'failed', 'canceled') AND EXISTS (SELECT 1 FROM json_each(?) WHERE substr(dedupe_key, 1, length(value)) = value)").all(INTAKE_KIND, JSON.stringify(prefixes));

// The open judge, guardrail and triage asks; with `retire`, those the judge no longer takes (judge or guardrails off, a rule not enabled, a repo not served, another agent) are canceled instead.
function asking(io: Io, db: Database, at: number, cfg: Config, retire: boolean) {
  const active = activeIds(cfg);
  const why = ({ dedupe_key: key, body, repo }: { dedupe_key: string; body: string; repo: string }) => {
    if (!cfg.judge) return "the judge is off in tender.json";
    if (key.startsWith(ASKS[1])) {
      if (!cfg.judge.guardrails) return "guardrails are off in tender.json";
      if (!Object.hasOwn(cfg.repos, key.slice(ASKS[1].length, key.lastIndexOf("#")))) return "its repo is not in tender.json";
    } else if (key.startsWith(ASKS[2])) {
      if (!Object.hasOwn(cfg.repos, repo)) return "its repo is not in tender.json";
    } else if (!active.some((id) => key.startsWith(`${ASKS[0]}${id}:`))) return "its rule is not enabled in tender.json";
    const { agent } = JSON.parse(body) as JudgeRun;
    return agent === cfg.judge.agent ? undefined : `it asks ${agent}, not hub.judge.agent ${cfg.judge.agent}`;
  };
  if (!retire) return openAsks(db, ASKS).length;
  return tx(db, () => {
    let kept = 0;
    for (const t of openAsks(db, ASKS)) {
      const off = why(t);
      if (!off) {
        kept++;
        continue;
      }
      cancel(db, at, adapterIdentity(db, at, "intake"), t.id, true);
      io.log(`intake: T-${t.id} canceled: ${off}`);
    }
    return kept;
  });
}

// Cancels the rule's pending run and judge asks, or drops its unfiled result, and says why on the run; answers how many asks it canceled.
function retire(io: Io, db: Database, at: number, id: string, why: string) {
  return tx(db, () => {
    const asks = openAsks(db, [`${ASKS[0]}${id}:`]);
    for (const a of asks) {
      cancel(db, at, adapterIdentity(db, at, "intake"), a.id, true);
      io.log(`intake ${id}: ${why}: judge ask T-${a.id} canceled`);
    }
    const t = findTask(db, `T-${db.query<{ task_id: number }, [string]>("SELECT task_id FROM intake_runs WHERE rule = ? AND task_id IS NOT NULL").get(id)?.task_id}`);
    if (!t) {
      if (db.run("UPDATE intake_runs SET filed = 0, pending_state = NULL, error = ? WHERE rule = ? AND pending_state IS NOT NULL", [`${why}: its last result not filed`, id]).changes) io.log(`intake ${id}: ${why}: its last result not filed`);
      return asks.length;
    }
    const open = !CLOSED.includes(t.state);
    if (open) cancel(db, at, adapterIdentity(db, at, "intake"), t.id, true);
    db.run("UPDATE intake_runs SET task_id = NULL, filed = 0, pending_state = NULL, error = ? WHERE rule = ?", [`${why}: T-${t.id} ${open ? "canceled" : "not filed"}`, id]);
    io.log(`intake ${id}: ${why}: T-${t.id} ${open ? "canceled" : "not filed"}`);
    return asks.length;
  });
}

async function rule(cfg: Config, io: Io, db: Database, id: string, force: boolean, now: number, tracker: (s: Source) => Tracker, vis: Map<string, string>, budget: { left: number }, exec?: OperatorRunner) {
  const name = id.slice(id.lastIndexOf(":") + 1);
  const op = isOperatorRule(id) ? cfg.intake?.rules?.find((x) => operatorRuleId(x.repo, x.name) === id) : undefined;
  if (isOperatorRule(id) && !op) return;
  const r = await loadSession(io, cfg.repos[op ? op.repo : id.slice(0, id.lastIndexOf(":"))]!, SLOW_SECS);
  if (!r) return;
  const def = op ?? r.intake.find((x) => x.name === name);
  if (!def) {
    if (!io.dry) budget.left += retire(io, db, now, id, `no rule ${name} in .tender/config.yaml`);
    return io.log(`intake ${id}: no rule ${name} in .tender/config.yaml on ${r.baseBranch}`);
  }
  if (op) await runOperator(cfg, io, db, id, r, op, force, now, tracker, exec);
  else await runs(cfg, io, db, id, r, def, force, now, tracker, vis);
  // Every pass, not only when the rule is due, so tickets the cap or a failed call left over wait 15 minutes, not `every`.
  if (!cfg.judge) return;
  const s = intakeSource(cfg, r);
  await judgeRule(cfg, io, db, id, r, def, s, tracker(s), budget, now);
}

/** Whether `id` has the shape of a `system` ticket ref: `<owner/name>#<n>` for a repo-native tracker, else a key its `ownsId` takes. */
export const ticketId = (system: string, id: string) => {
  const a = adapter(system);
  try {
    return !!a && (a.repoNative ? /^[^#]+#\d+$/.test(id) && validRepo(id.slice(0, id.lastIndexOf("#"))) : a.ownsId(id));
  } catch {
    return false;
  }
};

// An operator rule's result waits in `pending_state` until filed, as a repo rule's waits on its task, so a failed filing retries it without running the script again.
// Every visibility check here reads afresh (a new map, never the pass's), since an earlier rule's script or this rule's fetch may outlast that answer.
async function runOperator(cfg: Config, io: Io, db: Database, id: string, r: Session, op: OperatorIntakeRule, force: boolean, now: number, tracker: (s: Source) => Tracker, exec?: OperatorRunner) {
  const save: Save = (sql, ...params) => void (io.dry || db.run(sql, params));
  const run = db.query<{ ran_at: string; pending_state: string | null }, [string]>("SELECT ran_at, pending_state FROM intake_runs WHERE rule = ?").get(id);
  const fail = (e: Error, ...more: string[]) => {
    io.log(`intake ${id}: failed: ${e.message}`);
    save("UPDATE intake_runs SET error = ? WHERE rule = ?", clean([e.message, ...more].join("; "), 300), id);
  };
  const file = async (p: Pending, resolved?: string[]) => {
    const filed = await settle(cfg, io, db, save, id, r, op, { label: "the last run", ...p }, now, tracker, new Map(), resolved);
    save("UPDATE intake_runs SET filed = 0, state = CASE WHEN ? THEN COALESCE(?, state) ELSE state END, pending_state = NULL WHERE rule = ?", filed ? 1 : 0, "findings" in p.result ? (p.result.state ?? null) : null, id);
    return filed;
  };
  let resolved: string[] | undefined;
  if (run?.pending_state) {
    const filed = await file(JSON.parse(run.pending_state) as Pending).catch((e: Error) => (fail(e), undefined));
    if (filed === undefined) return;
    if (filed) resolved = filed;
  }
  // Before the sweep, whose status reads may fail, so a create that may have landed is searched every pass.
  if (!resolved && hasFiling(db, id)) resolved = await resolveRuleFiling(cfg, io, db, save, id, r, op, now, tracker).catch((e: Error) => (fail(e), [e.message]));
  if (!force && run && slotOf(Date.parse(run.ran_at), op.every) >= slotOf(now, op.every)) return;
  save("INSERT INTO intake_runs (rule, ran_at) VALUES (?, ?) ON CONFLICT (rule) DO UPDATE SET ran_at = excluded.ran_at", id, new Date(now).toISOString());
  let pending: Pending;
  try {
    const ok = await preflight(cfg, io, r, op, tracker, new Map());
    if (!ok) return;
    if (typeof ok === "string") throw new Error(ok);
    const rechecks = (await sweep(io, save, db, ok.tr, ok.s, r.key, id, op, now)).slice(0, MAX_RECHECKS);
    if (io.dry) return io.log(`dry: intake ${id}: would run${rechecks.length ? ` rechecking ${rechecks.map((x) => x.key).join(", ")}` : ""}`);
    if (!exec) throw new Error("operator rule execution is not configured");
    const state = db.query<{ state: string | null }, [string]>("SELECT state FROM intake_runs WHERE rule = ?").get(id)?.state ?? "";
    const warnings = op.inputs?.includes("warnings") ? JSON.stringify(warningsSnapshot(db, now, ticketId)) : undefined;
    pending = { result: await exec(op, id, rechecks, state, warnings), ...(op.private && { private: true as const }) };
    save("UPDATE intake_runs SET pending_state = ?, filed = 0 WHERE rule = ?", JSON.stringify(pending), id);
  } catch (e) {
    return fail(e as Error, ...(resolved ?? []));
  }
  await file(pending, resolved ?? []).catch((e: Error) => fail(e, ...(resolved ?? [])));
}

async function runs(cfg: Config, io: Io, db: Database, id: string, r: Session, rule: IntakeRule, force: boolean, now: number, tracker: (s: Source) => Tracker, vis: Map<string, string>) {
  const save: Save = (sql, ...params) => void (io.dry || db.run(sql, params));
  const run = db.query<{ ran_at: string; task_id: number | null }, [string]>("SELECT ran_at, task_id FROM intake_runs WHERE rule = ?").get(id);
  const last = run?.task_id ? findTask(db, `T-${run.task_id}`) : undefined;
  const fail = (e: Error) => {
    io.log(`intake ${id}: failed: ${e.message}`);
    save("UPDATE intake_runs SET error = ? WHERE rule = ?", clean(e.message, 300), id);
  };
  if (last && !CLOSED.includes(last.state)) {
    if (hasFiling(db, id)) await resolveRuleFiling(cfg, io, db, save, id, r, rule, now, tracker).catch(fail);
    return io.log(`intake ${id}: T-${last.id} is ${last.state}; the rule waits for a runner to finish it`);
  }
  let collected = false;
  if (last) {
    // Pending until filed: a result that fails to file is filed again on the next pass, and the rule waits for it.
    const filed = last.state === "done" && (await settle(cfg, io, db, save, id, r, rule, taskRun(db, last), now, tracker, vis).catch((e: Error) => (fail(e), undefined)));
    if (filed === undefined) return;
    collected = !!filed;
    if (last.state !== "done") {
      const why = db.query<{ end_reason: string | null }, [number | null]>("SELECT end_reason FROM attempts WHERE id = ?").get(last.attempt_id)?.end_reason;
      fail(new Error(`T-${last.id} ${last.state}${why && why !== last.state ? ` (${why})` : ""}`));
    }
    // The run's state becomes the rule's only with a result that filed.
    save("UPDATE intake_runs SET task_id = NULL, filed = 0, state = CASE WHEN ? THEN COALESCE(pending_state, state) ELSE state END, pending_state = NULL WHERE rule = ? AND task_id = ?", filed ? 1 : 0, id, last.id);
  }
  if (!collected && hasFiling(db, id)) await resolveRuleFiling(cfg, io, db, save, id, r, rule, now, tracker).catch(fail);
  if (force || !run || slotOf(Date.parse(run.ran_at), rule.every) < slotOf(now, rule.every)) await schedule(cfg, io, db, save, id, r, rule, force, now, tracker, vis).catch(fail);
}

async function schedule(cfg: Config, io: Io, db: Database, save: Save, id: string, r: Session, rule: IntakeRule, force: boolean, now: number, tracker: (s: Source) => Tracker, vis: Map<string, string>) {
  // Marked first, unless a run is pending: a rule that cannot run waits for its next slot like one that ran.
  save("INSERT INTO intake_runs (rule, ran_at) VALUES (?, ?) ON CONFLICT (rule) DO UPDATE SET ran_at = excluded.ran_at WHERE intake_runs.task_id IS NULL", id, new Date(now).toISOString());
  const ok = await preflight(cfg, io, r, rule, tracker, vis);
  if (!ok) return;
  if (typeof ok === "string") throw new Error(ok);
  const body: IntakeRun = { rule: id, rechecks: (await sweep(io, save, db, ok.tr, ok.s, r.key, id, rule, now)).slice(0, MAX_RECHECKS), ...(rule.private && { private: true as const }) };
  if (io.dry) return io.log(`dry: intake ${id}: would schedule a run${body.rechecks.length ? ` rechecking ${body.rechecks.map((x) => x.key).join(", ")}` : ""}`);
  const slot = force ? `${new Date(now).toISOString()} (forced)` : new Date(slotOf(now, rule.every)).toISOString();
  const by = adapterIdentity(db, now, "intake");
  // The pointer is read again under the write lock, so two passes never both schedule.
  const made = tx(db, () => {
    const live = db.query<{ id: number; state: string }, [string]>("SELECT t.id, t.state FROM intake_runs r JOIN tasks t ON t.id = r.task_id WHERE r.rule = ?").get(id);
    if (live) return void io.log(`intake ${id}: T-${live.id} is ${live.state}; the rule waits for it`);
    const p = propose(db, now, by, { repo: r.key, title: `intake ${id}`, body: JSON.stringify(body), kind: INTAKE_KIND, dedupeKey: `intake:${id}@${slot}` });
    if (p.result === "existing" && (p.task.kind !== INTAKE_KIND || p.task.created_by !== by)) throw new Error(`the run key for ${slot} is T-${p.task.id}'s, which the scheduler did not create`);
    if (p.result === "existing") return void io.log(`intake ${id}: the run for ${slot} is T-${p.task.id} already`);
    db.run("UPDATE intake_runs SET task_id = ?, filed = 0 WHERE rule = ?", [p.task.id, id]);
    return p.task.id;
  });
  if (made !== undefined) io.log(`intake ${id}: scheduled T-${made}`);
}

/** An intake task's report: an intake run's `result` artifact, checked against the rechecks the task asked (all of them unless the run failed), and the rule's next state, or a judge task's `verdict`; after it the task is done for the hub's next `tender intake` to file. A typed timeout is an agent fault instead, which requeues the task once. */
export function reportResult(db: Database, at: number, actor: number, h: Hold & ({ result: IntakeResult } | { verdict: JudgeResult })) {
  return tx(db, () => {
    const t = held(db, at, actor, h);
    if (t.kind !== INTAKE_KIND) throw new HubError("not_intake", 409, `T-${t.id} is a ${t.kind} task, not an intake run`);
    const judge = "ask" in JSON.parse(t.body);
    if (judge !== ("verdict" in h)) throw new HubError("bad_result", 400, `T-${t.id} is ${judge ? "a judge task: it reports a verdict" : "an intake run: it reports a result"}`);
    const out = "verdict" in h ? h.verdict : h.result;
    if ("timeout" in out && out.timeout) return void requeue(db, at, actor, t, "timed_out");
    if ("verdict" in h) return finish(db, at, actor, h, t, { kind: "verdict", body: h.verdict });
    const asked = new Set((JSON.parse(t.body) as IntakeRun).rechecks.map((x) => x.key));
    const answered = h.result.rechecks.map((x) => x.key);
    const stray = answered.filter((k) => !asked.has(k));
    if (stray.length) throw new HubError("bad_result", 400, `T-${t.id} did not ask to recheck ${stray.join(", ")}`);
    if ("findings" in h.result && answered.length < asked.size) throw new HubError("bad_result", 400, `T-${t.id} asked ${asked.size} rechecks; the result answers ${answered.length}`);
    // The state goes only to the rule's next claim, never into the artifact any reader of the task sees.
    const { state, ...body } = h.result as IntakeResult & { state?: string };
    if (state !== undefined) db.run("UPDATE intake_runs SET pending_state = ? WHERE task_id = ?", [state, t.id]);
    return finish(db, at, actor, h, t, { kind: "result", body });
  });
}

function finish(db: Database, at: number, actor: number, h: Hold, t: Task, a: { kind: "result" | "verdict"; body: Record<string, unknown> }) {
  const { artifact_id } = attach(db, at, actor, { ...h, ...a });
  db.run("UPDATE tasks SET state = 'done', lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
  endAttempt(db, at, h.attemptId, "completed");
  freeAreas(db, at, t.id);
  append(db, { at, actorId: actor, kind: "task.result", subjectType: "task", subjectId: t.id, payload: { attempt_id: h.attemptId, fence: h.fence, [a.kind]: artifact_id } });
  return { artifact_id };
}

/** The rule state the hub hands the runner that claimed intake task `taskId`, as base64. */
export const intakeState = (db: Database, taskId: number) => db.query<{ state: string | null }, [number]>("SELECT state FROM intake_runs WHERE task_id = ?").get(taskId)?.state ?? "";

const taskRun = (db: Database, t: Task) => {
  const stored = db.query<{ body: string }, [number]>("SELECT body FROM artifacts WHERE task_id = ? AND kind = 'result' ORDER BY id DESC LIMIT 1").get(t.id);
  return { label: `T-${t.id}`, result: stored ? (JSON.parse(stored.body) as IntakeResult) : undefined, private: (JSON.parse(t.body) as IntakeRun).private };
};
