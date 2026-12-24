import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { combine, parseRepoConfig, repoConfig } from "./config/repo-config";
import { hubFile, isStore, SCHEMA } from "./db";
import { baseBranch, forgeOf } from "./forges";
import type { SincePr } from "./forges/forge";
import { ticketAt } from "./intake";
import { ruleRepo } from "./intake-protocol";
import { agentTicket } from "./prs";
import { prMode, trustRule } from "./review/merge";
import { PHASE_KEY } from "./review/phases";
import type { AutoMerge, Config, Io, Session } from "./types";
import { clean, dur, strip } from "./util";
import { type WarningCode, warningVolume, WARNINGS } from "./warnings";

const DAY = 86_400_000;
const MAX_PHASE_MS = 30 * DAY;
const MAX_PHASE_CELL = 5;
export const DEFAULT_DAYS = 90;
export const LIMIT = 500;
const REST = "(rest)";
const MIXED = "(mixed)";
const UNKNOWN = "(unknown)";
const DEFAULT_MODEL = "(default)";
/** A path is recommended one mode up only with this many merged PRs in the window and no revert. */
export const MIN_MERGED = 20;
/** Moving `shadow` to `intelligent` also needs this many shadow decisions, agreeing at this rate. */
export const MIN_SHADOW = 20;
export const MIN_AGREE = 0.95;

export interface PathStats {
  path: string;
  /** Null for MIXED, whose PRs ran under no single path's mode. */
  mode: AutoMerge | null;
  merged: number;
  reverted: number;
  /** Mean feedback rounds per merged PR, from this host's events. */
  rounds: number | null;
  medianHoursToMerge: number | null;
  shadow: { agreed: number; total: number };
  recommend?: AutoMerge;
}

export interface PhaseStats {
  count: number;
  medianMs: number;
}

interface GroupStats {
  /** Tickets whose latest `start` in the window falls in this group, and how many of them tender parked. */
  started: number;
  parked: number;
  merged: number;
  reverted: number;
  rounds: number | null;
  medianHoursToMerge: number | null;
}

export interface TypeStats extends GroupStats {
  type: string;
  /** Median observed wall time (ms) and sample count per phase key for this type, slowest first. */
  phases: Record<string, PhaseStats>;
}

export interface AgentStats extends GroupStats {
  /** `agent/model`. */
  agent: string;
}

export interface RepoStats {
  repo: string;
  truncated: boolean;
  error?: string;
  /** Set when `.tender/` could not be read: paths assume no trust rules and no path is recommended. */
  configError?: string;
  paths: PathStats[];
  judge: { agreed: number; disagreed: number; ignored: number };
  recheck: { rechecked: number; reopened: number };
  /** Per warning code: rows, distinct bound attempts, and distinct unbound (identity, hour) occurrences. */
  warnings: Warnings;
  byType?: TypeStats[];
  byAgent?: AgentStats[];
}

type Ev = { id: number; repo: string; ticket: string; kind: string; data: string | null };
type Seen = Map<string, string>;
type Warnings = Partial<Record<WarningCode, { events: number; attempts: number; unbound: number }>>;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return !s.length ? null : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

/** One mode up when the path's record clears the thresholds; never from `off` or past `all`. */
export function recommend(p: Pick<PathStats, "mode" | "merged" | "reverted" | "shadow">): AutoMerge | undefined {
  if (p.reverted || p.merged < MIN_MERGED) return;
  if (p.mode === "shadow" && p.shadow.total >= MIN_SHADOW && p.shadow.agreed / p.shadow.total >= MIN_AGREE) return "intelligent";
  if (p.mode === "intelligent") return "all";
}

// The trust rule every file falls under, REST when none matches any, else MIXED (several, or a file list that may be incomplete).
// The listing has no rename old path and stops at 100 files, so those PRs go under MIXED.
function pathOf(s: Session, pr: SincePr) {
  const files = pr.files ?? [];
  if (!files.length || files.length >= 100 || files.some((f) => f.status === "renamed")) return MIXED;
  const rules = new Set(files.map((f) => trustRule(s, f.filename)));
  const [only] = rules;
  return rules.size > 1 ? MIXED : only ? only.paths.join(", ") : REST;
}

