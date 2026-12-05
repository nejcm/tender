import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { allowedRepo, repoDir } from "./config/config";
import { fileFindings, unmention } from "./review/findings";
import { AGENTS, agentLabel, recordedAgent, recordedAgentConfig } from "./agents";
import { tmpHome } from "./agents/agent";
import { clearParked, parkPoll, type ParkPoll } from "./session/parked";
import { baseBranch, forgeOf } from "./forges";
import { BadPr } from "./forges/forge";
import { claim, handedOff, nonoRun, scopeUnit, start, stopSession, sweepScopes, windows, winName } from "./session/launcher";
import { MAX_MERGE_BYTES } from "./review/merge";
import { reviewRound } from "./review/round";
export { readReady } from "./review/round";
import { syncPhases } from "./review/phases";
import { composeError, composeTeardown } from "./session/needs";
import { agentPane, deliverAnswer, deliverMessages, deliveryPane, liveStates, nudge, syncQuestion } from "./session/question";
import { lastSay, transcript } from "./ui/tail";
import { adapter, withoutTrackerSecrets } from "./trackers";
import { NATIVE, tenderTracker } from "./trackers/tender";
import type { Worker } from "./node/worker";
import type { Config, Io, Repo, Session, Source, Ticket, TicketComment, Tracker } from "./types";
import { agentBranch, TENDER_DIR, byPriority, clean, excerpt, Kept, GIT, hasLabel, mtime, put, read, readRun, remove, SAFE_ID, SLOW_SECS, once, step, strip, subdirs, SYSTEMD, warned, write } from "./util";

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
export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, labeled = true): Promise<string | undefined> {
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
    const closes = t.hub && adapter(t.hub.system)?.closes?.(t);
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

// Only the source recorded in <ID>.source may act on a worktree.
function workRepo(cfg: Config, s: Source, t: Ticket) {
  const key = allowedRepo(cfg, t.repo);
  if (!key) return;
  const owner = sourceOf(repoDir(cfg, key), t.id);
  return (owner === undefined ? !existsSync(join(repoDir(cfg, key), t.id)) : owner === s.name) ? key : undefined;
}

async function startReady(cfg: Config, s: Source, tr: Tracker, io: Io, t: Ticket, wins: Map<string, string>, running: (key: string) => number, reviewing: Map<string, number>, tenderDir: string, worker: Worker) {
  if (!SAFE_ID.test(t.id)) return;
  const key = allowedRepo(cfg, t.repo);
  if (!key) return;
  const r = cfg.repos[key]!;
  if (wins.has(winName(key, t.id)) || handedOff(repoDir(cfg, key), t.id) || running(key) >= (r.maxConcurrent ?? Infinity) || (reviewing.get(key) ?? 0) >= (r.maxInReview ?? Infinity)) return;
  const owner = sourceOf(repoDir(cfg, key), t.id);
  if (owner !== undefined && owner !== s.name) return io.log(`skip ${t.id}: ${key}/${t.id} belongs to source ${JSON.stringify(owner)}`);
  // Uncached: a transfer must stop new clones and starts at once, not after the listing cache expires.
  const name = await forgeOf(key).canonical(io, key, true);
  if (!name) return;
  if (!forgeOf(key).sameRepo(name, key)) return once(io, `skip ${t.id}: repo ${key} now resolves to ${name} on GitHub, which is not in the tender allowlist`);
  let refused = false as boolean;
  await step(io, `start ${t.id}`, async () => {
    const bounds = await worker.lease({ ...t, repo: key });
    if (bounds === false) return void (refused = true);
    let started = false;
    try {
      const coAuthor = await worker.github(key, t.id);
      started = await start(cfg, s, r, { ...t, repo: key }, tr, io, tenderDir, { ...bounds, coAuthor }, (open) => worker.held(key, t.id, open));
    } finally {
      worker.started(key, t.id);
      if (!started) await worker.release(key, t.id, "session not started").catch((e) => io.log(`release ${t.id} failed: ${e.message}`));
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
  const note = excerpt(pane ? await read(io, ["tmux", "capture-pane", "-p", "-t", pane, "-S", "-20"]).catch(() => "") : "");
  await tr.park(t);
  // The hub comments from the stall event.
  io.event?.("stall", t.repo!, t.id, { quietMinutes: Math.floor((now - at) / 60_000), ...(note && { note }) }, String(at));
  io.event?.("park", t.repo!, t.id, { why: "stall" });
  t.labels = [...(t.labels ?? []), s.needsHumanLabel];
  put(io, file, String(at));
}

// Returns the in-progress tickets whose hub task waits for a node, to start like ready ones.
async function reconcileSource(cfg: Config, s: Source, tr: Tracker, io: Io, wins: Map<string, string>, state: ReturnType<typeof liveStates>, sessions: Map<string, Promise<Session | undefined>>, room: (key: string) => boolean, tenderDir: string, parks: ParkPoll, worker: Worker) {
  const free: Ticket[] = [];
  await step(io, "list in-progress", async () => {
    for (const t of await tr.listInProgress())
      await step(io, `check ${t.id}`, async () => {
        const key = SAFE_ID.test(t.id) && workRepo(cfg, s, t);
        if (!key) return;
        const held = await worker.check({ ...t, repo: key });
        if (held === "free" && !hasLabel(t.labels, s.needsHumanLabel)) free.push(t);
        if (held !== "mine") return clearParked(io, repoDir(cfg, key), t.id);
        const w = { ...t, repo: key };
        const dir = repoDir(cfg, key);
        parks.listed(io, dir, t.id, hasLabel(t.labels, s.needsHumanLabel));
        const parked = hasLabel(t.labels, s.needsHumanLabel) || handedOff(dir, t.id);
        let pr = await forgeOf(key).findPr(key, t.id, io, dir);
        // A PR file that could still become a PR holds back the ended notice for that poll.
        let pending = false;
        if (!pr && !parked)
          await step(io, `open pr ${t.id}`, async () => {
            try {
              await worker.fresh(key, t.id);
              pr = await openPr(cfg.repos[key]!, w, io, dir, cfg.node?.trackerWrites !== "hub");
            } catch (e) {
              pending = !(e instanceof BadPr);
              throw e;
            }
          });
        await step(io, `phases ${t.id}`, () => syncPhases(w, io, dir, !!pr, worker));
        if (pr) {
          // Before the report, while the claim still holds the task.
          if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, io, dir, worker));
          // The hub moves the ticket to review with the report.
          if (!(await worker.report(key, t.id, pr, mergeFile(io, dir, t.id)))) return;
          return io.event?.("review", key, t.id, { pr });
        }
        const ended = join(dir, `${t.id}.ended`);
        const win = wins.get(winName(key, t.id));
        if (win) {
          if (!parked) await step(io, `stall ${t.id}`, () => checkStall(cfg, s, w, tr, io, dir, win, state));
          await step(io, `question ${t.id}`, () => syncQuestion(w, tr, io, dir, join(dir, t.id), (q, round) => worker.ask(key, t.id, q, round)));
          const r = cfg.repos[key]!;
          const unit = scopeUnit(cfg, key, t.id);
          // One read per pass: messages ask from an earlier time than the question's, so theirs covers the answer's.
          let got: Promise<TicketComment[]> | undefined;
          const comments = (since: number) => (got ??= tr.comments(w, since));
          let sent = false;
          await step(io, `message ${t.id}`, async () => void (sent = await deliverMessages(r, w, io, dir, win, unit, () => state(dir, t.id), comments, worker.inbox(key, t.id))));
          // The inbox holds one line: an answer waits a pass behind a message.
          if (sent) return;
          return step(io, `answer ${t.id}`, () => deliverAnswer(r, w, comments, io, dir, win, unit, () => state(dir, t.id), (hash) => worker.answer(key, t.id, hash)));
        }
        // The in-progress listing can lag a close that cleanup already acted on.
        if (parked || pending) return;
        if (existsSync(ended)) {
          const seen = `${ended}@${statSync(ended).mtimeMs}`;
          if (warned.has(seen) || (await tr.closed(t.id, key))) return;
          warned.add(seen);
          return io.log(`${key}/${t.id}: session ended, ticket still in progress; ${tr.restartHint()} to start it again`);
        }
        if ((await tr.closed(t.id, key)) || !(await worker.exited(key, t.id, excerpt(lastMessage(dir, t.id) ?? composeError(join(dir, `${t.id}.compose`)))))) return;
        // The hub comments from the exit (`alert.session_dead`).
        put(io, ended, new Date().toISOString());
      });
  });

  const poll = { cfg, io, tr, wins, state, sessions, room, tenderDir, worker };
  // Retries a final sync that failed when the parent moved to review; a no-op once in sync.
  await step(io, "list in-review", async () => {
    for (const t of await tr.listInReview()) {
      const key = SAFE_ID.test(t.id) && workRepo(cfg, s, t);
      if (!key) continue;
      if ((await worker.check({ ...t, repo: key })) !== "mine") {
        clearParked(io, repoDir(cfg, key), t.id);
        continue;
      }
      const w = { ...t, repo: key };
      const dir = repoDir(cfg, key);
      await step(io, `merge file ${t.id}`, () => worker.sendMerge(key, t.id, mergeFile(io, dir, t.id)));
      const win = wins.get(winName(key, t.id));
      // A hand-off parks too, so its killed window never reads as a finished session for Ready to merge.
      const handoff = handedOff(dir, t.id);
      // checkStall marks w parked, so feedback and auto-merge stop in the same poll.
      if (win && !handoff && !hasLabel(w.labels, s.needsHumanLabel)) await step(io, `stall ${t.id}`, () => checkStall(cfg, s, w, tr, io, dir, win, state));
      parks.listed(io, dir, t.id, hasLabel(w.labels, s.needsHumanLabel));
      const parked = handoff || hasLabel(w.labels, s.needsHumanLabel);
      await step(io, `phases ${t.id}`, () => syncPhases(w, io, dir, true, worker));
      if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, io, dir, worker));
      await reviewRound(poll, w, parked);
    }
  });
  return free;
}

