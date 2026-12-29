import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { combine, loadSession, parseRepoConfig } from "../config/repo-config";
import { append, tx } from "../db";
import { baseBranch, foreignPr, forgeOf } from "../forges";
import type { Pr, PrFile } from "../forges/forge";
import { type Assessment, mergeDecision, parseAssessment, policyBlocked, policyHoldMayBeOff, prField, prHatch, prMode, prReady, WOULD } from "../review/merge";
import { unmention } from "../review/findings";
import { cloned } from "../session/clone";
import type { Config, Io, NotifyAbout, Repo, Session, Ticket, Tracker } from "../types";
import { agentBranch, clean, defang, hasLabel, NoAnswer, put, remove, within } from "../util";
import { freeAreas, trespass } from "./areas";
import { BLOCKER_READ_MS, printable } from "./intake";
import { human as humanOf } from "./messages";
import { feedbackExtra, gateSaid, humanHeld, prFeedback, ticketFeedback } from "./feedback";
import { droppedReview, enqueue, hubMarker, type Op, parkQueued, readyHead, resumeReview, safeRouted, taskName, ticketRef, type Route, viaPlugin } from "./outbox";
import { rolledUp } from "./planner";
import { alert, endAttempt, GATE_MADE, inSet, paused, pinBlocked, pinned, REVIEWING, sessionAttempt, unmergeable } from "./tasks";
import { CLOSED, PLANNER, type State } from "../protocol";
import { fault } from "../warnings";

type HubGate = { url: string; branch?: string; holder: (author: string) => boolean; mark: string; system?: string; merge?: string; since: number; about: () => NotifyAbout; step: (to: keyof typeof NEXT, reason: string, once?: string) => boolean; refuse: (reason: string, once: string, quiet: boolean) => boolean; scope: (files?: PrFile[]) => string | undefined; wait?: string; held: () => boolean; parked: () => Promise<boolean>; look: <T>(read: Promise<T>) => Promise<T>; unread: () => boolean; merging: { free: () => boolean; set: () => void }; judged: (text: string) => void; clear: (pr: Pr) => Promise<boolean> };

const NEXT = {
  verifying: { from: ["in_review"], to: "verifying" },
  done: { from: ["in_review", "verifying"], to: "done" },
  bounced: { from: ["verifying"], to: "in_review" },
  back: { from: ["verifying"], to: "in_review" },
  canceled: { from: ["in_review", "verifying", "blocked"], to: "canceled" },
} as const;

// A task with no ticket is judged as its own `T-<n>` ticket, on branch `agent/T-<n>`, with nothing to label, park, comment on or close.
const NO_TRACKER = { view: async () => ({ title: "", body: "", labels: [], open: true }), parked: async () => false, comment: async () => {}, done: async () => {} } as Partial<Tracker> as Tracker;
const hubOnly = (id: number, repo: string) => ({ tracker: NO_TRACKER, ticket: { id: `T-${id}`, ref: `T-${id}`, title: "", body: "", url: "", repo } satisfies Ticket });

type Owner = Pick<Pr, "url" | "state" | "fork" | "head">;

// The ref stays: the task is judged again once its ticket routes.
const unrouted = (io: Io, id: number, r: { ref: { system: string; external_id: string }; error?: unknown }) => io.log(`gate T-${id}: skipped, its ticket ${r.ref.system}:${r.ref.external_id} failed to route: ${printable(r.error)}`);

// Pinned to the viewed base and head, like prHatch; a rebase that changes no line of the PR keeps it.
const prPatchId = (io: Io, repo: string, pr: Pr) => forgeOf(repo).patchId(io, repo, pr.baseSha, pr.headSha);

async function baseNoise(io: Io, repo: string, pr: Pr): Promise<string[]> {
  const failed: string[] = [...new Set((pr.checks ?? []).filter((c) => c.state === "failed").map((c) => c.name).filter(Boolean))];
  if (!failed.length) return [];
  const red = await forgeOf(repo).baseFailures(io, repo, pr.base);
  return failed.filter((n) => red.has(n));
}

async function close(tr: Tracker, t: Ticket, step: HubGate["step"]) {
  if (!step("verifying", "merged")) return false;
  await tr.done(t);
  step("done", "merged");
  return true;
}

