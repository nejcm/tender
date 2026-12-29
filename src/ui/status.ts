import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_NAMES, AGENTS, type AgentName, authState, DEFAULT_AGENT, optedIn, recordedAgent, withNodeDb } from "../agents";
import { type Lookup, withFile } from "../agents/agent";
import { allowedRepo, repoDir } from "../config/config";
import { NODE_DB } from "../db";
import { forgeOf } from "../forges";
import { cloneState, IN_REVIEW_FILE, overParked, running, tasksOf, windows, winName, worktreeIds } from "../session/windows";
import { readParked } from "../session/parked";
import { WOULD } from "../review/merge";
import { phaseProgress, type PhaseStatus, savedType, type Step } from "../review/phases";
import { openQuestion } from "../session/question";
import { type CloneState, resolve, type State } from "../session/state";
import { closedNote } from "../start-window";
import type { Failure } from "../agents/failure";
import type { AuthState } from "../protocol";
import { lastFailure, stamp, transcript } from "./tail";
import type { Config, Io } from "../types";
import { clean, dur, mtime, withId } from "../util";

export const WAITS = { awaiting: "waiting for your answer (session stopped, slot free)", answered: "waiting to start again" };
const isWaits = (s: string): s is keyof typeof WAITS => s in WAITS;

export interface Row {
  id: string;
  /** The hub's `T-<n>` for the clone's ticket, from `node.db`. */
  task?: string;
  repo: string;
  agent: AgentName;
  /** The task type chosen at start, from `<ID>.type`. */
  type: { name: string; instructions: string } | null;
  session: CloneState;
  state: State;
  stateSince: number | null;
  waitingFor: string | null;
  tool: { name: string; since: number | null; ageMs: number | null } | null;
  runtimeMs: number | null;
  idleMs: number | null;
  startedAt: number | null;
  phases: { done: number; total: number; items: PhaseItem[] } | null;
  pr: string | null;
  /** tender's last auto-merge verdict on the PR's head (the `<ID>.merge` marker): "would" in shadow would merge, "held" refused. */
  merge: "would" | "held" | null;
  /** The ticket carries needs-human (the parked marker the poll writes, see `readParked`): why, and since when (ms). */
  parked: { reason: string; since: number } | null;
  /** Why the runner kept a closed ticket's clone (`<ID>.kept`). */
  kept: string | null;
  /** How the runner last saw the ticket close (`<ID>.closed`): `merged` is done with its PR merged. */
  closed: Closed | null;
  reason: string | null;
  /** Provider error the session's newest transcript ends on or its state hook recorded, from `lastFailure()`; one with `waitingSince` only while the running session waits for it. */
  failure: Failure | null;
  transcript: string | null;
  /** tmux window id (`@3`) while `running`. */
  window: string | null;
}

const CLOSED = ["merged", "done", "canceled", "deleted"] as const;
export type Closed = (typeof CLOSED)[number];

export interface PhaseItem {
  key: string;
  title: string;
  status: PhaseStatus;
  startedAt: number | null;
  endedAt: number | null;
  steps?: Step[];
}

function progress(dir: string, id: string) {
  const p = phaseProgress(dir, id);
  return p && { ...p, items: p.items.map((x) => ({ key: clean(x.key, 40), title: clean(x.title, 120), status: x.status, startedAt: x.startedAt, endedAt: x.endedAt, ...(x.steps && { steps: x.steps.map((st) => ({ title: clean(st.title, 80), status: st.status })) }) })) };
}

const mergeMark = (f: string) => withFile(f, (fd) => (readFileSync(fd, "utf8").split("\n").at(-1)!.startsWith(WOULD) ? "would" : "held")) ?? null;

const MAX_PR_BYTES = 512;

function savedPr(dir: string, id: string) {
  const url = withFile(join(dir, `${id}.pr`), (fd, st) => (st.size <= MAX_PR_BYTES ? readFileSync(fd, "utf8").trim() : undefined));
  return url && forgeOf().isPrUrl(url) ? url : null;
}

function typeOf(dir: string, id: string) {
  const t = savedType(dir, id);
  return t && { name: clean(t.name, 40), instructions: clean(t.instructions, 300) };
}

const MAX_KEPT_BYTES = 4096;

const keptOf = (dir: string, id: string) => withFile(join(dir, `${id}.kept`), (fd, st) => (st.size <= MAX_KEPT_BYTES ? clean(readFileSync(fd, "utf8"), 80) : undefined)) || null;

function closedOf(dir: string, id: string) {
  const v = withFile(join(dir, `${id}.closed`), (fd, st) => (st.size <= 16 ? readFileSync(fd, "utf8").trim() : undefined));
  return CLOSED.find((c) => c === v) ?? null;
}

