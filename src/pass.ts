import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { allowedRepo, repoDir, validRepo } from "./config/config";
import { fileFindings, unmention } from "./review/findings";
import { AGENTS, agentLabel, recordedAgent, recordedAgentConfig } from "./agents";
import { tmpHome } from "./agents/agent";
import { clearParked, parkPoll, type ParkPoll } from "./session/parked";
import { baseBranch, forgeOf } from "./forges";
import { BadPr } from "./forges/forge";
import { claim, cloned, handedOff, nonoRun, relaunch, scopeUnit, start, stopSession, sweepScopes, windows, winName } from "./session/launcher";
import { MAX_MERGE_BYTES } from "./review/merge";
import { reviewRound } from "./review/round";
export { readReady } from "./review/round";
import { syncPhases } from "./review/phases";
import { composeError, composeTeardown } from "./session/needs";
import { agentPane, deliverAnswer, deliverMessages, deliveryPane, liveStates, nudge, syncQuestion } from "./session/question";
import { sessionOf } from "./config/repo-config";
import { lastSay, transcript } from "./ui/tail";
import { adapter, adapterOf, makeTracker, withoutTrackerSecrets } from "./trackers";
import { NATIVE, runsNative, tenderTracker } from "./trackers/tender";
import type { Worker } from "./node/worker";
import type { Config, Io, Repo, Session, Source, Ticket, TicketComment, Tracker } from "./types";
import { agentBranch, TENDER_DIR, byPriority, clean, diskRepos, Kept, GIT, hasLabel, mtime, put, read, readRun, remove, SAFE_ID, SLOW_SECS, can, once, step, strip, subdirs, SYSTEMD, warned, write } from "./util";

export const sourceOf = (dir: string, id: string) => {
  const f = join(dir, `${id}.source`);
  return existsSync(f) ? readFileSync(f, "utf8").trim() : undefined;
};
// Sent with the PR report, since the hub's gate has no clone to read it from; the hub reads it as untrusted.
const mergeFile = (io: Io, dir: string, id: string) => {
  try {
    return readRun(join(dir, id), "merge.json", MAX_MERGE_BYTES);
  } catch (e) {
    io.log(`merge ${id}: .tender/run/merge.json not sent: ${(e as Error).message}`);
  }
};
const hasTrace = (cfg: Config, key: string, id: string) => existsSync(join(repoDir(cfg, key), id)) || existsSync(join(repoDir(cfg, key), `${id}.source`));
// Global-id trackers only: an id is unique across the tracker's workspace, so the marker is shared by all its sources.
const rejectFile = (cfg: Config, id: string) => join(cfg.workspaceRoot, ".rejected", id);

export const PR_TITLE_MAX = 120;
export const PR_BODY_MAX = 16_000;