// Merges are pinned to the head it judged, as the agent's git credential can still push to the base; see docs/auto-merge.md.
async function autoMerge(cfg: Config, r: Session, t: Ticket, tr: Tracker, io: Io, parked: boolean, extra: "talk"[], hub: HubGate): Promise<Pr | undefined> {
  const dir = repoDir(cfg, r.key);
  const forge = forgeOf(r.key);
  const n = forge.numberOf(hub.url);
  if (!n) return;
  // The reason may quote the agent.
  const safe = (reason: string) => defang(unmention(clean(reason, 600), hub.system));
  const signed = (text: string, reason: string) => `${text}: ${safe(reason)}\n\n${hub.mark}`;
  const ours = async () => {
    const name = await forge.canonical(io, r.key, true);
    return !!name && forge.sameRepo(name, r.key);
  };
  const pr = await forge.viewPr(io, r.key, n, ["branch", ...extra]);
  // Merged only after the attempt started.
  if (foreignPr(pr, hub.url, t.id, hub.branch) || (pr.state === "merged" && !(Date.parse(pr.mergedAt ?? "") >= hub.since))) return hub.judged("not judged: the PR is not this attempt's own"), void io.log(`merge ${t.id}: ${hub.url} is not this attempt's PR`);
  prField(pr.base || undefined, "base");
  const f = join(dir, `${t.id}.merge`);
  // Head SHA, then its patch-id, then one JSON line per reason already judged on that head, `would `-prefixed for a shadow "would auto-merge", latest last.
  const marker = existsSync(f) ? readFileSync(f, "utf8").split("\n") : [];
  const [head, pid] = (marker[0] ?? "").split(" ");
  const id = pid && head !== pr.headSha ? await prPatchId(io, r.key, pr) : undefined;
  const held = head === pr.headSha || (!!id && id === pid);
  if (!held) remove(io, f);
  else if (id) put(io, f, [(marker[0] = `${pr.headSha} ${id}`), ...marker.slice(1)].join("\n"));
  if (pr.state === "merged" && !pr.fork && pr.base === r.baseBranch && (await ours())) {
    if (!(await close(tr, t, hub.step))) return;
    // Keyed by PR: a retry after tender's own merge keeps the first, auto: true, event.
    io.event?.("merged", r.key, t.id, { pr: pr.url, auto: false }, pr.url, hub.about());
    return void io.event?.("done", r.key, t.id, { pr: pr.url }, pr.url);
  }
  if (parked) return hub.step("back", "held for a human"), pr;
  // The gate blocks the task of a PR closed, or merged into another base, itself, with one comment.
  if (pr.state === "closed") return hub.step("back", "PR is CLOSED"), pr;
  if (pr.state === "merged" && pr.base !== r.baseBranch) return hub.step("back", astray(pr, r.baseBranch)), pr;
  let a: Assessment | undefined;
  try {
    const raw = hub.merge;
    a = raw === undefined ? undefined : parseAssessment(raw);
  } catch (e) {
    io.log(`merge ${t.id}: .tender/run/merge.json ignored: ${(e as Error).message}`);
  }
  // Undefined skips the file gates and judges by the highest mode trust allows; only this pre-check may leave it unset.
  pr.files = undefined;
  const noise: string[] = await baseNoise(io, r.key, pr).catch((e) => (io.log(`merge ${t.id}: base checks unread, so every failed check counts: ${e.message}`), (pr.noiseUnread = true), []));
  // Judged as if green, so a medium change or a required check counts it; `noisy` below still holds the merge.
  if (noise.length) {
    pr.noise = noise;
    for (const c of pr.checks ?? []) if (noise.includes(c.name) && c.state === "failed") c.state = "success";
    if (pr.mergeState === "blocked") pr.mergeState = undefined;
  }
  let d = mergeDecision(pr, a, r, t.labels);
  // File gates only refuse, so the files are fetched only when everything else would merge.
  const fetch = d.merge === true || policyHoldMayBeOff(pr, r);
  if (fetch) {
    pr.files = await forge.compareFiles(io, r.key, pr.baseSha, pr.headSha);
    d = mergeDecision(pr, a, r, t.labels);
    if (d.merge === true) {
      pr.hatch = await prHatch(io, r.key, pr, r.escapeHatches);
      d = mergeDecision(pr, a, r, t.labels);
    }
  }
  // Fresh files when a merge is near, so a push since the round's first read is judged too.
  const off = hub.scope(pr.files);
  if (off) d = { merge: false, reason: off };
  else if (d.merge === true && hub.wait) d = { merge: "wait", reason: hub.wait };
  // Any holder can report any branch, so a PR linked by one must be the holder's own.
  else if (d.merge === true && pr.head !== agentBranch(t.id) && !hub.holder(await forge.prAuthor(io, r.key, n))) d = { merge: false, reason: "the PR's author is not linked to the claim's owner (`tender hub link`)" };
  // Held, never bounced: the session cannot fix a check its base fails too.
  const noisy = !!noise.length && d.merge === true;
  if (noisy) d = { merge: false, reason: `base noise: ${noise.join(", ")} also failed on ${pr.base}` };
  const mode = prMode(r, pr.files);
  hub.judged(mode === "shadow" ? `shadow mode never merges, so a person must (${d.merge === true ? "it would auto-merge" : "it would not auto-merge"}: ${d.reason})` : d.merge === true ? `it may merge: ${d.reason}` : d.merge ? `not merged yet: ${d.reason}` : `not auto-merged: ${d.reason}`);
  // The Ready to merge note says it, so a hold a person set gets no comment of its own.
  const noted = !!d.chosen && (mode === "off" ? prMode({ ...r, trust: [] }) : mode) !== "shadow" && !!tr.toReadyToMerge;
  if (noted) pr.held = `not auto-merged: ${safe(d.reason)}`;
  else if (d.reason === hub.wait && mode !== "shadow") pr.held = `auto-merge ${safe(d.reason)}`;
  const line = `${d.merge === true && mode === "shadow" ? WOULD : ""}${JSON.stringify(d.reason)}`;
  const other = (l: string, i: number) => !i || (l.startsWith(WOULD) ? l.slice(WOULD.length) : l) !== JSON.stringify(d.reason);
  const seen = held && !marker.every(other);
  const gate = () => io.event?.("gate", r.key, t.id, { pr: pr.url, head: pr.headSha, mode, merge: d.merge, reason: d.reason });
  if (d.merge === "wait" || (held && (mode === "shadow" ? seen : !d.merge && (pr.state !== "open" || seen)))) {
    // A verdict already commented on that comes back is not commented again, but status and stats follow it.
    if (seen && marker.at(-1) !== line) put(io, f, [...marker.filter(other), line].join("\n")), gate();
    // Pending checks (a merge queue, a re-run) are no refusal, so a verifying task waits there.
    if (d.merge !== "wait" && !noisy) hub.step("back", d.reason);
    return pr;
  }
  if (d.merge && mode !== "shadow") {
    // Feedback that came with green checks is the agent's to address before any merge.
    if (!(await hub.clear(pr))) return pr;
    if (!(await ours())) return;
    // The merge can pin the head but not the base, so a retarget after this fresh view still races.
    const now = await forge.viewPr(io, r.key, n);
    // Files and diff are a function of the head and base, which are checked next.
    now.files = pr.files;
    now.hatch = pr.hatch;
    // A marker kept as `held` names the old head.
    if (now.headSha !== pr.headSha) return void remove(io, f);
    if (now.baseSha !== pr.baseSha) return;
    // The listing may predate a human parking, relabelling or closing it; a failed read throws, so no merge. The hub's checks then run with no await before the merge starts.
    const merge = async (del: boolean) => {
      const { open, labels } = await hub.look(tr.view(t));
      if (!open || mergeDecision(now, a, r, labels).merge !== true || (await hub.parked()) || hub.held() || hub.unread() || !hub.merging.free() || !hub.step("verifying", d.reason)) return false;
      hub.merging.set();
      await forge.merge(io, r.key, n, pr.headSha, del);
      return true;
    };
    if (!(await merge(true).catch(async (e) => {
      // Without -d the PR is enqueued, so it is held again first.
      if (!forge.queueNoDelete?.test(e.message)) throw e;
      return (await merge(false)) || void io.log(`merge ${t.id}: held, parked or closed during ${forge.mergeCmd}, so not enqueued`);
    }))) return;
    const state = io.dry ? "merged" : (await forge.prState(io, r.key, n)).state;
    if (state !== "merged") return void io.log(`merge ${t.id}: ${pr.url} is ${state.toUpperCase()} after ${forge.mergeCmd}, rechecking next poll`);
    io.event?.("merged", r.key, t.id, { pr: pr.url, auto: true, mode, reason: d.reason }, pr.url, hub.about());
    await tr.comment(t, signed(`auto-merged ${pr.url}`, d.reason));
    if (!(await close(tr, t, hub.step))) return;
    return void io.event?.("done", r.key, t.id, { pr: pr.url }, pr.url);
  }
  const before = held ? marker : [`${pr.headSha} ${id ?? (await prPatchId(io, r.key, pr)) ?? ""}`.trimEnd()];
  // The caller read the labels before this round's awaits, so a hand-off since then would get a stale verdict.
  if ((await hub.parked()) || hub.held()) return hub.step("back", "held for a human"), pr;
  // The last verdict commented on the PR, kept across heads and attempts, so a push or a feedback round alone does not repeat it.
  const said = join(dir, `${t.id}.said`);
  const verdict = `${pr.url} ${line}`;
  const quiet = noted || (existsSync(said) && readFileSync(said, "utf8") === verdict);
  // Before the comment, so a crash after it cannot lose the bounce; `once` keeps a retried comment from bouncing again.
  const alerted = !d.merge && !noisy && hub.refuse(d.reason, `${pr.headSha}:${line}`, quiet);
  put(io, f, [...before, line].join("\n"));
  if (noted) put(io, said, verdict);
  if (quiet) return gate(), pr;
  try {
    // The owner's alert says the same on the ticket.
    if (!alerted) await tr.comment(t, signed(d.merge ? "would auto-merge" : "not auto-merged", d.reason));
  } catch (e) {
    if (held) put(io, f, before.join("\n"));
    else remove(io, f);
    throw e;
  }
  put(io, said, verdict);
  gate();
  return pr;
}

