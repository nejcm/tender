import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { GLOB_RULES, validGlob, validRepo } from "../config/config";
import { tx, txUnsynced } from "../db";
import { MAX_MERGE_BYTES, parseAssessment } from "../review/merge";
import { type Phase, parsePhases } from "../review/phases";
import { fileableLabel } from "../review/findings";
import { parseVerdict } from "../judge";
import { parseProposal } from "../guardrail";
import { parseTriage } from "../triage";
import { adapter, ticketRefs } from "../trackers";
import { EVENT_KINDS, type EventKind, PHASES } from "../types";
import { clean, has, hasLabel, truncate } from "../util";
import { type Area, CUT, type Observed, observe, taken } from "./areas";
import { answer, ask, asks, dropGone, hold as holdMessage, MAX_ANSWER, MAX_ASK, refuse, undecided } from "./asks";
import { authenticate, type Caller, HubError, issue, join, Limited } from "./auth";
import { ack, backlog, feed, type Page, position } from "./feed";
import { board } from "./board";
import { roundAfter } from "./feedback";
import { forgeOf } from "../forges";
import type { GithubApp } from "../forges/github/app";
import type { HubLogins } from "./logins";
import { adapterIdentity, linkPr, printable, serial, settle, unlinked, type Watch } from "./intake";
import { ARTIFACT_KINDS, artifacts, attach, HOP_LIMIT, MAX_HOLD, MAX_MESSAGE, MAX_PHASES_ARTIFACT, MENTIONS, ownerName, ownerOf, type Post, post } from "./messages";
import { enqueue, type Op, parkQueued, PR_THREAD, readyHead, resumeReview, safeRouted, TICKET_ROW, ticketRef as ticketOf, type Route as TicketRoute, trackerWrite } from "./outbox";
import { type Child, MAX_CHILDREN, plan, type Plan } from "./planner";
import { notice } from "./overlap";
import { enroll, instances } from "./pools";
import { presence, type Reported, report as reportPresence, STALE_MS } from "./presence";
import { record, type RunEvent, runs } from "./runs";
import { noRunnerCheck, queue } from "./queue";
import { inbox, status, tokenEnd } from "./status";
import { IN_SCOPE, inScopes, ROUTED, whoIs } from "./routing";
import { alert, AWAITING, awaiting, CLAIMABLE, cancel, checkProposal, checkRef, claim, claimNext, type Exit, exited, findTask, foreignRef, free as freeAttempt, heartbeat, held as holding, type Hold, HOLDING, inSet, lease, linkRef, namedTasks, NEEDS_MET, otherRepoPr, type Pace, park, pause, prOwner, propose, type Ref, release, renew, reopen, report, MAX_AUTH_AGENTS, reportAuth, reportedPr, reserve, REVOKE_SESSION_TOKENS, sessionAttempt, REVIEWING, type Standing, standing, spellings, startup, type Task, UNREAD, unpark, unread } from "./tasks";
import { webhook } from "./webhook";
import { untasked, why } from "./why";
import { type Accept, AREA_PATH, type AuthState, COMMENTS_PAGE, FAILURE_CAUSES, type FailureCause, type HubJudge, INTAKE_KIND, type IntakeResult, type JudgeResult, LAUNCH_MARGIN, MAX_ARTIFACT, MAX_AREA_CHARS, MAX_AREA_PATHS, MAX_FINDINGS, MAX_NOTES_ARTIFACT, MAX_OBSERVED_SESSIONS, MAX_PAUSE, MAX_REQUEST, MESSAGE_KINDS, minorOf, PLANNER, REQUEST_TOO_LARGE, STATES, topLevel } from "../protocol";
import { parseJudgeResult, parseResult } from "../intake-protocol";
import { noteExcerpt, redact, redactLeaves, redactPlain } from "../redact";
import { intakeState, reportResult } from "./intake-rules";
import { checkWarning } from "../warnings";

export const WRITES_PER_MINUTE = 120;
export const OPEN_CLAIMS = 8;
export const MAX_WAIT = 30;
export const MAX_PULL_WAIT = 25;
const PULL_RETRY_MS = 50;
/** The most paths, and characters of them, a report keeps: comparing them with other sessions and the declared globs costs time in proportion. */
const MAX_OBSERVED_PATHS = 3000;
const MAX_OBSERVED_CHARS = 80_000;
/** Holds a renew or startup call takes, when twice the open claims is less: a runner's claims plus its grants not started yet. */
export const MAX_HOLDS = 100;
const MAX_TASK_NAME = 256;
const MAX_PROPOSAL_LINKS = 100;

const MINUTE = 60_000;
const KEEP_KEYS = 24 * 60 * MINUTE;
const KEY = /^[\x21-\x7e]{1,200}$/;
const SYSTEM = /^[a-z][a-z0-9_-]{0,31}$/;
const AGENT = /^[a-z][a-z0-9-]{0,31}$/;
const REF_KINDS = ["ticket", "error", "pr", "other"];
const MAX_DEPTH = 100;
const deeper = (v: unknown, left: number): boolean => typeof v === "object" && v !== null && (left === 0 || (Array.isArray(v) ? v : Object.values(v)).some((x) => deeper(x, left - 1)));
const JSON_TYPE = { "content-type": "application/json" };
// GitHub caps a comment at 65,536 characters; the marker and prefix need the rest.
const MAX_NOTE = 60_000;
const MAX_EVENT_DATA = 4096;
const MAX_REFUSAL = 2000;
// GitHub's own limits: 39 for an owner, 100 for a name.
const MAX_REPO = 140;

type Body = Record<string, unknown>;
type Ctx = { caller: Caller; bearer: string; at: number; body: Body; query: URLSearchParams; task: Task; id?: string; signal: AbortSignal; named?: Record<string, string[]>; unread?: () => number[] };
type Answer = { task?: { id: string }; leases?: { task: string; error?: string }[] };
// `secret`: a write whose answer is never stored for replay.
// `scope`: refuses a repo or task named outside the path; it runs before `run`, and before a replay with the stored answer.
type Route = { method: "GET" | "POST"; path: string; action?: string; secret?: true; scope?: (c: Ctx, stored?: Answer) => void; run: (c: Ctx) => unknown };
type Unread = Pick<Task, "id" | "blocked" | "labels"> & { system: string; external_id: string };
const UNREAD_TICKETS = `SELECT t.id, t.blocked, t.labels, r.system, r.external_id FROM tasks t JOIN external_refs r ON r.rowid = (${TICKET_ROW("t.id")}) WHERE t.${CLAIMABLE} AND (t.blocked = ? OR t.labels IS NULL)`;
type Waiter = { caller: Caller; follows: boolean; after: number; done: (p: Page) => void };