async function session(io: Io, cfg: Config, key: string) {
  const r = cfg.repos[key]!;
  const base = await baseBranch(io, r);
  const c = await repoConfig(io, r, base).catch((e: Error) => ({ error: strip(e.message), config: undefined }));
  if (!c.config) io.log(`stats ${key}: .tender/ unreadable, so paths are guessed and nothing is recommended: ${c.error}`);
  return { s: combine(r, base, c.config ?? parseRepoConfig([])), configError: c.config ? undefined : c.error };
}

// Search returns at most 1000 hits, so the window steps back to the oldest PR of each full page; a full page that does not move it is truncated.
async function listSince(io: Io, key: string, since: number) {
  const day = new Date(since).toISOString().slice(0, 10);
  const prs = new Map<number, SincePr>();
  let to: string | undefined;
  for (;;) {
    const page = await forgeOf(key).listPrsSince(io, key, day, to, LIMIT);
    for (const p of page) if (!prs.has(p.number)) prs.set(p.number, p);
    if (page.length < LIMIT) return { list: [...prs.values()], truncated: false };
    const oldest = page.reduce((a, p) => (Date.parse(p.createdAt!) < Date.parse(a) ? p.createdAt! : a), page[0]!.createdAt!);
    if (oldest === to) return { list: [...prs.values()], truncated: true };
    if (Date.parse(oldest) < since) return { list: [...prs.values()], truncated: false };
    to = oldest;
  }
}