function parkedOf(dir: string, id: string) {
  const p = readParked(dir, id);
  return p && { reason: clean(p.reason, 40), since: p.since };
}

export function rows(cfg: Config, wins: Map<string, string>, home = homedir(), now = Date.now(), feeds: Partial<Record<AgentName, Lookup>> = {}): Row[] {
  const tasks = tasksOf(cfg);
  return Object.values(cfg.repos).flatMap((r) => {
    const dir = repoDir(cfg, r.key);
    return worktreeIds(dir).sort().map((id): Row => {
      const wt = join(dir, id);
      const started = mtime(join(dir, `${id}.sh`)) ?? mtime(wt);
      const agent = recordedAgent(dir, id);
      const t = transcript(wt, agent, home, started) ?? null;
      const session = cloneState(dir, id, wins.has(winName(r.key, id)));
      const ended = session === "ended" ? mtime(join(dir, `${id}.ended`)) : undefined;
      const idleMs = t ? Math.max(0, Math.round(now - (stamp(wt, agent, home, started) ?? now))) : null;
      const resolved = resolve(session, session === "running" && agent ? feeds[agent]?.(wt, started ?? 0, now) : undefined, idleMs, now);
      const pr = savedPr(dir, id);
      // Answers are only delivered before a PR exists, so an open question after it is not news.
      const live = resolved.state === "idle" && !pr && openQuestion(dir, id) ? { ...resolved, state: "question" as const } : resolved;
      const tool = live.state === "working" && live.tool ? { name: clean(live.tool.name, 40) || "tool", since: live.tool.since, ageMs: live.tool.since === null ? null : Math.max(0, now - live.tool.since) } : null;
      const kept = keptOf(dir, id);
      const closed = closedOf(dir, id);
      const agentName = agent ?? DEFAULT_AGENT;
      const fail = lastFailure(wt, agentName, started ?? 0);
      const over = fail?.waitingSince !== undefined && (session !== "running" || fail.until! <= now);
      const failure: Failure | null = fail && !over ? { cause: fail.cause, ...(fail.until !== undefined && { until: fail.until }), ...(fail.waitingSince !== undefined && { waitingSince: fail.waitingSince }) } : null;
      const task = tasks.get(winName(r.key, id));
      return {
        id,
        ...(task && { task }),
        repo: r.key,
        agent: agentName,
        type: typeOf(dir, id),
        session,
        state: live.state,
        stateSince: live.since,
        waitingFor: live.waitingFor,
        tool,
        startedAt: started === undefined ? null : Math.round(started),
        runtimeMs: started === undefined ? null : Math.max(0, Math.round((ended ?? now) - started)),
        idleMs,
        phases: progress(dir, id),
        pr,
        merge: mergeMark(join(dir, `${id}.merge`)),
        parked: parkedOf(dir, id),
        kept,
        closed,
        reason: rowReason({ session, kept, closed, pr }),
        failure,
        transcript: t,
        window: session === "running" ? wins.get(winName(r.key, id)) ?? null : null,
      };
    });
  });
}

export async function snapshot(cfg: Config, io: Io, home = homedir(), now = Date.now(), prepare = (a: AgentName, wts: string[]) => AGENTS[a].live(home, wts)) {
  const wins = await windows(cfg, io);
  const up = new Map<AgentName, string[]>();
  for (const w of wins.keys()) {
    const key = w.slice(0, w.lastIndexOf("/"));
    const [dir, id] = [repoDir(cfg, key), w.slice(key.length + 1)];
    const agent = cfg.repos[key] && recordedAgent(dir, id);
    if (agent) up.set(agent, [...(up.get(agent) ?? []), join(dir, id)]);
  }
  return rows(cfg, wins, home, now, Object.fromEntries(await Promise.all([...up].map(async ([a, wts]) => [a, await prepare(a, wts)]))));
}

export const sessionLook = (r: Pick<Row, "session" | "state">) => (r.session === "running" || r.session === "ended" ? r.state : r.session);

export const label = (r: Pick<Row, "session" | "state" | "parked">) => (r.parked && !isWaits(r.session) && r.state !== "waiting" && r.state !== "question" ? "parked" : sessionLook(r));

const prNum = (pr: string) => {
  const n = /\d+$/.exec(pr)?.[0];
  return n ? `#${n}` : null;
};