// A bounce is an event every time autoMerge reports one (once per head and reason) on a task still in the gate; the other steps only when the state moves.
// Only while the attempt judged is still the task's, so a re-claim mid-round is never moved on the old PR's verdict.
function move(db: Database, at: number, taskId: number, attemptId: number, step: keyof typeof NEXT, payload: { pr?: string; reason: string; by?: "tracker" }, once?: string, quiet = false) {
  return tx(db, () => {
    const { from, to } = NEXT[step];
    const t = db.query<{ state: string; attempt_id: number | null; claimed_by: number | null }, [number]>("SELECT state, attempt_id, claimed_by FROM tasks WHERE id = ?").get(taskId);
    const state = t?.attempt_id === attemptId ? t.state : "";
    const kind = step === "back" ? "task.bounced" : `task.${step}`;
    const moves = (from as readonly string[]).includes(state);
    if (moves) db.run("UPDATE tasks SET state = ?1, block_cause = NULL, updated_at = ?2, merging = iif(?1 IN ('done', 'canceled'), NULL, merging) WHERE id = ?3", [to, at, taskId]);
    const dup = once !== undefined && !!db.query("SELECT 1 FROM events WHERE kind = ? AND repo = '' AND ticket = '' AND once = ?").get(kind, once);
    const told = !dup && (moves || (step === "bounced" && state === to));
    if (told) append(db, { at, actorId: null, kind, subjectType: "task", subjectId: taskId, payload, once });
    const alerted = told && !quiet && kind === "task.bounced" && alert(db, at, t!.claimed_by, taskId, "gate_failed", { attempt_id: attemptId, pr: payload.pr, reason: payload.reason }, `T-${taskId}@${attemptId}`);
    if (moves && (to === "done" || to === "canceled")) freeAreas(db, at, taskId);
    return { ok: moves || state === to, told, alerted };
  });
}

const whyBack = (pr: Pr, at: string) =>
  pr.state !== "open" ? `PR is ${pr.state.toUpperCase()}`
  : pr.draft ? "PR is a draft"
  : at !== pr.headSha ? "new commits"
  : pr.mergeable === "no" ? "merge conflicts"
  : pr.checks?.some((c) => c.state === "failed") ? "a check failed"
  : pr.review === "changes" ? "changes requested"
  : undefined;

