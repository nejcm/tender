import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allowedRepo, repoDir } from "./config/config";
import { fileFindings, unmention } from "./review/findings";
import { AGENTS, type AgentName, agentLabel, authState, BrokenAuth, recordedAgent, recordedAgentConfig } from "./agents";
import { configCache } from "./config/repo-config";
import { tmpHome } from "./agents/agent";
import { clearParked, parkPoll, type ParkPoll } from "./session/parked";
import { baseBranch, forgeOf } from "./forges";
import { BadPr } from "./forges/forge";
import { claim, handedOff, hasRoom, nonoRun, running, scopeUnit, start, stopSession, sweepScopes, takesIntake, windows, winName } from "./session/launcher";
import { MAX_MERGE_BYTES } from "./review/merge";
import { reviewRound } from "./review/round";
import { readPhases, syncPhases } from "./review/phases";
import { composeError, composeTeardown } from "./session/needs";
import { agentPane, deliverAnswer, deliverMessages, deliveryPane, liveStates, nudge, syncQuestion } from "./session/question";
import { lastSay, transcript } from "./ui/tail";
import { withoutTrackerSecrets } from "./trackers/registry";
import { type Grant, hubTicket, NATIVE, tenderTracker, unnamed } from "./node/tender";
import { runTask } from "./session/intake";
import { INTAKE_KIND } from "./protocol";
import type { Worker } from "./node/worker";
import type { Config, HubTracker, Io, Repo, Session, Source, Ticket } from "./types";
import { agentBranch, TENDER_DIR, clean, excerpt, Kept, GIT, hasLabel, mtime, put, read, readRun, remove, SAFE_ID, SLOW_SECS, once, step, strip, subdirs, SYSTEMD, warned, write } from "./util";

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

