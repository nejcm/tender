import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { combine, parseRepoConfig, sessionOf } from "../config/repo-config";
import { baseBranch, forgeOf } from "../forges";
import { checkState, type PrView } from "../forges/github";
import { autoMerge } from "../hub/gate";
import type { Worker } from "../node/worker";
import { deliverFeedback, feedbackExtra } from "../session/feedback";
import { relaunch, scopeUnit, windows, winName } from "../session/launcher";
import { deliverMessages, type liveStates } from "../session/question";
import type { Config, Io, Session, Ticket, Tracker, With } from "../types";
import { has, put, remove, step, warned } from "../util";
import { policyBlocked, policyHoldMayBeOff, prMode, prReady } from "./merge";

/** What one poll shares across its In Review tickets. */
export type Poll = { cfg: Config; io: Io; tr: Tracker; wins: Map<string, string>; state: ReturnType<typeof liveStates>; sessions: Map<string, Promise<Session | undefined>>; room: (key: string) => boolean; tenderDir: string; worker?: Worker };

/** One In Review ticket's poll: the merge verdict, PR feedback, then the Ready to merge move. */
export async function reviewRound(p: Poll, w: Ticket & { repo: string }, parked: boolean) {
  const { cfg, io, tr, wins, state, sessions, room, tenderDir, worker } = p;
  const key = w.repo;
  const forge = forgeOf(key);
  const dir = repoDir(cfg, key);
  const r = cfg.repos[key]!;
  const win = wins.get(winName(key, w.id));
  const share: { extra: "talk"[]; pr?: PrView } | undefined = parked ? undefined : { extra: feedbackExtra(r) };
  let pr: PrView | undefined;
  // Fetched once per repo per pass, so a policy tightened on the base branch applies to PRs already in review.
  const fresh = r.autoMerge === "off" ? undefined : sessionOf(io, sessions, r);
  const ses = await fresh?.catch((e) => void io.log(`merge ${w.id} failed: ${e.message}`));
  // On a node host the hub's gate merges and closes the ticket; this pass keeps feedback and Ready to merge.
  let merging = !!worker && !!ses && prMode(ses) !== "off";
  if (!worker && ses && prMode(ses) !== "off") await step(io, `merge ${w.id}`, async () => void ((pr = await autoMerge(cfg, ses, w, tr, io, parked, share)), (merging = !!pr && prMode(ses, pr.files) !== "off")));
  // Invalid .tender/ or a failed fetch: no decision or comment, but a PR merged by hand still moves the ticket.
  else if (!worker && fresh && !ses) await step(io, `merge ${w.id}`, async () => void (pr = await autoMerge(cfg, combine(r, await baseBranch(io, r), parseRepoConfig([])), w, tr, io, true)));
  // autoMerge looks the PR up anyway; otherwise every poll too, so a replaced PR reaches `<ID>.pr` (and feedback).
  else
    await step(io, `pr ${w.id}`, async () => {
      const n = forge.numberOf((await forge.findPr(key, w.id, io, dir)) ?? "");
      if (n && share) pr = share.pr = await forge.viewPr(io, key, n, share.extra);
    });
  if (parked) return;
  // A view taken before an awaited comment or files call is stale; a closed PR is not found, so its recorded one is viewed.
  const prFile = join(dir, `${w.id}.pr`);
  const n = pr ? (pr !== share!.pr ? String(pr.number) : undefined) : w.readyToMerge && existsSync(prFile) ? forge.numberOf(readFileSync(prFile, "utf8")) : undefined;
  if (n) {
    pr = undefined;
    await step(io, `pr ${w.id}`, async () => void (pr = share!.pr = await forge.viewPr(io, key, n, share!.extra)));
  }
  let clear: boolean | undefined;
  // Loaded whatever the merge mode; an invalid config or failed fetch keeps the host's maxRounds.
  const loaded = await sessionOf(io, sessions, r).catch((e) => void (fresh || io.log(`feedback ${w.id}: .tender/ unavailable, using the host's feedback rounds: ${e.message}`)));
  const rounds = loaded?.feedbackRounds ?? r.feedbackRounds;
  const relaunchable = !win && loaded && room(key) && lstatSync(join(dir, w.id), { throwIfNoEntry: false })?.isDirectory() && lstatSync(join(dir, `${w.id}.prompt.md`), { throwIfNoEntry: false })?.isFile() && !existsSync(join(dir, `${w.id}.ended`));
  const again = relaunchable ? async (text: string) => void (await worker?.github(key, w.id), await relaunch(cfg, io, loaded, w.id, tenderDir, text), wins.set(winName(key, w.id), "new")) : undefined;
  let delivered = false;
  await step(io, `feedback ${w.id}`, async () => void ({ clear, delivered } = await deliverFeedback({ ...r, feedbackRounds: rounds }, w, tr, io, dir, win, scopeUnit(cfg, key, w.id), () => state(dir, w.id), warned, share!, again)));
  // The gate's bounces and task messages, a pass behind any feedback just delivered.
  if (worker && win && clear !== false) await step(io, `message ${w.id}`, async () => void (await deliverMessages(r, w, io, dir, win, scopeUnit(cfg, key, w.id), () => state(dir, w.id), async () => [], worker.inbox(key, w.id))));
  pr &&= share!.pr;
  // Never from the live state, which the session writes: ended is a listing without the window, idle is tmux's own output clock.
  // Listed again with its clock at the decision, since a pass can outlast IDLE_SECS.
  const done = async () => {
    const now = await windows(cfg, io);
    const name = winName(key, w.id);
    return now.has(name) ? Date.now() / 1000 - now.activity.get(name)! >= IDLE_SECS : now.listed;
  };
  if (worker && ses && merging && pr && policyHoldMayBeOff(pr, ses)) await step(io, `files ${w.id}`, async () => void (merging = prMode(ses, await forge.prFiles(io, key, String(pr!.number))) !== "off"));
  // Auto-merge reports these as a hold; promoting too would post a second, contradicting verdict.
  const promote = !(merging && pr && policyBlocked(pr));
  if (pr && has(tr, "toReadyToMerge")) await step(io, `ready ${w.id}`, () => syncReady(w, tr, io, dir, pr!, clear, delivered, done, promote));
}

