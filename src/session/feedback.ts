import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkState, PR_FIELDS, type PrView, viewPr } from "../review/merge";
import { agentOf } from "./agents";
import { byOperator, deliveryPane, nudge } from "./question";
import type { State } from "./state";
import type { Io, Repo, Ticket, TicketComment, Tracker } from "../types";
import { put, read, writeRun } from "../util";

const DEBOUNCE_MS = 2 * 60_000;
const MAX_RUNS = 3;
const LOG_LINES = 80;
const MAX_ITEM_CHARS = 8000;
export const FEEDBACK_POINTER = "There is new feedback on your PR: read .tender/run/feedback.md";

export interface FeedbackCursor {
  /** GitHub time of the newest delivered comment. */
  seenAt: number;
  /** Head SHAs already reported, newest last, at most 10 each. */
  ciShas?: string[];
  dirtyShas?: string[];
  rounds: number;
  capped?: boolean;
}

type FeedbackView = Pick<PrView, "state" | "baseRefName" | "headRefOid" | "mergeStateStatus" | "statusCheckRollup" | "reviews" | "comments">;
type Item = TicketComment & { on?: string; cursorAt?: string };

// A line comment's created_at is its draft time; updated_at moves on review submission (and edit), so the cursor keys on it.
export function prItems(pr: Pick<PrView, "reviews" | "comments">, lines: any[]): Item[] {
  return [
    ...(pr.reviews ?? []).filter((r: any) => r.body?.trim() || r.state === "CHANGES_REQUESTED").map((r: any) => ({ id: String(r.id), body: r.body?.trim() || "(changes requested)", createdAt: r.submittedAt ?? "", author: r.author?.login })),
    ...(pr.comments ?? []).map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.author?.login })),
    ...lines.map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.created_at ?? "", cursorAt: c.updated_at, author: c.user?.login, on: `${c.path}:${c.line ?? c.original_line}` })),
  ];
}

/** A PR's line comments; past 10 pages it throws rather than return part of them. */
export async function lineComments(io: Io, repo: string, n: string) {
  const all: any[] = [];
  for (let page = 1; page <= 11; page++) {
    const got: any[] = JSON.parse(await read(io, ["gh", "api", `repos/${repo}/pulls/${n}/comments?per_page=100${page > 1 ? `&page=${page}` : ""}`]));
    if (page > 10 && got.length) break;
    all.push(...got);
    if (got.length < 100) return all;
  }
  throw new Error(`${repo}#${n}: over 1000 line comments`);
}

const attr = (s: string) => s.replace(/[&"<]/g, (m) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;" })[m]!);
const esc = (s: string) => (s.length > MAX_ITEM_CHARS ? `${s.slice(0, MAX_ITEM_CHARS)}\n[truncated]` : s).replace(/<\/(feedback|comment|log)/gi, "&lt;/$1");

async function failedLog(io: Io, repo: string, run: string) {
  try {
    // tail streams, so a huge log is never buffered.
    const out = (await read(io, ["sh", "-c", `gh run view "$1" --repo "$2" --log-failed | tail -n ${LOG_LINES}`, "sh", run, repo])).trimEnd();
    return out || "(log unavailable)";
  } catch (e) {
    return `(log unavailable: ${(e as Error).message})`;
  }
}

/** Fields deliverFeedback reads beyond autoMerge's view. */
export const feedbackFields = (r: Repo) => (r.feedbackAuthors.length ? ",reviews,comments" : "");