async function repoStats(cfg: Config, io: Io, key: string, evs: Ev[], seen: Seen, warnings: Warnings, since: number, by?: "type" | "agent"): Promise<RepoStats> {
  const mine = evs.filter((e) => e.repo === key);
  const data = (e: Ev) => JSON.parse(e.data ?? "{}");
  const judge = { agreed: 0, disagreed: 0, ignored: 0 };
  for (const v of mine.filter((e) => e.kind === "judge")) {
    const d = data(v);
    if (d.fromComment) continue;
    const worked = mine.some((e) => e.kind === "start" && e.ticket === v.ticket && e.id > v.id);
    const state = seen.get(`${d.rule}\0${v.ticket}`);
    const closed = !worked && ["done", "closed", "canceled"].includes(state!);
    if (!worked && !closed) judge.ignored++;
    else if ((d.labels?.length > 0) === worked) judge.agreed++;
    else judge.disagreed++;
  }
  const rechecks = mine.filter((e) => e.kind === "recheck");
  const out: RepoStats = { repo: key, truncated: false, paths: [], judge, recheck: { rechecked: rechecks.length, reopened: rechecks.filter((e) => data(e).state === "still").length }, warnings, ...(by === "type" && { byType: [] }), ...(by === "agent" && { byAgent: [] }) };

  const forge = forgeOf(key);
  let list: SincePr[];
  let s: Session;
  try {
    const name = await forge.canonical(io, key);
    if (!name || !forge.sameRepo(name, key)) throw new Error("GitHub resolves it to another repo");
    let configError: string | undefined;
    ({ s, configError } = await session(io, cfg, key));
    if (configError) out.configError = configError;
    ({ list, truncated: out.truncated } = await listSince(io, key, since));
  } catch (e) {
    io.log(`stats ${key}: skipped: ${(e as Error).message}`);
    return { ...out, error: (e as Error).message };
  }
  list = list.filter((p) => Date.parse(p.createdAt!) >= since);
  const reverted = new Set(
    list.flatMap((p) => {
      const m = p.state === "merged" ? forge.revertOf?.(p.body ?? "") : undefined;
      return m && forge.sameRepo(m.repo, key) && m.n < p.number ? [m.n] : [];
    }),
  );
  const rounds = (id: string) => mine.filter((e) => e.kind === "feedback-round" && e.ticket === id).length;
  const fared = (merged: SincePr[]) => ({
    merged: merged.length,
    reverted: merged.filter((x) => reverted.has(x.number)).length,
    rounds: round1(merged.length ? merged.reduce((n, x) => n + rounds(agentTicket(x)!), 0) / merged.length : null),
    medianHoursToMerge: round1(median(merged.map((x) => (Date.parse(x.mergedAt!) - Date.parse(x.createdAt!)) / 3_600_000))),
  });
  const auto = new Set(mine.filter((e) => e.kind === "merged" && data(e).auto).map((e) => data(e).pr));
  const shadow = new Map(mine.filter((e) => e.kind === "gate" && data(e).mode === "shadow").map((e) => [data(e).pr as string, data(e)]));
  const paths = new Map<string, { merged: SincePr[]; shadow: { agreed: number; total: number } }>();
  for (const pr of list) {
    if (!agentTicket(pr)) continue;
    const path = pathOf(s, pr);
    const p = paths.get(path) ?? paths.set(path, { merged: [], shadow: { agreed: 0, total: 0 } }).get(path)!;
    if (pr.state === "merged") p.merged.push(pr);
    const g = shadow.get(pr.url);
    if (!g || pr.state === "open" || auto.has(pr.url)) continue;
    const unchanged = pr.state === "merged" && pr.headSha === g.head;
    p.shadow.total++;
    if (g.merge === unchanged) p.shadow.agreed++;
  }
  const last = (x: string) => [REST, MIXED].indexOf(x);
  for (const [path, p] of [...paths].sort(([a], [b]) => last(a) - last(b) || a.localeCompare(b))) {
    const rule = s.trust.find((t) => t.paths.join(", ") === path);
    const st: PathStats = {
      path,
      mode: path === MIXED ? null : prMode({ autoMerge: rule?.autoMerge ?? s.autoMerge, ceiling: s.ceiling, trust: [] }),
      ...fared(p.merged),
      shadow: p.shadow,
    };
    st.recommend = out.configError ? undefined : recommend(st);
    out.paths.push(st);
  }
  if (!by) return out;
  const groupOf = new Map<string, string>();
  for (const e of mine) if (e.kind === "start") groupOf.set(e.ticket, by === "type" ? typeName(data(e)) : agentName(data(e)));
  const parked = new Set(mine.filter((e) => e.kind === "park").map((e) => e.ticket));
  const groups = new Map<string, { started: number; parked: number; merged: SincePr[]; phases: Map<string, number[]> }>();
  const group = (g: string) => groups.get(g) ?? groups.set(g, { started: 0, parked: 0, merged: [], phases: new Map() }).get(g)!;
  for (const [ticket, g] of groupOf) {
    group(g).started++;
    if (parked.has(ticket)) group(g).parked++;
  }
  for (const pr of list) if (pr.state === "merged" && agentTicket(pr)) group(groupOf.get(agentTicket(pr)!) ?? UNKNOWN).merged.push(pr);
  const sorted = () => [...groups].sort(([a], [b]) => Number(a === UNKNOWN) - Number(b === UNKNOWN) || a.localeCompare(b));
  if (by === "agent") {
    out.byAgent = sorted().map(([agent, g]) => ({ agent, started: g.started, parked: g.parked, ...fared(g.merged) }));
    return out;
  }
  for (const e of mine) {
    if (e.kind !== "phase") continue;
    const d = data(e);
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    if (typeof d.key !== "string" || !PHASE_KEY.test(d.key)) continue;
    const ms = phaseDurationMs(d);
    if (ms === null) continue;
    const type = groupOf.get(e.ticket) ?? typeName(d);
    const ps = group(type).phases;
    const xs = ps.get(d.key) ?? ps.set(d.key, []).get(d.key)!;
    xs.push(ms);
  }
  const summarizePhases = (ps: Map<string, number[]>): Record<string, PhaseStats> =>
    Object.fromEntries(
      [...ps]
        .map(([k, xs]) => [k, { count: xs.length, medianMs: Math.round(median(xs)!) }] as const)
        .sort(([ak, a], [bk, b]) => b.medianMs - a.medianMs || ak.localeCompare(bk)),
    );
  out.byType = sorted().map(([type, g]) => ({ type, started: g.started, parked: g.parked, ...fared(g.merged), phases: summarizePhases(g.phases) }));
  return out;
}