// The task's last ticket move stands for its status: Ready to merge once its PR could merge with no feedback pending, back to In Review once it no longer could.
// Queued only while the judged attempt still holds the review and no human holds the task, so a move never lands after a park, a cancel or a new claim.
function ready(db: Database, at: number, t: { id: number; attempt: number; held: () => boolean }, pr: Pr, fb: string, promote: boolean) {
  const head = readyHead(db, t.id);
  const red = !!pr.noise?.length;
  const queue = (op: Op) =>
    tx(db, () => {
      const hold = db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review'").get(t.id, t.attempt);
      if (!hold || t.held()) return false;
      enqueue(db, at, null, t.id, op, crypto.randomUUID(), { taskId: t.id, attemptId: t.attempt, fence: hold.fence });
      return true;
    });
  if (head) {
    const why = whyBack(pr, head) ?? (red ? "a check failed" : !promote ? (pr.review === "required" ? "needs review" : "blocked by branch protection") : fb !== "clear" ? "new feedback" : undefined);
    return why && queue({ op: "to_review", note: `back in review, ${why}: ${pr.url}`, ready: true, ...(pr.state === "closed" && { closed: true as const }) }) ? (["review", { pr: pr.url, why }] as const) : undefined;
  }
  if (promote && !red && fb === "clear" && prReady(pr) && queue({ op: "to_ready", note: `ready to merge: ${pr.url}${pr.held ? `; ${pr.held}` : ""}`, head: pr.headSha })) return ["ready-to-merge", { pr: pr.url, head: pr.headSha }] as const;
}

const changed = (files: PrFile[]) => [...new Set(files.flatMap((f) => [f.filename, ...(f.previous ? [f.previous] : [])]))];

// Of two PRs in one repo that change a path in common, the newer (higher number) needs the older, unless a link already orders them.
function overlap(db: Database, at: number, open: { id: number; slug: string; n: number; round: boolean; unread: boolean; files?: PrFile[] }[]) {
  let links = 0;
  const holds: [number, number][] = [];
  const linked = db.prepare<{ x: number }, [number, number]>("SELECT 1 AS x FROM task_needs WHERE (task_id = ?1 AND needs_task_id = ?2) OR (task_id = ?2 AND needs_task_id = ?1)");
  for (const a of open)
    for (const b of open) {
      // With either file list unread the two may overlap, so the newer waits this round without a link.
      const unread = a.unread || (b.unread && !!a.files);
      if (a.slug !== b.slug || !(a.n < b.n) || !(unread || (a.files && b.files && !b.round)) || linked.get(a.id, b.id)) continue;
      if (unread) {
        holds.push([b.id, a.id]);
        continue;
      }
      const mine = new Set(changed(b.files!));
      const shared = changed(a.files!).filter((p) => mine.has(p));
      if (!shared.length) continue;
      tx(db, () => {
        db.run("INSERT INTO task_needs VALUES (?, ?)", [b.id, a.id]);
        append(db, { at, actorId: null, kind: "task.needs", subjectType: "task", subjectId: b.id, payload: { by: "gate", needs: `T-${a.id}`, paths: shared.slice(0, 100) } });
      });
      links++;
    }
  return { links, holds };
}

const release = (db: Database, older: number) => db.run(`DELETE FROM task_needs AS l WHERE l.needs_task_id = ? AND ${GATE_MADE}`, [older]).changes;

const DAY = 86_400_000;

// A merge cannot be called back (and a merge queue merges later), so whoever canceled a verifying task is told once its PR merged anyway.
async function mergedAfterCancel(db: Database, at: number, io: Io) {
  const rows = db
    .query<{ id: number; slug: string; attempt: number; pr: string; who: number | null }, [number]>(
      `SELECT t.id, r.slug, t.attempt_id AS attempt, json_extract(v.data, '$.pr') AS pr, ifnull((SELECT actor_id FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind = 'task.canceled' ORDER BY id DESC LIMIT 1), a.agent_id) AS who
       FROM tasks t JOIN repos r ON r.id = t.repo_id JOIN attempts a ON a.id = t.attempt_id
       JOIN events v ON v.id = (SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind IN ('task.in_review', 'task.verifying', 'task.bounced'))
       WHERE t.state = 'canceled' AND v.kind = 'task.verifying' AND t.updated_at > ?
         AND NOT EXISTS (SELECT 1 FROM events WHERE kind = 'alert.merged_after_cancel' AND repo = '' AND ticket = '' AND once = 'T-' || t.id || '@' || t.attempt_id)`,
    )
    .all(at - DAY);
  for (const c of rows) {
    const forge = forgeOf(c.slug);
    const n = forge.numberOf(c.pr ?? "");
    const pr = n ? await forge.prState(io, c.slug, n).catch((e) => void io.log(`gate T-${c.id}: ${c.pr} unread: ${e.message}`)) : undefined;
    if (pr?.state === "merged") tx(db, () => alert(db, at, c.who, c.id, "merged_after_cancel", { pr: c.pr }, `T-${c.id}@${c.attempt}`));
  }
}