// To a live window the cursor is recorded first: a crash or failure after it loses the paste, never repeats it. Text never goes through keys.
// `clear`: true when nothing is left to deliver, false when feedback is pending or was just delivered, undefined when not checked.
// `delivered`: this call recorded a round in the cursor, for a paste or a relaunch; never in a dry run.
export async function deliverFeedback(r: Repo, t: Ticket, tr: Tracker, io: Io, dir: string, win: string | undefined, unit: string, state: () => Promise<State>, warned: Set<string>, share?: { fields: string; pr?: PrView }, relaunch?: (feedback: string) => Promise<void>): Promise<{ clear: boolean | undefined; delivered: boolean }> {
  let delivered = false;
  const out = (clear?: boolean) => ({ clear, delivered });
  const prFile = join(dir, `${t.id}.pr`);
  const url = existsSync(prFile) ? readFileSync(prFile, "utf8") : "";
  const n = /\/pull\/(\d+)$/.exec(url)?.[1];
  const file = join(dir, `${t.id}.feedback`);
  const saved: FeedbackCursor = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { seenAt: 0, rounds: 0 };
  if (!n || (win && !/^@\d+$/.test(win))) return out();
  // A capped cursor on an unparked ticket means a human removed the label; confirm fresh (a failed read throws) before the rounds restart.
  if (saved.capped && (await tr.parked(t))) return out();
  const cur: FeedbackCursor = saved.capped ? { ...saved, rounds: 0, capped: undefined } : saved;
  const talk = r.feedbackAuthors.length > 0;
  // A view taken before the parked read is stale; the fresh one is shared back, so the Ready to merge check judges the same.
  const pr: FeedbackView = !share
    ? await viewPr<FeedbackView>(io, r.key, n, `state,baseRefName,headRefOid,mergeStateStatus,statusCheckRollup${talk ? ",reviews,comments" : ""}`)
    : share.pr?.url === url && !saved.capped ? share.pr : (share.pr = await viewPr(io, r.key, n, PR_FIELDS + share.fields));
  if (pr.state !== "OPEN") return out();
  const lines = talk ? await lineComments(io, r.key, n) : [];
  const ok = byOperator(r.feedbackAuthors);
  const at = (c: Item) => Date.parse(c.cursorAt ?? c.createdAt);
  const items = prItems(pr, lines)
    .filter((c) => at(c) > cur.seenAt && ok(c))
    .sort((a, b) => at(a) - at(b));
  const newest = items.length ? at(items.at(-1)!) : undefined;
  if (newest !== undefined && Date.now() - newest < DEBOUNCE_MS) return out(false);
  const checks: any[] = pr.statusCheckRollup ?? [];
  const failed = !cur.ciShas?.includes(pr.headRefOid) && !checks.some((c) => checkState(c) === "pending") ? checks.filter((c) => checkState(c) === "failed") : [];
  const dirty = pr.mergeStateStatus === "DIRTY" && !cur.dirtyShas?.includes(pr.headRefOid);
  if (!items.length && !failed.length && !dirty) return out(true);
  if (cur.rounds >= r.feedbackRounds) {
    // Label first: if adding it fails, this retries next poll instead of leaving a capped cursor that reads as resumed.
    await tr.park(t);
    io.event?.("park", r.key, t.id, { why: "feedback rounds" });
    put(io, file, JSON.stringify({ ...cur, capped: true } satisfies FeedbackCursor));
    await tr.comment(t, `PR feedback stopped after ${r.feedbackRounds} rounds on ${url}: a human is needed`);
    return out(false);
  }
  if (!win && !relaunch) {
    const seen = `${file}@${newest ?? cur.seenAt}@${pr.headRefOid}`;
    if (!warned.has(seen)) io.log(`${t.id}: PR feedback pending but the session's window is gone and cannot be relaunched now (needs a free session slot, the clone and its prompt, a valid .tender/ and a ticket not ended); act on ${url} by hand or free a slot`);
    warned.add(seen);
    return out(false);
  }
  if (win && (await state()) !== "idle") return out(false);
  const pane = win ? await deliveryPane(io, agentOf(dir, t.id), win, `${join(dir, t.id)}.sh`, unit) : null;
  if (pane === undefined) return out(false);
  const runs = [...new Set(failed.map((c) => /\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? c.targetUrl ?? "")?.[1]).filter((x): x is string => !!x))].slice(0, MAX_RUNS);
  const logs = await Promise.all(runs.map((id) => failedLog(io, r.key, id)));
  const text = [
    `<feedback ticket="${t.id}" pr="${attr(url)}">`,
    ...items.map((c) => `<comment from="${attr(c.author!)}"${c.on ? ` on="${attr(c.on)}"` : ""}>\n${esc(c.body)}\n</comment>`),
    ...failed.map((c) => `<failed-check name="${attr(String(c.name ?? c.context ?? "?"))}" url="${attr(String(c.detailsUrl ?? c.targetUrl ?? ""))}"/>`),
    ...logs.map((l, i) => `<log run="${runs[i]}" lines="last ${LOG_LINES} of gh run view --log-failed">\n${esc(l)}\n</log>`),
    ...(dirty ? [`<conflict>The PR conflicts with origin/${attr(pr.baseRefName)}: rebase on it, resolve the conflicts, run the tests and push with --force-with-lease.</conflict>`] : []),
    "</feedback>\n",
  ].join("\n");
  const record = () => {
    put(io, file, JSON.stringify({ seenAt: newest ?? cur.seenAt, ciShas: failed.length ? [...(cur.ciShas ?? []), pr.headRefOid].slice(-10) : cur.ciShas, dirtyShas: dirty ? [...(cur.dirtyShas ?? []), pr.headRefOid].slice(-10) : cur.dirtyShas, rounds: cur.rounds + 1 } satisfies FeedbackCursor));
    delivered = !io.dry;
    io.event?.("feedback-round", r.key, t.id, { round: cur.rounds + 1, comments: items.length, failedChecks: failed.length, conflict: dirty, relaunch: !win });
  };
  const wt = join(dir, t.id);
  // Launched before the cursor moves: a failed launch keeps the batch for the next poll.
  if (!win) {
    try {
      await relaunch!(text);
    } catch (e) {
      const msg = `relaunch ${r.key}/${t.id} failed: ${(e as Error).message}`;
      if (!warned.has(`${file}@${msg}`)) io.log(msg);
      warned.add(`${file}@${msg}`);
      return out(false);
    }
    record();
    io.log(`${io.dry ? "dry: " : ""}feedback ${t.id} round ${cur.rounds + 1}: relaunched in ${wt} with .tender/run/feedback.md`);
    return out(false);
  }
  record();
  io.log(`${io.dry ? "dry: " : ""}feedback ${t.id} round ${cur.rounds + 1} to ${wt}/.tender/run/feedback.md`);
  // The round is spent either way; false still tells Ready to merge to move it back.
  try {
    if (!io.dry) writeRun(wt, "feedback.md", text);
    await nudge(io, t.id, wt, pane, FEEDBACK_POINTER);
  } catch (e) {
    io.log(`feedback ${t.id} round ${cur.rounds + 1} not delivered: ${(e as Error).message}`);
  }
  return out(false);
}