export function rowReason(r: Pick<Row, "session" | "kept" | "closed" | "pr">) {
  if (r.session === "running") return null;
  const n = r.pr && prNum(r.pr);
  const merged = r.closed === "merged" ? (n ? `merged ${n}` : "merged") : null;
  if (r.kept) return `${merged ? `${merged}, ` : ""}cleanup blocked: ${r.kept}`;
  if (merged) return merged;
  if (r.closed) return "closed";
  if (isWaits(r.session)) return WAITS[r.session];
  if (r.session === "orphan") return n ? `session ended, PR ${n}` : "process gone";
  return null;
}

export const finished = (r: Pick<Row, "session" | "kept" | "parked">) => r.session === "ended" && !r.kept && !r.parked;

export const prLabel = (r: Row) => [r.pr && prNum(r.pr), r.merge].filter(Boolean).join(" ") || "-";

const inReviewCounts = (cfg: Config): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(join(cfg.workspaceRoot, IN_REVIEW_FILE), "utf8"));
  } catch {
    return {};
  }
};

export function reviewLimit(cfg: Config) {
  const counts = inReviewCounts(cfg);
  const n = (k?: string) => (k === undefined ? Object.values(counts) : [counts[k]]).reduce((a: number, b) => a + (Number(b) || 0), 0);
  const full = [
    ...(cfg.maxInReview !== undefined && n() >= cfg.maxInReview ? [`${n()}/${cfg.maxInReview} on this host`] : []),
    ...Object.values(cfg.repos).flatMap((r) => (r.maxInReview !== undefined && n(r.key) >= r.maxInReview ? [`${n(r.key)}/${r.maxInReview} in ${r.key}`] : [])),
  ];
  return full.length ? `maxInReview reached, no new starts: ${full.join(", ")}` : undefined;
}

export const startLimits = (cfg: Config) => [closedNote(cfg.startWindow, Date.now()), reviewLimit(cfg)].filter((l) => l !== undefined);

function taskWaits(cfg: Config, wins: Map<string, string>, task: string) {
  if (!existsSync(join(cfg.workspaceRoot, NODE_DB))) return;
  return withNodeDb(cfg, (db) => {
    const held = db.query<{ repo: string; ticket: string }, [string]>("SELECT repo, ticket FROM attempts WHERE task = ? AND state = 'held'").get(task);
    const session = held && cloneState(repoDir(cfg, held.repo), held.ticket, wins.has(winName(held.repo, held.ticket)));
    return session && isWaits(session) ? session : undefined;
  });
}

export function hostWhy(cfg: Config, wins: Awaited<ReturnType<typeof windows>>, repo: string, task?: string) {
  const key = allowedRepo(cfg, repo);
  if (!key) return [{ code: "not_served", text: `${repo} is not in this host's repos` }];
  const r = cfg.repos[key]!;
  const cap = (n?: number) => (n === undefined ? "no cap" : `cap ${n}`);
  const counts = inReviewCounts(cfg);
  const reviewing = Object.values(counts).reduce((a: number, b) => a + (Number(b) || 0), 0);
  // No tmux session at all runs nothing; any other listing failure leaves the count unknown.
  const [all, here] = wins.listed || wins.absent ? [running(cfg, wins), running(cfg, wins, key)] : [];
  const over = overParked(cfg, wins);
  const full = all !== undefined && (all + over >= cfg.maxConcurrent || here! >= (r.maxConcurrent ?? Infinity));
  const closed = closedNote(cfg.startWindow, Date.now());
  // A pass counts only while some limit is set.
  const limited = cfg.maxInReview !== undefined || Object.values(cfg.repos).some((x) => x.maxInReview !== undefined);
  const reviewFull = (Number(counts[key]) || 0) >= (r.maxInReview ?? Infinity) || reviewing >= (cfg.maxInReview ?? Infinity);
  const waits = task && taskWaits(cfg, wins, task);
  return [
    ...(waits ? [{ code: waits, text: WAITS[waits] }] : []),
    all === undefined ? { code: "sessions", text: "this host's tmux windows could not be listed, so its running sessions are unknown" } : { code: full ? "at_cap" : "sessions", text: `this host runs ${all} sessions (maxConcurrent ${cfg.maxConcurrent}), ${here} in ${key} (${cap(r.maxConcurrent)})${over ? `; ${over} more idle parked than that, each keeping a slot from new work` : ""}` },
    ...(limited ? [{ code: reviewFull ? "review_cap" : "in_review", text: `its last pass counted ${reviewing} in work or in review toward maxInReview, ${Number(counts[key]) || 0} in ${key} (host ${cap(cfg.maxInReview)}, repo ${cap(r.maxInReview)})` }] : []),
    ...(closed ? [{ code: "outside_window", text: closed }] : []),
  ];
}