/** Title and body from the agent-written `pr.md`: first non-empty line is the title, the rest the body; both sanitized and capped. */
export function prText(raw: string) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => clean(l));
  const title = at < 0 ? "" : unmention(clean(lines[at]!).replace(/^#+\s*/, "").slice(0, PR_TITLE_MAX)).slice(0, PR_TITLE_MAX);
  const body = unmention(lines.slice(at + 1).map((l) => strip(l).trimEnd()).join("\n").trim()).slice(0, PR_BODY_MAX);
  return { title, body };
}

/** Opens the PR from the session's `.tender/run/pr.md` once per version of that file, labeled `tender` when `labeled`; the URL, or undefined if there is nothing to open (or a dry run). */
export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, labeled = true, s?: Source): Promise<string | undefined> {
  const bad = (m: string) => new BadPr(`pr.md: ${m}`, `${t.repo}/${t.id}:pr:${m}`);
  let raw: string | undefined;
  try {
    raw = readRun(join(dir, t.id), "pr.md", 64 * 1024);
  } catch (e) {
    throw bad((e as Error).message);
  }
  if (raw === undefined) return;
  const mark = join(dir, `${t.id}.prfile`);
  const hash = createHash("sha256").update(raw).digest("hex");
  if (existsSync(mark) && readFileSync(mark, "utf8") === hash) return;
  const { title, body } = prText(raw);
  if (!title) throw bad("no title on its first line");
  const branch = agentBranch(t.id);
  const forge = forgeOf(t.repo);
  try {
    if (!forge.sameRepo((await forge.canonical(io, t.repo, true)) ?? "", t.repo)) throw new Error(`${t.repo} does not resolve to itself on GitHub`);
    if (!(await read(io, [...GIT, "-C", r.path, "ls-remote", "origin", `refs/heads/${branch}`])).trim()) throw bad(`${branch} is not pushed`);
    const a = recordedAgentConfig(dir, t.id);
    const closes = adapterOf(t.id, s)?.closes?.(t);
    const footer = ["---", ...(t.url ? [`Ticket: ${t.url}`] : []), ...(closes ? [closes] : []), `Opened by tender for ${t.id}${a ? ` with ${agentLabel(a.name, a.model)}` : ""}.`].join("\n");
    const url = await forge.openPr(io, dir, { repo: t.repo, id: t.id, base: await baseBranch(io, r), title, body: `${body ? `${body}\n\n` : ""}${footer}` });
    if (!url) return;
    put(io, mark, hash);
    if (labeled) await forge.label(io, t.repo, url).catch((e) => io.log(`${t.id}: tender label not added: ${(e as Error).message}`));
    return url;
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${t.repo}/${t.id}:pr:${(e as Error).message}`);
  }
}

const SCAN_CAP = 100_000;
// Per repo and pass; the rest of a repo's hub tasks wait for the next pass.
const NATIVE_REFUSALS = 3;

// Old-form submodules, --separate-git-dir pointers, bare repos and other nested repos hold commits no check here sees.
function nestedGit(wt: string) {
  const dirs = [wt];
  let seen = 0;
  while (dirs.length) {
    const d = dirs.pop()!;
    const kinds = new Map<string, boolean>();
    // Sorted so the same tree always reports the same repo, whatever the filesystem's order.
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (++seen > SCAN_CAP) return `more than ${SCAN_CAP} entries`;
      if (e.name === ".git" && d !== wt) return join(d, e.name);
      kinds.set(e.name, e.isDirectory());
      if (e.isDirectory() && e.name !== ".git") dirs.push(join(d, e.name));
    }
    // A bare repo has no .git.
    if (d !== wt && kinds.get("HEAD") === false && kinds.get("objects") && kinds.get("refs")) return d;
  }
}

const noRepo = (s: Source) =>
  ["no repo set on this ticket: add a `repo:owner/name` label or a `repo: owner/name` line to its description", adapter(s.tracker)?.repoHint].filter(Boolean).join(", or ");

const notAllowed = (s: Source, t: Ticket) => (!t.repo ? noRepo(s) : validRepo(t.repo) ? `repo ${t.repo} is not in the tender allowlist` : `repo ${JSON.stringify(t.repo.slice(0, 100))} is not a valid owner/name`);

// One comment per ticket whatever the reason, ever. Marked before posting: a crash loses the comment rather than repeating it.
async function reject(cfg: Config, t: Ticket, tr: Tracker, io: Io, reason: string) {
  // Not a state change of a task the hub holds, so with hub writes it is only logged.
  if (tr.outbox) return once(io, `skip ${t.id}: ${reason}`);
  const f = rejectFile(cfg, t.id);
  if (existsSync(f)) return;
  put(io, f, reason);
  try {
    await tr.comment(t, reason);
  } catch (e) {
    remove(io, f);
    throw e;
  }
}

// Repo-scoped ids are only unique per repo, so the listing repo decides; a global-id ticket keeps the repo it was started in,
// even one since removed from tender.json (then left alone). Only the source recorded in <ID>.source may act on a worktree.
function workRepo(cfg: Config, s: Source, tr: Tracker, t: Ticket) {
  const started = tr.globalIds ? diskRepos(cfg).find((k) => hasTrace(cfg, k, t.id)) : undefined;
  if (started && !Object.hasOwn(cfg.repos, started)) return;
  const key = started ?? allowedRepo(cfg, t.repo);
  if (!key) return;
  const owner = sourceOf(repoDir(cfg, key), t.id);
  return (owner === undefined ? !existsSync(join(repoDir(cfg, key), t.id)) : owner === s.name) ? key : undefined;
}

// Ids outside the repo-native tracker are global: a ticket requeued with another repo must not start a second session.
const startedElsewhere = (cfg: Config, key: string, id: string, wins: Map<string, string>) =>
  [...wins.keys()].find((n) => n.endsWith(`/${id}`) && n !== winName(key, id))?.slice(0, -id.length - 1) ??
  diskRepos(cfg).find((k) => k !== key && hasTrace(cfg, k, id));

async function startReady(cfg: Config, s: Source, tr: Tracker, io: Io, t: Ticket, wins: Map<string, string>, running: (key: string) => number, reviewing: Map<string, number>, tenderDir: string, worker?: Worker) {
  if (!SAFE_ID.test(t.id)) return;
  // Repo-native tickets always carry an allowlisted repo, so only other trackers' tickets are ever rejected.
  const key = allowedRepo(cfg, t.repo);
  if (!key) {
    if (tr.globalIds) await step(io, `reject ${t.id}`, () => reject(cfg, t, tr, io, notAllowed(s, t)));
    return;
  }
  const r = cfg.repos[key]!;
  if (wins.has(winName(key, t.id)) || handedOff(repoDir(cfg, key), t.id) || running(key) >= (r.maxConcurrent ?? Infinity) || (reviewing.get(key) ?? 0) >= (r.maxInReview ?? Infinity)) return;
  const owner = sourceOf(repoDir(cfg, key), t.id);
  if (owner !== undefined && owner !== s.name) return io.log(`skip ${t.id}: ${key}/${t.id} belongs to source ${JSON.stringify(owner)}`);
  const other = tr.globalIds && startedElsewhere(cfg, key, t.id, wins);
  if (other) return io.log(`skip ${t.id}: already started in ${other}`);
  const open = s !== NATIVE && can(io, tr, s.name, "blocker check", "blockers") ? await tr.blockers(t).then((b) => [...b].sort(), (e: Error) => void once(io, `skip ${key}/${t.id}: blockers unknown: ${e.message}`)) : [];
  if (!open) return;
  if (open.length) return once(io, `skip ${key}/${t.id}: blocked by ${open.join(", ")}`);
  // Uncached: a transfer must stop new clones and starts at once, not after the listing cache expires.
  const name = await forgeOf(key).canonical(io, key, true);
  if (!name) return;
  if (!forgeOf(key).sameRepo(name, key)) {
    if (tr.globalIds) await step(io, `reject ${t.id}`, () => reject(cfg, t, tr, io, `repo ${key} now resolves to ${name} on GitHub, which is not in the tender allowlist`));
    return;
  }
  let refused = false as boolean;
  await step(io, `start ${t.id}`, async () => {
    const bounds = worker && (await worker.lease(s.tracker, { ...t, repo: key }));
    if (bounds === false) return void (refused = true);
    let started = false;
    try {
      const coAuthor = worker && (await worker.github(key, t.id));
      started = await start(cfg, s, r, { ...t, repo: key }, tr, io, tenderDir, bounds && { ...bounds, coAuthor }, worker && ((open) => worker.held(key, t.id, open)));
    } finally {
      worker?.started(key, t.id);
      if (!started) await worker?.release(key, t.id, "session not started").catch((e) => io.log(`release ${t.id} failed: ${e.message}`));
    }
    if (started) wins.set(winName(key, t.id), "new");
  });
  return refused;
}

function lastMessage(dir: string, id: string) {
  const wt = join(dir, id);
  try {
    const agent = recordedAgent(dir, id);
    return agent && lastSay(wt, agent, mtime(`${wt}.sh`) ?? mtime(wt) ?? 0);
  } catch {
    return undefined;
  }
}

const MAX_SAY = 1500;

/** `head`, then untrusted `text` as `label`: capped, sanitized and fenced so it cannot close the fence; just `head` when empty. */
export function quoted(head: string, label: string, text: string | undefined) {
  const cps = [...(text ?? "").split("\n").map((l) => strip(l).trimEnd()).join("\n").replace(/^\s*\n/, "").trimEnd()];
  if (!cps.length) return head;
  const body = (cps.length > MAX_SAY ? "…" : "") + cps.slice(-MAX_SAY).join("");
  const fence = "`".repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((r) => r.length + 1)));
  return `${head}. ${label}:\n\n${fence}\n${body}\n${fence}`;
}

export const endedNotice = (say: string | undefined) => quoted("session ended without a PR", "Last message", say);

export const RESUME = "No activity in this session for a while. If a command or tool call is hanging, stop it and go on with the task; if you are blocked, ask in .tender/run/question.md.";

// Transcript writes, not tmux activity: the agent's spinner redraws the pane while it is busy, even when stuck.
// One resume prompt half way (`<ID>.resumed`, kept until it stops working); `<ID>.stall` holds the stamp reported, so one stall gets one comment.
async function checkStall(cfg: Config, s: Source, t: Ticket, tr: Tracker, io: Io, dir: string, win: string, state: ReturnType<typeof liveStates>) {
  const now = Date.now();
  const wt = join(dir, t.id);
  const started = mtime(`${wt}.sh`) ?? mtime(wt) ?? now;
  const limit = cfg.repos[t.repo!]!.stallMinutes * 60_000;
  const quiet = (since: number, ms = limit) => now - since >= ms;
  const resumed = join(dir, `${t.id}.resumed`);
  if (!quiet(started, limit / 2)) return;
  if ((await state(dir, t.id, now, true)) !== "working") return remove(io, resumed);
  const tx = transcript(wt, recordedAgent(dir, t.id), io.home, started);
  const at = Math.max(started, (tx ? mtime(tx) : undefined) ?? 0);
  if (!/^@\d+$/.test(win)) return;
  if (!quiet(at)) {
    if (!quiet(at, limit / 2) || existsSync(resumed)) return;
    const pane = await deliveryPane(io, recordedAgent(dir, t.id), win, `${wt}.sh`, scopeUnit(cfg, t.repo!, t.id)).catch(() => undefined);
    if (pane === undefined) return;
    put(io, resumed, String(now));
    io.log(`resume ${t.id}: no activity for ${Math.floor((now - at) / 60_000)} min`);
    return nudge(io, t.id, wt, pane, RESUME);
  }
  const file = join(dir, `${t.id}.stall`);
  if (existsSync(file) && readFileSync(file, "utf8").trim() === String(at)) return;
  // The launcher's own pane only: a human's split may hold secrets.
  const pane = await agentPane(io, win, `${wt}.sh`).catch(() => undefined);
  const lines = pane ? await read(io, ["tmux", "capture-pane", "-p", "-t", pane, "-S", "-20"]).catch(() => "") : "";
  await tr.park(t);
  io.event?.("stall", t.repo!, t.id, { quietMinutes: Math.floor((now - at) / 60_000) }, tr.outbox && String(at));
  io.event?.("park", t.repo!, t.id, { why: "stall" });
  t.labels = [...(t.labels ?? []), s.needsHumanLabel];
  // With hub writes the hub comments from the stall event.
  if (!tr.outbox) await tr.comment(t, quoted(`session working with no activity for ${Math.floor((now - at) / 60_000)} min; parked with ${s.needsHumanLabel}, left running`, "Last pane lines", lines));
  put(io, file, String(at));
}

// Like a cancel, plus one comment per reassignment: `<ID>.reassigned` is marked before posting and removed if the post fails.
async function stopReassigned(cfg: Config, tr: Tracker, io: Io, t: Ticket & { repo: string }, wins: Map<string, string>) {
  const dir = repoDir(cfg, t.repo);
  const ended = join(dir, `${t.id}.ended`);
  const told = join(dir, `${t.id}.reassigned`);
  if (!existsSync(join(dir, t.id))) return;
  clearParked(io, dir, t.id);
  if (wins.has(winName(t.repo, t.id)) || !existsSync(ended)) {
    await stopSession(cfg, io, t.repo, t.id, wins);
    put(io, ended, new Date().toISOString());
    io.log(`stopped ${t.repo}/${t.id}: reassigned to ${JSON.stringify(t.otherAssignee)}; clone and files kept`);
  }
  // A human's reassignment is already on the ticket: with hub writes, which post only tender's state changes, it gets no comment.
  if (tr.outbox || existsSync(told)) return;
  put(io, told, t.otherAssignee!);
  try {
    await tr.comment(t, `stopped, reassigned to ${t.otherAssignee}`);
  } catch (e) {
    remove(io, told);
    throw e;
  }
}

// Returns the in-progress tickets whose hub task waits for a node, to start like ready ones.
async function reconcileSource(cfg: Config, s: Source, tr: Tracker, io: Io, wins: Map<string, string>, state: ReturnType<typeof liveStates>, sessions: Map<string, Promise<Session | undefined>>, room: (key: string) => boolean, tenderDir: string, parks: ParkPoll, worker?: Worker) {
  const free: Ticket[] = [];
  await step(io, "list in-progress", async () => {
    for (const t of await tr.listInProgress())
      await step(io, `check ${t.id}`, async () => {
        const key = SAFE_ID.test(t.id) && workRepo(cfg, s, tr, t);
        if (!key) return;
        const held = await worker?.check(s.tracker, { ...t, repo: key });
        if (held === "free" && !hasLabel(t.labels, s.needsHumanLabel) && !assignedElsewhere(io, t)) free.push(t);
        if (worker && held !== "mine") return clearParked(io, repoDir(cfg, key), t.id);
        const w = { ...t, repo: key };
        if (t.otherAssignee) return stopReassigned(cfg, tr, io, w, wins);
        const dir = repoDir(cfg, key);
        parks.listed(io, dir, t.id, hasLabel(t.labels, s.needsHumanLabel));
        const parked = hasLabel(t.labels, s.needsHumanLabel) || handedOff(dir, t.id);
        let pr = await forgeOf(key).findPr(key, t.id, io, dir);
        // A PR file that could still become a PR holds back the ended notice for that poll.
        let pending = false;
        if (!pr && !parked)
          await step(io, `open pr ${t.id}`, async () => {
            try {
              await worker?.fresh(key, t.id);
              pr = await openPr(cfg.repos[key]!, w, io, dir, cfg.node?.trackerWrites !== "hub", s);
            } catch (e) {
              pending = !(e instanceof BadPr);
              throw e;
            }
          });
        await step(io, `phases ${t.id}`, () => syncPhases(w, tr, io, dir, !!pr, s.name));
        if (pr) {
          if (worker && !(await worker.report(key, t.id, pr, mergeFile(io, dir, t.id)))) return;
          if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, tr, io, dir, s));
          await tr.toReview(w, `PR: ${pr}`);
          return io.event?.("review", key, t.id, { pr });
        }
        const ended = join(dir, `${t.id}.ended`);
        const win = wins.get(winName(key, t.id));
        if (win) {
          if (!parked) await step(io, `stall ${t.id}`, () => checkStall(cfg, s, w, tr, io, dir, win, state));
          await step(io, `question ${t.id}`, () => syncQuestion(w, tr, io, dir, join(dir, t.id), worker && ((q, round) => worker.ask(key, t.id, q, round))));
          const r = cfg.repos[key]!;
          const unit = scopeUnit(cfg, key, t.id);
          // One read per pass: messages ask from an earlier time than the question's, so theirs covers the answer's.
          let got: Promise<TicketComment[]> | undefined;
          const comments = (since: number) => (got ??= tr.comments(w, since));
          let sent = false;
          await step(io, `message ${t.id}`, async () => void (sent = await deliverMessages(r, w, io, dir, win, unit, () => state(dir, t.id), comments, worker?.inbox(key, t.id))));
          // The inbox holds one line: an answer waits a pass behind a message.
          if (sent) return;
          return step(io, `answer ${t.id}`, () => deliverAnswer(r, w, comments, io, dir, win, unit, () => state(dir, t.id), worker && ((hash) => worker.answer(key, t.id, hash))));
        }
        // The in-progress listing can lag a close that cleanup already acted on.
        if (parked || pending) return;
        if (existsSync(ended)) {
          const seen = `${ended}@${statSync(ended).mtimeMs}`;
          if (warned.has(seen) || (await tr.closed(t.id, key))) return;
          warned.add(seen);
          return io.log(`${key}/${t.id}: session ended, ticket still in progress; ${tr.restartHint()} to start it again`);
        }
        if ((await tr.closed(t.id, key)) || (worker && !(await worker.exited(key, t.id)))) return;
        // With hub writes the hub comments from the exit (`alert.session_dead`).
        if (!tr.outbox) await tr.comment(w, endedNotice(lastMessage(dir, t.id) ?? composeError(join(dir, `${t.id}.compose`))));
        put(io, ended, new Date().toISOString());
      });
  });

  const poll = { cfg, io, tr, wins, state, sessions, room, tenderDir, worker };
  // Retries a final sync that failed when the parent moved to review; a no-op once in sync.
  await step(io, "list in-review", async () => {
    for (const t of await tr.listInReview()) {
      const key = SAFE_ID.test(t.id) && workRepo(cfg, s, tr, t);
      if (!key) continue;
      if (worker && (await worker.check(s.tracker, { ...t, repo: key })) !== "mine") {
        clearParked(io, repoDir(cfg, key), t.id);
        continue;
      }
      const w = { ...t, repo: key };
      if (t.otherAssignee) {
        await step(io, `reassigned ${t.id}`, () => stopReassigned(cfg, tr, io, w, wins));
        continue;
      }
      const dir = repoDir(cfg, key);
      if (worker) await step(io, `merge file ${t.id}`, () => worker.sendMerge(key, t.id, mergeFile(io, dir, t.id)));
      const win = wins.get(winName(key, t.id));
      // A hand-off parks too, so its killed window never reads as a finished session for Ready to merge.
      const handoff = handedOff(dir, t.id);
      // checkStall marks w parked, so feedback and auto-merge stop in the same poll.
      if (win && !handoff && !hasLabel(w.labels, s.needsHumanLabel)) await step(io, `stall ${t.id}`, () => checkStall(cfg, s, w, tr, io, dir, win, state));
      parks.listed(io, dir, t.id, hasLabel(w.labels, s.needsHumanLabel));
      const parked = handoff || hasLabel(w.labels, s.needsHumanLabel);
      await step(io, `phases ${t.id}`, () => syncPhases(w, tr, io, dir, true, s.name));
      if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, tr, io, dir, s));
      await reviewRound(poll, w, parked);
    }
  });
  return free;
}

