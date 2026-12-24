import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_NAMES, AGENTS, type AgentName, authState, DEFAULT_AGENT, optedIn, recordedAgent, withNodeDb } from "../agents";
import { type Lookup, withFile } from "../agents/agent";
import { allowedRepo, repoDir } from "../config/config";
import { NODE_DB } from "../db";
import { forgeOf } from "../forges";
import { handedOff, running, waitingFile, windows, winName } from "../session/launcher";
import { IN_REVIEW_FILE, worktreeIds } from "../pass";
import { readParked } from "../session/parked";
import { WOULD } from "../review/merge";
import { phaseProgress, type PhaseStatus, savedType, type Step } from "../review/phases";
import { openQuestion } from "../session/question";
import { resolve, type State } from "../session/state";
import { closedNote } from "../start-window";
import type { Failure } from "../agents/failure";
import type { AuthState } from "../protocol";
import { lastFailure, stamp, transcript } from "./tail";
import type { Config, Io } from "../types";
import { clean, dur, mtime } from "../util";

/** What a session stopped while its question waits says of itself. */
export const WAITS = { awaiting: "waiting for your answer (session stopped, slot free)", answered: "answered, waiting for a slot" };
const isWaits = (s: string): s is keyof typeof WAITS => s in WAITS;
const waitsOf = (dir: string, id: string) => (existsSync(waitingFile(dir, id)) ? (openQuestion(dir, id) ? "awaiting" : "answered") : undefined);