const name = (x: unknown, max?: number) => (typeof x === "string" ? clean(x, max) : "");
const typeName = (d: Record<string, unknown>) => name(d.type, 32) || UNKNOWN;
const agentName = (d: Record<string, unknown>) => {
  const agent = name(d.agent);
  return agent ? `${agent}/${name(d.model) || DEFAULT_MODEL}` : UNKNOWN;
};

function phaseDurationMs(d: Record<string, unknown>): number | null {
  const hasSpan = d.startedAt !== undefined && d.endedAt !== undefined;
  let span: number | null = null;
  if (hasSpan) {
    if (typeof d.startedAt !== "number" || typeof d.endedAt !== "number" || !Number.isFinite(d.startedAt) || !Number.isFinite(d.endedAt)) return null;
    span = d.endedAt - d.startedAt;
  }
  let ms: number | null = span;
  if (d.durationMs !== undefined) {
    if (typeof d.durationMs !== "number" || !Number.isFinite(d.durationMs)) return null;
    if (span !== null && d.durationMs !== span) return null;
    ms = d.durationMs;
  }
  return ms !== null && Number.isFinite(ms) && ms >= 0 && ms <= MAX_PHASE_MS ? ms : null;
}

const UNSEEN = {
  intelligent: "hand-made reverts are not counted",
  all: "the sample cannot show how large changes, edited tests and unassessed medium changes fare, which `all` also merges",
};

export const SHADOW_ASSUMES = "shadow agreement assumes one host makes merge decisions per repo: another host's auto-merge counts as a human merge";

export const advice = (repo: string, p: PathStats) =>
  p.recommend && `${repo} ${p.path}: ${p.merged} merged, ${p.reverted} reverts${p.shadow.total ? `, shadow agreed ${p.shadow.agreed}/${p.shadow.total}` : ""} → consider \`${p.recommend}\` (now \`${p.mode}\`): thresholds met, but ${UNSEEN[p.recommend as keyof typeof UNSEEN]}`;

// Read-only: never creates or writes (SQLite may still create the WAL's -wal and -shm sidecars); a missing or still-empty file is no history.
function history(file: string, since: string, repos: string[]): { evs: Ev[]; seen: Seen; warnings: Map<string, Warnings> } {
  const none = { evs: [], seen: new Map(), warnings: new Map() };
  if (!existsSync(file)) return none;
  const db = new Database(file, { readonly: true });
  try {
    if (!isStore(db, SCHEMA, file)) return none;
    // Only the hub writes these kinds, so one with an actor is a token's claim.
    const evs = db.query<Ev, [string]>("SELECT id, repo, ticket, kind, data FROM events WHERE at >= ? AND (actor_id IS NULL OR kind NOT IN ('gate', 'merged', 'judge')) ORDER BY id").all(since);
    const rows = db.query<{ rule: string; ticket_url: string; state: string }, []>("SELECT rule, ticket_url, state FROM intake_seen WHERE ticket_url IS NOT NULL").all();
    const seen: Seen = new Map(
      rows.flatMap((r) => {
        const t = ticketAt(r.ticket_url, ruleRepo(r.rule));
        return t ? [[`${r.rule}\0${t.id}`, r.state] as const] : [];
      }),
    );
    const warnings = new Map(repos.map((repo) => [repo, Object.fromEntries(warningVolume(db, since, repo).map(({ code, events, attempts, unbound }) => [code, { events, attempts, unbound }]))]));
    return { evs, seen, warnings };
  } finally {
    db.close();
  }
}

/** Read-only trust signals per repo and trust path over the last `days`: GitHub for PRs, the hub's store (`hub.db`, else `tender.db`) for decisions. */
export async function stats(cfg: Config, io: Io, { days = DEFAULT_DAYS, now = Date.now(), by }: { days?: number; now?: number; by?: "type" | "agent" } = {}) {
  const since = now - days * DAY;
  const { evs, seen, warnings } = history(hubFile(cfg), new Date(since).toISOString(), Object.keys(cfg.repos));
  const repos: RepoStats[] = [];
  for (const key of Object.keys(cfg.repos)) repos.push(await repoStats(cfg, io, key, evs, seen, warnings.get(key) ?? {}, since, by));
  return { host: cfg.host, days, since: new Date(since).toISOString(), limit: LIMIT, shadowAssumes: SHADOW_ASSUMES, repos, recommendations: repos.flatMap((r) => r.paths.flatMap((p) => advice(r.repo, p) ?? [])) };
}