// Only the gate retires a merge marker, from a fresh read of the marked PR before any merge this round: closed, or merged once no longer the task's current review (that one goes done).
async function reconcile(db: Database, io: Io) {
  const rows = db
    .query<{ id: number; merging: string; state: State; current: string | null }, []>(
      "SELECT t.id, t.merging, t.state, (SELECT json_extract(e.data, '$.pr') FROM events e WHERE e.subject_type = 'task' AND e.subject_id = t.id AND e.kind = 'task.in_review' AND json_extract(e.data, '$.attempt_id') = t.attempt_id ORDER BY e.id DESC LIMIT 1) AS current FROM tasks t WHERE t.merging IS NOT NULL",
    )
    .all();
  for (const t of rows) {
    const forge = forgeOf();
    const at = forge.parsePr(t.merging);
    const pr = at ? await forge.prState(io, at.repo, at.n).catch((e) => void io.log(`gate T-${t.id}: ${t.merging} unread, so parks stay refused: ${e.message}`)) : undefined;
    const reviewing = REVIEWING.includes(t.state) && t.current !== null && forge.prKey(t.current) === t.merging;
    if (pr?.state === "closed" || (pr?.state === "merged" && !reviewing)) tx(db, () => db.run("UPDATE tasks SET merging = NULL WHERE id = ? AND merging = ?", [t.id, t.merging]));
  }
}

// A round, waiting or running, whose PR a human merged or closed, or whose ticket closed, goes back to review on its reporting attempt, for the gate to close it as any reviewed PR.
// The fence moves on past a claimed round, so its session can neither renew, report nor mint a token, and is stopped.
async function dropRound(db: Database, now: () => number, io: Io, id: number, slug: string, attempt: number, url: string, ticketOpen: () => Promise<boolean>) {
  const forge = forgeOf(slug);
  const n = forge.numberOf(url);
  const pr = n ? await forge.prState(io, slug, n).catch((e) => void io.log(`gate T-${id}: ${url} unread: ${e.message}`)) : undefined;
  if (!pr || (pr.state === "open" && (await ticketOpen().catch((e) => (io.log(`gate T-${id}: ticket unread: ${e.message}`), true))))) return false;
  return tx(db, () => {
    const at = now();
    const t = db.query<{ attempt_id: number | null }, [number]>(`SELECT attempt_id FROM tasks WHERE id = ? AND feedback IS NOT NULL AND state NOT IN ${inSet(CLOSED)}`).get(id);
    if (!t) return false;
    if (t.attempt_id !== attempt) endAttempt(db, at, t.attempt_id, "canceled"), freeAreas(db, at, id);
    db.run("UPDATE tasks SET state = 'in_review', attempt_id = ?2, claimed_by = (SELECT agent_id FROM attempts WHERE id = ?2), fence = iif(attempt_id = ?2, fence, fence + 1), feedback = NULL, block_cause = NULL, lease_expires_at = NULL, updated_at = ?1 WHERE id = ?3", [at, attempt, id]);
    append(db, { at, actorId: null, kind: "task.round_dropped", subjectType: "task", subjectId: id, payload: { attempt_id: attempt, pr: url, pr_state: pr.state } });
    return true;
  });
}

const astray = (pr: Pick<Pr, "base">, base: string) => `merged into ${pr.base}, not ${base}`;

// A worker's review blocked on its PR goes back to review once that PR is open again or merged into the base branch, and is canceled once its ticket closes.
async function unpin(db: Database, now: () => number, io: Io, id: number, r: Repo, attempt: number, url: string, ticketOpen: () => Promise<boolean>) {
  const forge = forgeOf(r.key);
  const n = forge.numberOf(url);
  // Ticket first, so a merge that closes it between the reads is seen as merged.
  const open = await ticketOpen().catch((e) => (io.log(`gate T-${id}: ticket unread: ${e.message}`), true));
  const unread = (e: Error) => void io.log(`gate T-${id}: ${url} unread: ${e.message}`);
  const pr = n ? await forge.prOwner(io, r.key, n).catch(unread) : undefined;
  const base = pr?.state === "merged" ? await baseBranch(io, r).then((b) => prField(pr.base || undefined, "base") && b).catch(unread) : undefined;
  if (pr?.state === "open" || (base && pr?.base === base)) return pinned(db, now(), id, url, undefined, attempt);
  if ((pr?.state === "closed" || base) && !open && move(db, now(), id, attempt, "canceled", { pr: url, reason: "ticket closed", by: "tracker" }).told) return "canceled";
  return false;
}