/** `<ID>.ready`: the head tender moved the ticket to Ready to merge at, or a move in flight, a human's move back held at that head, or a move back for feedback owed past a park. */
export type ReadyMark = { head: string } & ({ step: "moved" | "pending" | "held" | "owed" } | { step: "demote"; why: string });

export function readReady(f: string): ReadyMark | undefined {
  if (!existsSync(f)) return;
  const [head = "", step, ...why] = readFileSync(f, "utf8").split(" ");
  if (step === "demote") return { head, step, why: why.join(" ") };
  // An unknown suffix is never shown as ready nor held.
  return { head, step: step === undefined ? "moved" : step === "held" || step === "owed" ? step : "pending" };
}

const writeReady = (io: Io, f: string, m: ReadyMark) => put(io, f, m.step === "moved" ? m.head : m.step === "demote" ? `${m.head} demote ${m.why}` : `${m.head} ${m.step}`);

// Promoted from GitHub's view and tender's own state only.
async function syncReady(t: Ticket, tr: With<"toReadyToMerge">, io: Io, dir: string, pr: PrView, clear: boolean | undefined, delivered: boolean, done: () => Promise<boolean>, promote: boolean) {
  const f = join(dir, `${t.id}.ready`);
  if (pr.state === "MERGED") return;
  const m = readReady(f);
  if (t.readyToMerge) {
    // Moved there by hand: the head first seen counts. The listing confirms a pending move.
    const at = !m?.head || m.step === "held" ? pr.headRefOid : m.head;
    const why =
      pr.state !== "OPEN" ? `PR is ${pr.state}`
      : pr.isDraft ? "PR is a draft"
      : at !== pr.headRefOid ? "new commits"
      : pr.mergeable === "CONFLICTING" ? "merge conflicts"
      : pr.statusCheckRollup.some((c: any) => checkState(c) === "failed") ? "a check failed"
      : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes requested"
      : !promote ? (pr.reviewDecision === "REVIEW_REQUIRED" ? "needs review" : "blocked by branch protection")
      : clear === false || m?.step === "owed" ? "new feedback"
      // A failed move back after delivered feedback: this poll finds nothing left to deliver.
      : m?.step === "demote" ? m.why
      : undefined;
    if (!why) return void ((m?.step === "moved" && m.head === at) || writeReady(io, f, { head: at, step: "moved" }));
    // The listing predates this pass's awaits. Only delivered feedback outlives a park; the rest is judged afresh after it.
    // Marked before the read, so a failed read cannot lose the move back delivered feedback owes.
    if ((delivered || m?.step === "owed") && !(m?.step === "owed" && m.head === at)) writeReady(io, f, { head: at, step: "owed" });
    if (await tr.parked(t)) return;
    writeReady(io, f, { head: at, step: "demote", why });
    await tr.toReview(t, `back in review, ${why}: ${pr.url}`);
    io.event?.("review", t.repo!, t.id, { pr: pr.url, why });
    // A queued move waits for the listing, as a pending promotion does, so a lagging listing is not read as a human's move.
    return tr.outbox ? undefined : remove(io, f);
  }
  // Tender's own move back is marked `demote` first, so `moved` here means a human moved it back.
  if (m?.step === "held" && m.head === pr.headRefOid) return;
  if ((m?.step === "moved" || m?.step === "owed") && m.head === pr.headRefOid) return writeReady(io, f, { head: m.head, step: "held" });
  if (!promote || clear !== true || !prReady(pr) || !(await done()) || (await tr.parked(t))) return remove(io, f);
  // Before the move, so a move that lands without its comment still has a head to demote from.
  writeReady(io, f, { head: pr.headRefOid, step: "pending" });
  await tr.toReadyToMerge(t, `ready to merge: ${pr.url}`);
  io.event?.("ready-to-merge", t.repo!, t.id, { pr: pr.url, head: pr.headRefOid }, tr.outbox && pr.headRefOid);
  // A queued move stays pending until the listing shows it.
  if (!tr.outbox) writeReady(io, f, { head: pr.headRefOid, step: "moved" });
}

const IDLE_SECS = 5 * 60;