const stateCell = (r: Row) => {
  if (r.waitingFor) return `${r.state}: ${r.waitingFor}`;
  const l = label(r);
  if (l === "parked") return `parked: ${r.parked!.reason}`;
  if (r.failure?.waitingSince !== undefined) return `waits for usage limit${pausedUntil(r.failure.until)}`;
  if (l === "working" && r.tool) return r.tool.ageMs !== null ? `working (tool running ${dur(r.tool.ageMs)})` : "working (tool running)";
  if (r.reason) return r.reason;
  return l;
};

const phasesCell = (r: Row) => (r.phases === null ? (r.session === "running" ? "no plan yet" : "-") : r.phases.total === 0 ? "0/0" : `${r.phases.done}/${r.phases.total}`);

export function table(rs: Row[], { all = false } = {}) {
  if (!rs.length) return "no worktrees";
  const shown = all ? rs : rs.filter((r) => !finished(r));
  const hidden = rs.length - shown.length;
  const hiddenLine = hidden ? `${hidden} ended row${hidden === 1 ? "" : "s"} hidden; tender status --all shows ${hidden === 1 ? "it" : "them"}` : "";
  if (!shown.length) return `no active worktrees (${hiddenLine})`;
  const cells = shown.map((r) => [
    withId(r.id, r.task),
    r.repo,
    r.agent,
    r.session === "orphan" && r.pr && !r.kept && !r.closed ? "ended" : r.session,
    stateCell(r),
    dur(r.runtimeMs),
    dur(r.idleMs),
    phasesCell(r),
    prLabel(r),
  ]);
  const grid = [["ID", "REPO", "AGENT", "SESSION", "STATE", "RUNTIME", "IDLE", "PHASES", "PR"], ...cells].map((c) => c.map((x, i) => clean(x, i === 4 ? 100 : 80)));
  const w = grid[0]!.map((_, i) => Math.max(...grid.map((c) => Bun.stringWidth(c[i]!))));
  const lines = grid.map((c) => c.map((x, i) => x + " ".repeat(w[i]! - Bun.stringWidth(x))).join("  ").trimEnd());
  const notes = [
    ...(shown.some((r) => r.session !== "running" && r.kept) ? ["kept clones: push or discard the work, then delete <ID>.kept to retry cleanup at the next poll (else hourly), or rm -rf the clone and its <ID>.* files"] : []),
    ...(hiddenLine ? [hiddenLine] : []),
  ];
  if (notes.length) lines.push("", ...notes);
  return lines.join("\n");
}

export type ForgeLogin = { name: string; ok: boolean; error?: string; app?: number };
export type LocalAuth = { agents: Partial<Record<AgentName, AuthState>>; forge: ForgeLogin };

export async function forgeLogin(cfg: Config, io: Io): Promise<ForgeLogin> {
  const f = forgeOf();
  const error = await f.loggedIn(io).then(() => undefined, (e: Error) => e.message);
  return { name: f.name, ok: !error, ...(error && { error }), ...(cfg.hub?.githubApp && { app: cfg.hub.githubApp.id }) };
}

/** A `hub` source counts only once the hub has answered. */
export const agentLogins = (cfg: Config, home: string, installed = (a: AgentName) => !!Bun.which(AGENTS[a].binary), heard = true) =>
  Object.fromEntries(AGENT_NAMES.filter((a) => cfg.agentAuth?.[a] || (optedIn(cfg, a) && installed(a))).map((a) => [a, authState(cfg, { home }, a)] as const).filter(([, x]) => heard || x.source !== "hub")) as LocalAuth["agents"];

// A hub drops a pause's `until` once it is past, so a stored `paused` may have none.
export const iso = (ms: unknown) => (typeof ms === "number" && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined);
const pausedUntil = (until: unknown) => (iso(until) ? ` until ${iso(until)!.slice(0, 16).replace("T", " ")} UTC` : "");
export const authWord = (x: AuthState) => `${x.status === "expiry" ? `expires ${iso(x.expires_at)?.split("T")[0] ?? "?"}` : x.status === "paused" ? `paused${pausedUntil(x.until)}` : x.status}${x.reason ? ` (${clean(x.reason, 160)})` : ""}`;
export const authLines = ({ agents, forge }: LocalAuth) => [
  ...Object.entries(agents).map(([a, x]) => `auth ${a} ${x.source}  ${authWord(x)}`),
  `forge ${forge.name}  ${forge.ok ? "logged in" : `not logged in (${clean(forge.error!, 200)})`}${forge.app ? `  App ${forge.app}` : ""}`,
];