/** Opens the PR from the session's `.tender/run/pr.md` once per version of that file, labeled `tender`; the URL, or undefined if there is nothing to open (or a dry run). */
export async function openPr(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, fresh: () => Promise<unknown> = async () => {}): Promise<string | undefined> {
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
    const closes = t.hub?.closes;
    const footer = ["---", ...(t.url ? [`Ticket: ${t.url}`] : []), ...(closes ? [closes] : []), `Opened by tender for ${t.id}${a ? ` with ${agentLabel(a.name, a.model)}` : ""}.`].join("\n");
    await fresh();
    const url = await forge.openPr(io, dir, { repo: t.repo, id: t.id, base: await baseBranch(io, r), title, body: `${body ? `${body}\n\n` : ""}${footer}` });
    if (!url) return;
    put(io, mark, hash);
    await forge.label(io, t.repo, url).catch((e) => io.log(`${t.id}: tender label not added: ${(e as Error).message}`));
    return url;
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${t.repo}/${t.id}:pr:${(e as Error).message}`);
  }
}

/** Pushes `agent/<ID>` from the host once per phase the agent marks done, keys recorded in `<ID>.pushed`; a failed push throws and is tried again next pass. */
export async function pushPhases(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, tenderDir: string, worker: Pick<Worker, "fresh">) {
  const phases = readPhases(join(dir, t.id));
  if (!phases) return;
  const file = join(dir, `${t.id}.pushed`);
  const pushed = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
  const due = phases.filter((p) => p.status === "done" && !pushed.has(p.key));
  if (!due.length) return;
  const wt = join(dir, t.id);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${wt}/.git is not a directory`);
  await worker.fresh(t.repo, t.id);
  const ref = `refs/heads/${agentBranch(t.id)}`;
  // The session controls this .git, so the push runs where the session's own would: its sandbox and credential, its pre-push hook.
  const nono = r.sandbox === "nono";
  const box = nono ? nonoRun("tender-push", tenderDir, [["--allow", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
  const env = { ...withoutTrackerSecrets(), ...forgeOf(t.repo).sessionEnv(wt, nono) };
  await write(io, [...box, ...GIT, "-c", `core.hooksPath=${join(wt, ".git", "hooks")}`, `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt, "push", "origin", `${ref}:${ref}`], undefined, undefined, { env });
  for (const p of due) pushed.add(p.key);
  put(io, file, JSON.stringify([...pushed]));
}

const SCAN_CAP = 100_000;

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

// Undefined once started; else why this host gives the grant back.
async function startGrant(cfg: Config, s: Source, tr: HubTracker, io: Io, g: Grant, wins: Map<string, string>, running: (key?: string) => number, reviewing: Map<string, number>, tenderDir: string, worker: Worker) {
  const why = unnamed(g.task);
  if (why) return why;
  // Only an attempt before this grant's makes it a restart.
  const t = hubTicket({ ...g.task, attempts: g.task.attempts - 1 });
  if (!SAFE_ID.test(t.id)) return `${t.id} is not a usable worktree name`;
  const key = allowedRepo(cfg, t.repo);
  if (!key) return `${t.repo} is not served here`;
  const r = cfg.repos[key]!;
  if (wins.has(winName(key, t.id))) return `${key}/${t.id} has a window open`;
  if (handedOff(repoDir(cfg, key), t.id)) return `${key}/${t.id} is handed off`;
  if (running() >= cfg.maxConcurrent || running(key) >= (r.maxConcurrent ?? Infinity) || (reviewing.get(key) ?? 0) >= (r.maxInReview ?? Infinity)) return `${key} is at its cap`;
  const owner = sourceOf(repoDir(cfg, key), t.id);
  if (owner !== undefined && owner !== s.name) return `${key}/${t.id} belongs to source ${JSON.stringify(owner)}`;
  // Uncached: a transfer must stop new clones and starts at once, not after the listing cache expires.
  const name = await forgeOf(key).canonical(io, key, true).catch(() => undefined);
  if (!name) return `${key} does not resolve on its forge`;
  if (!forgeOf(key).sameRepo(name, key)) return once(io, `skip ${t.id}: repo ${key} now resolves to ${name} on GitHub, which is not in the tender allowlist`), `${key} moved to ${name}`;
  const bounds = await worker.hold(key, t.id, g);
  await step(io, `start ${t.id}`, async () => {
    let started = false;
    let broken: AgentName | undefined;
    try {
      const coAuthor = await worker.github(key, t.id);
      started = await start(cfg, s, r, { ...t, repo: key }, tr, io, tenderDir, { ...bounds, coAuthor }, (open) => worker.held(key, t.id, open));
    } catch (e) {
      if (e instanceof BrokenAuth) await worker.waitFor(g.task.id, (broken = e.agent));
      throw e;
    } finally {
      worker.started(key, t.id);
      if (!started) await worker.release(key, t.id, "session not started", broken).catch((e) => io.log(`release ${t.id} failed: ${e.message}`));
    }
    if (started) wins.set(winName(key, t.id), "new");
  });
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
async function checkStall(cfg: Config, s: Source, t: Ticket, tr: HubTracker, io: Io, dir: string, win: string, state: ReturnType<typeof liveStates>) {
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

async function reconcileSource(cfg: Config, s: Source, tr: HubTracker, io: Io, wins: Map<string, string>, state: ReturnType<typeof liveStates>, sessions: Map<string, Promise<Session | undefined>>, room: (key: string) => boolean, tenderDir: string, parks: ParkPoll, worker: Worker) {
  await step(io, "list in-progress", async () => {
    for (const t of await tr.listInProgress())
      await step(io, `check ${t.id}`, async () => {
        const key = SAFE_ID.test(t.id) && workRepo(cfg, s, t);
        if (!key) return;
        if ((await worker.check({ ...t, repo: key })) !== "mine") return clearParked(io, repoDir(cfg, key), t.id);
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
              pr = await openPr(cfg.repos[key]!, w, io, dir, () => worker.fresh(key, t.id));
            } catch (e) {
              pending = !(e instanceof BadPr);
              throw e;
            }
          });
        await step(io, `phases ${t.id}`, () => syncPhases(w, io, dir, !!pr, worker));
        if (!pr && !parked) await step(io, `push ${t.id}`, () => pushPhases(cfg.repos[key]!, w, io, dir, tenderDir, worker));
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
          await step(io, `question ${t.id}`, () => syncQuestion(w, tr, io, dir, join(dir, t.id), (q, round) => worker.ask(key, t.id, q, round), (hash) => worker.answer(key, t.id, hash)));
          const unit = scopeUnit(cfg, key, t.id);
          let sent = false;
          await step(io, `message ${t.id}`, async () => void (sent = await deliverMessages(w, io, dir, win, unit, () => state(dir, t.id), (after) => worker.comments(key, t.id, after), worker.inbox(key, t.id))));
          // The inbox holds one line: an answer waits a pass behind a message.
          if (sent) return;
          return step(io, `answer ${t.id}`, () => deliverAnswer(w, io, dir, win, unit, () => state(dir, t.id), (hash) => worker.answer(key, t.id, hash)));
        }
        // The in-progress listing can lag a close that cleanup already acted on.
        if (parked || pending) return;
        if (existsSync(ended) || (await tr.closed(t.id, key)) || !(await worker.exited(key, t.id, excerpt(lastMessage(dir, t.id) ?? composeError(join(dir, `${t.id}.compose`)))))) return;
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
}

export const worktreeIds = (dir: string) => subdirs(dir).filter((d) => SAFE_ID.test(d));

export const IN_REVIEW_FILE = ".in-review";

// This host's In Review plus Ready to merge tickets per repo, only when a limit is set (else an empty map); undefined if a listing failed.
async function countInReview(cfg: Config, io: Io, x: { s: Source; io: Io; tr: HubTracker }, worker: Worker) {
  const counts = new Map<string, number>();
  if (cfg.maxInReview === undefined && Object.values(cfg.repos).every((r) => r.maxInReview === undefined)) return counts;
  try {
    for (const t of await x.tr.listInReview()) {
      const key = SAFE_ID.test(t.id) && workRepo(cfg, x.s, t);
      if (key && worker.mine(key, t.id)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  } catch (e) {
    x.io.log(`list in-review failed, so no new starts: ${(e as Error).message}`);
    return;
  }
  const f = join(cfg.workspaceRoot, IN_REVIEW_FILE);
  const json = JSON.stringify(Object.fromEntries(counts));
  if (!existsSync(f) || readFileSync(f, "utf8") !== json) put(io, f, json);
  return counts;
}

/** One poll of `worker`'s hub tasks: each starts only under the hub lease it claims first. */
export async function pass(cfg: Config, io: Io, worker: Worker, tenderDir = TENDER_DIR, state = liveStates()) {
  if ((await io.run(["tmux", "has-session", "-t", `=${cfg.tmuxSession}`])).code !== 0)
    // The server's global env is every window's and any session's `tmux show-environment -g`, so it gets no tracker secret.
    // tmux 3.7+ makes each pane PartOf the server's unit; a server started in tender-run would lose panes on its restart.
    await write(io, [...(SYSTEMD ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--"] : []), "tmux", "new-session", "-d", "-s", cfg.tmuxSession], undefined, undefined, { env: withoutTrackerSecrets() }).catch((e) => io.log(`tmux: ${e.message}`));
  worker.newPass();
  worker.auth(authStates(cfg, io));
  const sessions = new Map<string, Promise<Session | undefined>>();
  const x = native(cfg, io, worker);
  const wins = await windows(cfg, io);
  // Every start, count and ended notice reads `wins`; an empty map from a failed listing would read as no live sessions.
  if (!wins.listed) return io.log("tmux windows unknown, so this pass is skipped");
  await step(io, "sweep scopes", () => sweepScopes(cfg, io));
  const live = () => Object.values(cfg.repos).flatMap((r) => worktreeIds(repoDir(cfg, r.key)).flatMap((t) => (wins.has(winName(r.key, t)) ? [{ win: winName(r.key, t), wid: wins.get(winName(r.key, t))!, wt: join(repoDir(cfg, r.key), t) }] : [])));
  for (const a of Object.values(AGENTS)) for (const source of Object.values(a.auth)) await source.passRefresh?.(io, live, () => windows(cfg, io));

  const parks = parkPoll();
  for (const r of Object.values(cfg.repos)) {
    const dir = repoDir(cfg, r.key);
    for (const id of worktreeIds(dir)) {
      if (sourceOf(dir, id) !== NATIVE.name) {
        if (!warned.has(join(dir, id))) io.log(`${r.key}/${id}: ${id}.source does not name ${JSON.stringify(NATIVE.name)}; left alone`);
        warned.add(join(dir, id));
        continue;
      }
      await step(x.io, `cleanup ${r.key}/${id}`, async () => {
        const end = await x.tr.closed(id, r.key);
        const pending = join(dir, `${id}.claim`);
        if (!end && (wins.has(winName(r.key, id)) || handedOff(dir, id)) && existsSync(pending) && worker.mine(r.key, id)) {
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
        if (end === "canceled") await worker.exited(r.key, id);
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
        worker.drop(r.key, id);
      });
    }
  }

  const room = (key: string) => hasRoom(cfg, wins, key, worker.intakeRuns());
  // Before new starts, so a session relaunched for PR feedback gets a slot ahead of new work.
  await reconcileSource(cfg, x.s, x.tr, x.io, wins, state, sessions, room, tenderDir, parks, worker).catch((e) => x.io.log(`source failed: ${(e as Error).message}`));
  await parks.reread();
  const reviewing = await countInReview(cfg, io, x, worker);
  if (reviewing) await pull(cfg, x, worker, wins, reviewing, tenderDir);
}

// What a claim-next may grant this host: up to its free slots (an intake run in flight holds one), in the repos that resolve on their forge (cached), so an outage grants nothing to give back; sessions only in repos below their own caps, up to each capped repo's free slots. Intake work comes in every repo, unless a repo runs with no sandbox; with no room for a session, only intake work.
async function ask(cfg: Config, io: Io, wins: Map<string, string>, reviewing: Map<string, number>, worker: Worker) {
  const free = cfg.maxConcurrent - running(wins) - worker.intakeRuns();
  if (free <= 0) return;
  const intake = takesIntake(cfg);
  const keys: string[] = [];
  for (const key of Object.keys(cfg.repos)) if (forgeOf(key).sameRepo((await forgeOf(key).canonical(io, key)) ?? "", key)) keys.push(key);
  const hostFull = [...reviewing.values()].reduce((a, b) => a + b, 0) >= (cfg.maxInReview ?? Infinity);
  const open = hostFull ? [] : keys.filter((k) => running(wins, k) < (cfg.repos[k]!.maxConcurrent ?? Infinity) && (reviewing.get(k) ?? 0) < (cfg.repos[k]!.maxInReview ?? Infinity));
  if (!open.length) return intake && keys.length ? { max: free, repos: keys, kinds: [INTAKE_KIND], intake } : undefined;
  const repos = intake ? keys : open;
  const limits = Object.fromEntries(repos.flatMap((k) => (!open.includes(k) ? [[k, 0]] : cfg.repos[k]!.maxConcurrent === undefined ? [] : [[k, cfg.repos[k]!.maxConcurrent! - running(wins, k)]])));
  return { max: free, repos, ...(Object.keys(limits).length && { limits }), intake };
}

// Starts each grant, giving back (and logging why) those never tried; the host's pulls pass over every one not started. Answers how many started.
async function startAll(cfg: Config, x: Native, worker: Worker, grants: Grant[], wins: Map<string, string>, reviewing: Map<string, number>, tenderDir: string) {
  let started = 0;
  const busy = () => running(wins) + worker.intakeRuns();
  const run = (signal: AbortSignal, cap: (secs: number) => number): Io => ({ ...x.io, run: async (a, c, s = 60, o) => x.io.run(a, c, cap(s), { ...o, signal }) });
  for (const g of grants) {
    const open = wins.size;
    const intake = g.task.kind === INTAKE_KIND;
    // A throw escapes startGrant only before its claim is held, so the grant is still this host's to give back.
    const why = intake
      ? await Promise.resolve()
          .then(() => (busy() < cfg.maxConcurrent ? worker.intake(g, (root, signal, cap) => runTask(cfg, run(signal, cap), tenderDir, g.task, g.state, undefined, root)) : "this host is at its cap"))
          .catch((e: Error) => `start failed: ${e.message}`)
      : await startGrant(cfg, x.s, x.tr, x.io, g, wins, (key) => (key === undefined ? busy() : running(wins, key)), reviewing, tenderDir, worker).catch((e: Error) => `start failed: ${e.message}`);
    if (intake ? !why : wins.size > open) {
      started++;
      continue;
    }
    if (why) x.io.log(`gave back ${g.task.id}: ${why}`), await worker.giveBack(g, why);
    worker.passOver(g.task.id);
  }
  return started;
}

// A grant not started is passed over until the next pass, so a task this host cannot start never holds a slot from the next.
const PULLS = 3;
async function pull(cfg: Config, x: Native, worker: Worker, wins: Map<string, string>, reviewing: Map<string, number>, tenderDir: string) {
  for (let i = 0; i < PULLS; i++) {
    const o = await ask(cfg, x.io, wins, reviewing, worker);
    if (!o) return;
    const grants = await worker.next(o);
    if (!grants.length || (await startAll(cfg, x, worker, grants, wins, reviewing, tenderDir)) === grants.length) return;
  }
}

// Each agent this host's runner config or a repo config it has read names, as `authState` reads it.
function authStates(cfg: Config, io: Io) {
  const used = new Set<AgentName>(Object.keys(cfg.agentAuth ?? {}) as AgentName[]);
  if (cfg.judge) used.add(cfg.judge.agent);
  for (const r of Object.values(cfg.repos)) {
    const c = configCache.get(r.key)?.config;
    if (c) used.add(c.agent);
    for (const t of c?.types ?? []) if (t.agent) used.add(t.agent.name);
  }
  return Object.fromEntries([...used].map((a) => [a, authState(cfg, io, a)]));
}

type Native = { s: Source; io: Io; tr: HubTracker };
const native = (cfg: Config, io: Io, worker: Worker): Native => {
  const sio = { ...io, log: (m: string) => io.log(`[${NATIVE.name}] ${m}`) };
  return { s: NATIVE, io: sio, tr: tenderTracker(worker, Object.keys(cfg.repos), sio) };
};

/** Between passes: waits up to `wait` s on the hub for work while this host has a free slot, and starts what it grants inside `locked`. */
export async function idle(cfg: Config, io: Io, worker: Worker, wait: number, tenderDir = TENDER_DIR, locked: (f: () => Promise<void>) => Promise<void> = (f) => f()) {
  const until = Date.now() + wait * 1000;
  // A new tracker each time: its listing is cached, and the in-review count must be read after the wait.
  const slots = async () => {
    const x = native(cfg, io, worker);
    const wins = await windows(cfg, io);
    const reviewing = wins.listed ? await countInReview(cfg, io, x, worker) : undefined;
    return reviewing && { x, wins, reviewing };
  };
  let started = 0;
  const giveBack = (grants: Grant[], why: string) => Promise.all(grants.map((g) => (io.log(`gave back ${g.task.id}: ${why}`), worker.giveBack(g, why))));
  try {
    const now = await slots();
    const o = now && (await ask(cfg, io, now.wins, now.reviewing, worker));
    const grants = o ? await worker.next({ ...o, wait }) : [];
    if (grants.length)
      await locked(async () => {
        const fresh = await slots();
        if (!fresh) return void (await giveBack(grants, "free slots unknown"));
        started = await startAll(cfg, fresh.x, worker, grants, fresh.wins, fresh.reviewing, tenderDir);
      }).catch(async (e: Error) => {
        // Only the lock or the slot read throws here (startAll never does), so no grant was tried.
        await giveBack(grants, `pass lock: ${e.message}`);
        throw e;
      });
  } finally {
    // Nothing started (a throw, a refusal, an unreachable hub, no free slot, a grant given back) waits out the rest, so the loop never spins; a refused token goes straight to its shutdown.
    if (!started && !worker.refusedToken() && Date.now() < until) await Bun.sleep(until - Date.now());
  }
}