export const worktreeIds = (dir: string) => subdirs(dir).filter((d) => SAFE_ID.test(d));

export { makeTracker };

function assignedElsewhere(io: Io, t: Ticket) {
  if (!t.otherAssignee) return false;
  const seen = `assigned ${t.repo}/${t.id}`;
  if (!warned.has(seen)) io.log(`skip ${t.id}: assigned to ${JSON.stringify(t.otherAssignee)}`);
  warned.add(seen);
  return true;
}

export const IN_REVIEW_FILE = ".in-review";

// This host's In Review plus Ready to merge tickets per repo, only when a limit is set (else an empty map); undefined if a listing failed.
async function countInReview(cfg: Config, io: Io, srcs: Map<string, { s: Source; io: Io; tr: Tracker }>, worker?: Worker) {
  const counts = new Map<string, number>();
  if (cfg.maxInReview === undefined && Object.values(cfg.repos).every((r) => r.maxInReview === undefined)) return counts;
  for (const x of srcs.values()) {
    try {
      for (const t of await x.tr.listInReview(true)) {
        // A ticket no repo claims is still this host's: it counts toward the host-wide limit only.
        const key = SAFE_ID.test(t.id) && (workRepo(cfg, x.s, x.tr, t) ?? (t.repo === undefined ? "(no repo)" : undefined));
        if (key && !(x.s === NATIVE && worker && !worker.mine(key, t.id))) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    } catch (e) {
      x.io.log(`list in-review failed, so no new starts: ${(e as Error).message}`);
      return;
    }
  }
  const f = join(cfg.workspaceRoot, IN_REVIEW_FILE);
  const json = JSON.stringify(Object.fromEntries(counts));
  if (!existsSync(f) || readFileSync(f, "utf8") !== json) put(io, f, json);
  return counts;
}

/** Each repo's `tracker.<system>` block from its `.tender/` at its freshly fetched base commit; any repo unread fails it all. */
export function projectTargets(cfg: Config, io: Io, system: string, sessions = new Map<string, Promise<Session | undefined>>()) {
  // Settled before failing, so no clone outlives the map and races a start.
  return Promise.allSettled(
    Object.values(cfg.repos).map(async (r) => {
      try {
        if (!(await cloned(cfg, io, r))) return [];
        const s = await sessionOf(io, sessions, r);
        if (!s) throw new Error("invalid .tender/");
        return s.tracker?.[system] === undefined ? [] : [{ repo: r.key, target: s.tracker[system] }];
      } catch (e) {
        io.log(`${r.key}: ${system} project map unavailable, project-routed tickets wait: ${(e as Error).message}`);
        throw e;
      }
    }),
  ).then((x) => {
    const failed = x.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    return x.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  });
}

/** One poll; with `worker` (a node host) a ticket starts only under the hub lease it claims first. */
export async function pass(cfg: Config, io: Io, tracker = makeTracker, tenderDir = TENDER_DIR, state = liveStates(), worker?: Worker) {
  if ((await io.run(["tmux", "has-session", "-t", `=${cfg.tmuxSession}`])).code !== 0)
    // The server's global env is every window's and any session's `tmux show-environment -g`, so it gets no tracker secret.
    // tmux 3.7+ makes each pane PartOf the server's unit; a server started in tender-run would lose panes on its restart.
    await write(io, [...(SYSTEMD ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--"] : []), "tmux", "new-session", "-d", "-s", cfg.tmuxSession], undefined, undefined, { env: withoutTrackerSecrets() }).catch((e) => io.log(`tmux: ${e.message}`));
  const sessions = new Map<string, Promise<Session | undefined>>();
  const targets = new Map<string, Promise<{ repo: string; target: unknown }[]>>();
  // Only when a ticket needs it, once per pass and tracker.
  const repoTargets = (system: string) => () => targets.get(system) ?? targets.set(system, projectTargets(cfg, io, system, sessions)).get(system)!;
  const sourceIo = (s: Source) => ({ ...io, log: (m: string) => io.log(`[${s.name}] ${m}`) });
  // First, so a native task starts after prioritized tickets and before unprioritized ones; never wrapped: its writes are not tracker writes.
  const native = worker && runsNative(cfg) ? [{ s: NATIVE, io: sourceIo(NATIVE), tr: tenderTracker(worker, Object.keys(cfg.repos), sourceIo(NATIVE)) }] : [];
  const srcs = new Map(
    [
      ...native,
      ...cfg.sources.map((s) => {
        const sio = sourceIo(s);
        const tr = tracker(s, cfg.host, sio, cfg.defaultHost, Object.keys(cfg.repos), repoTargets(s.tracker));
        return { s, io: sio, tr: worker && cfg.node?.trackerWrites === "hub" ? worker.tracker(tr) : tr };
      }),
    ].map((x) => [x.s.name, x]),
  );
  const wins = await windows(cfg, io);
  // Every start, count and ended notice reads `wins`; an empty map from a failed listing would read as no live sessions.
  if (!wins.listed && !io.dry) return io.log("tmux windows unknown, so this pass is skipped");
  if (wins.listed) await step(io, "sweep scopes", () => sweepScopes(cfg, io));
  const live = () => Object.values(cfg.repos).flatMap((r) => worktreeIds(repoDir(cfg, r.key)).flatMap((t) => (wins.has(winName(r.key, t)) ? [{ win: winName(r.key, t), wid: wins.get(winName(r.key, t))!, wt: join(repoDir(cfg, r.key), t) }] : [])));
  for (const a of Object.values(AGENTS)) await a.passRefresh?.(io, live, () => windows(cfg, io));

  const lists = new Map<string, Promise<Ticket[]>>();
  const parks = parkPoll();
  const listReady = (x: { s: Source; io: Io; tr: Tracker }) => lists.get(x.s.name) ?? lists.set(x.s.name, x.tr.listReady().then((ts) => ts.filter((t) => !assignedElsewhere(x.io, t)))).get(x.s.name)!;
  for (const r of Object.values(cfg.repos)) {
    const dir = repoDir(cfg, r.key);
    for (const id of worktreeIds(dir)) {
      const x = srcs.get(sourceOf(dir, id) ?? "");
      if (!x) {
        if (!warned.has(join(dir, id))) io.log(`${r.key}/${id}: source ${JSON.stringify(sourceOf(dir, id) ?? "")} in ${id}.source is not configured; left alone`);
        warned.add(join(dir, id));
        continue;
      }
      await step(x.io, `cleanup ${r.key}/${id}`, async () => {
        const end = await x.tr.closed(id, r.key);
        const pending = join(dir, `${id}.claim`);
        if (!end && (wins.has(winName(r.key, id)) || handedOff(dir, id)) && existsSync(pending) && (!worker || worker.mine(r.key, id))) {
          // Only a ticket still ready is claimed, so a newer move by a human wins.
          const t = (await listReady(x)).find((k) => k.id === id && allowedRepo(cfg, k.repo) === r.key);
          if (t) await claim(x.io, x.tr, pending, { ...t, repo: r.key }).catch((e) => Promise.reject(new Kept(e.message, `${r.key}/${id}: claim: ${e.message}`)));
        }
        if (!end) {
          parks.unlisted(x.io, x.tr, r.key, dir, id, x.s);
          return;
        }
        parks.ended(x.io, dir, id);
        worker?.drop(r.key, id);
        if (end === "done") {
          const pr = existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8") : "";
          // Keyed like merge's: a cleanup retried every poll, or after tender's own done, records it once.
          x.io.event?.("done", r.key, id, pr ? { pr } : undefined, pr);
        }
        const w = wins.get(winName(r.key, id));
        if (end === "canceled" && !w && existsSync(join(dir, `${id}.ended`))) return;
        await stopSession(cfg, x.io, r.key, id, wins);
        await composeTeardown(x.io, join(dir, `${id}.compose`)).catch((e) => Promise.reject(new Kept(`${r.key}/${id}: services not taken down, so everything is kept: ${e.message}`)));
        if (end === "canceled") {
          if (existsSync(join(dir, `${id}.ended`))) return;
          put(x.io, join(dir, `${id}.ended`), new Date().toISOString());
          return x.io.log(`stopped ${r.key}/${id}: ticket canceled; clone and files kept`);
        }
        const wt = join(dir, id);
        if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Kept(`${wt}/.git is not a directory; left in place`);
        // The session controls its .git (config, filters, commondir), so git checks it sandboxed: read-only, no network, no credentials; tender then deletes without git.
        // A planted filter can block git; the runner's deadline kills its whole process group.
        const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
        const git = (...c: string[]) => write(x.io, [...box, ...GIT, "-c", "status.showUntrackedFiles=all", "-c", "core.commitGraph=false", `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt, ...c]);
        // Pushed means reachable from the real remote (its HEAD, the branch, the PR head) or the base's refs, never the clone's own refs/remotes.
        const pr = forgeOf(r.key).numberOf(existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8") : "");
        const prHead = pr && forgeOf(r.key).headRef(pr);
        const branch = await baseBranch(x.io, r);
        const advertised = await write(x.io, [...GIT, "-C", r.path, "ls-remote", "origin", "HEAD", "refs/heads/*", ...(prHead ? [prHead] : [])]);
        const remote = new Map(advertised.split("\n").map((l) => l.split("\t").reverse() as [string, string]));
        const known = await write(x.io, [...GIT, "-C", r.path, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`]);
        const tips = ["HEAD", `refs/heads/${branch}`, `refs/heads/${agentBranch(id)}`, prHead].map((k) => (k && remote.get(k)) ?? "");
        const pushed = [...new Set([...tips, ...known.split("\n")])].filter((h) => /^[0-9a-f]{40,64}$/.test(h));
        // A remote-tracking ref counts as pushed only while origin advertises it at the same SHA.
        const tracking = (await git("for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes")).split("\n").filter(Boolean).map((l) => l.split(" "));
        const unverified = tracking.filter(([sha, ref]) => remote.get(ref.replace(/^refs\/remotes\/origin\//, "refs/heads/")) !== sha).map(([, ref]) => `--exclude=${ref}`);
        // Grafts survive --no-replace-objects, commondir could move them out of reach, and linked worktrees and submodules are not checked.
        if (["info/grafts", "commondir", "worktrees", "modules"].some((f) => existsSync(join(wt, ".git", f)))) throw new Kept(`${wt} has a graft file, commondir, linked worktree or submodule; left in place`);
        // A fresh clone has no tags (--revision, tagOpt=--no-tags), so any tag, stash or note is the session's own.
        const checks = [["status", "--porcelain", "--ignore-submodules=none"], ["rev-list", "--ignore-missing", "--all", "--not", ...pushed, ...unverified, "--glob=refs/remotes/*"], ["for-each-ref", "--format=%(refname)", "refs/tags", "refs/stash", "refs/notes"], ["refs", "verify"]];
        for (const c of checks) if ((await git(...c)).trim()) throw new Kept(`${wt} has uncommitted, untracked or unpushed work; left in place`);
        // Last before rm, so a repo created during the git checks is still seen.
        let nested: string | undefined;
        try {
          nested = nestedGit(wt);
        } catch (e) {
          nested = `an unreadable path (${(e as Error).message})`;
        }
        if (nested) throw new Kept(`${wt} may hold a nested repository: ${nested}; left in place`);
        // rm never follows symlinks.
        await write(x.io, ["rm", "-rf", "--one-file-system", "--", wt], undefined, SLOW_SECS);
        // After the clone, so a delete that fails keeps the transcripts too.
        for (const p of [...Object.values(AGENTS).map((a) => a.home(join(dir, id))), tmpHome(join(dir, id))]) remove(x.io, p);
        for (const f of readdirSync(dir)) {
          if (f.startsWith(`${id}.`) && lstatSync(join(dir, f), { throwIfNoEntry: false })?.isFile()) remove(x.io, join(dir, f));
        }
      });
    }
  }

  // Read from `wins` each time, so a start, relaunch or stop this pass counts at once.
  const running = (key?: string) => [...wins.keys()].map((n) => n.slice(0, n.lastIndexOf("/"))).filter((k) => Object.hasOwn(cfg.repos, k) && (key === undefined || k === key)).length;
  // A dry pass may run on an unknown window list, where every session would read as dead.
  const room = (key: string) => wins.listed && running() < cfg.maxConcurrent && running(key) < (cfg.repos[key]!.maxConcurrent ?? Infinity);
  // Before new starts, so a session relaunched for PR feedback gets a slot ahead of new work.
  const ready: { s: Source; io: Io; tr: Tracker; t: Ticket }[] = [];
  for (const x of srcs.values()) {
    try {
      for (const t of await reconcileSource(cfg, x.s, x.tr, x.io, wins, state, sessions, room, tenderDir, parks, worker)) ready.push({ ...x, t });
    } catch (e) {
      x.io.log(`source failed: ${(e as Error).message}`);
    }
  }
  await parks.reread();
  const reviewing = await countInReview(cfg, io, srcs, worker);
  if (reviewing && running() < cfg.maxConcurrent && [...reviewing.values()].reduce((a, b) => a + b, 0) < (cfg.maxInReview ?? Infinity)) {
    for (const x of srcs.values()) await step(x.io, "list ready", async () => void ready.push(...(await listReady(x)).map((t) => ({ ...x, t }))));
    // Stable sort: equal priorities keep source order, then tracker order.
    ready.sort((a, b) => byPriority(a.t, b.t));
    // Worktrees and windows are named by bare id, so the same id from two trackers could start either as the other.
    const listers = new Map<string, Map<string, string>>();
    for (const { s, t } of ready) listers.set(t.id, (listers.get(t.id) ?? new Map()).set(s.tracker, s.name));
    // A refused claim still spends the hub's write budget, which renews share; the listing filters what it can see.
    const refusedIn = new Map<string, number>();
    const capped = new Set<string>();
    const limits = worker?.rateLimits?.();
    for (const { s, io: sio, tr, t } of ready) {
      if (running() >= cfg.maxConcurrent || worker?.rateLimits?.() !== limits) break;
      const by = listers.get(t.id)!;
      if (by.size > 1) {
        once(io, `skip ${t.id}: sources ${[...by.values()].join(", ")} of different trackers both list it`);
        continue;
      }
      const repo = t.repo?.toLowerCase() ?? "";
      if (s === NATIVE && (refusedIn.get(repo) ?? 0) >= NATIVE_REFUSALS) {
        if (!capped.has(repo)) sio.log(`${t.repo}: the hub refused ${NATIVE_REFUSALS} hub tasks this pass; the rest wait for the next`);
        capped.add(repo);
        continue;
      }
      let refused = false as boolean;
      await step(sio, `ready ${t.id}`, async () => void (refused = (await startReady(cfg, s, tr, sio, t, wins, running, reviewing, tenderDir, worker)) === true));
      if (refused && s === NATIVE) refusedIn.set(repo, (refusedIn.get(repo) ?? 0) + 1);
    }
  }
}