/** Only this moves a task to `verifying` and `done`. */
export async function gate(db: Database, now: () => number, cfg: Config, io: Io, route: Route, stopped = () => false) {
  await reconcile(db, io);
  const sessions = new Map<string, Promise<Session | undefined>>();
  const load = (r: Repo) => sessions.get(r.key) ?? sessions.set(r.key, cloned(cfg, io, r).then((ok) => (ok ? loadSession(io, r) : undefined))).get(r.key)!;
  // A feedback round's PR is still the task's: a human may merge or close it, or close its ticket, in any state of the round.
  // `ahead`: an unfinished task waits for this one by a link the gate made, so even unjudged its PR is read, only to drop that link once closed.
  const tasks = db
    .query<{ id: number; slug: string; repo_id: number; state: State; attempt_id: number | null; feedback: string | null; ahead: number }, [string]>(`SELECT t.id, r.slug, t.repo_id, t.state, t.attempt_id, t.feedback, t.state NOT IN ${inSet(CLOSED)} AND EXISTS (SELECT 1 FROM task_needs l JOIN tasks n ON n.id = l.task_id WHERE l.needs_task_id = t.id AND n.state NOT IN ${inSet(CLOSED)} AND ${GATE_MADE}) AS ahead FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE (t.state IN ${inSet(REVIEWING)} OR t.state = 'blocked' OR (t.feedback IS NOT NULL AND t.state NOT IN ${inSet(CLOSED)}) OR ahead) AND t.kind <> ? ORDER BY t.id`)
    .all(PLANNER)
    .map((t) => ({ ...t, pin: t.state === "blocked" && t.feedback === null && t.attempt_id !== null && pinBlocked(db, t.id, t.attempt_id) && !sessionAttempt(db, t.attempt_id) }))
    .map((t) => ({ ...t, judged: REVIEWING.includes(t.state) || t.feedback !== null || t.pin }))
    .filter((t) => t.judged || t.ahead);
  // The fence-checked report, not external_refs, which any token may add to.
  const reported = (id: number) =>
    db
      .query<{ pr: string | null; branch: string | null; merge: string | null; attempt: number; agent: number; since: number; session: number }, [number]>(
        // `since` is the start of the first attempt that reported this PR, so a merge during a feedback round is still this PR's.
        "SELECT json_extract(e.data, '$.pr') AS pr, json_extract(e.data, '$.branch') AS branch, json_extract(e.data, '$.merge') AS merge, a.id AS attempt, a.agent_id AS agent, a.session, (SELECT min(f.started_at) FROM events p JOIN attempts f ON f.id = json_extract(p.data, '$.attempt_id') WHERE p.subject_type = 'task' AND p.subject_id = e.subject_id AND p.kind = 'task.in_review' AND json_extract(p.data, '$.pr') = json_extract(e.data, '$.pr')) AS since FROM events e JOIN attempts a ON a.id = json_extract(e.data, '$.attempt_id') WHERE e.subject_type = 'task' AND e.subject_id = ? AND e.kind = 'task.in_review' ORDER BY e.id DESC LIMIT 1",
      )
      .get(id);
  const read = tasks.flatMap((t) => {
    const r = safeRouted(db, route, t.id);
    if (r && "error" in r) return unrouted(io, t.id, r), [];
    // A round may still change the PR's files, so it is linked as the newer one only once back in review.
    const round = !REVIEWING.includes(t.state) && !t.pin;
    return [{ ...t, round, rep: reported(t.id), hit: r ? r.hit : hubOnly(t.id, t.slug), system: r?.ref.system, n: 0, files: undefined as PrFile[] | undefined, unread: false, shut: false }];
  });
  let steps = 0;
  for (const t of read) {
    if (stopped()) return steps;
    const forge = forgeOf(t.slug);
    const n = forge.prNumber(t.slug, t.rep?.pr ?? "");
    const r = cfg.repos[t.slug];
    if (!n || !t.hit || !r || r.autoMerge === "off") continue;
    t.n = Number(n);
    // Only the attempt's own open PR can order another, as autoMerge would judge it.
    const own = async (pr: Owner) => {
      if (foreignPr(pr, t.rep!.pr!, t.hit!.ticket.id, t.rep!.branch)) return undefined;
      if (pr.state === "closed") {
        t.shut = true;
        steps += release(db, t.id);
      }
      return pr.state === "open" && t.judged ? forge.prFiles(io, t.slug, n) : undefined;
    };
    t.files = await forge.prOwner(io, t.slug, n).then(own).catch((e) => {
      // A number that names no PR would hold every newer one for good.
      t.unread = !forge.noSuchPr.test(e.message);
      io.log(`gate T-${t.id}: files of ${t.rep!.pr} unread: ${e.message}`);
      return undefined;
    });
  }
  const open = read.filter((t) => t.judged);
  const { links, holds } = overlap(db, now(), open);
  steps += links;
  // Read before any merge this round, so a task waits at least one round after what it needs is done.
  const waits = new Map(open.map((t) => [t.id, db.query<{ id: number }, [number]>(`SELECT d.id FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = ? AND d.state NOT IN ${inSet(CLOSED)} ORDER BY d.id`).all(t.id).map((d) => taskName(db, d.id, t.id))]));
  for (const [newer, older] of holds) waits.get(newer)!.push(taskName(db, older, newer));
  // A silent tracker costs the other tickets of the round one wait, not one for each of its own.
  const silent = new Set<string | undefined>();
  for (const { id, slug, repo_id, rep, hit, system, files, state, pin, shut } of open) {
    if (stopped()) return steps;
    if (silent.has(system)) {
      io.log(`gate T-${id}: skipped, ${system} did not answer earlier in this round`);
      continue;
    }
    const look = <T>(read: Promise<T>) => within(BLOCKER_READ_MS, read).catch((e) => (e instanceof NoAnswer && silent.add(system), Promise.reject(e)));
    const url = rep?.pr;
    const r = cfg.repos[slug];
    if (!rep || !url || !hit || !r || (hit.ticket.repo ?? slug) !== slug) {
      io.log(`gate T-${id}: skipped, ${!url ? "no PR reported" : !r ? `repo ${slug} is not configured` : !hit ? "no configured tracker for its ticket" : `its ticket is in ${hit.ticket.repo}`}`);
      continue;
    }
    if (pin) {
      const u = await unpin(db, now, io, id, r, rep.attempt, url, () => look(hit.tracker.view(hit.ticket)).then((v) => v.open));
      if (u) steps++;
      if (u !== true || silent.has(system)) continue;
    } else if (!REVIEWING.includes(state)) {
      if (!(await dropRound(db, now, io, id, slug, rep.attempt, url, () => look(hit.tracker.view(hit.ticket)).then((v) => v.open)))) continue;
      steps++;
    }
    const moved = (to: keyof typeof NEXT, reason: string, once?: string, quiet?: boolean) => {
      const m = move(db, now(), id, rep.attempt, to, { pr: url, reason, ...(to === "canceled" && { by: "tracker" as const }) }, once && `T-${id}@${rep.attempt}:${once}`, quiet);
      if (m.told) steps++;
      return m;
    };
    const step = (to: keyof typeof NEXT, reason: string, once?: string) => moved(to, reason, once).ok;
    const read = now();
    const said = (text: string, more: { head?: string; held?: "pause" | "label" } = {}) => gateSaid(db, id, { attempt: rep.attempt, at: read, text: clean(text, 600), ...more });
    try {
      const v = await look(hit.tracker.view(hit.ticket));
      const t = { ...hit.ticket, repo: slug, labels: v.labels };
      const stateNow = () => db.query<{ state: State }, [number, number]>("SELECT state FROM tasks WHERE id = ? AND attempt_id = ?").get(id, rep.attempt)?.state;
      // Only a park a human can lift counts as theirs; a queued one may still be superseded.
      let parked = !v.open || parkQueued(db, id);
      // Every park or pause this pass reads is recorded here, as it may be lifted before the next pass.
      const seen = (found: boolean) => {
        if (found) parked = true;
        if (found && v.open && !parkQueued(db, id) && REVIEWING.includes(stateNow()!)) humanHeld(db, id, rep.attempt);
        return found;
      };
      const held = () => seen(paused(db, id)) || parkQueued(db, id);
      let labelParked = false;
      const labelled = async () => {
        const found = await look(hit.tracker.parked(t));
        labelParked ||= found;
        return seen(found);
      };
      // One marker a task: a merge already sent for another PR still open blocks this one until the reconcile retires it.
      const merging = {
        free: () => db.query("SELECT 1 FROM tasks WHERE id = ? AND merging IS NOT NULL AND merging <> ?").get(id, forgeOf(slug).prKey(url)) === null || (io.log(`merge T-${id}: a merge sent for another PR of it is unresolved, so ${url} waits`), false),
        set: () => void db.run("UPDATE tasks SET merging = ? WHERE id = ? AND attempt_id = ?", [forgeOf(slug).prKey(url), id, rep.attempt]),
      };
      if (!parked) held() || (await labelled());
      let unread = false;
      const ses = r.autoMerge === "off" ? undefined : await load(r).catch((e) => ((unread = true), void io.log(`gate T-${id}: .tender/ unavailable, so only a merged PR closes it: ${e.message}`)));
      // A parked ticket, a closed one or one without a valid merge mode is only closed once a human merges its PR; a closed one is canceled otherwise.
      const judged = !!ses && prMode(ses) !== "off";
      // A .tender/ that failed to load holds nobody back, so a verifying task stays until it loads.
      const unloaded = !parked && r.autoMerge !== "off" && !ses;
      const wait = waits.get(id)!;
      const scope = (f = files) => f && trespass(db, now(), repo_id, id, rep.attempt, changed(f));
      const rs = ses ?? combine(r, await baseBranch(io, r), parseRepoConfig([]));
      const reviewing = () => stateNow() === "in_review";
      // A developer's session PR is theirs to fix: no runner gets a round for it.
      const rounds = !rep.session && !rep.branch;
      const holder = (author: string) => db.query("SELECT 1 FROM external_identities WHERE identity_id = ? AND tracker = ? AND external_user_id = ? AND trust IN ('owner', 'allowlisted')").get(humanOf(db, rep.agent), forgeOf(slug).name, author) !== null;
      let fb: Awaited<ReturnType<typeof prFeedback>> | undefined;
      let delivered: string[] = [];
      const feedback = async (pr: Pr) =>
        (fb ??= !rounds || pr.state !== "open" ? "clear" : await prFeedback(db, now, io, { id, slug, attempt: rep.attempt }, r, unread ? { ...pr, noiseUnread: true } : pr, { rounds: async () => (ses ?? (await load(r).catch(() => undefined)) ?? r).feedbackRounds, held, parked: labelled, delivered: (ids) => (delivered = ids) }));
      // A verifying task whose merge failed is merged again only without feedback, which sends it back to review for a round.
      const clear = async (pr: Pr) => {
        const was = stateNow();
        if (was !== "in_review" && was !== "verifying") return true;
        const ok = (await feedback(pr)) === "clear";
        if (!ok && was === "verifying") step("back", "new feedback");
        return ok;
      };
      const about = () => ({
        title: v.title || (db.query<{ title: string }, [number]>("SELECT title FROM tasks WHERE id = ?").get(id)?.title ?? ""),
        url: ticketRef(db, id)?.url || hit.ticket.url,
        pr: url,
      });
      let verdict = judged ? undefined : unloaded ? "nothing is merged while its repo's .tender/ cannot be read" : "autoMerge is off, so a person must merge it";
      const pr = await autoMerge(cfg, rs, t, hit.tracker, io, parked || !judged, feedbackExtra(r), { judged: (text) => (verdict = text), url, branch: rep.branch ?? undefined, holder, mark: hubMarker(id, `gate:${rep.attempt}`), system: ticketRef(db, id)?.system, merge: rep.merge ?? undefined, since: rep.since, about, step: (to, reason, once) => (unloaded && to === "back") || step(to, reason, once), refuse: (reason, once, quiet) => moved("bounced", reason, once, quiet).alerted, scope, wait: shut ? "waits for the next round, as its PR was closed when this one began" : wait.length ? `waits for ${wait.join(", ")} to merge first` : undefined, held, parked: labelled, look, unread: () => rounds && ticketFeedback(db, id, rep.attempt).items.length > 0, merging, clear });
      const asks = !!pr && pr.state !== "merged" && v.open && !parked && reviewing();
      // `clear` may have opened the round or parked already.
      const got = asks ? await feedback(pr) : fb;
      const label = "label" in hit ? (hit.label as string) : undefined;
      const pausedHere = paused(db, id);
      const byLabel = labelParked || (label !== undefined && hasLabel(v.labels, label)) || (!pausedHere && parkQueued(db, id));
      if (parked) verdict = `held for a human: no merge and no feedback round until ${[pausedHere && `it is unparked (\`tender task unpark T-${id}\`)`, byLabel && label && `the ${label} label is removed`].filter(Boolean).join(" and ") || "it is unparked"}`;
      else if (got === "pending") verdict = `${verdict ?? "not judged"}; it waits about 2 minutes for new comments or commits on its PR to settle`;
      if (verdict && v.open && REVIEWING.includes(stateNow()!)) said(verdict, { head: pr?.headSha, ...(parked && { held: byLabel ? "label" : "pause" }) });
      // A round dropped by a PR closed and then reopened never reports, so the move to review it cut off is sent from here.
      // A session's PR has no rounds, so only its own attempt's dropped move comes back; one on the session's own branch may not have been read above.
      const n = !rounds && droppedReview(db, id, rep.attempt) && forgeOf(slug).prNumber(slug, url);
      const its = pr ?? (n ? await forgeOf(slug).prState(io, slug, n).catch((e) => void io.log(`gate T-${id}: ${url} unread: ${e.message}`)) : undefined);
      if (its?.state === "open" && v.open && (rounds || n))
        tx(db, () => {
          const t = db.query<{ fence: number }, [number, number]>("SELECT fence FROM tasks WHERE id = ? AND attempt_id = ? AND state = 'in_review'").get(id, rep.attempt);
          if (t && readyHead(db, id) === null) resumeReview(db, now(), { taskId: id, attemptId: rep.attempt, fence: t.fence });
        });
      if (got === "round") steps++, io.event?.("feedback-round", slug, hit.ticket.id, { pr: url, task: `T-${id}`, comments: delivered });
      else if (got === "capped") steps++, io.event?.("park", slug, hit.ticket.id, { why: "feedback rounds", pr: url }, undefined, about());
      else if (got === "foreign") steps++, io.event?.("park", slug, hit.ticket.id, { why: "branch changed by someone else", pr: url }, undefined, about());
      else if (got === "red") steps++, io.event?.("park", slug, hit.ticket.id, { why: "failed checks or conflict", pr: url }, undefined, about());
      else if (asks && pr && got && hit.tracker.toReadyToMerge && !(await labelled())) {
        const moved = ready(db, now(), { id, attempt: rep.attempt, held }, pr, got, !(!!ses && prMode(ses, pr.files) !== "off" && policyBlocked(pr)));
        if (moved) io.event?.(moved[0], slug, hit.ticket.id, moved[1], moved[0] === "ready-to-merge" ? pr.headSha : undefined, about());
      }
      // Read after the ticket, so a close made by this PR's merge is seen as merged here; a round dropped this pass blocks on its PR next pass.
      const off = pr?.state === "merged" && pr.base !== rs.baseBranch && astray(pr, rs.baseBranch);
      if (pr && ((!v.open && (off || pr.state !== "merged")) || ((off || pr.state === "closed") && REVIEWING.includes(state)))) {
        // A PR closed, or merged into another base, on an open ticket, or a session's PR that cannot merge, blocks its review rather than cancel it, as PR intake would.
        const why = v.open ? off || "closed unmerged" : sessionAttempt(db, rep.attempt) && unmergeable(prField(pr.state === "unknown" ? undefined : pr.state, "state"), pr.draft, pr.base === rs.baseBranch);
        if (!why) step("canceled", "ticket closed");
        // A PR observation by intake since this read began supersedes it.
        else if (tx(db, () => db.query("SELECT 1 FROM prs WHERE url = ? AND seen_at >= ?").get(url, read) === null && pinned(db, now(), id, url, why, rep.attempt))) steps++;
      }
    } catch (e) {
      io.log(`gate T-${id} failed: ${(e as Error).message}`);
      if (!viaPlugin(system)) fault(io, "gate_check", slug, `T-${id}`, e);
      try {
        said(`its last look failed: ${printable(e)}`);
      } catch (x) {
        // The store itself may be what failed: the round goes on.
        io.log(`gate T-${id}: its verdict was not stored: ${(x as Error).message}`);
      }
    }
  }
  if (stopped()) return steps;
  await mergedAfterCancel(db, now(), io);
  for (const p of rolledUp(db)) {
    if (stopped()) return steps;
    const r = safeRouted(db, route, p.id);
    if (r && "error" in r) {
      unrouted(io, p.id, r);
      continue;
    }
    const ref = r?.ref;
    const hit = r?.hit;
    if (ref && silent.has(ref.system)) {
      io.log(`gate T-${p.id}: skipped, ${ref.system} did not answer earlier in this round`);
      continue;
    }
    const step = (to: keyof typeof NEXT) => {
      const m = move(db, now(), p.id, p.attempt_id, to, { reason: "every child is done" });
      if (m.told) steps++;
      return m.ok;
    };
    if (ref && (!hit || (hit.ticket.repo ?? p.slug) !== p.slug)) {
      io.log(`gate T-${p.id}: skipped, ${!hit ? "no configured tracker for its ticket" : `its ticket is in ${hit.ticket.repo}`}`);
      continue;
    }
    try {
      if (hit) await close(hit.tracker, hit.ticket, step);
      else step("done");
    } catch (e) {
      io.log(`gate T-${p.id} failed: ${(e as Error).message}`);
      if (!viaPlugin(ref?.system)) fault(io, "gate_check", p.slug, `T-${p.id}`, e);
    }
  }
  return steps;
}