const bad = (message: string) => new HubError("bad_request", 400, message);
const str = (b: Body, k: string) => {
  const v = b[k];
  if (typeof v !== "string") throw bad(`${k} must be a string`);
  return v;
};
const plainId = (b: Body, k: string, max: number) => (b[k] === undefined ? undefined : needId(b, k, max));
const needId = (b: Body, k: string, max: number) => {
  const v = str(b, k);
  if (!v.trim() || v.length > max || /\p{Cc}/u.test(v)) throw bad(`${k} must be 1-${max} characters with no control character`);
  refuseTokens([v], () => k);
  return v;
};
const repoIn = (b: Body) => {
  const v = str(b, "repo");
  if (!validRepo(v) || v.length > MAX_REPO) throw bad("repo must be owner/name");
  return v;
};
const optStr = (b: Body, k: string) => (b[k] === undefined ? undefined : str(b, k));
const optText = (b: Body, k: string) => (b[k] === undefined ? undefined : redact(str(b, k)));
// Identifiers, paths and URLs are refused, not redacted: other text would change what they name.
const refuseTokens = (vs: unknown[], at: (i: number) => string) => {
  const i = vs.findIndex((v) => typeof v === "string" && redact(v) !== v);
  if (i >= 0) throw bad(`${at(i)} holds a token shape`);
};
const leaves = <T>(v: T, at?: string): T => {
  try {
    return redactLeaves(v, at);
  } catch (e) {
    throw bad((e as Error).message);
  }
};
const int = (b: Body, k: string) => {
  const v = b[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw bad(`${k} must be an integer`);
  return v;
};
const DATE_RANGE = 8.64e15;
const dateMs = (b: Body, k: string) => {
  const v = int(b, k);
  if (Math.abs(v) > DATE_RANGE) throw bad(`${k} must be within ±${DATE_RANGE} ms`);
  return v;
};
const obj = (v: unknown, what: string) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad(`${what} must be a JSON object`);
  return v as Body;
};
const AUTH_STATUS = ["ok", "expiry", "broken", "paused"];
const pauseEnd = (b: Body, at: number) => {
  const until = int(b, "until");
  return until > at ? Math.min(until, at + MAX_PAUSE) : undefined;
};
const authIn = (v: unknown, at: number) => {
  const all = Object.entries(obj(v, "auth"));
  if (all.length > MAX_AUTH_AGENTS) throw bad(`auth names at most ${MAX_AUTH_AGENTS} agents`);
  return Object.fromEntries(
    all.map(([agent, x]) => {
      const a = obj(x, `auth.${agent}`);
      const source = str(a, "source");
      const status = str(a, "status") as AuthState["status"];
      if (!AGENT.test(agent) || !AGENT.test(source)) throw bad("an auth agent and its source must be lowercase names");
      if (!AUTH_STATUS.includes(status)) throw bad(`auth.${agent}.status must be one of ${AUTH_STATUS.join(", ")}`);
      if (status === "expiry") return [agent, { source, status, expires_at: dateMs(a, "expires_at") }];
      if (status === "broken") return [agent, { source, status, reason: clean(redactPlain(str(a, "reason")), 500) }];
      if (status === "paused") return [agent, { source, status, reason: clean(redactPlain(str(a, "reason")), 500), until: pauseEnd(a, at) }];
      return [agent, { source, status }];
    }),
  ) as Record<string, AuthState>;
};
// Strict, so a runner never believes the hub narrows what it takes by a key the hub does not know.
const acceptIn = (b: Body): Accept | null => {
  if (b.accept === undefined) return null;
  const a = obj(b.accept, "accept");
  for (const k of Object.keys(a)) if (k !== "routed_only" && k !== "from") throw bad(`accept.${k}: not an accept key; the keys are routed_only and from`);
  if (a.routed_only !== undefined && typeof a.routed_only !== "boolean") throw bad("accept.routed_only must be true or false");
  if (a.from !== undefined && a.from !== "anyone" && a.from !== "owner") throw bad('accept.from must be "anyone" or "owner"');
  return a.routed_only || a.from === "owner" ? { ...(a.routed_only === true && { routed_only: true as const }), ...(a.from === "owner" && { from: "owner" as const }) } : null;
};
const NOTHING = Symbol("204");
const list = (b: Body, k: string) => {
  if (b[k] !== undefined && !Array.isArray(b[k])) throw bad(`${k} must be an array`);
  return (b[k] ?? []) as unknown[];
};
const few = <T>(all: T[], what: "refs" | "needs") => {
  if (all.length > MAX_PROPOSAL_LINKS) throw bad(`a proposal has at most ${MAX_PROPOSAL_LINKS} ${what}`);
  return all;
};
const taskId = (v: unknown) => {
  const n = Number(typeof v === "string" ? /^T-(\d+)$/.exec(v)?.[1] : undefined);
  if (!Number.isSafeInteger(n) || n < 1) throw bad(`${JSON.stringify(v)} is not a task id like T-12`);
  return n;
};
const ref = (v: unknown): Ref => {
  const r = obj(v, "a ref");
  const system = str(r, "system");
  const kind = optStr(r, "kind");
  if (!SYSTEM.test(system)) throw bad(`system ${JSON.stringify(system)} must be lowercase letters, digits, '_' or '-'`);
  if (kind !== undefined && !REF_KINDS.includes(kind)) throw bad(`kind must be one of ${REF_KINDS.join(", ")}`);
  const [externalId, url] = [needId(r, "external_id", 2000), plainId(r, "url", 2000)];
  return checkRef({ system, externalId, kind: kind as Ref["kind"], url });
};
const note = (b: Body, k: string) => {
  const v = str(b, k);
  if (!v.trim() || v.length > MAX_NOTE) throw bad(`${k} must be 1-${MAX_NOTE} characters`);
  return redact(v);
};
const trackerOp = (b: Body): Op => {
  const op = str(b, "op");
  if (op === "park" || op === "claim") return { op };
  if (op === "comment") {
    if (b.escape !== undefined && b.escape !== true) throw bad("escape must be true when set");
    return { op, body: note(b, "body"), ...(b.escape === true && { escape: true as const }) };
  }
  if (op === "to_ready") return { op, note: note(b, "note"), head: bounded(b, "head", 64) };
  if (op === "to_review") {
    if (b.ready !== undefined && b.ready !== true) throw bad("ready must be true when set");
    return { op, note: note(b, "note"), ...(b.ready === true && { ready: true as const }) };
  }
  if (op !== "link_pr") throw bad("op must be one of comment, park, claim, to_review, to_ready, link_pr");
  const url = str(b, "url");
  if (!/^https:\/\/\S{1,2000}$/.test(url)) throw bad("url must be an https URL");
  refuseTokens([url], () => "url");
  return { op, url };
};
const whole = (q: URLSearchParams, k: string) => {
  const v = q.get(k) ?? "";
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) throw bad(`${k} must be an integer`);
  return Number(v);
};
const holdsOf = (db: Database, at: number, actor: number, t: Task, q: URLSearchParams) => {
  if (!q.has("attempt_id")) return {};
  const h = { taskId: t.id, attemptId: whole(q, "attempt_id"), fence: whole(q, "fence") };
  const mineLive = (s: Standing) => s.as === "holder" && s.live && s.mine;
  const pr = reportedPr(db, h);
  const s = standing(db, at, actor, h);
  const holds = mineLive(s);
  const { task: _, ...wire } = s;
  return { holds, launch_ok: holds && mineLive(standing(db, at + LAUNCH_MARGIN - 1, actor, h)), pr, standing: { ...wire, pr: undefined } };
};
// A session's own last words for its owner alert: untrusted, kept as text and quoted when posted.
const sessionNote = (v: unknown) => (typeof v === "string" ? noteExcerpt(v) : undefined);
const failureIn = (b: Body, at: number): Exit | undefined => {
  const cause = optStr(b, "cause");
  if (cause === undefined) return undefined;
  if (!FAILURE_CAUSES.includes(cause as FailureCause)) throw bad(`cause must be one of ${FAILURE_CAUSES.join(", ")}`);
  const agent = optStr(b, "agent");
  if (agent !== undefined && !AGENT.test(agent)) throw bad("agent must be an agent name");
  refuseTokens([agent], () => "agent");
  const model = optStr(b, "model");
  return { cause: cause as FailureCause, until: b.until === undefined ? undefined : pauseEnd(b, at), agent, model: model === undefined ? undefined : clean(redactPlain(model), 100) || undefined };
};
const diskFull = (b: Body) => {
  if (b.disk_full !== undefined && typeof b.disk_full !== "boolean") throw bad("disk_full must be a boolean");
  return b.disk_full;
};
const prUrl = (b: Body) => {
  const v = optStr(b, "pr");
  if (v !== undefined && !/^https:\/\/\S{1,2000}$/.test(v)) throw bad("pr must be an https URL");
  refuseTokens([v], () => "pr");
  return v;
};
const headSha = (b: Body) => {
  const v = optStr(b, "head");
  if (v !== undefined && !/^[0-9a-f]{40,64}$/.test(v)) throw bad("head must be a commit SHA");
  return v;
};
const mergeFile = (b: Body) => {
  const v = optStr(b, "merge");
  if (v !== undefined && v.length > MAX_MERGE_BYTES) throw bad(`merge must be at most ${MAX_MERGE_BYTES} characters`);
  if (v === undefined) return v;
  // Checked before redacting, which could shorten a reason the gate would refuse to within its cap.
  return usable(v) ? JSON.stringify(redactLeaves(parseAssessment(v))) : UNUSABLE_MERGE;
};
const passes = (check: () => unknown) => {
  try {
    return check(), true;
  } catch {
    return false;
  }
};
const usable = (merge: string) => passes(() => parseAssessment(merge));
const redactResult = (r: IntakeResult): IntakeResult => {
  if ("findings" in r) for (const [i, f] of r.findings.entries()) refuseTokens([f.key, f.fixes], (j) => `result.findings[${i}].${["key", "fixes"][j]}`);
  refuseTokens(r.rechecks.map((x) => x.key), (i) => `result.rechecks[${i}].key`);
  // The rule's state is opaque base64, kept as sent.
  return { ...leaves(r, "result"), ...("state" in r && r.state !== undefined && { state: r.state }) };
};
const UNUSABLE_MERGE = JSON.stringify({ invalid: true });
// Checked raw against every reply schema (a triage reply against its own count; settling checks it against the batch), so redaction cannot shorten an invalid reply into a valid one; an invalid one holding a token becomes an error, which the judge retries as it would the reply.
const checkedVerdict = (v: JudgeResult): JudgeResult => {
  if (!("reply" in v) || passes(() => parseVerdict(v.reply, [])) || passes(() => parseProposal(v.reply)) || passes(() => parseTriage(v.reply, (v.reply as { decisions?: unknown[] })?.decisions?.length ?? 0, []))) return leaves(v, "verdict");
  const tokenless = passes(() => redactLeaves(v)) && JSON.stringify(redactLeaves(v)) === JSON.stringify(v);
  return tokenless ? v : { error: "reply: invalid", answered: true };
};
const forMe = (c: Caller, v: unknown) => {
  if (v === undefined || v === null) return undefined;
  if (v !== "me") throw bad('for must be "me"');
  if (c.kind !== "human" && c.kind !== "agent") throw bad(`a ${c.kind} token has no owner to reserve for`);
  return c.kind === "human" ? c.identityId : c.ownerId!;
};
const RUNS_MS = 30 * 86_400_000;
const since = (q: URLSearchParams, now: number) => {
  const v = q.get("since");
  const at = v === null ? now - RUNS_MS : /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (Number.isNaN(at)) throw bad("since must be epoch milliseconds or an ISO date");
  return at;
};
// `schema=1` marks each line as the factory preset's run-log format, schema 1 (docs/using-factory.md).
const runSchema = (q: URLSearchParams) => {
  const v = q.get("schema");
  if (v !== null && v !== "1") throw bad("schema must be 1");
  return v === null ? {} : { schema: 1 };
};
const area = (c: Ctx): Area | undefined => {
  const names = [...new Set(list(c.body, "areas"))];
  const paths = list(c.body, "paths");
  const mode = optStr(c.body, "mode") ?? "exclusive";
  if (mode !== "exclusive" && mode !== "shared") throw bad("mode must be exclusive or shared");
  for (const n of names) if (typeof n !== "string" || !c.named || !Object.hasOwn(c.named, n)) throw bad(c.named ? `no area ${JSON.stringify(n)} in the repo's .tender/ scopes` : "the repo's named areas could not be read; declare paths");
  if (!paths.every(validGlob)) throw bad(`paths must be globs (${GLOB_RULES})`);
  refuseTokens(paths, (i) => `paths[${i}]`);
  const all = [...new Set([...names.flatMap((n) => c.named![n as string]!), ...(paths as string[])])];
  if (all.length > MAX_AREA_PATHS) throw bad(`an area is at most ${MAX_AREA_PATHS} globs; combine paths into broader globs like dir/**`);
  return all.length ? { paths: all, mode } : undefined;
};
const SESSION_REF = /^[\w.:-]{1,160}$/;
const BRANCH = /^[^\s\0-\x1f\x7f]{1,255}$/;
const reported = (v: unknown): Omit<Reported, "taskId"> & { task?: string } => {
  const s = obj(v, "a session");
  const ref = str(s, "session_ref");
  const state = str(s, "state");
  if (!SESSION_REF.test(ref)) throw bad("session_ref must be 1-160 letters, digits, '_', '.', ':' or '-'");
  if (state !== "working" && state !== "idle") throw bad("state must be working or idle");
  if (s.task !== undefined && s.task !== null && typeof s.task !== "string") throw bad("task must be a task id");
  if (s.branch !== undefined && s.branch !== null && !(typeof s.branch === "string" && BRANCH.test(s.branch))) throw bad("branch must be 1-255 characters with no space or control character");
  if (s.attempt_id !== undefined && s.attempt_id !== null && !Number.isSafeInteger(s.attempt_id)) throw bad("attempt_id must be an integer");
  if (s.repo !== undefined && s.repo !== null && !validRepo(s.repo)) throw bad("repo must be owner/name");
  if (s.verified !== undefined && s.verified !== null && typeof s.verified !== "boolean") throw bad("verified must be a boolean");
  return { ref, state, task: (s.task ?? undefined) as string | undefined, attemptId: (s.attempt_id ?? undefined) as number | undefined, branch: (s.branch ?? undefined) as string | undefined, repo: (s.repo ?? undefined) as string | undefined, verified: s.verified === true };
};
const changedPaths = (v: unknown) => {
  const s = obj(v, "a session");
  const paths = list(s, "paths");
  if (paths.length > MAX_AREA_PATHS) throw bad(`paths must be at most ${MAX_AREA_PATHS}`);
  const wrong = paths.findIndex((p) => typeof p !== "string" || !AREA_PATH.test(p));
  if (wrong >= 0) throw bad(`paths[${wrong}] ${truncate(JSON.stringify(paths[wrong]), 200)} must be a path of 1-1024 characters relative to the repo root, with no leading "/"`);
  if (s.session_ref !== undefined && s.session_ref !== null && !(typeof s.session_ref === "string" && SESSION_REF.test(s.session_ref))) throw bad("session_ref must be 1-160 letters, digits, '_', '.', ':' or '-'");
  if (s.task !== undefined && s.task !== null && typeof s.task !== "string") throw bad("task must be a task id");
  if (s.attempt !== undefined && s.attempt !== null && !(Number.isSafeInteger(s.attempt) && (s.attempt as number) > 0)) throw bad("attempt must be an attempt id");
  return { repo: str(s, "repo"), paths: [...new Set(paths as string[])], ref: (s.session_ref ?? undefined) as string | undefined, task: (s.task ?? undefined) as string | undefined, attemptId: (s.attempt ?? undefined) as number | undefined, truncated: s.truncated === true ? CUT.node : 0 };
};
// A report over the limit is cut, not refused, since a node sends no other; sessions within an equal share stay exact.
const cut = (seen: Observed[]) => {
  const over = (all: Observed[], parts: number) => all.reduce((n, s) => n + s.paths.length, 0) > MAX_OBSERVED_PATHS / parts || all.reduce((n, s) => n + s.paths.join("").length, 0) > MAX_OBSERVED_CHARS / parts;
  if (!over(seen, 1)) return seen;
  return seen.map((s) => (over([s], seen.length) ? { ...s, paths: topLevel(s.paths, MAX_OBSERVED_PATHS / seen.length, MAX_OBSERVED_CHARS / seen.length), truncated: (s.truncated ?? 0) | CUT.hub } : s));
};
const oneOf = <T extends string>(b: Body, k: string, allowed: readonly T[]) => {
  const v = str(b, k);
  if (!allowed.includes(v as T)) throw bad(`${k} must be one of ${allowed.join(", ")}`);
  return v as T;
};
// Only these fields are read: a `trust`, `author` or anything else a sender adds is ignored.
const message = (b: Body): Post => {
  const body = str(b, "body");
  if (!body.trim()) throw bad("body must not be empty");
  if (body.length > MAX_MESSAGE) throw bad(`body must be at most ${MAX_MESSAGE} characters; shorten it or summarize`);
  const mentions = list(b, "mentions");
  if (!mentions.every((m) => MENTIONS.includes(m as never))) throw bad(`mentions may name only ${MENTIONS.join(" and ")}`);
  const sender = optStr(b, "sender");
  if (sender !== undefined && !/^[0-9a-f]{16}$/.test(sender)) throw bad("sender must be 16 hex digits");
  return { sender, kind: oneOf(b, "kind", MESSAGE_KINDS), body: redact(body), replyTo: b.reply_to === undefined ? undefined : int(b, "reply_to"), mentions: mentions as Post["mentions"] };
};
const artifact = (b: Body) => {
  const body = obj(b.body, "body");
  const kind = oneOf(b, "kind", ARTIFACT_KINDS);
  if (kind === "result" || kind === "verdict") throw bad(`a ${kind} is reported with the task's report, not attached`);
  const max = kind === "phases" ? MAX_PHASES_ARTIFACT : kind === "notes" ? MAX_NOTES_ARTIFACT : MAX_ARTIFACT;
  if (JSON.stringify(body).length > max) throw bad(`body must be at most ${max} characters of JSON; shorten it or drop large fields`);
  const only = (...keys: string[]) => {
    const extra = Object.keys(body).find((k) => !keys.includes(k));
    if (extra !== undefined) throw bad(`a ${kind} body has no ${extra}`);
  };
  if (kind === "finding") {
    only("title", "body", "label");
    optStr(body, "body");
    if (body.label !== undefined && !fileableLabel(str(body, "label"))) throw bad("label must be 1-100 trimmed characters without control characters");
    if (!str(body, "title").trim()) throw bad("title must not be empty");
  }
  if (kind === "notes") {
    only("handoff");
    if (!str(body, "handoff").trim()) throw bad("handoff must not be empty");
  }
  if (kind === "phases") {
    only("phases", "final");
    if (body.final !== undefined && typeof body.final !== "boolean") throw bad("final must be a boolean");
    try {
      body.phases = parsePhases(JSON.stringify(body.phases)).map(({ steps: _, ...p }) => p);
    } catch (e) {
      throw bad((e as Error).message);
    }
  }
  if (kind === "phases") refuseTokens((body.phases as Phase[]).map((p) => p.key), (i) => `phases[${i}].key`);
  return { kind, body: leaves(body) };
};
const child = (v: unknown, n: number): Child => {
  const c = obj(v, "a child");
  const paths = list(c, "paths");
  const needs = list(c, "needs");
  if (paths.length > MAX_AREA_PATHS || !paths.every(validGlob)) throw bad(`a child's paths must be at most ${MAX_AREA_PATHS} globs (${GLOB_RULES})`);
  refuseTokens(paths, (i) => `children[${n}].paths[${i}]`);
  if (!needs.every(Number.isSafeInteger)) throw bad("a child's needs must be indexes of earlier children");
  return { title: str(c, "title"), body: optStr(c, "body"), paths: paths as string[], needs: [...new Set(needs as number[])] };
};
const planned = (b: Body): Plan => {
  if (b.outcome !== "in_review" || b.pr !== undefined || b.merge !== undefined) throw bad("a plan is reported with outcome in_review and no pr or merge");
  const p = obj(b.plan, "plan");
  return { summary: optStr(p, "summary"), children: list(p, "children").map(child) };
};
const notIntake = (c: Ctx) => {
  if (c.task.kind === INTAKE_KIND) throw new HubError("forbidden", 403, `T-${c.task.id} is an intake run; it only reports its result`);
};
const hold = (c: Ctx, taskId = c.task.id): Hold => c.caller.bound ?? { taskId, attemptId: int(c.body, "attempt_id"), fence: int(c.body, "fence") };
// Alike for a task that is missing and one that is another's, so a session token cannot probe which tickets the hub has.
const notOwn = (ref: string) => new HubError("scope_denied", 403, `a session token reaches only its own task, not ${ref}`);
// A session token's routes, each with the body (or query) keys it may send; anything else is refused.
const SESSION_ROUTES = new Map([
  ["GET /v1/tasks", ["name"]],
  ["GET /v1/tasks/:id", []],
  ["POST /v1/tasks/:id/messages", ["kind", "body", "reply_to", "mentions"]],
  ["POST /v1/tasks/:id/artifacts", ["kind", "body"]],
  ["GET /v1/asks", ["task", "state"]],
  ["POST /v1/tasks/propose", ["repo", "title", "body", "areas", "paths"]],
  ["GET /v1/feed", ["after", "wait", "presence"]],
]);
const HOLD = ["attempt_id", "fence"];
// The body keys each write takes; any other is refused by name, so a misspelled one is not silently dropped. Messages are left out: they ignore what a sender adds.
const BODY_KEYS = new Map([
  ["/v1/join", ["code"]],
  ["/v1/enroll", ["secret", "name"]],
  ["/v1/ack", ["event_id"]],
  ["/v1/tasks/propose", ["repo", "title", "body", "kind", "dedupe_key", "refs", "ticket", "needs", "areas", "paths", "for"]],
  ["/v1/tasks/:id/refs", ["system", "external_id", "kind", "url"]],
  ["/v1/tasks/:id/claim", ["areas", "paths", "mode", "session", "reserve"]],
  ["/v1/claim-next", ["max", "repos", "limits", "skip", "review_full", "kinds", "intake", "accept"]],
  ["/v1/startup", ["holds"]],
  ["/v1/renew", ["holds", "auth", "accept"]],
  ["/v1/tasks/:id/reserve", []],
  ["/v1/tasks/:id/report", [...HOLD, "outcome", "pr", "merge", "comments", "head", "plan", "result", "verdict"]],
  ["/v1/tasks/:id/release", [...HOLD, "reason", "broken", "paused", "park", "disk_full"]],
  ["/v1/tasks/:id/exited", [...HOLD, "note", "cause", "until", "agent", "model", "disk_full"]],
  ["/v1/tasks/:id/github-token", HOLD],
  ["/v1/tasks/:id/agent-token", [...HOLD, "agent"]],
  ["/v1/tasks/:id/session-token", HOLD],
  ["/v1/tasks/:id/cancel", []],
  ["/v1/tasks/:id/reopen", []],
  ["/v1/tasks/:id/park", []],
  ["/v1/tasks/:id/unpark", []],
  ["/v1/events", [...HOLD, "kind", "repo", "ticket", "data", "once", "task"]],
  ["/v1/scopes/observed", ["sessions", "partial"]],
  ["/v1/presence", ["sessions"]],
  ["/v1/tasks/:id/tracker", [...HOLD, "op", "body", "escape", "note", "ready", "head", "url"]],
  ["/v1/tasks/:id/artifacts", [...HOLD, "kind", "body"]],
  ["/v1/asks", [...HOLD, "task", "kind", "question", "session"]],
  ["/v1/asks/:id/answer", ["answer", "refuse"]],
]);
const knownKeys = (path: string, b: Body) => {
  const takes = BODY_KEYS.get(path);
  const extra = takes && Object.keys(b).find((k) => !takes.includes(k));
  if (extra !== undefined) throw bad(`${truncate(JSON.stringify(extra), 100)} is not a key of this body; it takes ${takes!.join(", ") || "none"}`);
};
const SESSION_TOKEN_LIFE = { idle: 30 * 86_400_000, ttl: 30 * 86_400_000 };
const bounded = (b: Body, k: string, max: number) => {
  const v = str(b, k);
  if (!v.trim() || v.length > max) throw bad(`${k} must be 1-${max} characters`);
  return v;
};
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const grants = (granted: string[], wanted: string) => granted.includes("*") || granted.includes(wanted);
// Kept in the idempotency table: a message may echo the refused input.
const failure = (e: HubError) => JSON.stringify({ error: e.code, message: truncate(redact(e.message), MAX_REFUSAL), ...e.extra });
const skewOf = (hub: string | undefined, sent: string | null) => {
  const minor = hub && minorOf(hub);
  if (!minor || (sent && minorOf(sent) === minor)) return undefined;
  const tag = hub.split("-")[0];
  const past = hub === tag ? "" : `; if it is on v${tag} already, the hub is past that release: restart the hub on a release tag`;
  const machine = sent ? `runs tender ${clean(sent, 40)}` : "sent no tender version";
  return new HubError("version_skew", 409, `this machine ${machine}, the hub runs ${hub}; on this machine, git fetch --tags, check out v${tag} and restart tender${past}`, { hub, min: minor, max: minor });
};
const HOUR = 3_600_000;

