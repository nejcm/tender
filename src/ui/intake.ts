import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { repoConfig } from "../config/repo-config";
import { hubFile, isStore, SCHEMA } from "../db";
import { HEARTBEAT, isOperatorRule, KEY, ms, OPERATOR_PREFIX, operatorRuleId, slotOf } from "../intake-protocol";
import type { Config, IntakeRule, Io } from "../types";
import { secretNames, withoutSessionSecrets } from "../session/launcher";
import { clean, dur, GIT, localGit, mtime, read } from "../util";
import { type WarningCode, type WarningVolume, warningVolume, WARNINGS } from "../warnings";
import { clip, cut, hintBar, hintKey, type HintItem, type Line, type Palette, s as sp, scroll, type Span, spread, when, wrap } from "./dash-view";

const TICK = 15 * 60_000;
const WARNING_DAYS = 7;
const STALE = 20 * 60_000;
const SELF_REPORT = "tender:self-report";
const RULE_ID = /^(?:(?:host:)?[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+|[a-z0-9-]+):[a-z0-9-]+$/;
/** SQL: each rule's recheck counts, `gone` and `still`. */
export const RECHECKS = "SELECT json_extract(data, '$.rule') AS rule, sum(json_extract(data, '$.state') = 'gone') AS gone, sum(json_extract(data, '$.state') = 'still') AS still FROM events WHERE kind = 'recheck' GROUP BY 1";
/** SQL: when the latest event of kind `?1` happened. */
export const LAST_OF_KIND = "SELECT max(at) AS at FROM events WHERE kind = ?";

export type Mode = "auto" | "judge" | "judge(off)" | "shadow";
export interface RuleInfo {
  id: string;
  repo: string;
  name: string;
  enabled: boolean;
  every?: string;
  mode?: Mode;
  /** Set when the rule's definition could not be read. */
  problem?: string;
  ranAt?: number;
  error?: string;
  /** Its pending run while one is: the task, and whether it waits for a runner, is blocked or waits to be filed. */
  pending?: { task: string; state: "waiting" | "blocked" | "filing" };
  next?: number;
  due?: boolean;
  filed?: number;
  open?: number;
  reopened?: number;
  gone?: number;
  still?: number;
}
export type Filing = { code: WarningCode; state: "filing" | "quarantined"; since?: string };
export type RuleFiling = { rule: string; key: string; state: "filing" | "quarantined"; since?: string };
export interface IntakeInfo {
  timer: "ok" | "late" | "none";
  beat?: number;
  judge?: { agent: string; model: string; maxPerRun: number; last?: number };
  guardrails?: { last?: number };
  /** `hub.intake.selfReport` with its last run and its unresolved and quarantined filings. */
  selfReport?: { repo: string; threshold: number; window: string; ranAt?: number; error?: string; filings: Filing[] };
  /** Unresolved and quarantined filings across intake rules other than `selfReport`. */
  filings?: RuleFiling[];
  rules: RuleInfo[];
  errors: number;
  /** Set when tender.db could not be read. */
  problem?: string;
}

/** The first timer tick at or after `at`: the timer fires on the quarter hour. */
export const tickAt = (at: number) => Math.ceil(at / TICK) * TICK;

/** When the rule next runs, and whether it is due now (never ran, or its last run was in an earlier `every` slot). */
export function nextRun(ranAt: number | undefined, every: string, now: number) {
  const target = ranAt === undefined ? now : slotOf(ranAt, every) + ms(every);
  return { at: tickAt(Math.max(now, target)), due: target <= now };
}

export const modeOf = (rule: IntakeRule, cfg: Config): Mode => (rule.autoLabel.length ? "auto" : rule.judge ? (cfg.judge ? "judge" : "judge(off)") : "shadow");

const origin = async (io: Io, path: string) => (await read(io, [...GIT, "-C", path, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim().replace(/^origin\//, "");

// Local git only: the base is tender.json's or the clone's origin/HEAD, never a fetch or the GitHub API.
async function definitions(cfg: Config, parent: Io) {
  const io: Io = { ...parent, run: (argv, cwd, secs, o) => parent.run(argv, cwd, secs, { ...o, env: localGit(withoutSessionSecrets(secretNames(cfg), o?.env)) }) };
  const out = new Map<string, { rules?: IntakeRule[]; problem?: string }>();
  for (const r of Object.values(cfg.repos)) {
    try {
      const c = await repoConfig(io, r, r.baseBranch ?? (await origin(io, r.path)));
      out.set(r.key, c.config ? { rules: c.config.intake } : { problem: `.tender/ invalid: ${clean(c.error ?? "", 300)}` });
    } catch (e) {
      out.set(r.key, { problem: clean((e as Error).message, 300) });
    }
  }
  return out;
}

type Runs = Map<string, { ranAt: number; error?: string; pending?: RuleInfo["pending"] }>;
type Counts = Map<string, Pick<RuleInfo, "filed" | "open" | "reopened" | "gone" | "still">>;

// Read-only, like stats: a missing or still-empty file is no history.
function history(file: string) {
  const runs: Runs = new Map();
  const counts: Counts = new Map();
  const last: Record<string, number | undefined> = {};
  const filings: Filing[] = [];
  const ruleFilings: RuleFiling[] = [];
  if (!existsSync(file)) return { runs, counts, last, filings, ruleFilings };
  const db = new Database(file, { readonly: true });
  try {
    if (!isStore(db, SCHEMA, file)) return { runs, counts, last, filings, ruleFilings };
    const count = (rule: string) => counts.get(rule) ?? counts.set(rule, {}).get(rule)!;
    for (const r of db.query<{ rule: string; ran_at: string; error: string | null; task: number | null; state: string | null }, []>("SELECT r.rule, r.ran_at, r.error, t.id AS task, t.state FROM intake_runs r LEFT JOIN tasks t ON t.id = r.task_id").all())
      runs.set(r.rule, { ranAt: Date.parse(r.ran_at), ...(r.error && { error: clean(r.error, 300) }), ...(r.task !== null && { pending: { task: `T-${r.task}`, state: r.state === "blocked" ? "blocked" : r.state === "done" ? "filing" : "waiting" } }) });
    for (const r of db.query<{ rule: string; filed: number; open: number; reopened: number }, []>("SELECT rule, count(ticket_url) AS filed, sum(state = 'open') AS open, sum(state = 'reopened') AS reopened FROM intake_seen GROUP BY rule").all())
      Object.assign(count(r.rule), { filed: r.filed, open: r.open ?? 0, reopened: r.reopened ?? 0 });
    for (const r of db.query<{ rule: string; gone: number; still: number }, []>(RECHECKS).all())
      if (r.rule) Object.assign(count(r.rule), { gone: r.gone, still: r.still });
    for (const k of ["judge", "guardrail"]) {
      const at = db.query<{ at: string | null }, [string]>(LAST_OF_KIND).get(k)?.at;
      last[k] = at ? Date.parse(at) : undefined;
    }
    for (const r of db.query<{ rule: string; key: string; state: Filing["state"]; filed_at: string | null }, []>("SELECT rule, key, state, filed_at FROM intake_seen WHERE state IN ('filing', 'quarantined') ORDER BY state, rule, key").all()) {
      const since = r.state === "filing" && /^\d{4}-\d{2}-\d{2}/.test(r.filed_at ?? "") ? r.filed_at!.slice(0, 10) : undefined;
      if (r.rule === SELF_REPORT) {
        if (Object.hasOwn(WARNINGS, r.key)) filings.push({ code: r.key as WarningCode, state: r.state, ...(since && { since }) });
      } else if (RULE_ID.test(r.rule) && KEY.test(r.key)) ruleFilings.push({ rule: r.rule, key: r.key, state: r.state, ...(since && { since }) });
    }
    return { runs, counts, last, filings, ruleFilings };
  } finally {
    db.close();
  }
}

/** What the dashboard shows about intake; undefined without `intake` in tender.json. Never touches the network. */
export async function intakeInfo(cfg: Config, io: Io, now = Date.now()): Promise<IntakeInfo | undefined> {
  if (!cfg.intake) return;
  const beat = mtime(join(cfg.workspaceRoot, HEARTBEAT));
  const timer = beat === undefined ? "none" : now - beat > STALE ? "late" : "ok";
  let h: ReturnType<typeof history> = { runs: new Map(), counts: new Map(), last: {}, filings: [], ruleFilings: [] };
  let problem: string | undefined;
  try {
    h = history(hubFile(cfg));
  } catch (e) {
    problem = `${basename(hubFile(cfg))} unreadable: ${clean((e as Error).message)}`;
  }
  const defs = await definitions(cfg, io);
  const enabled = new Set(cfg.intake.enabled);
  const opById = new Map((cfg.intake.rules ?? []).map((x) => [operatorRuleId(x.repo, x.name), x]));
  const ids = [...cfg.intake.enabled, ...opById.keys(), ...[...defs].flatMap(([repo, d]) => (d.rules ?? []).map((x) => `${repo}:${x.name}`).filter((id) => !enabled.has(id)))];
  const rules = ids.map((id): RuleInfo => {
    const op = opById.get(id);
    const repo = op ? op.repo : id.slice(0, id.lastIndexOf(":"));
    const name = op ? op.name : id.slice(id.lastIndexOf(":") + 1);
    const d = defs.get(repo);
    const rule = op ?? d?.rules?.find((x) => x.name === name);
    const base: RuleInfo = { id, repo, name, enabled: !!op || enabled.has(id) };
    if (!rule) return { ...base, problem: d?.problem ?? `no rule ${name} in .tender/config.yaml` };
    const info: RuleInfo = { ...base, every: rule.every, mode: modeOf(rule, cfg), ...(op && d?.problem && { problem: d.problem }) };
    if (!info.enabled) return info;
    const run = h.runs.get(id);
    const { at: next, due } = nextRun(run?.ranAt, rule.every, now);
    return { ...info, ...h.counts.get(id), ranAt: run?.ranAt, error: run?.error, ...(run?.pending && { pending: run.pending }), next, due };
  });
  const sr = cfg.intake.selfReport;
  const srRun = h.runs.get(SELF_REPORT);
  const selfReport = sr && { repo: sr.repo, threshold: sr.threshold, window: sr.window, ranAt: srRun?.ranAt, ...(srRun?.error && { error: srRun.error }), filings: h.filings };
  return {
    timer,
    beat,
    ...(cfg.judge && { judge: { agent: cfg.judge.agent, model: cfg.judge.model, maxPerRun: cfg.judge.maxPerRun, last: h.last.judge }, ...(cfg.judge.guardrails && { guardrails: { last: h.last.guardrail } }) }),
    ...(selfReport && { selfReport }),
    ...(h.ruleFilings.length && { filings: h.ruleFilings }),
    rules,
    errors: rules.filter((r) => r.error || (r.enabled && r.problem)).length + (selfReport?.error ? 1 : 0),
    ...(problem && { problem }),
  };
}

export type Warnings = { rows: WarningVolume[]; problem?: string };

/** The last 7 days' `warning` volume per code from the hub's store, read-only; needs no `intake` in tender.json. */
export function warningInfo(cfg: Config, now = Date.now()): Warnings {
  const file = hubFile(cfg);
  if (!existsSync(file)) return { rows: [] };
  try {
    const db = new Database(file, { readonly: true });
    try {
      return { rows: isStore(db, SCHEMA, file) ? warningVolume(db, new Date(now - WARNING_DAYS * 86_400_000).toISOString()) : [] };
    } finally {
      db.close();
    }
  } catch (e) {
    return { rows: [], problem: `${basename(file)} unreadable: ${clean((e as Error).message)}` };
  }
}

const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5);
const ago = (t: number | undefined, now: number) => (t === undefined ? "never" : `${when(t, now)} (${dur(Math.max(0, now - t))} ago)`);

/** The header chip: next run, or the error count or a stalled timer in the warn tone; `short` keeps only errors and stalled timers. */
export function intakeChip(info: IntakeInfo | undefined, P: Palette, short = false): Line {
  if (!info) return [];
  const bg = { bg: P.head };
  if (info.errors) return [sp(P, "warn", ` intake ✕${info.errors} `, { ...bg, b: true })];
  if (info.timer !== "ok") return [sp(P, "warn", " intake timer? ", { ...bg, b: true })];
  if (short) return [];
  const next = Math.min(...info.rules.flatMap((r) => (r.next === undefined ? [] : [r.next])));
  return [sp(P, "dim", ` ⏲ intake${Number.isFinite(next) ? ` ~${hhmm(next)}` : ""} `, bg)];
}

// Full and short forms: a value is never cut, so narrow terminals get the short one.
function nextText(r: RuleInfo, info: IntakeInfo, now: number, short: boolean) {
  if (!r.enabled) return short ? "off" : "not enabled";
  if (r.problem || r.next === undefined) return "-";
  if (r.pending) return short ? r.pending.state : `${r.pending.task} ${r.pending.state}`;
  if (info.timer === "ok") return `${r.due ? "due " : ""}~${hhmm(r.next)}`;
  if (short) return r.due ? "due, no timer" : `in ${dur(r.next - now)}?`;
  return r.due ? "due, timer not running" : `in ${dur(r.next - now)} if the timer runs`;
}

const RULE_MIN = 12;

// The repo/prefix is cut before the name, but never below the prefix that tells same-named rules apart.
function ruleText(r: RuleInfo, w: number, rules: RuleInfo[]) {
  if (Bun.stringWidth(r.id) <= w) return r.id;
  const scope = (x: RuleInfo) => x.id.slice(0, x.id.lastIndexOf(":"));
  const short = (x: RuleInfo) => (isOperatorRule(x.id) ? `${OPERATOR_PREFIX}${x.repo.slice(x.repo.indexOf("/") + 1)}` : scope(x).slice(scope(x).indexOf("/") + 1));
  const base = rules.some((x) => scope(x) !== scope(r) && short(x) === short(r)) ? scope(r) : short(r);
  const peers = rules.filter((x) => x.name === r.name && scope(x) !== scope(r)).map((x) => (rules.some((y) => scope(y) !== scope(x) && short(y) === short(x)) ? scope(x) : short(x)));
  let k0 = 1;
  while (k0 < base.length && peers.some((p) => p.slice(0, k0) === base.slice(0, k0))) k0++;
  const room = w - Bun.stringWidth(r.name) - 2;
  if (k0 > Math.max(1, room)) return `…${base.slice(k0 - 1)}:${r.name}`;
  const k = Math.min(base.length, Math.max(k0, room));
  return `${base.slice(0, k)}${k < base.length ? "…" : ""}:${r.name}`;
}

const shown = (t: string, w: number) => clip([{ t }], w).map((x) => x.t).join("");

// Clashing labels end in `…<config position>`; the last `…` precedes only digits, so tagged labels never clash.
function distinct(labels: string[], w: number) {
  const out = labels.map((t) => shown(t, w));
  for (let clash = true; clash; ) {
    clash = false;
    const seen = new Map<string, number[]>();
    out.forEach((t, i) => seen.set(t, [...(seen.get(t) ?? []), i]));
    for (const ix of seen.values())
      for (const i of ix.length > 1 ? ix : []) {
        const tag = Bun.stringWidth(`…${i + 1}`) <= w ? `…${i + 1}` : shown(String(i + 1), w);
        const t = cut([{ t: labels[i]! }], w - Bun.stringWidth(tag))[0].map((x) => x.t).join("") + tag;
        if (t !== out[i]) (out[i] = t), (clash = true);
      }
  }
  return out;
}

type Col = { head: string; w: number; cell: (r: RuleInfo) => string };

// Fixed columns first; next gets its widest value, the rule what is left.
function columns(info: IntakeInfo, n: number, now: number): Col[] {
  const run = (f: (r: RuleInfo) => string) => (r: RuleInfo) => (r.enabled && !r.problem ? f(r) : "-");
  const num = (v?: number) => String(v ?? 0);
  const rule: Col = { head: "rule", w: 0, cell: (r) => ruleText(r, rule.w, info.rules) };
  let short = false;
  const next: Col = { head: "next", w: 0, cell: (r) => nextText(r, info, now, short) };
  const err: Col = { head: "✕", w: 1, cell: (r) => (r.error || (r.enabled && r.problem) ? "✕" : "") };
  const filed: Col = { head: n >= 80 ? "open/filed" : "o/f", w: n >= 80 ? 10 : 5, cell: run((r) => `${num((r.open ?? 0) + (r.reopened ?? 0))}/${num(r.filed)}`) };
  const mode: Col = { head: "mode", w: 10, cell: (r) => r.mode ?? "-" };
  const last: Col = n >= 80 ? { head: "last", w: 11, cell: run((r) => (r.ranAt === undefined ? "never" : when(r.ranAt, now))) } : { head: "last", w: 5, cell: run((r) => (r.ranAt === undefined ? "never" : now - r.ranAt < 20 * 3600_000 ? hhmm(r.ranAt) : new Date(r.ranAt).toISOString().slice(5, 10))) };
  const cols =
    n < 50
      ? [rule, next, err]
      : n < 110
        ? [rule, mode, last, next, err, filed]
        : [rule, mode, { head: "every", w: 5, cell: (r: RuleInfo) => r.every ?? "-" }, last, next, err, filed, { head: "reopened", w: 8, cell: run((r) => num(r.reopened)) }, { head: "gone/still", w: 10, cell: run((r) => `${num(r.gone)}/${num(r.still)}`) }];
  const avail = n - 1 - cols.reduce((a, c) => a + c.w + 1, 0);
  const widest = () => Math.max(4, ...info.rules.map((r) => Bun.stringWidth(nextText(r, info, now, short))));
  next.w = widest();
  if (avail - next.w < RULE_MIN) (short = true), (next.w = widest());
  const widestRule = Math.max(RULE_MIN, ...info.rules.map((r) => Bun.stringWidth(r.id)));
  rule.w = Math.max(1, Math.min(avail - next.w, Math.max(48, widestRule + 2)));
  const labels = distinct(info.rules.map((r) => ruleText(r, rule.w, info.rules)), rule.w);
  rule.cell = (r) => labels[info.rules.indexOf(r)] ?? shown(r.id, rule.w);
  return cols;
}

/** The selected rule's failure, if any: its last run's error, else why an enabled rule could not be read. */
export const ruleError = (info: IntakeInfo | undefined, sel: number) => {
  const r = info?.rules[Math.max(0, Math.min(sel, info.rules.length - 1))];
  return r && (r.error ?? (r.enabled ? r.problem : undefined));
};

const hasFilings = (info: IntakeInfo | undefined) => !!((info?.selfReport?.filings.length ?? 0) + (info?.filings?.length ?? 0));

/** The selected rule's id while it has an error, else `"filings"` while any unresolved or quarantined filing is open. */
export const errorOf = (info: IntakeInfo | undefined, sel: number) =>
  ruleError(info, sel) ? info!.rules[Math.max(0, Math.min(sel, info!.rules.length - 1))]!.id : hasFilings(info) ? "filings" : undefined;

function warningLines(w: Warnings, now: number, n: number, P: Palette): Line[] {
  const lines = (tone: Parameters<typeof sp>[1], t: string) => wrap(t, Math.max(1, n - 1)).map((l) => [sp(P, tone, ` ${l}`)]);
  if (w.problem) return lines("bad", w.problem);
  if (!w.rows.length) return lines("dim", `warnings: none in the last ${WARNING_DAYS} days`);
  return w.rows.flatMap((r) => [
    ...lines("warn", `warning: ${WARNINGS[r.code].title} · ${r.events} events, ${r.attempts} attempts, ${r.unbound} unbound · last ${ago(Date.parse(r.last), now)}`),
    ...lines("dim", WARNINGS[r.code].hint),
  ]);
}

function selfReportHead(sr: NonNullable<IntakeInfo["selfReport"]>, now: number, P: Palette): Line[] {
  return [
    [sp(P, "dim", " self-report "), sp(P, "fg", `${clean(sr.repo, 120)} · threshold ${sr.threshold}/${sr.window} · last run ${ago(sr.ranAt, now)}`)],
    ...(sr.error ? [[sp(P, "bad", ` self-report: ${clean(sr.error, 300)}`)]] : []),
  ];
}

function filingTexts(info: IntakeInfo) {
  return [
    ...(info.selfReport?.filings ?? []).map((f) => ({ state: f.state, text: f.state === "filing" ? `unresolved: ${WARNINGS[f.code].title}${f.since ? ` · since ${f.since}` : ""}` : `quarantined: ${WARNINGS[f.code].title}` })),
    ...(info.filings ?? []).map((f) => {
      const id = `${clean(f.rule, Infinity)}:${clean(f.key, Infinity)}`;
      return { state: f.state, text: f.state === "filing" ? `unresolved: ${id}${f.since ? ` · since ${clean(f.since, 10)}` : ""}` : `quarantined: ${id}` };
    }),
  ];
}

function filingSummary(items: { state: "filing" | "quarantined" }[]) {
  const unresolved = items.filter((x) => x.state === "filing").length;
  const quarantined = items.length - unresolved;
  return `filings: ${[unresolved && `${unresolved} unresolved`, quarantined && `${quarantined} quarantined`].filter(Boolean).join(", ")} (⏎ to view)`;
}

/** The intake view (`i`): globals, unresolved/quarantined filings, the last 7 days' warnings, the rules (scrolled to keep the selected one in view) and its error below them, or with `detail` the full error and filings scrolled by that many lines; every line exactly `n` columns. */
export function intakeScreen(info: IntakeInfo | undefined, sel: number, msg: string, now: number, n: number, h: number, P: Palette, detail?: number, warnings?: Warnings): { lines: Line[]; maxBack: number } {
  if (h <= 0) return { lines: [], maxBack: 0 };
  const bg = { bg: P.head };
  const mark: Span = P.mono ? { t: " intake ", b: true, r: true } : { t: " intake ", fg: P.ink, bg: P.accent, b: true };
  const bodyH = Math.max(0, h - 2);
  let body: Line[] = [];
  let top: Line = [mark];
  let maxBack = 0;
  const k = (key: string, what: string, prio = 2): HintItem => ({ line: hintKey(P, key, what), prio });
  let hints: HintItem[] = [k("j/k", "select", 2), k("i/esc", "back", 2), k("r", "refresh", 3), k("?", "help", 1), k("q", "quit", 1)];
  let prefix: Line = [];
  if (!info)
    body.push(
      [sp(P, "dim", " no intake in tender.json")],
      ...wrap("add hub.intake.enabled or hub.intake.rules in tender.json and run tender service intake (or tender intake); press i/esc to go back", Math.max(1, n - 1)).map((l) => [sp(P, "dim", ` ${l}`)]),
      ...(warnings ? [[], ...warningLines(warnings, now, n, P)] : []),
    );
  else {
    const timer: Line = info.timer === "ok" ? [sp(P, "ok", `timer ok · ${ago(info.beat, now)} `, bg)] : [sp(P, "warn", info.timer === "late" ? `timer late · last ${ago(info.beat, now)} ` : "timer not running ", { ...bg, b: true })];
    const width = (l: Line) => Bun.stringWidth(l.map((x) => x.t).join(""));
    top = width([mark, ...timer]) < n ? spread([mark], timer, n, bg) : [mark, ...timer.map((x) => ({ ...x, t: ` ${x.t.split(" · ")[0]!.trim()} ` }))];
    const j = info.judge;
    const fs = filingTexts(info);
    const summaryText = fs.length ? filingSummary(fs) : "";
    const summaryLine: Line = summaryText ? [sp(P, "warn", ` ${summaryText}`)] : [];
    const preTail: Line[] = [
      ...(info.timer !== "ok" ? [[sp(P, "warn", " timer: run tender service intake (or tender intake) to run rules on schedule")]] : []),
      ...(info.problem ? wrap(`${info.problem} — check store permissions or run tender check`, Math.max(1, n - 1)).map((l) => [sp(P, "bad", ` ${l}`)]) : []),
      ...(warnings && !(info.problem && warnings.problem) ? warningLines(warnings, now, n, P) : []),
      [],
    ];
    const preHead: Line[] = [
      [sp(P, "dim", " judge "), j ? sp(P, "fg", `${clean(`${j.agent} ${j.model}`, 60)} · ${j.maxPerRun}/run · last ${ago(j.last, now)}`) : sp(P, "dim", "off")],
      [sp(P, "dim", " guardrails "), info.guardrails ? sp(P, "fg", `on · last ${ago(info.guardrails.last, now)}`) : sp(P, "dim", "off")],
      ...(info.selfReport ? selfReportHead(info.selfReport, now, P) : []),
    ];
    const pre: Line[] = [...preHead, ...fs.map((f) => [sp(P, "warn", ` ${f.text}`)]), ...preTail];
    const preCompact: Line[] = [...preHead, ...(summaryLine.length ? [summaryLine] : []), ...preTail];
    const cols = columns(info, n, now);
    const cells = (texts: string[], st: Omit<Span, "t">, tone: (i: number) => Parameters<typeof sp>[1], lead: Span = sp(P, "fg", " ", st)) => [lead, ...texts.flatMap((t, i) => [...clip([sp(P, tone(i), clean(t, 300), st)], cols[i]!.w, st), sp(P, "fg", " ", st)])];
    sel = Math.max(0, Math.min(sel, info.rules.length - 1));
    const r = info.rules[sel];
    const why = ruleError(info, sel);
    const full = why ? wrap(clean(`${r!.name}: ${why}`, 400), Math.max(1, n - 2)).map((t) => [sp(P, "warn", ` ${t}`)]) : [];
    if (detail !== undefined && (full.length || fs.length)) {
      const filingDetail = fs.flatMap((f) => wrap(f.text, Math.max(1, n - 2)).map((t) => [sp(P, "warn", ` ${t}`)]));
      const detailLines = [...full, ...(full.length && filingDetail.length ? [[]] : []), ...filingDetail];
      maxBack = Math.max(0, detailLines.length - bodyH);
      const at = Math.min(detail, maxBack);
      body = detailLines.slice(at, at + bodyH);
      hints = [k("j/k", `scroll ${at + 1}-${Math.min(detailLines.length, at + bodyH)}/${detailLines.length}`, 1), k("⏎/esc", "close", 1), k("?", "help", 1), k("q", "quit", 1)];
    } else {
      // The globals give way first (collapsing filing lines to a count before dropping globals), then the rows, to the selected rule's error.
      const fitsWith = (lead: number) => bodyH - lead - 1 - 1 - 1 >= full.length;
      const fits = (ls: Line[]) => bodyH >= ls.length + 2 && (!full.length || fitsWith(ls.length));
      const lead = fits(pre) ? pre : fs.length && fits(preCompact) ? preCompact : fs.length && fits([summaryLine]) ? [summaryLine] : [];
      const overflowed = fs.length > 0 && lead !== pre;
      if (!msg) msg = info.problem && lead !== pre && lead !== preCompact ? info.problem : !lead.length ? summaryText : "";
      const room = bodyH - lead.length - 1;
      const shown = full.slice(0, Math.max(0, room - 2));
      if (full.length || fs.length) hints = [k("⏎", full.length ? (overflowed ? "error/filings" : "full error") : "filings", 1), k("j/k", "select", 2), k("i/esc", "back", 2), k("r", "refresh", 3), k("?", "help", 1), k("q", "quit", 1)];
      const vis = Math.max(1, room - (shown.length ? shown.length + 1 : 0));
      if (r && cols[0]!.cell(r).trimEnd() !== r.id) {
        const coreW = hints.filter((x) => x.prio === 1).reduce((a, x) => a + x.line.reduce((b, s) => b + Bun.stringWidth(s.t), 0), 0);
        const room = n - coreW;
        if (room >= 6) {
          const fullId = ` (${clean(r.id, 120)})`;
          prefix = Bun.stringWidth(fullId) <= room ? [sp(P, "dim", fullId)] : clip([sp(P, "dim", fullId)], room);
        }
      }
      const start = scroll(sel, info.rules.length, vis);
      const rows = info.rules.slice(start, start + vis).map((x, i) => {
        const isSel = start + i === sel;
        const st = isSel ? { bg: P.sel, r: P.mono ? true : undefined } : {};
        const bar = isSel ? sp(P, "accent", "▌", { ...st, b: true }) : sp(P, "fg", " ", st);
        return cells(cols.map((c) => c.cell(x)), st, (k) => (!x.enabled ? "dim" : cols[k]!.head === "✕" ? "bad" : "fg"), bar);
      });
      const empty = [[sp(P, "dim", " no rules")], ...wrap("add intake rules in .tender/config.yaml and list them in hub.intake.enabled, or add hub.intake.rules in tender.json; press r to refresh", Math.max(1, n - 1)).map((l) => [sp(P, "dim", ` ${l}`)])];
      body = [...lead, cells(cols.map((c) => c.head), {}, () => "dim"), ...(rows.length ? rows : empty)];
      if (shown.length) body.push(...Array.from({ length: Math.max(1, bodyH - body.length - shown.length) }, () => []), ...shown);
    }
  }
  const footer = msg ? clip([sp(P, "warn", ` ${clean(msg, 300)} `, { b: true })], n) : hintBar(hints, n, prefix);
  const lines = [clip(top, n, bg), ...body.slice(0, bodyH).map((l) => clip(l, n))];
  while (lines.length < h - 1) lines.push(clip([], n));
  if (h >= 2) lines.push(footer);
  return { lines: lines.slice(0, h), maxBack };
}