const cell = (x: number | null) => (x === null ? "-" : String(x));
const grid = (rows: string[][]) => {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((x) => x[i]!.length)));
  return rows.map((x) => `  ${x.map((c, i) => c.padEnd(w[i]!)).join("  ").trimEnd()}`);
};

/** The `stats` result as one table per repo, the repo × type or repo × agent table when asked for, then the recommendations. */
export function statsTable(r: Awaited<ReturnType<typeof stats>>) {
  const head = ["path", "mode", "merged", "reverted", "rounds", "hours", "shadow"];
  const lines = [`tender stats on ${r.host}: agent PRs opened since ${r.since.slice(0, 10)} (${r.days} days), listed ${r.limit} at a time`];
  for (const repo of r.repos) {
    lines.push("", repo.repo + (repo.error ? `: skipped, ${repo.error}` : repo.truncated ? `: ${r.limit} or more PRs opened in one second, so some may be missing` : ""));
    const rows = [head, ...repo.paths.map((p) => [p.path, p.mode ?? "-", String(p.merged), String(p.reverted), cell(p.rounds), cell(p.medianHoursToMerge), p.shadow.total ? `${p.shadow.agreed}/${p.shadow.total}` : "-"])];
    if (repo.paths.length) lines.push(...grid(rows));
    if (repo.configError) lines.push(`  no recommendations: .tender/ unreadable, paths assume no trust rules: ${repo.configError}`);
    const j = repo.judge;
    lines.push(`  judge: ${j.agreed} agreed, ${j.disagreed} disagreed, ${j.ignored} not acted on; recheck: ${repo.recheck.reopened} of ${repo.recheck.rechecked} reopened`);
    const ws = Object.entries(repo.warnings).map(([code, w]) => `${code} (${WARNINGS[code as WarningCode].title}): ${w.events} events, ${w.attempts} attempts, ${w.unbound} unbound`);
    lines.push(`  warnings: ${ws.join("; ") || "none"}`);
  }
  const fared = (g: GroupStats, merged = String(g.merged)) => [merged, String(g.reverted), cell(g.rounds), g.started ? `${g.parked}/${g.started}` : "-", cell(g.medianHoursToMerge)];
  const parksNote = "  Note: parks tender did not record (a label a human added) are not counted.";
  if (r.repos.some((x) => x.byType)) {
    const phaseCell = (ps: Record<string, PhaseStats>) => {
      const entries = Object.entries(ps);
      if (!entries.length) return "-";
      const shown = entries.slice(0, MAX_PHASE_CELL).map(([k, v]) => `${k} ${dur(v.medianMs)}`).join(", ");
      return entries.length > MAX_PHASE_CELL ? `${shown}, +${entries.length - MAX_PHASE_CELL} more` : shown;
    };
    const rows = r.repos.flatMap((x) => (x.byType ?? []).map((t) => [x.repo, t.type, ...fared(t), phaseCell(t.phases)]));
    lines.push("", "by type", ...grid([["repo", "type", "merged", "reverted", "rounds", "parks", "hours", "phases"], ...rows]), parksNote);
  }
  if (r.repos.some((x) => x.byAgent)) {
    const rows = r.repos.flatMap((x) => (x.byAgent ?? []).map((a) => [x.repo, a.agent, ...fared(a, `${a.merged}${a.merged < MIN_MERGED ? "*" : ""}`)]));
    lines.push("", "by agent", ...grid([["repo", "agent/model", "merged", "reverted", "rounds", "parks", "hours"], ...rows]), `  * fewer than ${MIN_MERGED} merged PRs, a small sample.`, parksNote);
  }
  lines.push("", ...(r.recommendations.length ? r.recommendations : ["No recommendations."]), "", `Note: ${r.shadowAssumes}.`);
  return lines.map(strip).join("\n");
}