export type HubOptions = {
  areasOf?: (repo: string) => Promise<Record<string, string[]> | undefined>;
  hopLimit?: number;
  pace?: (repo: string) => Pace;
  /** The config's spelling of a repo it names in any case. */
  spelled?: (repo: string) => string | undefined;
  route?: TicketRoute;
  app?: GithubApp;
  nodeCap?: { claims: number; is: (identityId: number) => boolean };
  logins?: HubLogins;
  judge?: HubJudge;
  /** The most tickets filed from the findings of one task of this repo; `MAX_FINDINGS` without it. */
  maxFindings?: (repo: string) => number;
  version?: string;
  /** When a served hub started: no runner counts as silent for the time it was down. */
  started?: number;
  /** Takes an error no route expected. */
  crashed?: (e: unknown) => void;
  health?: () => { ok: boolean; checks: Record<string, { ok: boolean; age_ms?: number }> };
};

export function hub(db: Database, now: () => number = Date.now, watches: Watch[] = [], log: (m: string) => void = console.error, o: HubOptions = {}) {
  const { areasOf = async () => undefined, hopLimit = HOP_LIMIT, pace = () => ({}), spelled = () => undefined, route = (() => undefined) as TicketRoute, app, nodeCap, logins, judge, maxFindings = () => MAX_FINDINGS, version, started, health, crashed = console.error } = o;
  const authOf = (id: number) => JSON.parse(db.query<{ auth: string | null }, [number]>("SELECT auth FROM identities WHERE id = ?").get(id)?.auth ?? "{}") as Record<string, AuthState>;
  // A give-back while the hub's login for `only` (any agent if unset: an exit or startup names none) is broken and the caller last reported it broken on the `hub` source.
  const loginOutage = (id: number, at: number, only?: string) => {
    if (!logins) return false;
    const mine = authOf(id);
    const out = Object.keys(mine).filter((a) => (only === undefined || a === only) && mine[a]?.source === "hub" && mine[a]?.status === "broken");
    if (!out.length) return false;
    const held = logins.states(at);
    return out.some((a) => held[a]?.status === "broken");
  };
  const releaseOutage = (id: number, at: number, broken: unknown) => {
    if (broken === undefined) return false;
    if (typeof broken !== "string" || !AGENT.test(broken)) throw bad("broken must be an agent name");
    return loginOutage(id, at, broken);
  };
  // A runner learns a task's agent only once it claims it, so each task of a paused agent is given back once per pause.
  const releasePaused = (id: number, at: number, paused: unknown) => {
    if (paused === undefined) return false;
    if (typeof paused !== "string" || !AGENT.test(paused)) throw bad("paused must be an agent name");
    const s = authOf(id)[paused];
    return s?.status === "paused" && s.until! > at;
  };
  const waiters = new Set<Waiter>();
  const pulls = new Set<(unread?: () => number[]) => void>();
  const pulled = new Map<number, number>();
  const closing = new AbortController();
  const writes = new Map<number, { window: number; n: number }>();
  const slug = (repoId: number) => db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(repoId)!.slug;
  const wire = (t: Task) => {
    const r = safeRouted(db, route, t.id);
    const attempts = db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM attempts WHERE task_id = ? AND end_reason IS NOT 'given_back'").get(t.id)!.n;
    return { ...t, id: `T-${t.id}`, repo: slug(t.repo_id), attempts, parent_id: t.parent_id && `T-${t.parent_id}`, labels: t.labels && (JSON.parse(t.labels) as string[]), park_queued: parkQueued(db, t.id), ticket: r ? { ...r.ref, url: r.ref.url || r.hit?.ticket?.url || null, id: r.hit?.ticket?.id ?? null, label: r.hit?.label ?? null, phases: !!r.hit && has(r.hit.tracker, ...PHASES), filing: r.hit?.tracker.createTicket ? maxFindings(slug(t.repo_id)) : 0, ready: !!r.hit?.tracker.toReadyToMerge, ready_head: readyHead(db, t.id), closes: (r.hit && adapter(r.ref.system)?.closes?.(r.hit.ticket)) || null } : null };
  };
  // A runner waits for the first blocker read only where a tracker can give one, and for a routed ticket's first labels; the pass clears the rest.
  const unreadOn = (t: Pick<Task, "blocked" | "labels">, hit: ReturnType<TicketRoute>) => !!hit && ((t.blocked === UNREAD && !!hit.tracker.blockers) || t.labels === null);
  const ticketHold = (t: Task) => {
    const r = safeRouted(db, route, t.id);
    if (r && "error" in r) return new HubError("needs_open", 409, `T-${t.id} waits on its ticket: its tracker failed to route it (${printable(r.error)})`);
    const hit = r?.hit;
    if (parkQueued(db, t.id)) return new HubError("paused", 409, `T-${t.id} is held for a human (park queued)`);
    if (unreadOn(t, hit)) return new HubError("needs_open", 409, `T-${t.id} waits on its ticket: ${UNREAD}`);
    if (hit?.label && hasLabel(JSON.parse(t.labels!), hit.label)) return new HubError("paused", 409, `T-${t.id} is held for a human by its ticket's ${hit.label} label`);
  };
  // The tasks `ticketHold` refuses as unread or unroutable, for `claim-next` to pass over; read once per wake, however many pulls it wakes.
  const unreadHeld = () => {
    let ids: number[] | undefined;
    const held = (t: Unread) => {
      try {
        return unreadOn(t, route(t.system, t.external_id));
      } catch {
        return true;
      }
    };
    return () => (ids ??= db.query<Unread, [string]>(UNREAD_TICKETS).all(UNREAD).filter(held).map((t) => t.id));
  };
  // A token for the live fenced holder's run, which a developer session's claim and an interactive token never get; `allowed` checks the holder again later.
  const minting = (c: Ctx, refused: string) => {
    const h = hold(c);
    const allowed = (at: number) => holding(db, at, c.caller.identityId, h);
    allowed(c.at);
    // `not_configured`, on which an interactive runner uses its host's own gh login.
    if (c.caller.scopes.claim === "reserved") throw new HubError("not_configured", 404, `an interactive token gets no ${refused}`);
    if (sessionAttempt(db, h.attemptId)) throw new HubError("forbidden", 403, `a session's claim gets no ${refused}`);
    return allowed;
  };
  const holdsIn = (b: Body) => {
    // An empty list says "I hold nothing", which frees every claim at startup, so a missing one is not read as empty.
    if (b.holds === undefined) throw bad("holds must be an array");
    const all = list(b, "holds");
    const max = Math.max(MAX_HOLDS, 2 * Math.max(OPEN_CLAIMS, nodeCap?.claims ?? 0));
    if (all.length > max) throw bad(`at most ${max} holds`);
    return all.map((v) => {
      const h = obj(v, "a hold");
      const task = str(h, "task");
      if (task.length > MAX_TASK_NAME) throw bad(`a hold's task must be at most ${MAX_TASK_NAME} characters`);
      return { task, attemptId: int(h, "attempt_id"), fence: int(h, "fence") };
    });
  };
  const told = (c: Ctx) => ({ ...(!c.caller.scopes.repos.includes("*") && { repos: c.caller.scopes.repos }), ...(logins && { logins: logins.states(c.at) }) });
  const inScope = (c: Caller, repo: string) => {
    if (!grants(c.scopes.repos, repo)) throw new HubError("scope_denied", 403, `this token does not cover repo ${repo}`);
  };
  // Out of scope reads as unknown, so a token cannot probe other repos' tasks; one that ever claimed the task knows it, and `not_found` would stop its session at once.
  const taskInScope = (c: Caller, t: Task, what: string) => {
    if (grants(c.scopes.repos, slug(t.repo_id))) return;
    if (db.query("SELECT 1 FROM attempts WHERE task_id = ? AND agent_id = ?").get(t.id, c.identityId)) throw new HubError("scope_denied", 403, `this token does not cover T-${t.id}`);
    throw new HubError("not_found", 404, `no ${what}`);
  };
  // Identity, time, attempt, stored ticket and `once` come from hub state; a task binds only while the caller live-holds it.
  // Unbound rows key on the identity id: a host name is unique only per owner.
  const warningEvent = (c: Ctx, repo: string): RunEvent => {
    if (!db.query("SELECT 1 FROM repos WHERE slug = ?").get(repo)) throw bad("repo is not on this hub");
    let w: ReturnType<typeof checkWarning>;
    try {
      w = checkWarning(c.body.data);
    } catch (e) {
      throw bad((e as Error).message);
    }
    const ref = optStr(c.body, "task");
    const t = ref === undefined ? undefined : findTask(db, ref);
    const live = t && t.claimed_by === c.caller.identityId && slug(t.repo_id) === repo && (HOLDING.includes(t.state) || awaiting(db, t)) ? t : undefined;
    const key = `${w.code}:${JSON.stringify(w.data)}`;
    if (live) return { kind: "warning", repo, ticket: `T-${live.id}`, data: { ...w, attempt_id: live.attempt_id }, once: `${key}:a${live.attempt_id}`, taskId: live.id };
    return { kind: "warning", repo, ticket: "-", data: { ...w, attempt_id: null }, once: `${key}:i${c.caller.identityId}:h${new Date(c.at).toISOString().slice(0, 13)}` };
  };
  const ownTask = (c: Caller, taskId: number | undefined) => {
    if (c.bound && taskId !== c.bound.taskId) throw new HubError("scope_denied", 403, `this session token covers only T-${c.bound.taskId}`);
  };
  // A session token writes in its own bucket, so a busy session cannot starve its runner.
  const bucket = (c: Caller) => (c.bound ? -c.tokenId : c.identityId);

  let waking: Timer | undefined;
  const notify = () => {
    // Coalesced: each woken pull runs a write, so a burst of writes costs a waiting pull one try per PULL_RETRY_MS.
    if (pulls.size)
      waking ??= setTimeout(() => {
        waking = undefined;
        const unread = unreadHeld();
        for (const wake of pulls) wake(unread);
      }, PULL_RETRY_MS);
    for (const w of waiters) {
      try {
        const page = feed(db, w.caller, w.after);
        if (page.events.length) w.done(page);
      } catch (e) {
        crashed(e);
      }
    }
  };

  let swept = 0;
  const limit = (identityId: number, at: number) => {
    const window = Math.floor(at / MINUTE);
    // Session tokens come and go, so a bucket whose window has passed is dropped.
    if (window > swept) {
      swept = window;
      for (const [k, v] of writes) if (v.window < window) writes.delete(k);
    }
    const w = writes.get(identityId);
    const n = w?.window === window ? w.n + 1 : 1;
    writes.set(identityId, { window, n });
    if (n > WRITES_PER_MINUTE) throw new Limited(Math.ceil(((window + 1) * MINUTE - at) / 1000), `more than ${WRITES_PER_MINUTE} writes a minute (shared by every session on this token)`);
  };

  const poll = (c: Ctx) => {
    const raw = c.query.get("after");
    if (raw !== null && !/^\d+$/.test(raw)) throw new HubError("cursor_unknown", 400, `after must be an event id, got ${JSON.stringify(raw)}`);
    const wait = Number(c.query.get("wait") ?? 0);
    if (!(wait >= 0 && wait <= MAX_WAIT)) throw bad(`wait must be 0 to ${MAX_WAIT} seconds`);
    const after = raw !== null ? Number(raw) : c.caller.bound ? 0 : position(db, c.caller.identityId);
    const page = feed(db, c.caller, after);
    if (page.events.length || wait === 0 || c.signal.aborted || closing.signal.aborted) return page;
    return new Promise<Page>((resolve) => {
      const abort = () => w.done(page);
      const w: Waiter = {
        caller: c.caller,
        follows: !c.caller.bound && c.query.get("presence") !== "0",
        after,
        done: (p) => {
          clearTimeout(timer);
          c.signal.removeEventListener("abort", abort);
          closing.signal.removeEventListener("abort", abort);
          waiters.delete(w);
          resolve(p);
        },
      };
      const timer = setTimeout(abort, wait * 1000);
      c.signal.addEventListener("abort", abort, { once: true });
      closing.signal.addEventListener("abort", abort, { once: true });
      waiters.add(w);
    });
  };

  const room = (c: Ctx) => {
    const claims = db.query<Task, [number]>(`SELECT * FROM tasks WHERE claimed_by = ? AND state IN ${inSet(HOLDING)}`).all(c.caller.identityId);
    const cap = nodeCap?.is(c.caller.identityId) ? nodeCap.claims : OPEN_CLAIMS;
    // A claim parked for a human leaves room for another, up to twice the cap in all.
    const open = Math.max(claims.length - cap, claims.filter((t) => !t.paused && ticketHold(t)?.code !== "paused").length);
    if (open >= cap) throw new Limited(60, `${claims.length} open claims; report or release one first`);
    return cap - open;
  };
  // A direct claim carries no `accept`, so it follows the one the runner's last claim-next or renew stored.
  const storedFrom = (c: Ctx) => (JSON.parse(db.query<{ accept: string | null }, [number]>("SELECT accept FROM identities WHERE id = ?").get(c.caller.identityId)?.accept ?? "null") as Accept | null)?.from;
  // Only a runner's own token says what it accepts: an interactive token takes reserved work only (a session token never reaches these routes).
  const accepts = (c: Ctx, a: Accept | null) => {
    if (c.caller.kind !== "human" && c.caller.scopes.claim !== "reserved" && !c.caller.bound) db.run("UPDATE identities SET accept = ? WHERE id = ?", [a && JSON.stringify(a), c.caller.identityId]);
  };
  // Read inside the write: a poll or webhook may change the task's labels at any time.
  const covered = (c: Ctx) => {
    if (!inScopes(db.query<Pick<Task, "kind" | "labels">, [number]>("SELECT kind, labels FROM tasks WHERE id = ?").get(c.task!.id)!, c.caller.scopes)) throw new HubError("scope_denied", 403, `this token does not cover T-${c.task!.id}'s kind or labels`);
  };
  const granted = (c: Ctx, r: ReturnType<typeof claim>, declared?: Area) => ({ task: wire(r.task), attempt_id: r.attemptId, fence: r.fence, ...(declared && { area: declared }), ...(r.task.feedback !== null && { backlog: backlog(db, r.task.id, c.caller), through: db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id, comments_after: roundAfter(db, r.task.id) }), ...(r.task.kind === INTAKE_KIND && { state: intakeState(db, r.task.id) }), taken: taken(db, c.at, r.task.repo_id, r.task.id).map((o) => ({ task: `T-${o.task}`, paths: o.paths })) });

  const ticketRef = (repo: string, ticket: string): Ref => {
    const refs = ticketRefs(repo, ticket, route.sources);
    if (!refs.length) throw bad("ticket must be #<n> or <KEY>-<n>");
    const known = refs.find(([s, x]) => findTask(db, `${s}:${x}`));
    if (known) return { system: known[0], externalId: known[1], kind: "ticket" };
    for (const [system, externalId] of refs) {
      const hit = route(system, externalId);
      if (hit) return { system, externalId, kind: "ticket", url: hit.ticket.url || undefined };
    }
    throw new HubError("ticket_unknown", 404, `no task or tracker source of this hub has ticket ${ticket} for ${repo}`);
  };
  // `r` for a task in `repo`: its ticket's title, labels and comments would reach whoever reads that repo.
  const refIn = (c: Caller, repo: string, r: Ref) => {
    const t = findTask(db, `${r.system}:${r.externalId}`);
    const hit = t ? undefined : route(r.system, r.externalId);
    // A ticket that names no repo is taken only from a token with no repo restriction.
    const ok = t ? grants(c.scopes.repos, slug(t.repo_id)) : !hit || (hit.ticket.repo === undefined ? grants(c.scopes.repos, "*") : hit.ticket.repo === repo);
    if (!ok || otherRepoPr(r, repo)) throw foreignRef(r, repo);
    return r;
  };
  // A plugin that throws, or gives no usable ID, costs its own tickets their short name and no other.
  const shownId = (system: string, externalId: string) => {
    try {
      const id: unknown = route(system, externalId)?.ticket.id;
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  };
  // Tasks outside the caller's reach are never read, so a refusal says nothing about them.
  const named = (c: Caller, name: string) => {
    if (!name || name.length > MAX_TASK_NAME || /\p{Cc}/u.test(name)) throw bad(`name must be 1-${MAX_TASK_NAME} characters, none a control character`);
    const ts = namedTasks(db, name, c.scopes.repos, c.bound?.taskId, shownId);
    if (!ts.length) throw new HubError("not_found", 404, `no task ${name}`);
    if (ts.length > 1) throw new HubError("ambiguous", 409, `${name} names ${ts.length} tasks: ${ts.slice(0, 10).map((t) => `T-${t.id} in ${t.repo}`).join(", ")}${ts.length > 10 ? ", …" : ""}; use one of these T-<n>`);
    return ts[0]!.id;
  };
  const found = (ref: string) => {
    const t = findTask(db, ref);
    if (!t) throw new HubError("not_found", 404, `no task ${ref}`);
    return t;
  };

  // A cached PR is read fresh before a first link, after the presence write commits; its result is applied as a delivery would be.
  const failed = new Map<string, { until: number; fails: number }>();
  // Per task and URL, until when a read is skipped: once that task's read found the PR another task's, or (`sweep`) once reconciliation applied it.
  const held = new Map<string, number>();
  // A stop ends the wait for a system's queue, which a poll may hold for long, but not `fn` once started.
  const admitted = (w: Watch, fn: () => Promise<void>) =>
    new Promise<void>((resolve, reject) => {
      const leave = () => resolve();
      closing.signal.addEventListener("abort", leave, { once: true });
      serial(w, async () => {
        closing.signal.removeEventListener("abort", leave);
        if (!closing.signal.aborted) await fn();
      }).then(resolve, reject);
    });
  const recheck = (repoId?: number, taskId?: number) => (url: string): Promise<unknown> => {
    const key = `${taskId ?? "sweep"} ${url}`;
    const skip = () => (failed.get(url)?.until ?? 0) > now() || (held.get(key) ?? 0) > now();
    if (skip() || closing.signal.aborted) return Promise.resolve();
    const read = async (w: Watch) => {
      if (skip()) return;
      const pr = await w.tracker.pr!(url).catch((e) => void log(`${url}: unread: ${(e as Error).message}`));
      if (!pr) {
        const fails = (failed.get(url)?.fails ?? 0) + 1;
        return void failed.set(url, { until: now() + Math.min(60_000 * 2 ** (fails - 1), HOUR), fails });
      }
      failed.delete(url);
      try {
        if (tx(db, () => linkPr(db, now(), adapterIdentity(db, now(), w.adapter), pr, log, repoId))) notify();
        if (taskId === undefined) held.set(key, now() + HOUR);
      } catch (e) {
        log(`${url}: not linked: ${(e as Error).message}`);
      }
      const owner = taskId === undefined ? undefined : prOwner(db, url);
      if (owner !== undefined && owner !== taskId) held.set(key, now() + HOUR);
      else if (taskId !== undefined) held.delete(key);
    };
    return Promise.all(watches.filter((w) => w.forge && w.tracker.pr).map((w) => admitted(w, () => read(w))));
  };

  const routes: Route[] = [
    { method: "GET", path: "/v1/feed", action: "feed:read", run: poll },
    { method: "POST", path: "/v1/ack", action: "feed:read", run: (c) => ack(db, c.caller, int(c.body, "event_id")) },
    {
      method: "POST",
      path: "/v1/tasks/propose",
      action: "tasks:propose",
      scope: (c, stored) => {
        inScope(c.caller, repoIn(c.body));
        // A ref may have matched another repo's task.
        if (stored?.task) taskInScope(c.caller, found(stored.task.id), "task to return for this proposal");
      },
      run: (c) => {
        const repo = repoIn(c.body);
        const name = spelled(repo);
        // Per-repo config is looked up by exact name, so a task made under another spelling would skip it; one stored already still answers.
        const misspelled = name !== undefined && name !== repo ? bad(`this hub's config spells repo ${repo} as ${name}; propose it under that name`) : undefined;
        try {
          const ticket = optStr(c.body, "ticket");
          const native = ticket !== undefined && /^T-\d+$/.test(ticket);
          const parent = c.caller.bound && found(`T-${c.caller.bound.taskId}`);
          if (parent && parent.parent_id !== null) throw new HubError("scope_denied", 403, `T-${parent.id} is a child task; only a top-level task's session proposes children`);
          if (parent && parent.kind === PLANNER) throw new HubError("scope_denied", 403, "a planner's children come from its runner's planner report, not from its session");
          if (parent && db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM tasks WHERE parent_id = ?").get(parent.id)!.n >= MAX_CHILDREN) throw new HubError("scope_denied", 403, `T-${parent.id} has ${MAX_CHILDREN} children already`);
          const p = { repo, title: redact(str(c.body, "title")), body: optText(c.body, "body"), kind: parent ? parent.kind : plainId(c.body, "kind", 100), dedupeKey: plainId(c.body, "dedupe_key", 500), parentId: c.caller.bound?.taskId, refs: [...(ticket === undefined || native ? [] : [ticketRef(repo, ticket)]), ...few(list(c.body, "refs"), "refs").map(ref)].map((r) => refIn(c.caller, repo, r)), needs: few([...new Set(list(c.body, "needs").map(taskId))], "needs"), paths: area(c)?.paths, reservedFor: forMe(c.caller, c.body.for) };
          for (const n of p.needs) taskInScope(c.caller, found(`T-${n}`), `task T-${n}`);
          if (p.kind === INTAKE_KIND || p.dedupeKey?.startsWith("intake:")) throw new HubError("scope_denied", 403, "intake runs and their intake: dedupe keys are the hub's scheduler's own");
          if (native) {
            checkProposal(p);
            const named = findTask(db, ticket);
            if (!named || slug(named.repo_id) !== repo) throw new HubError("ticket_unknown", 404, `no task ${ticket} in ${repo}`);
            return { task: wire(named), result: "existing" };
          }
          const { task, result, duplicateOf } = propose(db, c.at, c.caller.identityId, p);
          taskInScope(c.caller, task, "task to return for this proposal");
          // Thrown after the task is made: the write rolls back what its run did.
          if (misspelled && result !== "existing") throw misspelled;
          if (result !== "existing") unread(db, task.id, true);
          return { task: wire(found(`T-${task.id}`)), result, ...(duplicateOf?.length && !parent && { duplicate_of: duplicateOf.map((id) => `T-${id}`), duplicate_owners: duplicateOf.map((id) => ownerName(db, found(`T-${id}`))) }) };
        } catch (e) {
          throw misspelled && e instanceof HubError ? misspelled : e;
        }
      },
    },
    {
      method: "GET",
      path: "/v1/tasks",
      action: "tasks:read",
      run: (c) => {
        const name = c.query.get("name");
        if (name !== null) {
          if (c.query.size > 1) throw bad("name goes with no other query key");
          return { task: `T-${named(c.caller, name)}` };
        }
        if (c.caller.bound) throw new HubError("scope_denied", 403, "a session token cannot call GET /v1/tasks");
        const { repos, kinds, labels } = c.caller.scopes;
        const repo = c.query.get("repo");
        if (repo !== null) inScope(c.caller, repoIn({ repo }));
        const ticket = c.query.get("ticket");
        if (ticket !== null && ticket !== "none") throw bad("ticket must be none");
        const after = c.query.get("after");
        const from = after === null ? 0 : taskId(after);
        const held = c.query.get("held");
        if (held !== null && held !== "1") throw bad("held must be 1");
        const claimable = c.query.get("claimable");
        if (claimable !== null && claimable !== "1") throw bad("claimable must be 1");
        const open = c.query.get("open");
        if (open !== null && open !== "1") throw bad("open must be 1");
        const states = c.query.get("state")?.split(",") ?? null;
        const unknown = states?.find((x) => !(STATES as readonly string[]).includes(x));
        if (unknown !== undefined) throw bad(`state ${JSON.stringify(unknown)} is not one of ${STATES.join(", ")}`);
        const reservedOnly = c.caller.scopes.claim === "reserved";
        const worker = c.caller.kind !== "human" && !reservedOnly;
        const who = whoIs(db, c.caller.identityId);
        const rows = db
          .query<Task & { needs_met: number; holder: string | null; holder_owner: string | null }, [string | null, string | null, number, string, number | null, number, number, number, number, number, number | null, string | null, string | null, number, string, number, string | null, string | null]>(
            `SELECT t.*, ${NEEDS_MET("t.id")} AS needs_met, h.name AS holder, ho.name AS holder_owner FROM tasks t JOIN repos r ON r.id = t.repo_id LEFT JOIN identities h ON h.id = t.claimed_by LEFT JOIN identities ho ON ho.id = h.owner_id WHERE (?8 = 0 OR (t.state IN ('claimed', 'working') AND t.lease_expires_at > ?9) OR t.state = 'orphaned' OR t.id IN (SELECT id FROM tasks WHERE ${AWAITING})) AND (?1 IS NULL OR t.state IN (SELECT value FROM json_each(?1)) OR ('open' IN (SELECT value FROM json_each(?1)) AND ${CLAIMABLE})) AND (?2 IS NULL OR r.slug = ?2) AND (?3 OR r.slug IN (SELECT value FROM json_each(?4))) AND (?5 IS NULL OR t.reserved_for = ?5) AND (?6 = 0 OR NOT EXISTS (SELECT 1 FROM external_refs x WHERE x.task_id = t.id AND x.kind = 'ticket')) AND (?10 = 0 OR (t.reserved_for IS ?11 AND (NOT ${CLAIMABLE} OR (${IN_SCOPE("?12", "?13")} AND (NOT ?16 OR ${ROUTED("?17", "?18")}))))) AND (?14 = 0 OR (${CLAIMABLE} AND NOT t.paused AND t.reserved_for IS NULL)) AND (?10 = 0 AND ?14 = 0 OR t.kind <> ?15) AND t.id > ?7 ORDER BY t.id LIMIT 500`,
          )
          .all(states && JSON.stringify(states), repo, repos.includes("*") ? 1 : 0, JSON.stringify(repos), forMe(c.caller, c.query.get("for")) ?? null, ticket === null ? 0 : 1, from, held === null ? 0 : 1, c.at, claimable === null ? 0 : 1, reservedOnly ? (c.caller.ownerId ?? null) : null, kinds ? JSON.stringify(kinds) : null, spellings(db, labels), open === null ? 0 : 1, INTAKE_KIND, worker ? 1 : 0, who?.name ?? null, who?.pool ?? null);
        return { tasks: rows.map(wire) };
      },
    },
    {
      method: "GET",
      path: "/v1/tasks/:id",
      action: "tasks:read",
      run: (c) => ({ task: { ...wire(c.task), ...(awaiting(db, c.task) && { awaiting_human: true }) }, ...holdsOf(db, c.at, c.caller.identityId, c.task, c.query), refs: db.query("SELECT system, kind, external_id, url, role, linked_at FROM external_refs WHERE task_id = ? ORDER BY rowid").all(c.task.id), artifacts: artifacts(db, c.task.id) }),
    },
    {
      method: "GET",
      path: "/v1/why",
      action: "tasks:read",
      run: async (c) => {
        const ref = c.query.get("ref") ?? "";
        if (!ref || ref.length > MAX_TASK_NAME) throw bad(`ref must be 1-${MAX_TASK_NAME} characters`);
        // Out of scope reads as unknown, and is never read from its tracker, so a token cannot probe other repos' tickets.
        const unknown = new HubError("not_found", 404, `no task ${ref}, and no tracker source of this hub routes it to a repo this token covers`);
        const t = findTask(db, ref);
        if (t) {
          const repo = slug(t.repo_id);
          if (!grants(c.caller.scopes.repos, repo)) throw unknown;
          ownTask(c.caller, t.id);
          return { task: `T-${t.id}`, ticket: wire(t).ticket?.id ?? null, repo, ...why(db, c.at, t, repo, { viewer: c.caller.identityId, pace: pace(repo), ticketHold, started }) };
        }
        const colon = ref.indexOf(":");
        let hit: ReturnType<TicketRoute>;
        try {
          hit = colon > 0 && !/^(?:tender:)?T-\d+$/.test(ref) ? route(ref.slice(0, colon), ref.slice(colon + 1)) : undefined;
        } catch (e) {
          log(`why ${JSON.stringify(ref)}: its route failed: ${(e as Error).message}`);
          throw unknown;
        }
        if (!hit || !grants(c.caller.scopes.repos, hit.ticket.repo ?? "*")) throw unknown;
        limit(bucket(c.caller), c.at);
        return { task: null, ref, repo: hit.ticket.repo ?? null, reasons: await untasked(hit), runners: [] };
      },
    },
    {
      method: "GET",
      path: "/v1/tasks/:id/comments",
      action: "tasks:claim",
      run: (c) => {
        holding(db, c.at, c.caller.identityId, { taskId: c.task.id, attemptId: whole(c.query, "attempt_id"), fence: whole(c.query, "fence") });
        const after = c.query.has("after") ? whole(c.query, "after") : 0;
        // The page ends before a comment that may yet be the answer, so the runner's cursor cannot pass it.
        const end = undecided(db, c.task.id, after) ?? Number.MAX_SAFE_INTEGER;
        // Intake never reads back the hub's own comments, so the ones it sent come from the outbox, marked as tender's, at their sent event.
        const rows = db
          .query<{ id: number; kind: string; data: string; payload: string | null; done_at: number | null; answer: number }, [number, number, string, number]>(
            `SELECT e.id, e.kind, e.data, o.payload, o.done_at, EXISTS (SELECT 1 FROM asks WHERE task_id = ?1 AND answer_ref = json_extract(e.data, '$.comment_id')) AS answer FROM events e LEFT JOIN outbox o ON e.kind = 'task.tracker_sent' AND o.id = json_extract(e.data, '$.outbox_id') WHERE e.subject_type = 'task' AND e.subject_id = ?1 AND e.id > ?2 AND e.id < ?4 AND (e.kind = 'task.tracker_comment' OR (e.kind = 'task.tracker_sent' AND o.op = 'comment' AND o.adapter_id <> ?3)) ORDER BY e.id LIMIT ${COMMENTS_PAGE}`,
          )
          .all(c.task.id, after, PR_THREAD, end);
        return {
          comments: rows.map((r) => {
            if (r.kind === "task.tracker_sent") return { seq: r.id, id: `outbox:${JSON.parse(r.data).outbox_id}`, author: "tender", trust: "hub", body: `tender: ${JSON.parse(r.payload!).body}`, created_at: new Date(r.done_at!).toISOString() };
            const p = JSON.parse(r.data);
            return { seq: r.id, id: p.comment_id, author: p.author, trust: p.trust, body: p.body, created_at: p.created_at, ...(r.answer && { answer: true }) };
          }),
        };
      },
    },
    {
      method: "POST",
      path: "/v1/tasks/:id/refs",
      action: "tasks:link",
      run: (c) => {
        notIntake(c);
        const had = ticketOf(db, c.task.id);
        const r = refIn(c.caller, slug(c.task.repo_id), ref(c.body));
        // A first ticket becomes the task's own, and its close cancels the task.
        if (!had && r.kind === "ticket" && c.caller.kind !== "human" && c.caller.ownerId !== ownerOf(db, c.task)) throw new HubError("forbidden", 403, `T-${c.task.id} has no ticket yet; only a human or an agent of its owner may link its first`);
        linkRef(db, c.at, c.caller.identityId, c.task.id, r);
        if (!had) unread(db, c.task.id, true);
      },
    },
    {
      method: "POST",
      path: "/v1/tasks/:id/claim",
      action: "tasks:claim",
      run: (c) => {
        covered(c);
        room(c);
        try {
          const declared = area(c);
          // Only a claim's area is held and matched against paths; a proposal's is compared with other areas.
          if (declared && declared.paths.join("").length > MAX_AREA_CHARS) throw bad(`an area's globs are at most ${MAX_AREA_CHARS} characters together; combine paths into broader globs like dir/**`);
          return granted(c, claim(db, c.at, c.caller.identityId, c.task.id, { reservedOnly: c.caller.scopes.claim === "reserved", area: declared, pace: pace(slug(c.task.repo_id)), session: c.body.session === true && (c.caller.kind === "human" || c.caller.scopes.claim === "reserved"), reserve: c.body.reserve === true, ticketHold, tokenId: c.caller.tokenId, fromOwner: storedFrom(c) === "owner" }), declared);
        } catch (e) {
          if (e instanceof HubError && e.code === "scope_conflict") return e;
          throw e;
        }
      },
    },
    {
      method: "POST",
      path: "/v1/claim-next",
      action: "tasks:claim",
      run: (c) => {
        const free = room(c);
        const max = c.body.max === undefined ? 1 : int(c.body, "max");
        if (max < 1) throw bad("max must be at least 1");
        const named = c.body.repos === undefined ? undefined : list(c.body, "repos");
        if (named?.some((r) => typeof r !== "string")) throw bad("repos must be an array of strings");
        const only = (named as string[] | undefined)?.filter((r) => grants(c.caller.scopes.repos, r));
        if (named?.length && !only!.length) inScope(c.caller, named[0] as string);
        const reservedOnly = c.caller.scopes.claim === "reserved";
        const runner = c.caller.kind !== "human" && !reservedOnly;
        const skip = [...list(c.body, "skip").map(taskId), ...(runner ? (c.unread ?? unreadHeld())() : [])];
        const kinds = c.body.kinds === undefined ? undefined : list(c.body, "kinds");
        if (kinds?.some((k) => typeof k !== "string")) throw bad("kinds must be an array of strings");
        if (c.body.intake !== undefined && typeof c.body.intake !== "boolean") throw bad("intake must be true or false");
        const accept = acceptIn(c.body);
        accepts(c, accept);
        const { kinds: scoped, labels } = c.caller.scopes;
        const asked = kinds as string[] | undefined;
        const limits = new Map<string, number>();
        for (const [k, n] of Object.entries(c.body.limits === undefined ? {} : obj(c.body.limits, "limits"))) {
          if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw bad("limits must map repos to integers of at least 0");
          if (limits.has(k.toLowerCase())) throw bad(`limits names ${k} twice`);
          limits.set(k.toLowerCase(), n);
        }
        const full = [...limits].filter(([, n]) => n === 0).map(([k]) => k);
        const reviewFull = list(c.body, "review_full");
        if (reviewFull.some((r) => typeof r !== "string")) throw bad("review_full must be an array of strings");
        const o = { repos: c.caller.scopes.repos, only, full, reviewFull: reviewFull as string[], skip, kinds: asked && scoped ? asked.filter((k) => scoped.includes(k)) : (asked ?? scoped), labels, reservedOnly, planners: reservedOnly || c.caller.kind === "human", intake: runner && c.body.intake === true, routedOnly: !!accept?.routed_only, fromOwner: accept?.from === "owner", pace, ticketHold, tokenId: c.caller.tokenId };
        pulled.set(c.caller.identityId, c.at);
        const given = [];
        for (let r; given.length < Math.min(max, free) && (r = claimNext(db, c.at, c.caller.identityId, o)); ) {
          given.push(granted(c, r));
          if (r.task.kind === INTAKE_KIND) continue;
          const s = slug(r.task.repo_id).toLowerCase();
          const n = limits.get(s) ?? Infinity;
          limits.set(s, n - 1);
          if (n <= 1) full.push(s);
        }
        return given.length ? { grants: given } : NOTHING;
      },
    },
    {
      method: "POST",
      path: "/v1/startup",
      action: "tasks:claim",
      run: (c) => {
        const holds = holdsIn(c.body).map((h) => ({ ...h, taskId: taskId(h.task) }));
        return { requeued: startup(db, c.at, c.caller.identityId, holds, c.caller.tokenId, loginOutage(c.caller.identityId, c.at)).map((id) => `T-${id}`), ...told(c) };
      },
    },
    {
      method: "POST",
      path: "/v1/renew",
      action: "tasks:claim",
      scope: (c, stored) => {
        for (const l of stored?.leases ?? []) if (l.error !== "scope_denied" && l.error !== "not_found") taskInScope(c.caller, found(l.task), `task ${l.task}`);
      },
      run: (c) => {
        const holds = holdsIn(c.body);
        const accept = acceptIn(c.body);
        accepts(c, accept);
        if (c.body.auth !== undefined) reportAuth(db, c.at, c.caller.identityId, authIn(c.body.auth, c.at));
        const leases = holds.map((h) => {
          try {
            const t = findTask(db, h.task);
            if (!t) throw new HubError("not_found", 404, `no task ${h.task}`);
            taskInScope(c.caller, t, `task ${h.task}`);
            return { task: `T-${t.id}`, ...renew(db, c.at, c.caller.identityId, { ...h, taskId: t.id }, c.caller.tokenId) };
          } catch (e) {
            if (!(e instanceof HubError) || e.status >= 500) throw e;
            return { task: h.task, error: e.code, message: e.message };
          }
        });
        return { leases, ...told(c) };
      },
    },
    { method: "POST", path: "/v1/tasks/:id/reserve", action: "tasks:claim", run: (c) => (covered(c), { task: wire(reserve(db, c.at, c.caller.identityId, c.task.id, c.caller.scopes.claim === "reserved")) }) },
    {
      method: "POST",
      path: "/v1/tasks/:id/report",
      action: "tasks:claim",
      run: (c) => {
        for (const k of ["result", "verdict"] as const) {
          if (c.body[k] === undefined) continue;
          if (["outcome", "pr", "merge", "plan", "result", "verdict"].some((x) => x !== k && c.body[x] !== undefined)) throw bad(`a ${k} is reported alone, with no outcome, pr, merge, plan or ${k === "result" ? "verdict" : "result"}`);
          let got;
          try {
            got = k === "result" ? { result: redactResult(parseResult(c.body.result)) } : { verdict: checkedVerdict(parseJudgeResult(c.body.verdict)) };
          } catch (e) {
            throw bad((e as Error).message);
          }
          return reportResult(db, c.at, c.caller.identityId, { ...hold(c), ...got });
        }
        if (c.body.plan !== undefined) {
          const raw = planned(c.body);
          return plan(db, c.at, c.caller.identityId, { ...hold(c), plan: leaves(raw, "plan"), raw });
        }
        const [outcome, pr] = [str(c.body, "outcome"), prUrl(c.body)];
        // The ticket moves with the report, in its transaction, so a lost answer cannot strand it in progress.
        return tx(db, () => {
          const { state: was, feedback } = findTask(db, `T-${c.task.id}`)!;
          const out = report(db, c.at, c.caller.identityId, { ...hold(c), outcome, pr, merge: mergeFile(c.body), comments: c.body.comments === undefined ? undefined : int(c.body, "comments"), head: headSha(c.body) });
          const moves = outcome === "in_review" && !REVIEWING.includes(was);
          // A feedback round's ticket never left review.
          if (moves && feedback !== null) resumeReview(db, c.at, hold(c));
          else if (moves && ticketOf(db, c.task.id)) {
            enqueue(db, c.at, c.caller.identityId, c.task.id, { op: "to_review", note: `PR: ${pr}` }, crypto.randomUUID(), hold(c));
            const url = reportedPr(db, hold(c))!;
            // Only where the tracker can link: elsewhere `link_pr` posts a comment, and the move's note already names the PR.
            if (safeRouted(db, route, c.task.id)?.hit?.tracker.linkPr) enqueue(db, c.at, c.caller.identityId, c.task.id, { op: "link_pr", url }, `link:T-${c.task.id}:${url}`);
          }
          return outcome === "working" ? lease(db, c.at, c.task.id) : out;
        });
      },
    },
    {
      method: "POST",
      path: "/v1/tasks/:id/release",
      action: "tasks:claim",
      run: (c) => {
        const outage = releaseOutage(c.caller.identityId, c.at, c.body.broken);
        const paused = releasePaused(c.caller.identityId, c.at, c.body.paused);
        if (c.body.park !== undefined && typeof c.body.park !== "boolean") throw bad("park must be a boolean");
        const h = hold(c);
        const raw = str(c.body, "reason");
        if (raw.length > MAX_NOTE) throw bad(`reason must be at most ${MAX_NOTE} characters`);
        const reason = redact(raw);
        if (!c.body.park) return release(db, c.at, c.caller.identityId, { ...h, reason, diskFull: diskFull(c.body) }, outage ? "login_outage" : paused && "agent_paused");
        notIntake(c);
        if (!grants(c.caller.scopes.actions, "tasks:tracker")) throw new HubError("scope_denied", 403, "this token does not cover action tasks:tracker");
        if (freeAttempt(db, h.attemptId)) throw new HubError("forbidden", 403, "a human or session claim cannot park through release");
        return tx(db, () => {
          release(db, c.at, c.caller.identityId, { ...h, reason }, "parked");
          if (!ticketOf(db, c.task.id)) return void pause(db, c.at, c.caller.identityId, c.task.id, true, { by: "holder", cause: "kept_clone", reason, attempt_id: h.attemptId, fence: h.fence });
          const key = `release-park:${c.task.id}:${h.attemptId}`;
          const runner = db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(c.caller.identityId)?.name;
          enqueue(db, c.at, c.caller.identityId, c.task.id, { op: "park" }, `${key}:park`, h);
          enqueue(db, c.at, c.caller.identityId, c.task.id, { op: "comment", body: `PR feedback waiting: kept clone${runner ? ` on ${runner}` : ""} (${reason}); to keep its local work, push it to another branch, not the PR's; then delete the clone and remove the park to resume` }, `${key}:comment`, h);
        });
      },
    },
    { method: "POST", path: "/v1/tasks/:id/exited", action: "tasks:claim", run: (c) => exited(db, c.at, c.caller.identityId, hold(c), sessionNote(c.body.note), loginOutage(c.caller.identityId, c.at), failureIn(c.body, c.at), diskFull(c.body)) },
    {
      method: "POST",
      path: "/v1/tasks/:id/github-token",
      action: "tasks:claim",
      secret: true,
      run: (c) => {
        notIntake(c);
        const repo = slug(c.task.repo_id);
        const forge = forgeOf(repo);
        // First, so a node never empties its token file over a refusal when there is no App to fall back from.
        if (!app || !forge.repoToken) throw new HubError("not_configured", 404, "this hub has no GitHub App; use the host's own gh login");
        const allowed = minting(c, "App token; use your own gh login");
        // Again once GitHub answered: the attempt may have lost its standing meanwhile.
        return forge.repoToken(db, app, c.at, repo, c.task).then((t) => (allowed(now()), t));
      },
    },
    {
      method: "POST",
      path: "/v1/tasks/:id/agent-token",
      action: "tasks:claim",
      secret: true,
      run: async (c) => {
        notIntake(c);
        const agent = str(c.body, "agent");
        if (!AGENT.test(agent)) throw bad("agent must be an agent name");
        const none = () => new HubError("not_configured", 404, `this hub holds no ${agent} login: run \`tender auth ${agent}\` on the hub host`);
        // First, as for the App token: a hub with no login refuses no claim.
        if (!logins?.has(agent)) throw none();
        const allowed = minting(c, "agent login; use your own");
        const got = await logins.serve(agent, c.at).catch((e: Error) => new HubError("login_failed", 502, e.message));
        // Again once the refresh answered, before any answer: the attempt may have lost its standing meanwhile.
        allowed(now());
        if (got instanceof HubError) throw got;
        if (!got) throw none();
        return got;
      },
    },
    {
      method: "POST",
      path: "/v1/tasks/:id/session-token",
      action: "tasks:claim",
      secret: true,
      run: (c) =>
        tx(db, () => {
          notIntake(c);
          c.at = now();
          authenticate(db, c.at, c.bearer, false);
          const h = hold(c);
          holding(db, c.at, c.caller.identityId, h);
          db.run(REVOKE_SESSION_TOKENS, [c.at, h.attemptId]);
          // The session token lives while the claim's keeper does: the minting token now, whichever token renews it later.
          db.run("UPDATE attempts SET token_id = ? WHERE id = ?", [c.caller.tokenId, h.attemptId]);
          const t = issue(db, c.at, c.caller.identityId, SESSION_TOKEN_LIFE, null, { repos: [slug(c.task.repo_id)], actions: ["*"] }, h.attemptId);
          return { token: t.token, task: `T-${h.taskId}` };
        }),
    },
    { method: "POST", path: "/v1/tasks/:id/cancel", action: "tasks:cancel", run: (c) => cancel(db, c.at, c.caller.identityId, c.task.id) },
    { method: "POST", path: "/v1/tasks/:id/reopen", action: "tasks:cancel", run: (c) => reopen(db, c.at, c.caller.identityId, c.task.id) },
    { method: "POST", path: "/v1/tasks/:id/park", action: "tasks:cancel", run: (c) => park(db, c.at, c.caller.identityId, c.task.id) },
    { method: "POST", path: "/v1/tasks/:id/unpark", action: "tasks:cancel", run: (c) => unpark(db, c.at, c.caller.identityId, c.task.id) },
    {
      method: "POST",
      path: "/v1/events",
      action: "events:write",
      scope: (c) => inScope(c.caller, repoIn(c.body)),
      run: (c) => {
        const kind = str(c.body, "kind");
        if (!(EVENT_KINDS as readonly string[]).includes(kind)) throw bad(`kind must be one of ${EVENT_KINDS.join(", ")}`);
        const repo = repoIn(c.body);
        const ticket = str(c.body, "ticket");
        if (!ticket || ticket.length > 200) throw bad("ticket must be 1-200 characters");
        const host = db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(c.caller.identityId)!.name;
        if (kind === "warning") return record(db, c.at, host, c.caller.identityId, warningEvent(c, repo));
        const all = c.body.data === undefined ? undefined : obj(c.body.data, "data");
        if (all && JSON.stringify(all).length > MAX_EVENT_DATA) throw bad(`data must be at most ${MAX_EVENT_DATA} characters of JSON`);
        // A stall's pane lines go to its owner alert alone, never the run log.
        const { note: raw, ...rest } = all ?? {};
        const note = kind === "stall" ? sessionNote(raw) : undefined;
        const data = kind === "stall" ? all && rest : all;
        const once = optStr(c.body, "once");
        if (once !== undefined && once.length > 2000) throw bad("once must be at most 2000 characters");
        const ref = optStr(c.body, "task");
        const t = ref === undefined ? undefined : findTask(db, ref);
        // Only the holder's events count in a task's run log.
        // A stall binds only to the attempt it was sent under, so one landing after the next claim is not that claim's.
        const taskId = t && t.claimed_by === c.caller.identityId && slug(t.repo_id) === repo && (kind !== "stall" || c.body.attempt_id === t.attempt_id) ? t.id : undefined;
        record(db, c.at, host, c.caller.identityId, { kind: kind as EventKind, repo, ticket, data, once, taskId });
        if (kind === "stall" && taskId !== undefined) alert(db, c.at, c.caller.identityId, taskId, "stall", { attempt_id: t!.attempt_id, quiet_minutes: Number.isInteger(data?.quietMinutes) ? data!.quietMinutes : null, ...(["idle", "start", "unknown"].includes(data?.at as string) && { at: data!.at }), ...(note && { note }) }, `T-${taskId}@${t!.attempt_id}${once === undefined ? "" : `:${once}`}`);
      },
    },
    {
      method: "GET",
      path: "/v1/runs",
      action: "runs:read",
      run: (c) => {
        const head = runSchema(c.query);
        return new Response(runs(db, since(c.query, c.at), c.caller.scopes.repos).map((r) => `${JSON.stringify({ ...head, ...r })}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
      },
    },
    {
      method: "POST",
      path: "/v1/scopes/observed",
      action: "scopes:observe",
      run: (c) => {
        const seen = list(c.body, "sessions");
        if (seen.length > MAX_OBSERVED_SESSIONS) throw bad(`at most ${MAX_OBSERVED_SESSIONS} sessions`);
        const partial = c.body.partial === true;
        const known = cut(seen.map(changedPaths).flatMap(({ repo, task, ...s }) => {
          if (partial && !grants(c.caller.scopes.repos, repo)) return [];
          inScope(c.caller, repo);
          const id = db.query<{ id: number }, [string]>("SELECT id FROM repos WHERE slug = ?").get(repo)?.id;
          // A task outside the entry's repo is dropped, as presence drops one outside the token's.
          const t = task === undefined ? undefined : findTask(db, task);
          return id === undefined || !s.paths.length ? [] : [{ ...s, repoId: id, taskId: t?.repo_id === id ? t.id : undefined }];
        }));
        observe(db, c.at, c.caller.identityId, known);
        notice(db, c.at, known.map((k) => k.repoId));
      },
    },
    {
      method: "POST",
      path: "/v1/presence",
      action: "presence:write",
      run: (c) => {
        const seen = list(c.body, "sessions");
        if (seen.length > MAX_OBSERVED_SESSIONS) throw bad(`at most ${MAX_OBSERVED_SESSIONS} sessions`);
        const sent = seen.map(reported);
        const sessions = sent.map(({ task, ...r }) => {
          const t = task === undefined ? undefined : findTask(db, task);
          // Stored in the token's own spelling, so team reads see only a granted repo; settle below takes the sent one.
          const repo = r.repo === undefined || grants(c.caller.scopes.repos, r.repo) ? r.repo : c.caller.scopes.repos.find((g) => g.toLowerCase() === r.repo!.toLowerCase());
          const s = r.repo === undefined || repo ? { ...r, repo } : { ...r, branch: undefined, repo: undefined };
          return t && grants(c.caller.scopes.repos, slug(t.repo_id)) ? { ...s, taskId: t.id } : s;
        });
        const known = new Set(db.query<{ a: number }, [number, number]>("SELECT attempt_id AS a FROM presence WHERE identity_id = ? AND attempt_id IS NOT NULL AND last_seen_at > ?").all(c.caller.identityId, c.at - STALE_MS).map((r) => r.a));
        reportPresence(db, c.at, c.caller.identityId, sessions);
        dropGone(db, c.at, c.caller.identityId, sent.map((s) => s.ref));
        // A session newly holding a claim takes over its area's overlaps, so those are told now, not at the repo's next report.
        notice(db, c.at, sessions.flatMap((s) => ("taskId" in s && s.attemptId !== undefined && !known.has(s.attemptId) ? [findTask(db, `T-${s.taskId}`)!.repo_id] : [])));
        // Only the authorized task's own repo, so a checkout elsewhere links nothing outside the token's scope.
        for (const [i, s] of sessions.entries()) {
          const taskId = "taskId" in s ? s.taskId : undefined;
          const repoId = taskId === undefined ? undefined : findTask(db, `T-${taskId}`)!.repo_id;
          const repo = s.repo && sent[i]!.repo;
          if (repoId !== undefined && s.attemptId !== undefined && s.branch && repo?.toLowerCase() === slug(repoId).toLowerCase()) settle(db, c.at, c.caller.identityId, repo, s.branch, log, repoId, undefined, recheck(repoId, taskId));
        }
      },
    },
    {
      method: "GET",
      path: "/v1/presence",
      action: "presence:read",
      run: (c) => {
        const { sessions, more } = presence(db, c.at, c.caller.identityId, c.caller.scopes.repos);
        const granted = (repo: string | null) => repo !== null && grants(c.caller.scopes.repos, repo);
        return { sessions: sessions.map(({ task_repo, ...p }) => ({ ...p, task: granted(task_repo) ? p.task : null, ...(!granted(p.repo) && { branch: null, repo: null }) })), more, instances: instances(db, c.at, c.caller.kind === "human" ? c.caller.identityId : null, c.caller.scopes.repos) };
      },
    },
    {
      method: "GET",
      path: "/v1/status",
      action: "status:read",
      run: (c) => {
        const asked = c.query.get("queue");
        if (asked !== null && asked !== "1") throw bad("queue must be 1");
        // A login's reason may name hub paths: only a token that could take work sees it, as on renew.
        const following = new Set([...waiters].filter((w) => w.follows).map((w) => w.caller.identityId));
        const s = { ...status(db, c.at, c.caller, following, pulled, started), ...(asked && { queue: queue(db, c.at, c.caller, { pace, ticketHold }) }), following: following.has(c.caller.identityId), token_expires_at: tokenEnd(db, c.caller), ...(grants(c.caller.scopes.actions, "tasks:claim") && { ...(logins && { logins: logins.states(c.at) }), ...(judge && { judge: { agent: judge.agent, repos: judge.repos.filter((r) => grants(c.caller.scopes.repos, r)) } }) }) };
        const after = c.query.get("inbox");
        if (after === null) return s;
        if (!/^\d{1,9}$/.test(after)) throw bad("inbox must be a page offset, 0 or more");
        const me = c.caller.kind === "human" ? c.caller.identityId : c.caller.ownerId;
        if (me === null) throw bad(`a ${c.caller.kind} token has no human to show an inbox for`);
        return { ...s, inbox: inbox(db, c.at, me, c.caller.scopes.repos, Number(after)) };
      },
    },
    { method: "GET", path: "/v1/board", action: "tasks:read", run: (c) => board(db, route, c.caller.scopes.repos) },
    // Its standing is judged at write time, not when the request began: the lease may run out while the body arrives.
    { method: "POST", path: "/v1/tasks/:id/tracker", action: "tasks:tracker", run: (c) => (notIntake(c), { outbox_id: trackerWrite(db, now(), c.caller.identityId, { ...hold(c), ...trackerOp(c.body) }) }) },
    { method: "POST", path: "/v1/tasks/:id/messages", action: "messages:write", run: (c) => post(db, c.at, c.caller, c.task, message(c.body), hopLimit) },
    {
      method: "POST",
      path: "/v1/tasks/:id/artifacts",
      action: "tasks:claim",
      run: (c) => {
        notIntake(c);
        const a = artifact(c.body);
        // Only the runner knows the PR exists, so only it may let a tracker close the parent.
        if (c.caller.bound && a.kind === "phases" && a.body.final) throw new HubError("scope_denied", 403, "only the runner sends final phases");
        // The runner maps a finding's type to a label from its own config; a session's agent never picks one.
        if (c.caller.bound && a.kind === "finding" && a.body.label !== undefined) throw new HubError("scope_denied", 403, "only the runner labels a finding");
        const limit = maxFindings(slug(c.task.repo_id));
        const triage = limit > 0 && a.kind === "finding" && !!judge && !!safeRouted(db, route, c.task.id)?.hit?.tracker.listRecent;
        return attach(db, c.at, c.caller.identityId, { ...hold(c), ...a }, triage, limit);
      },
    },
    {
      method: "GET",
      path: "/v1/asks",
      action: "asks:read",
      run: (c) => {
        const ref = c.query.get("task") ?? (c.caller.bound && `T-${c.caller.bound.taskId}`);
        const state = c.query.get("state") ?? undefined;
        if (state !== undefined && !["open", "answered", "dismissed"].includes(state)) throw bad("state must be open, answered or dismissed");
        const t = ref === null ? undefined : findTask(db, ref);
        if (c.caller.bound && t?.id !== c.caller.bound.taskId) throw notOwn(ref!);
        // Out of scope reads as unknown, so a token cannot probe other repos' tasks.
        if (ref !== null && (!t || !grants(c.caller.scopes.repos, slug(t.repo_id)))) throw new HubError("not_found", 404, `no task ${ref}`);
        ownTask(c.caller, t?.id);
        return { asks: asks(db, c.caller.identityId, c.caller.scopes.repos, t?.id, state) };
      },
    },
    {
      method: "POST",
      path: "/v1/asks",
      action: "asks:write",
      scope: (c) => {
        const ref = str(c.body, "task");
        const t = found(ref);
        taskInScope(c.caller, t, `task ${ref}`);
        ownTask(c.caller, t.id);
      },
      run: (c) => {
        const t = found(str(c.body, "task"));
        const kind = optStr(c.body, "kind") ?? "question";
        if (kind !== "question" && kind !== "hold") throw bad("kind must be question or hold");
        const question = redact(bounded(c.body, "question", kind === "hold" ? MAX_HOLD : MAX_ASK));
        if (kind === "question") return ask(db, c.at, c.caller.identityId, { ...hold(c, t.id), question });
        const session = str(c.body, "session");
        if (!SESSION_REF.test(session)) throw bad("session must be 1-160 letters, digits, '_', '.', ':' or '-'");
        return holdMessage(db, c.at, c.caller.identityId, t.id, session, question);
      },
    },
    {
      method: "POST",
      path: "/v1/asks/:id/answer",
      action: "asks:answer",
      scope: (c) => {
        const id = /^\d+$/.test(c.id!) ? Number(c.id) : undefined;
        const taskId = id === undefined ? undefined : db.query<{ task_id: number }, [number]>("SELECT task_id FROM asks WHERE id = ?").get(id)?.task_id;
        if (taskId === undefined) throw new HubError("not_found", 404, `no ask ${c.id}`);
        taskInScope(c.caller, found(`T-${taskId}`), `ask ${c.id}`);
      },
      run: (c) => {
        if (c.body.refuse !== undefined) {
          if (c.body.refuse !== true) throw bad("refuse must be true");
          if (c.body.answer !== undefined) throw bad("give answer or refuse, not both");
          return refuse(db, c.at, c.caller.identityId, Number(c.id));
        }
        return answer(db, c.at, c.caller.identityId, Number(c.id), c.body.answer === undefined ? undefined : bounded(c.body, "answer", MAX_ANSWER));
      },
    },
  ];

  const match = (method: string, path: string) => {
    const parts = path.split("/");
    for (const r of routes) {
      const want = r.path.split("/");
      if (r.method !== method || want.length !== parts.length) continue;
      if (want.every((w, i) => w === ":id" || w === parts[i])) return { route: r, id: want.includes(":id") ? decode(parts[want.indexOf(":id")]!) : undefined };
    }
  };

  // Every write runs once per (identity, Idempotency-Key): a retry replays the stored answer; a 429 or 5xx is not stored.
  const write = (c: Ctx, key: string, request: string, run: () => unknown, counted = false, quiet = false, scope?: (stored: Answer) => void, commit = tx) => {
    const res = commit(db, () => {
      // Again in the write's transaction, and the write's time from here: an await since (a pull's wait, an area lookup) may have outlived a revocation or a lease.
      c.at = now();
      authenticate(db, c.at, c.bearer, false);
      db.run("DELETE FROM idempotency WHERE created_at < ?", [c.at - KEEP_KEYS]);
      const prior = db.query<{ request_hash: string; status: number; body: string }, [number, string]>("SELECT request_hash, status, body FROM idempotency WHERE identity_id = ? AND key = ?").get(c.caller.identityId, key);
      if (prior && prior.request_hash !== request) throw new HubError("idempotency_conflict", 409, `Idempotency-Key ${key} was used for a different request`);
      if (prior) {
        // The key is the identity's, and its token may since have been replaced by one with narrower repos.
        scope?.(JSON.parse(prior.body));
        return prior;
      }
      if (!counted) limit(bucket(c.caller), c.at);
      let status = 200;
      let body: string;
      try {
        const out = db.transaction(run)();
        // A refusal returned, not thrown, keeps its writes: a claim refused for its area leaves the task blocked.
        if (out instanceof HubError) (status = out.status), (body = failure(out));
        // Nothing granted is not kept: a long poll's next try and a retry run again.
        else if (out === NOTHING) return { status: 204, body: "" };
        else body = JSON.stringify(out ?? { ok: true });
      } catch (e) {
        if (!(e instanceof HubError) || e instanceof Limited || e.status >= 500) throw e;
        status = e.status;
        body = failure(e);
      }
      db.run("INSERT INTO idempotency (identity_id, key, request_hash, status, body, created_at) VALUES (?, ?, ?, ?, ?, ?)", [c.caller.identityId, key, request, status, body, c.at]);
      return { status, body };
    });
    // A 204 wrote nothing, nor did a `quiet` write; waking the other waiting pulls would only have them wake this one.
    if (res.status !== 204 && !quiet) notify();
    return new Response(res.status === 204 ? null : res.body, { status: res.status, headers: JSON_TYPE });
  };

  // Each try is its own write, so no transaction spans the wait.
  const pull = async (c: Ctx, key: string, request: string, run: () => unknown) => {
    const wait = Number(c.query.get("wait") ?? 0);
    if (!(wait >= 0 && wait <= MAX_PULL_WAIT)) throw bad(`wait must be 0 to ${MAX_PULL_WAIT} seconds`);
    let over = wait === 0 || closing.signal.aborted;
    let wake: (unread?: () => number[]) => void = () => {};
    const end = () => ((over = true), wake());
    const timer = setTimeout(end, wait * 1000);
    const abort = () => wake();
    c.signal.addEventListener("abort", abort);
    closing.signal.addEventListener("abort", end);
    try {
      for (let counted = false; !c.signal.aborted; counted = true) {
        const res = write(c, key, request, run, counted);
        if (res.status !== 204 || over) return res;
        c.unread = await new Promise((resolve) => void pulls.add((wake = resolve)));
        pulls.delete(wake);
        c.at = now();
      }
      return new Response(null, { status: 204 });
    } finally {
      clearTimeout(timer);
      pulls.delete(wake);
      c.signal.removeEventListener("abort", abort);
      closing.signal.removeEventListener("abort", end);
    }
  };

  const handle = async (req: Request) => {
    // Bun gives a bare path when the request has no usable Host header, as some load balancers' checks do not.
    const url = new URL(req.url.startsWith("/") ? `http://hub${req.url}` : req.url);
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/v1/health") {
      const full = url.searchParams.get("full") === "1" ? health?.() : undefined;
      return full ? Response.json({ ok: full.ok, version, checks: full.checks }, { status: full.ok ? 200 : 503 }) : Response.json({ ok: true, version });
    }
    const system = req.method === "POST" ? /^\/v1\/hooks\/([^/]+)$/.exec(url.pathname)?.[1] : undefined;
    if (system !== undefined) {
      const ws = watches.filter((x) => x.system === system && x.tracker.webhook);
      if (!ws.length) throw new HubError("not_found", 404, `no webhook for ${system}`);
      const res = await webhook(db, now, ws, req, log);
      notify();
      return Response.json(res);
    }
    // Scripts that are not tender read the run log, so it takes a call with no version.
    const skew = req.method === "GET" && url.pathname === "/v1/runs" ? undefined : skewOf(version, req.headers.get("tender-version"));
    const bytes = req.method === "POST" ? await req.bytes() : new Uint8Array();
    if (bytes.byteLength > MAX_REQUEST) throw new HubError("payload_too_large", 413, REQUEST_TOO_LARGE);
    // After the body: a slow upload must not authenticate a token by a time before it went idle.
    const at = now();
    const body = () => {
      let v: unknown;
      try {
        v = bytes.length ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) : {};
      } catch {
        throw bad("the body is not JSON in UTF-8");
      }
      if (deeper(v, MAX_DEPTH)) throw bad(`the body is nested over ${MAX_DEPTH} levels deep`);
      return obj(v, "the body");
    };
    if (req.method === "POST" && (url.pathname === "/v1/join" || url.pathname === "/v1/enroll")) {
      if (skew) throw skew;
      // Exempt from Idempotency-Key: a stored replay would keep the token in clear; a code works once anyway, and enrolling again only replaces the instance's token.
      const b = body();
      knownKeys(url.pathname, b);
      const joined = url.pathname === "/v1/join" ? join(db, at, str(b, "code")) : enroll(db, at, str(b, "secret"), str(b, "name"));
      notify();
      return Response.json({ token: joined.token, agent_id: joined.agentId, agent: db.query<{ name: string }, [number]>("SELECT name FROM identities WHERE id = ?").get(joined.agentId)!.name });
    }
    const m = match(req.method, url.pathname);
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!bearer) throw new HubError("token_invalid", 401, "missing bearer token");
    // A task read with ?presence=0 (`tender prs`) leaves the caller's heartbeat and idle window as they were; a holder's fenced read (`attempt_id`) and every other route ignore it.
    // A session token is not its runner: it leaves the runner's heartbeat alone.
    // Nor does a skewed call count: it renews nothing, and a heartbeat would keep the runner's lapsed claims from requeuing and its pool slot taken.
    const silent = skew || (req.method === "GET" && m?.route.path === "/v1/tasks/:id" && url.searchParams.get("presence") === "0" && !url.searchParams.has("attempt_id"));
    const caller = authenticate(db, now, bearer, silent ? false : (who, at) => who.bound || heartbeat(db, at, who.identityId));
    // A session token runs its runner's checkout, already checked, and its sandbox may not be able to run `git` for a version.
    if (skew && !caller.bound) throw skew;
    // After the version check: a route only a newer tender knows is that machine's skew, not a 404.
    if (!m) {
      const takes = ["GET", "POST"].filter((x) => match(x, url.pathname));
      throw new HubError("not_found", 404, `no route ${req.method} ${url.pathname}${takes.length ? `; it takes ${takes.join(" and ")}` : ""}`);
    }
    const keys = caller.bound && SESSION_ROUTES.get(`${m.route.method} ${m.route.path}`);
    if (keys === undefined) throw new HubError("scope_denied", 403, `a session token cannot call ${m.route.method} ${m.route.path}`);
    if (!grants(caller.scopes.actions, m.route.action!)) throw new HubError("scope_denied", 403, `this token does not allow ${m.route.action}`);
    // Before the lookup, so the refusal says nothing about the task.
    if (m.route.path === "/v1/tasks/:id" && url.searchParams.has("repo")) inScope(caller, repoIn({ repo: url.searchParams.get("repo") }));
    const task = m.id === undefined || !m.route.path.startsWith("/v1/tasks/") ? undefined : findTask(db, m.id);
    if (caller.bound && m.id !== undefined && task?.id !== caller.bound.taskId) throw notOwn(m.id);
    if (m.route.path.startsWith("/v1/tasks/") && m.id !== undefined && !task) throw new HubError("not_found", 404, `no task ${m.id}`);
    if (task) taskInScope(caller, task, `task ${m.id}`);
    if (task) ownTask(caller, task.id);
    const b = body();
    const sent = keys ? [...(req.method === "GET" ? [] : Object.keys(b)).filter((k) => !keys.includes(k)), ...[...url.searchParams.keys()].filter((k) => req.method === "POST" || !keys.includes(k))] : [];
    if (sent.length) throw new HubError("scope_denied", 403, `a session token cannot send ${sent.join(", ")} to ${m.route.method} ${m.route.path}`);
    if (req.method === "POST") knownKeys(m.route.path, b);
    const areaRepo = m.route.path === "/v1/tasks/:id/claim" ? task && slug(task.repo_id) : m.route.path === "/v1/tasks/propose" && typeof b.repo === "string" && grants(caller.scopes.repos, b.repo) ? b.repo : undefined;
    const c: Ctx = { caller, bearer, at, body: b, query: url.searchParams, task: task!, id: m.id, signal: req.signal };
    if (req.method === "GET") {
      const out = await m.route.run(c);
      // A feed's wait may have outlived a revocation, so nothing is delivered to a credential refused now.
      authenticate(db, now(), bearer, false);
      return out instanceof Response ? out : Response.json(out);
    }
    // Exempt from replay like join: a stored answer would keep the token in clear.
    if (m.route.secret) {
      limit(bucket(caller), at);
      const out = await m.route.run(c);
      authenticate(db, now(), bearer, false);
      return Response.json(out);
    }
    const key = req.headers.get("idempotency-key");
    if (!key || !KEY.test(key)) throw new HubError("idempotency_key_required", 400, "a write needs an Idempotency-Key header of 1-200 printable characters");
    // A claim's key is bound to its token too: a grant replayed to a replacement would carry on its predecessor's attempt.
    const bound = m.route.path === "/v1/claim-next" || m.route.path === "/v1/tasks/:id/claim" ? caller.tokenId : "";
    const hash = createHash("sha256").update(`${req.method} ${url.pathname} ${bound}\n`).update(bytes).digest("hex");
    // A session token's keys are its own (KEY admits no newline), so it and its runner never replay or refuse each other's.
    const own = caller.bound ? `${caller.tokenId}\n${key}` : key;
    // Counted before its git work; a replay needs neither.
    const looked = !!areaRepo && Array.isArray(b.areas) && b.areas.length > 0 && !db.query("SELECT 1 FROM idempotency WHERE identity_id = ? AND key = ? AND created_at >= ?").get(caller.identityId, own, at - KEEP_KEYS);
    if (looked) {
      limit(bucket(caller), at);
      c.named = (await areasOf(areaRepo).catch((e) => void log(`areas of ${areaRepo} unread: ${(e as Error).message}`))) || undefined;
    }
    // An idle runner's empty renew is only its heartbeat, which wakes no waiter.
    const beat = m.route.path === "/v1/renew" && Array.isArray(b.holds) && !b.holds.length;
    return m.route.path === "/v1/claim-next" ? pull(c, key, hash, () => m.route.run(c)) : write(c, own, hash, () => (caller.bound && holding(db, c.at, caller.identityId, caller.bound), m.route.scope?.(c), m.route.run(c)), looked, beat, (stored) => m.route.scope?.(c, stored), m.route.path === "/v1/ack" ? txUnsynced : tx);
  };

  const fetch = async (req: Request) => {
    try {
      return await handle(req);
    } catch (e) {
      if (e instanceof Limited) return new Response(failure(e), { status: 429, headers: { ...JSON_TYPE, "retry-after": String(e.retryAfter) } });
      if (e instanceof HubError) return new Response(failure(e), { status: e.status, headers: JSON_TYPE });
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) return Response.json({ error: "busy", message: "the store is busy; retry" }, { status: 503, headers: { "retry-after": "1" } });
      crashed(e);
      return Response.json({ error: "internal", message: "internal error" }, { status: 500 });
    }
  };

  // Reads each cached PR a ticket's task now matches, so one seen before that task gets its ref; `hub serve` runs it after each poll round.
  const reconcile = (): Promise<unknown> => {
    const at = now();
    for (const [k, until] of held) if (until <= at) held.delete(k);
    for (const [url, f] of failed) if (f.until <= at - HOUR) failed.delete(url);
    return Promise.all(unlinked(db).map(recheck()));
  };
  return { fetch, notify, reconcile, checkRunners: noRunnerCheck(db, { pace, ticketHold }), writes, close: () => closing.abort(), routes: routes.map(({ method, path, action }) => ({ method, path, action: action! })) };
}
