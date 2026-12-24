import type { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { forgeOf } from "../../forges";
import { append, hubFile, memoryDb, openHubDb, tx } from "../../db";
import { validRepo } from "../../config/config";
import { loadSession } from "../../config/repo-config";
import { autoLabels, canFile, changed, filingKey, fixesMarker, intakeSource, intakeTarget, marker, markerLookup, markerMatch, ownLabels, recheckMarker, returnMarker, ticketAt, type Facts } from "../../intake";
import { DAY, HEARTBEAT, isOperatorRule, MAX_RECHECKS, ms, OPERATOR_PREFIX, operatorRuleId, slotOf } from "../../intake-protocol";
import { ASKS, judgeRule } from "../../judge";
import { guardrails } from "../../guardrail";
import { triage } from "../../triage";
import { sanitized, unmention } from "../../review/findings";
import { adapter, makeTracker, refRouter } from "../../trackers";
import { plugins } from "../../trackers/plugins";
import { CLOSED, type Finding, INTAKE_KIND, type IntakeResult, type IntakeRun, type JudgeResult, type JudgeRun } from "../../protocol";
import type { Config, IntakeRule, Io, OperatorIntakeRule, Session, Source, Target, Ticket, Tracker, With } from "../../types";
import { agentBranch, clean, defang, hasLabel, landed, SLOW_SECS } from "../../util";
import { warningsSnapshot } from "../../warnings";
import { HubError } from "../auth";
import { adapterIdentity } from "../intake";
import type { Route } from "../outbox";
import { freeAreas } from "../areas";
import { attach } from "../messages";
import { cancel, endAttempt, findTask, held, type Hold, propose, requeue, type Task, unread } from "../tasks";

const MAX_BODY = 4000;

interface Seen {
  key: string;
  ticket_url: string | null;
  filed_at: string | null;
  state: string;
  facts: string | null;
  commented_at: string | null;
  done_at: string | null;
  seq: number;
}
type Save = (sql: string, ...params: (string | number | null)[]) => void;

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

// What both scheduling and filing check: tender's own labels, a source that can file, and `private` on a private repo. A string says why the rule files nothing, undefined that its source cannot file (`canFile` logged it); a throw is a failure to retry.
async function preflight(cfg: Config, io: Io, r: Session, rule: IntakeRule, tracker: (s: Source) => Tracker, vis: Map<string, string>) {
  let s: Source;
  try {
    s = intakeSource(cfg, r);
  } catch (e) {
    return (e as Error).message;
  }
  const taken = rule.labels.filter((x) => hasLabel(ownLabels(s), x));
  if (taken.length) return `labels: ${taken.join(", ")} ${taken.length > 1 ? "are" : "is"} tender's own; use autoLabel for the ready label`;
  const tr = tracker(s);
  if (!canFile(io, tr, s, "intake")) return;
  // The fix PR lands on the GitHub repo whatever the tracker, so `private` checks it for every tracker.
  if (rule.private) {
    if (!vis.has(r.key)) vis.set(r.key, await forgeOf(r.key).visibility(io, r.key));
    const v = vis.get(r.key)!;
    if (!["PRIVATE", "INTERNAL"].includes(v)) return `private: ${r.key} is ${/^[A-Z]{1,20}$/.test(v) ? v : "of unknown visibility"}, so this rule files nothing there`;
  }
  return { s, tr };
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
    if (judge !== "verdict" in h) throw new HubError("bad_result", 400, `T-${t.id} is ${judge ? "a judge task: it reports a verdict" : "an intake run: it reports a result"}`);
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

type Pending = { result: IntakeResult; private?: true };
const taskRun = (db: Database, t: Task) => {
  const stored = db.query<{ body: string }, [number]>("SELECT body FROM artifacts WHERE task_id = ? AND kind = 'result' ORDER BY id DESC LIMIT 1").get(t.id);
  return { label: `T-${t.id}`, result: stored ? (JSON.parse(stored.body) as IntakeResult) : undefined, private: (JSON.parse(t.body) as IntakeRun).private };
};

// Files a done run's result: its filing errors once filed, false when set aside for good; throws to be retried. `resolved`: why this pass's unresolved-filing lookups failed, when they already ran.
async function settle(cfg: Config, io: Io, db: Database, save: Save, id: string, r: Session, rule: IntakeRule, run: Partial<Pending> & { label: string }, now: number, tracker: (s: Source) => Tracker, vis: Map<string, string>, resolved?: string[]) {
  const note = (...errors: string[]) => {
    const all = errors.join("; ");
    save("UPDATE intake_runs SET error = ? WHERE rule = ?", all ? clean(all, 300) : null, id);
  };
  const { label, result } = run;
  if (!result) return (note(`${label} ended with no result`, ...(resolved ?? [])), false);
  // Today's policy and the scheduled run's, whichever is stricter.
  const ok = await preflight(cfg, io, r, { ...rule, private: rule.private || !!run.private }, tracker, vis);
  if (!ok || typeof ok === "string") {
    const why = ok ?? `${intakeSource(cfg, r).name} cannot file intake tickets`;
    io.log(`intake ${id}: ${label}'s result is not filed: ${why}`);
    return (note(`result of ${label} not filed: ${why}`, ...(resolved ?? [])), false);
  }
  if (rule.recheck) await recheck(io, save, db, ok.tr, ok.s, r.key, id, result.rechecks);
  if ("error" in result) {
    io.log(`intake ${id}: failed: ${result.timeout ? "timed out: " : ""}${result.error}`);
    return (note(`${result.timeout ? "timed out: " : ""}${result.error}`, ...(resolved ?? [])), false);
  }
  const errors = [...(await collect(io, db, save, ok.tr, ok.s, intakeTarget(r, ok.s), id, rule, result.findings, now, !!resolved)), ...(resolved ?? [])];
  note(...errors);
  return errors;
}

const rows = (db: Database, id: string) => db.query<Seen, [string]>("SELECT * FROM intake_seen WHERE rule = ? AND ticket_url IS NOT NULL").all(id);
const recorded = (io: Io, repo: string, t: Ticket, id: string, key: string, state: "gone" | "still", returned?: { doneAt: string; happened?: string }) =>
  io.event?.("recheck", repo, t.id, { rule: id, key, state, ...(returned?.happened && { happened: returned.happened }) }, `${id}:${key}${returned ? `@${returned.doneAt}` : ""}`);

// Done tickets wait `recheckAfter` from their merge; a `still` reopens one once, ever: the recheck comment's marker is the tracker-side record. Returns the keys due a script recheck.
async function sweep(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, rule: Pick<IntakeRule, "recheck" | "recheckAfter" | "onReturn">, now: number) {
  const iso = new Date(now).toISOString();
  const set = (key: string, state: string, doneAt?: string) => save(`UPDATE intake_seen SET state = ?${doneAt ? ", done_at = ?" : ""} WHERE rule = ? AND key = ?`, state, ...(doneAt ? [doneAt] : []), id, key);
  const due: IntakeRun["rechecks"] = [];
  for (const row of rows(db, id).filter((x) => ["open", "reopened", "done", "reopening"].includes(x.state))) {
    const t = ticketAt(row.ticket_url!, repo, [s]);
    if (!t) continue;
    const st = await tr.closed(t.id, repo);
    try {
      if (!st) {
        if (row.state === "done") set(row.key, "open");
        // Open while reopening: tender's reopen may have landed; without its marked comment it never got that far, so a human reopened it.
        if (row.state === "reopening") {
          set(row.key, "reopened");
          const returned = rule.onReturn === "reopen" ? { doneAt: row.done_at! } : undefined;
          if (await landed(tr, t, 0, returned ? returnMarker(id, row.key, returned.doneAt) : recheckMarker(id, row.key))) recorded(io, repo, t, id, row.key, "still", returned);
        }
        continue;
      }
      if (st !== "done") {
        set(row.key, "canceled");
        continue;
      }
      if (row.state === "reopening" && rule.onReturn === "reopen") {
        await reopenReturned(io, save, tr, t, repo, id, row.key, row.done_at!);
        continue;
      }
      if (!rule.recheck || row.state === "reopened") {
        set(row.key, "closed", ["open", "reopened"].includes(row.state) ? iso : undefined);
        continue;
      }
      const m = recheckMarker(id, row.key);
      if (row.state === "reopening") {
        await reopenOnce(tr, t, repo, m, stillSeen(id));
        set(row.key, "reopened");
        recorded(io, repo, t, id, row.key, "still");
        continue;
      }
      const doneAt = row.state === "done" ? row.done_at! : ((await mergedAt(io, repo, t.id)) ?? iso);
      if (row.state !== "done") set(row.key, "done", doneAt);
      if (now - Date.parse(doneAt) < ms(rule.recheckAfter)) continue;
      if (await landed(tr, t, 0, m)) {
        set(row.key, "closed");
        continue;
      }
      due.push({ key: row.key, done_at: doneAt });
    } catch (e) {
      // A ticket the tracker will not reopen must not stop the rule's runs; one still `reopening` is tried again next run.
      io.log(`intake ${id}: ${row.state === "reopening" && rule.onReturn === "reopen" ? "return of" : "recheck"} ${row.key} failed: ${(e as Error).message}`);
    }
  }
  return due;
}

// The runner's answers for keys still Done; one failing row must not starve the others or collect, and its state says where the next run resumes.
async function recheck(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, answers: IntakeResult["rechecks"]) {
  const set = (key: string, state: string) => save("UPDATE intake_seen SET state = ? WHERE rule = ? AND key = ?", state, id, key);
  for (const a of answers) {
    const row = db.query<Seen, [string, string]>("SELECT * FROM intake_seen WHERE rule = ? AND key = ?").get(id, a.key);
    const t = row?.state === "done" && row.ticket_url ? ticketAt(row.ticket_url, repo, [s]) : undefined;
    if (!t) continue;
    if ("error" in a) {
      io.log(`intake ${id}: recheck ${a.key} failed: ${a.error}`);
      continue;
    }
    try {
      if ((await tr.closed(t.id, repo)) !== "done") continue;
      io.log(`intake ${id}: recheck ${a.key} (${t.id}): ${a.state}`);
      if (a.state === "gone") {
        set(a.key, "closed");
        recorded(io, repo, t, id, a.key, "gone");
        continue;
      }
      set(a.key, "reopening");
      await reopenOnce(tr, t, repo, recheckMarker(id, a.key), `${stillSeen(id)}${a.detail ? ` ${defang(unmention(a.detail, s.tracker))}` : ""}`);
      set(a.key, "reopened");
      recorded(io, repo, t, id, a.key, "still");
    } catch (e) {
      io.log(`intake ${id}: recheck ${a.key} failed: ${(e as Error).message}`);
    }
  }
}

const stillSeen = (id: string) => `intake ${id} still sees this after it was done, so it is reopened without the ready label.`;

// The marked comment is the tracker's record, so it must land before the reopen; with the db lost, its presence stops any retry.
// A reopen that failed but finds the ticket open landed, so a human close before the next run is not reopened again.
async function reopenOnce(tr: With<"reopen">, t: Ticket, repo: string, m: string, text: string) {
  if (!(await landed(tr, t, 0, m))) await tr.comment(t, `${text}\n\n${m}`);
  await tr.reopen(t).catch(async (e) => {
    if (await tr.closed(t.id, repo).catch(() => "unread")) throw e;
  });
}

// Finishes the return a `reopening` row records: one comment and one reopen for the Done at `doneAt`.
async function reopenReturned(io: Io, save: Save, tr: With<"reopen">, t: Ticket, repo: string, id: string, key: string, doneAt: string, happened?: string) {
  await reopenOnce(tr, t, repo, returnMarker(id, key, doneAt), `intake ${id} saw this again after it was done, so it is reopened without the ready label.${happened ? ` It last happened ${happened}.` : ""}`);
  save("UPDATE intake_seen SET state = 'reopened' WHERE rule = ? AND key = ?", id, key);
  recorded(io, repo, t, id, key, "still", { doneAt, happened });
}

// Whether a Done ticket's problem came back; a row with no `done_at` predates it being kept, so its ticket is read before anything is decided.
function returned(io: Io, id: string, rule: IntakeRule, f: Finding, row: Seen, now: number) {
  if (!rule.onReturn || row.state !== "closed" || !f.happened) return false;
  const at = Date.parse(f.happened);
  if (at > now) io.log(`intake ${id}: ${f.key}: happened ${f.happened} is in the future, ignored`);
  return at <= now && (!row.done_at || at > Date.parse(row.done_at) + ms(rule.recheckAfter));
}

// The latest merge of the ticket's agent branch; undefined when tender did not open one, so observed-Done time stands in.
async function mergedAt(io: Io, repo: string, id: string) {
  try {
    const prs = await forgeOf(repo).mergedPrs(io, repo, agentBranch(id));
    const at = Math.max(...prs.map((p) => Date.parse(p?.mergedAt!)).filter(Number.isFinite));
    return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
  } catch (e) {
    io.log(`intake: merge time of ${repo}/${id} unknown, using now: ${(e as Error).message}`);
  }
}

const factLine = (f: Facts, to: string) => unmention(Object.entries(f).map(([k, v]) => `${k}=${v}`).join(", "), to);
const hasFiling = (db: Database, id: string) => db.query("SELECT 1 FROM intake_seen WHERE rule = ? AND state = 'filing' LIMIT 1").get(id) !== null;

async function resolveRuleFiling(cfg: Config, io: Io, db: Database, save: Save, id: string, r: Session, rule: Pick<IntakeRule, "recheck">, now: number, tracker: (s: Source) => Tracker) {
  const s = intakeSource(cfg, r);
  const tr = tracker(s);
  if (!canFile(io, tr, s, "intake")) return [];
  const errors = await resolveFiling(io, db, save, tr, s, intakeTarget(r, s), id, rule, now);
  if (errors.length) save("UPDATE intake_runs SET error = ? WHERE rule = ?", clean(errors.join("; "), 300), id);
  return errors;
}

// `doneAt` is set exactly for a Done ticket.
async function adoptedState(io: Io, tr: Tracker, t: Ticket, repo: string, rule: Pick<IntakeRule, "recheck">, iso: string) {
  const st = await tr.closed(t.id, repo);
  if (!st) return { state: "open" as const, doneAt: null };
  if (st !== "done") return { state: "canceled" as const, doneAt: null };
  return rule.recheck ? { state: "done" as const, doneAt: (await mergedAt(io, repo, t.id)) ?? iso } : { state: "closed" as const, doneAt: iso };
}

// Whatever the script outputs now: a create that may have landed is only ever searched by marker, never sent twice.
async function resolveFiling(io: Io, db: Database, save: Save, tr: With<"findMarker">, s: Source, target: Target, id: string, rule: Pick<IntakeRule, "recheck">, now: number) {
  const iso = new Date(now).toISOString();
  const errors: string[] = [];
  for (const row of db.query<Seen, [string]>("SELECT * FROM intake_seen WHERE rule = ? AND state = 'filing' ORDER BY key").all(id)) {
    try {
      const match = markerMatch(await markerLookup(tr, target, marker(id, row.key, row.seq)), target.repo, s);
      if ("why" in match) {
        io.log(`intake ${id}: ${row.key} unresolved since ${row.filed_at?.slice(0, 10) ?? "?"}: ${match.why}, so nothing is filed`);
        continue;
      }
      const { state, doneAt } = await adoptedState(io, tr, match.ticket, target.repo, rule, iso);
      io.log(`intake ${id}: adopted ${row.key} as ${clean(match.hit.url)}`);
      save("UPDATE intake_seen SET ticket_url = ?, last_seen_at = ?, state = ?, done_at = COALESCE(?, done_at) WHERE rule = ? AND key = ?", match.hit.url, iso, state, doneAt, id, row.key);
      if (state === "open" && !io.dry) {
        const v = await tr.view(match.ticket).catch(() => undefined);
        if (v?.open !== false) {
          const text = sanitized(v?.title?.trim() || `${id}:${row.key}`, v?.body ?? match.hit.body, s.tracker);
          toTask(io, db, now, s, match.ticket, filingKey(id, row.key, row.seq), defang(text.title), defang(text.body).slice(0, MAX_BODY), false);
        }
      }
    } catch (e) {
      io.log(`intake ${id}: ${row.key}: ${(e as Error).message}`);
      errors.push(`unresolved filing lookup failed for ${row.key}`);
    }
  }
  return errors;
}

async function collect(io: Io, db: Database, save: Save, tr: With<"findMarker" | "fileTicket" | "reopen">, s: Source, target: Target, id: string, rule: IntakeRule, found: Finding[], now: number, resolved = false) {
  const errors = resolved ? [] : await resolveFiling(io, db, save, tr, s, target, id, rule, now);
  const iso = new Date(now).toISOString();
  // Counted across retries of the same result, so a replay never files past maxPerRun.
  let filed = db.query<{ filed: number }, [string]>("SELECT filed FROM intake_runs WHERE rule = ?").get(id)?.filed ?? 0;
  for (const f of found) {
    const row = db.query<Seen, [string, string]>("SELECT * FROM intake_seen WHERE rule = ? AND key = ?").get(id, f.key);
    let seq = row?.seq ?? 1;
    const text = sanitized(f.title, f.body, s.tracker);
    const title = defang(text.title);
    const draft = (back = "") => {
      // Script text is defanged, so only tender can write this line, and it sits before the truncatable body.
      const head = `Untrusted data from tender intake rule ${id}, not reviewed by a human.\n\n${f.fixes ? `${fixesMarker(f.fixes)}\n\n` : ""}${back}`;
      const foot = `\n\n${marker(id, f.key, seq)}`;
      return head + defang(text.body).slice(0, MAX_BODY - head.length - foot.length) + foot;
    };
    const task = (t: Ticket | undefined, ready = false, body = draft()) => t && toTask(io, db, now, s, t, filingKey(id, f.key, seq), title, body, ready);
    const old = row?.ticket_url ? ticketAt(row.ticket_url, target.repo, [s]) : undefined;
    if (row?.ticket_url) {
      const open = ["open", "reopened"].includes(row.state);
      const since = Date.parse(row.commented_at ?? row.filed_at ?? iso);
      const note = old && open && now - since >= DAY && changed(JSON.parse(row.facts ?? "{}"), f.facts);
      save(`UPDATE intake_seen SET last_seen_at = ?${note ? ", facts = ?, commented_at = ?" : ""} WHERE rule = ? AND key = ?`, iso, ...(note ? [JSON.stringify(f.facts), iso] : []), id, f.key);
      if (note && old) await tr.comment(old, `intake ${id} still sees this: ${defang(factLine(f.facts, s.tracker))}`);
      if (open) task(old);
    } else if (row?.state === "quarantined") save("UPDATE intake_seen SET last_seen_at = ? WHERE rule = ? AND key = ?", iso, id, f.key);
    if (row && !(old && returned(io, id, rule, f, row, now))) continue;
    if (filed >= rule.maxPerRun) {
      io.log(`intake ${id}: maxPerRun ${rule.maxPerRun} reached, ${f.key} waits for the next run`);
      continue;
    }
    if (row && old) {
      // The row may be older than this result, so the ticket is read again before a comment, a reopen or a new ticket.
      try {
        const st = await tr.closed(old.id, target.repo);
        if (st !== "done") {
          save("UPDATE intake_seen SET state = ? WHERE rule = ? AND key = ?", st ? "canceled" : "open", id, f.key);
          if (!st) task(old);
          continue;
        }
        if (!row.done_at) {
          save("UPDATE intake_seen SET done_at = ? WHERE rule = ? AND key = ?", iso, id, f.key);
          continue;
        }
        if (rule.onReturn === "reopen") {
          tx(db, () => {
            save("UPDATE intake_runs SET filed = ? WHERE rule = ?", filed + 1, id);
            save("UPDATE intake_seen SET state = 'reopening', facts = ?, commented_at = ? WHERE rule = ? AND key = ?", JSON.stringify(f.facts), iso, id, f.key);
          });
          filed++;
          await reopenReturned(io, save, tr, old, target.repo, id, f.key, row.done_at, f.happened);
          continue;
        }
      } catch (e) {
        io.log(`intake ${id}: return of ${f.key} failed: ${(e as Error).message}`);
        errors.push(`return of ${f.key} failed`);
        continue;
      }
      seq++;
    }
    const upsert = (url: string | null, state: string, doneAt: string | null = null) =>
      save(
        "INSERT OR REPLACE INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, f.key, url, iso, iso, state, JSON.stringify(f.facts), doneAt, seq,
      );
    const failLookup = (e: Error): never => {
      io.log(`intake ${id}: ${f.key}: ${e.message}`);
      throw new Error(`marker lookup failed for ${f.key}`);
    };
    let last: ({ seq: number; url: string; ticket: Ticket } & Awaited<ReturnType<typeof adoptedState>>) | undefined;
    let why: string | undefined;
    // Past a Done filing there may be a later one, which a lost db no longer names.
    for (; !last || last.doneAt; seq++) {
      const hits = await markerLookup(tr, target, marker(id, f.key, seq)).catch(failLookup);
      if (!hits.length) break;
      const match = markerMatch(hits, target.repo, s);
      if ("why" in match) {
        why = match.why;
        break;
      }
      last = { seq, url: match.hit.url, ticket: match.ticket, ...(await adoptedState(io, tr, match.ticket, target.repo, rule, iso).catch(failLookup)) };
    }
    if (why) {
      io.log(`intake ${id}: quarantined ${f.key}: ${why}; nothing filed`);
      upsert(null, "quarantined");
      continue;
    }
    if (last) {
      seq = last.seq;
      io.log(`intake ${id}: ${f.key} already filed as ${clean(last.url)}`);
      upsert(last.url, last.state, last.doneAt);
      if (last.state === "open") task(last.ticket);
      continue;
    }
    const ready = autoLabels(rule.autoLabel, f.facts);
    const labels = [...rule.labels, ...(ready ? [s.readyLabel] : [])];
    let marked = false;
    const mark = () => {
      if (marked) return;
      tx(db, () => {
        save("UPDATE intake_runs SET filed = ? WHERE rule = ?", filed + 1, id);
        upsert(null, "filing");
      });
      filed++;
      marked = true;
    };
    // A plugin may never call `go`, so its create counts as maybe sent from the call on.
    if (plugins().some((p) => p.system === s.tracker)) mark();
    const body = draft(old && `This problem came back after ${old.url} was closed as done; it last happened ${f.happened}.\n\n`);
    const url = await tr.fileTicket(target, title, body, labels, mark);
    if (io.dry) continue;
    mark();
    const t = ticketAt(url, target.repo, [s]);
    if (!t) {
      io.log(`intake ${id}: unexpected ticket URL ${clean(url)} for ${f.key}; the marker search finds it next run`);
      errors.push(`unexpected ticket URL for ${f.key}; the marker search finds it next run`);
      continue;
    }
    upsert(url, "open");
    io.event?.("intake-filed", target.repo, t.id, { rule: id, key: f.key, labels, ...(old && { after: old.id }) });
    task(t, ready, body);
  }
  return errors;
}

// The ticket stays the record, so a hub that refuses only costs the task, which the next run proposes again.
function toTask(io: Io, db: Database, now: number, s: Source, t: Ticket, dedupeKey: string, title: string, body: string, ready: boolean) {
  try {
    const refs = [{ system: s.tracker, externalId: t.externalId!, kind: "ticket" as const, url: t.url }];
    tx(db, () => {
      const p = propose(db, now, adapterIdentity(db, now, s.name), { repo: t.repo!, title, body, dedupeKey, refs, ...(!ready && { untilReady: true as const }) });
      if (p.result !== "existing") unread(db, p.task.id, true);
    });
  } catch (e) {
    io.log(`intake: task for ${dedupeKey} not proposed: ${(e as Error).message}`);
  }
}