export interface Row {
  id: string;
  repo: string;
  agent: AgentName;
  /** The task type chosen at start, from `<ID>.type`. */
  type: { name: string; instructions: string } | null;
  /** tmux/marker view: `running` has a window, `ended` an `<ID>.ended`, `handoff` an `<ID>.handoff`, `awaiting` (its answer) or `answered` an `<ID>.waiting`, `orphan` none. */
  session: "running" | "ended" | "handoff" | keyof typeof WAITS | "orphan";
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
  /** Provider error the session's newest transcript ends on, from `lastFailure()`; one with `waitingSince` only while the running session waits for it. */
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

/** `feeds`: each agent's state lookup (missing: that agent's running rows are unknown). */
export function rows(cfg: Config, wins: Map<string, string>, home = homedir(), now = Date.now(), feeds: Partial<Record<AgentName, Lookup>> = {}): Row[] {
  return Object.values(cfg.repos).flatMap((r) => {
    const dir = repoDir(cfg, r.key);
    return worktreeIds(dir).sort().map((id): Row => {
      const wt = join(dir, id);
      const started = mtime(join(dir, `${id}.sh`)) ?? mtime(wt);
      const ended = mtime(join(dir, `${id}.ended`));
      const agent = recordedAgent(dir, id);
      const t = transcript(wt, agent, home, started) ?? null;
      const session = ended !== undefined ? "ended" : wins.has(winName(r.key, id)) ? "running" : handedOff(dir, id) ? "handoff" : (waitsOf(dir, id) ?? "orphan");
      const idleMs = t ? Math.max(0, now - (stamp(wt, agent, home, started) ?? now)) : null;
      const resolved = resolve(session, session === "running" && agent ? feeds[agent]?.(wt, started ?? 0, now) : undefined, idleMs, now);
      const pr = savedPr(dir, id);
      // Answers are only delivered before a PR exists, so an open question after it is not news.
      const live = resolved.state === "idle" && !pr && openQuestion(dir, id) ? { ...resolved, state: "question" as const } : resolved;
      const tool = live.state === "working" && live.tool ? { name: clean(live.tool.name, 40) || "tool", since: live.tool.since, ageMs: live.tool.since === null ? null : Math.max(0, now - live.tool.since) } : null;
      const kept = keptOf(dir, id);
      const closed = closedOf(dir, id);
      const agentName = agent ?? DEFAULT_AGENT;
      const fail = t ? lastFailure(wt, agentName, started ?? 0) : undefined;
      const over = fail?.waitingSince !== undefined && (session !== "running" || fail.until! <= now);
      const failure: Failure | null = fail && !over ? { cause: fail.cause, ...(fail.until !== undefined && { until: fail.until }), ...(fail.waitingSince !== undefined && { waitingSince: fail.waitingSince }) } : null;
      return {
        id,
        repo: r.key,
        agent: agentName,
        type: typeOf(dir, id),
        session,
        state: live.state,
        stateSince: live.since,
        waitingFor: live.waitingFor,
        tool,
        startedAt: started ?? null,
        runtimeMs: started === undefined ? null : Math.max(0, (ended ?? now) - started),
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

/** Rows with live state; prepares an agent's feed (once) for the worktrees of its repos that have a tmux window. */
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

/** The session's own look: `state`, or its `session` value when it has neither tmux window nor `.ended` marker. */
export const sessionLook = (r: Pick<Row, "session" | "state">) => (r.session === "running" || r.session === "ended" ? r.state : r.session);

/** `sessionLook`, except a parked ticket shows as `parked` unless waiting, asking or stopped until its answer. */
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
  if (r.session === "orphan") return n ? `session gone, PR ${n}` : "process gone";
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

/** Each `maxInReview` the last pass found reached, as one line; undefined when none is. */
export function reviewLimit(cfg: Config) {
  const counts = inReviewCounts(cfg);
  const n = (k?: string) => (k === undefined ? Object.values(counts) : [counts[k]]).reduce((a: number, b) => a + (Number(b) || 0), 0);
  const full = [
    ...(cfg.maxInReview !== undefined && n() >= cfg.maxInReview ? [`${n()}/${cfg.maxInReview} on this host`] : []),
    ...Object.values(cfg.repos).flatMap((r) => (r.maxInReview !== undefined && n(r.key) >= r.maxInReview ? [`${n(r.key)}/${r.maxInReview} in ${r.key}`] : [])),
  ];
  return full.length ? `maxInReview reached, no new starts: ${full.join(", ")}` : undefined;
}

/** Why this host starts no new session now, one line each: its closed start window, then `reviewLimit`. */
export const startLimits = (cfg: Config) => [closedNote(cfg.startWindow, Date.now()), reviewLimit(cfg)].filter((l) => l !== undefined);

function taskWaits(cfg: Config, wins: Map<string, string>, task: string) {
  if (!existsSync(join(cfg.workspaceRoot, NODE_DB))) return;
  return withNodeDb(cfg, (db) => {
    const held = db.query<{ repo: string; ticket: string }, [string]>("SELECT repo, ticket FROM attempts WHERE task = ? AND state = 'held'").get(task);
    return held && !wins.has(winName(held.repo, held.ticket)) ? waitsOf(repoDir(cfg, held.repo), held.ticket) : undefined;
  });
}

/** What this runner host alone knows about starting a task in `repo`: whether it serves the repo, its running sessions against `maxConcurrent`, its last pass's in-review count against `maxInReview`, and when its closed start window opens; and whether its session on `task` is stopped until its answer. */
export function hostWhy(cfg: Config, wins: Awaited<ReturnType<typeof windows>>, repo: string, task?: string) {
  const key = allowedRepo(cfg, repo);
  if (!key) return [{ code: "not_served", text: `${repo} is not in this host's repos` }];
  const r = cfg.repos[key]!;
  const cap = (n?: number) => (n === undefined ? "no cap" : `cap ${n}`);
  const counts = inReviewCounts(cfg);
  const reviewing = Object.values(counts).reduce((a: number, b) => a + (Number(b) || 0), 0);
  // No tmux session at all runs nothing; any other listing failure leaves the count unknown.
  const [all, here] = wins.listed || wins.absent ? [running(wins), running(wins, key)] : [];
  const full = all !== undefined && (all >= cfg.maxConcurrent || here! >= (r.maxConcurrent ?? Infinity));
  const closed = closedNote(cfg.startWindow, Date.now());
  const reviewFull = (Number(counts[key]) || 0) >= (r.maxInReview ?? Infinity) || reviewing >= (cfg.maxInReview ?? Infinity);
  const waits = task && taskWaits(cfg, wins, task);
  return [
    ...(waits ? [{ code: waits, text: WAITS[waits] }] : []),
    all === undefined ? { code: "sessions", text: "this host's tmux windows could not be listed, so its running sessions are unknown" } : { code: full ? "at_cap" : "sessions", text: `this host runs ${all} sessions (maxConcurrent ${cfg.maxConcurrent}), ${here} in ${key} (${cap(r.maxConcurrent)})` },
    { code: reviewFull ? "review_cap" : "in_review", text: `its last pass counted ${reviewing} in review, ${Number(counts[key]) || 0} in ${key} (host ${cap(cfg.maxInReview)}, repo ${cap(r.maxInReview)})` },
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
  const hiddenLine = hidden ? `${hidden} ended row${hidden === 1 ? "" : "s"} hidden; pass --all to show` : "";
  if (!shown.length) return `no active worktrees (${hiddenLine})`;
  const cells = shown.map((r) => [
    r.id,
    r.repo,
    r.agent,
    r.session,
    stateCell(r),
    dur(r.runtimeMs),
    dur(r.idleMs),
    phasesCell(r),
    prLabel(r),
  ]);
  const grid = [["ID", "REPO", "AGENT", "SESSION", "STATE", "RUNTIME", "IDLE", "PHASES", "PR"], ...cells].map((c) => c.map((x, i) => clean(x, i === 4 ? 100 : 80)));
  const w = grid[0]!.map((_, i) => Math.max(...grid.map((c) => c[i]!.length)));
  const lines = grid.map((c) => c.map((x, i) => x.padEnd(w[i]!)).join("  ").trimEnd());
  const notes = [
    ...(shown.some((r) => r.session !== "running" && r.kept) ? ["kept clones: push or discard the work, then delete <ID>.kept to retry cleanup at the next poll (else hourly), or rm -rf the clone and its <ID>.* files"] : []),
    ...(hiddenLine ? [hiddenLine] : []),
  ];
  if (notes.length) lines.push("", ...notes);
  return lines.join("\n");
}

export type ForgeLogin = { name: string; ok: boolean; error?: string; app?: number };
export type LocalAuth = { agents: Partial<Record<AgentName, AuthState>>; forge: ForgeLogin };

/** The forge CLI's login on this host, as `runner doctor` checks it, and the hub's GitHub App id if this host is one. */
export async function forgeLogin(cfg: Config, io: Io): Promise<ForgeLogin> {
  const f = forgeOf();
  const error = await f.loggedIn(io).then(() => undefined, (e: Error) => e.message);
  return { name: f.name, ok: !error, ...(error && { error }), ...(cfg.hub?.githubApp && { app: cfg.hub.githubApp.id }) };
}

/** The auth state of each agent `runner.auth` selects or that is opted in and whose CLI is installed; a `hub` source only once the hub has answered. */
export const agentLogins = (cfg: Config, home: string, installed = (a: AgentName) => !!Bun.which(AGENTS[a].binary), heard = true) =>
  Object.fromEntries(AGENT_NAMES.filter((a) => cfg.agentAuth?.[a] || (optedIn(cfg, a) && installed(a))).map((a) => [a, authState(cfg, { home }, a)] as const).filter(([, x]) => heard || x.source !== "hub")) as LocalAuth["agents"];

// A hub drops a pause's `until` once it is past, so a stored `paused` may have none.
export const iso = (ms: unknown) => (typeof ms === "number" && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined);
const pausedUntil = (until: unknown) => (iso(until) ? ` until ${iso(until)!.slice(0, 16).replace("T", " ")} UTC` : "");
/** One agent's credential state as `tender status` prints it. */
export const authWord = (x: AuthState) => `${x.status === "expiry" ? `expires ${iso(x.expires_at)?.split("T")[0] ?? "?"}` : x.status === "paused" ? `paused${pausedUntil(x.until)}` : x.status}${x.reason ? ` (${clean(x.reason, 160)})` : ""}`;
export const authLines = ({ agents, forge }: LocalAuth) => [
  ...Object.entries(agents).map(([a, x]) => `auth ${a} ${x.source}  ${authWord(x)}`),
  `forge ${forge.name}  ${forge.ok ? "logged in" : `not logged in (${clean(forge.error!, 200)})`}${forge.app ? `  App ${forge.app}` : ""}`,
];