export const worktreeIds = (dir: string) => subdirs(dir).filter((d) => SAFE_ID.test(d));

export const IN_REVIEW_FILE = ".in-review";

// This host's In Review plus Ready to merge tickets per repo, only when a limit is set (else an empty map); undefined if a listing failed.
async function countInReview(cfg: Config, io: Io, srcs: Map<string, { s: Source; io: Io; tr: Tracker }>, worker: Worker) {
  const counts = new Map<string, number>();
  if (cfg.maxInReview === undefined && Object.values(cfg.repos).every((r) => r.maxInReview === undefined)) return counts;
  for (const x of srcs.values()) {
    try {
      for (const t of await x.tr.listInReview(true)) {
        const key = SAFE_ID.test(t.id) && workRepo(cfg, x.s, t);
        if (key && worker.mine(key, t.id)) counts.set(key, (counts.get(key) ?? 0) + 1);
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

/** One poll of `worker`'s hub tasks: each starts only under the hub lease it claims first; with no worker (a dry run) only the local checks run. */
export async function pass(cfg: Config, io: Io, worker?: Worker, tenderDir = TENDER_DIR, state = liveStates()) {
  if ((await io.run(["tmux", "has-session", "-t", `=${cfg.tmuxSession}`])).code !== 0)
    // The server's global env is every window's and any session's `tmux show-environment -g`, so it gets no tracker secret.
    // tmux 3.7+ makes each pane PartOf the server's unit; a server started in tender-run would lose panes on its restart.
    await write(io, [...(SYSTEMD ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--"] : []), "tmux", "new-session", "-d", "-s", cfg.tmuxSession], undefined, undefined, { env: withoutTrackerSecrets() }).catch((e) => io.log(`tmux: ${e.message}`));
  const sessions = new Map<string, Promise<Session | undefined>>();
  const sio = { ...io, log: (m: string) => io.log(`[${NATIVE.name}] ${m}`) };
  const srcs = new Map(worker ? [[NATIVE.name, { s: NATIVE, io: sio, tr: tenderTracker(worker, Object.keys(cfg.repos), sio) }]] : []);
  const wins = await windows(cfg, io);
  // Every start, count and ended notice reads `wins`; an empty map from a failed listing would read as no live sessions.
  if (!wins.listed && !io.dry) return io.log("tmux windows unknown, so this pass is skipped");
  if (wins.listed) await step(io, "sweep scopes", () => sweepScopes(cfg, io));
  const live = () => Object.values(cfg.repos).flatMap((r) => worktreeIds(repoDir(cfg, r.key)).flatMap((t) => (wins.has(winName(r.key, t)) ? [{ win: winName(r.key, t), wid: wins.get(winName(r.key, t))!, wt: join(repoDir(cfg, r.key), t) }] : [])));
  for (const a of Object.values(AGENTS)) await a.passRefresh?.(io, live, () => windows(cfg, io));

  const lists = new Map<string, Promise<Ticket[]>>();
  const parks = parkPoll();
  const listReady = (x: { s: Source; io: Io; tr: Tracker }) => lists.get(x.s.name) ?? lists.set(x.s.name, x.tr.listReady()).get(x.s.name)!;
  for (const r of Object.values(cfg.repos)) {
    const dir = repoDir(cfg, r.key);
    for (const id of worktreeIds(dir)) {
      const x = srcs.get(sourceOf(dir, id) ?? "");
      if (!x) {
        if (worker && !warned.has(join(dir, id))) io.log(`${r.key}/${id}: source ${JSON.stringify(sourceOf(dir, id) ?? "")} in ${id}.source is not configured; left alone`);
        warned.add(join(dir, id));
        continue;
      }
      await step(x.io, `cleanup ${r.key}/${id}`, async () => {
        const end = await x.tr.closed(id, r.key);
        const pending = join(dir, `${id}.claim`);
        if (!end && (wins.has(winName(r.key, id)) || handedOff(dir, id)) && existsSync(pending) && worker!.mine(r.key, id)) {
          // Only a task the hub still holds for this node, so a newer move by a human wins.
          const t = (await x.tr.listInProgress()).find((k) => k.id === id && allowedRepo(cfg, k.repo) === r.key);
          if (t) await claim(x.io, x.tr, pending, { ...t, repo: r.key }).catch((e) => Promise.reject(new Kept(e.message, `${r.key}/${id}: claim: ${e.message}`)));
        }
        if (!end) {
          parks.unlisted(x.io, x.tr, r.key, dir, id);
          return;
        }
        parks.ended(x.io, dir, id);
        if (end === "done") {
          const pr = existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8") : "";
          // Keyed like merge's: a cleanup retried every poll, or after tender's own done, records it once.
          x.io.event?.("done", r.key, id, pr ? { pr } : undefined, pr);
        }
        const w = wins.get(winName(r.key, id));
        if (end === "canceled" && !w && existsSync(join(dir, `${id}.ended`))) return;
        await stopSession(cfg, x.io, r.key, id, wins);
        // A hub cancel is acked only by the holder's proof of exit.
        if (end === "canceled") await worker?.exited(r.key, id);
        await composeTeardown(x.io, join(dir, `${id}.compose`)).catch((e) => Promise.reject(new Kept(`${r.key}/${id}: services not taken down, so everything is kept: ${e.message}`)));
        // The claim row maps the worktree to its task, so it goes only with the worktree.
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
        worker!.drop(r.key, id);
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
      for (const t of await reconcileSource(cfg, x.s, x.tr, x.io, wins, state, sessions, room, tenderDir, parks, worker!)) ready.push({ ...x, t });
    } catch (e) {
      x.io.log(`source failed: ${(e as Error).message}`);
    }
  }
  await parks.reread();
  if (!worker) return;
  const reviewing = await countInReview(cfg, io, srcs, worker);
  if (reviewing && running() < cfg.maxConcurrent && [...reviewing.values()].reduce((a, b) => a + b, 0) < (cfg.maxInReview ?? Infinity)) {
    for (const x of srcs.values()) await step(x.io, "list ready", async () => void ready.push(...(await listReady(x)).map((t) => ({ ...x, t }))));
    // Stable sort: equal priorities keep source order, then tracker order.
    ready.sort((a, b) => byPriority(a.t, b.t));
    // A refused claim still spends the hub's write budget, which renews share; the listing filters what it can see.
    const refusedIn = new Map<string, number>();
    const capped = new Set<string>();
    const limits = worker.rateLimits();
    for (const { s, io: sio, tr, t } of ready) {
      if (running() >= cfg.maxConcurrent || worker.rateLimits() !== limits) break;
      const repo = t.repo?.toLowerCase() ?? "";
      if ((refusedIn.get(repo) ?? 0) >= NATIVE_REFUSALS) {
        if (!capped.has(repo)) sio.log(`${t.repo}: the hub refused ${NATIVE_REFUSALS} hub tasks this pass; the rest wait for the next`);
        capped.add(repo);
        continue;
      }
      let refused = false as boolean;
      await step(sio, `ready ${t.id}`, async () => void (refused = (await startReady(cfg, s, tr, sio, t, wins, running, reviewing, tenderDir, worker)) === true));
      if (refused) refusedIn.set(repo, (refusedIn.get(repo) ?? 0) + 1);
    }
  }
}
