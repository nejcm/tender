import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { sessionOf } from "../config/repo-config";
import { forgeOf } from "../forges";
import type { Pr } from "../forges/forge";
import type { Worker } from "../node/worker";
import { deliverFeedback, feedbackExtra } from "../session/feedback";
import { relaunch, scopeUnit, windows, winName } from "../session/launcher";
import { deliverMessages, type liveStates } from "../session/question";
import type { Config, Io, Session, Ticket, Tracker } from "../types";
import { step, warned } from "../util";
import { policyBlocked, policyHoldMayBeOff, prField, prMode, prReady } from "./merge";

/** What one poll shares across its In Review tickets. */
export type Poll = { cfg: Config; io: Io; tr: Tracker; wins: Map<string, string>; state: ReturnType<typeof liveStates>; sessions: Map<string, Promise<Session | undefined>>; room: (key: string) => boolean; tenderDir: string; worker: Worker };

/** One In Review ticket's poll: the merge verdict, PR feedback, then the Ready to merge move. */
export async function reviewRound(p: Poll, w: Ticket & { repo: string }, parked: boolean) {
  const { cfg, io, tr, wins, state, sessions, room, tenderDir, worker } = p;
  const key = w.repo;
  const forge = forgeOf(key);
  const dir = repoDir(cfg, key);
  const r = cfg.repos[key]!;
  const win = wins.get(winName(key, w.id));
  const share: { extra: "talk"[]; pr?: Pr } | undefined = parked ? undefined : { extra: feedbackExtra(r) };
  let pr: Pr | undefined;
  // Fetched once per repo per pass, so a policy tightened on the base branch applies to PRs already in review.
  const fresh = r.autoMerge === "off" ? undefined : sessionOf(io, sessions, r);
  const ses = await fresh?.catch((e) => void io.log(`merge ${w.id} failed: ${e.message}`));
  // The hub's gate merges and closes the ticket; this pass keeps feedback and Ready to merge.
  let merging = !!ses && prMode(ses) !== "off";
  // Every poll, so a replaced PR reaches `<ID>.pr` (and feedback).
  await step(io, `pr ${w.id}`, async () => {
    const n = forge.numberOf((await forge.findPr(key, w.id, io, dir)) ?? "");
    if (n && share) pr = share.pr = await forge.viewPr(io, key, n, share.extra);
  });
  if (parked) return;
  // A closed PR is not found, so its recorded one is viewed.
  const prFile = join(dir, `${w.id}.pr`);
  const n = !pr && w.hub?.readyHead && existsSync(prFile) ? forge.numberOf(readFileSync(prFile, "utf8")) : undefined;
  if (n) {
    await step(io, `pr ${w.id}`, async () => void (pr = share!.pr = await forge.viewPr(io, key, n, share!.extra)));
  }
  let clear: boolean | undefined;
  // Loaded whatever the merge mode; an invalid config or failed fetch keeps the host's maxRounds.
  const loaded = await sessionOf(io, sessions, r).catch((e) => void (fresh || io.log(`feedback ${w.id}: .tender/ unavailable, using the host's feedback rounds: ${e.message}`)));
  const rounds = loaded?.feedbackRounds ?? r.feedbackRounds;
  const relaunchable = !win && loaded && room(key) && lstatSync(join(dir, w.id), { throwIfNoEntry: false })?.isDirectory() && lstatSync(join(dir, `${w.id}.prompt.md`), { throwIfNoEntry: false })?.isFile() && !existsSync(join(dir, `${w.id}.ended`));
  const again = relaunchable ? async (text: string) => void (await worker.github(key, w.id), await relaunch(cfg, io, loaded, w.id, tenderDir, text), wins.set(winName(key, w.id), "new")) : undefined;
  let movedBack = false;
  const at = w.hub?.readyHead;
  // Queued before the feedback goes, so a failed move back keeps the feedback, and so its reason, for the next poll.
  const back = at ? async () => void (await moveBack(w, tr, io, share!.pr!, whyBack(share!.pr!, at) ?? "new feedback"), (movedBack = true)) : undefined;
  await step(io, `feedback ${w.id}`, async () => void ({ clear } = await deliverFeedback({ ...r, feedbackRounds: rounds }, w, tr, io, dir, win, scopeUnit(cfg, key, w.id), () => state(dir, w.id), warned, share!, again, back)));
  // The gate's bounces and task messages, a pass behind any feedback just delivered.
  if (win && clear !== false) await step(io, `message ${w.id}`, async () => void (await deliverMessages(r, w, io, dir, win, scopeUnit(cfg, key, w.id), () => state(dir, w.id), async () => [], worker.inbox(key, w.id))));
  pr &&= share!.pr;
  // Never from the live state, which the session writes: ended is a listing without the window, idle is tmux's own output clock.
  // Listed again with its clock at the decision, since a pass can outlast IDLE_SECS.
  const done = async () => {
    const now = await windows(cfg, io);
    const name = winName(key, w.id);
    return now.has(name) ? Date.now() / 1000 - now.activity.get(name)! >= IDLE_SECS : now.listed;
  };
  if (ses && merging && pr && policyHoldMayBeOff(pr, ses)) await step(io, `files ${w.id}`, async () => void (merging = prMode(ses, await forge.prFiles(io, key, String(pr!.number))) !== "off"));
  // Auto-merge reports these as a hold; promoting too would post a second, contradicting verdict.
  const promote = !(merging && pr && policyBlocked(pr));
  if (pr && w.hub?.ready) await step(io, `ready ${w.id}`, () => syncReady(w, tr, worker, io, pr!, clear, movedBack, done, promote));
}

// The hub's last move stands for the tracker's status, which its listing never shows.
async function syncReady(t: Ticket, tr: Tracker, worker: Worker, io: Io, pr: Pr, clear: boolean | undefined, movedBack: boolean, done: () => Promise<boolean>, promote: boolean) {
  if (pr.state === "merged") return;
  const at = t.hub?.readyHead;
  if (at) {
    const why = whyBack(pr, at) ?? (!promote ? (pr.review === "required" ? "needs review" : "blocked by branch protection") : clear === false ? "new feedback" : undefined);
    // The listing predates this pass's awaits; feedback delivery may have moved it back already.
    if (!why || movedBack || (await tr.parked(t))) return;
    return moveBack(t, tr, io, pr, why);
  }
  if (!promote || clear !== true || !prReady(pr) || !(await done()) || (await tr.parked(t))) return;
  await worker.track(t.repo!, t.id, { op: "to_ready", note: `ready to merge: ${pr.url}`, head: pr.headSha });
  io.event?.("ready-to-merge", t.repo!, t.id, { pr: pr.url, head: pr.headSha }, pr.headSha);
}

const whyBack = (pr: Pr, at: string) =>
  pr.state !== "open" ? `PR is ${pr.state.toUpperCase()}`
  : pr.draft ? "PR is a draft"
  : at !== pr.headSha ? "new commits"
  : pr.mergeable === "no" ? "merge conflicts"
  : prField(pr.checks, "checks").some((c) => c.state === "failed") ? "a check failed"
  : pr.review === "changes" ? "changes requested"
  : undefined;

async function moveBack(t: Ticket, tr: Tracker, io: Io, pr: Pr, why: string) {
  await tr.toReview({ ...t, readyToMerge: true }, `back in review, ${why}: ${pr.url}`);
  io.event?.("review", t.repo!, t.id, { pr: pr.url, why });
}

const IDLE_SECS = 5 * 60;
