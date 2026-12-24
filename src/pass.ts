import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { allowedRepo, repoDir } from "./config/config";
import { fileFindings, unmention } from "./review/findings";
import { AGENTS, type AgentName, agentLabel, authState, BrokenAuth, endWait, pauseAgent, recordedAgent, recordedAgentConfig } from "./agents";
import { configCache } from "./config/repo-config";
import { tmpHome } from "./agents/agent";
import { readKey } from "./agents/api-key";
import { clearParked, parkPoll, setParked, type ParkPoll } from "./session/parked";
import { baseBranch, forgeOf } from "./forges";
import { BadPr } from "./forges/forge";
import { claim, restart, start } from "./session/launcher";
import { nonoRun, secretNames, withoutSessionSecrets } from "./session/grants";
import { dropLogins, handedOff, hasRoom, running, scopeUnit, setAside, stopSession, sweepScopes, takesIntake, waitingFile, windows, winName } from "./session/windows";
import { MAX_MERGE_BYTES } from "./review/merge";
import { readPhases, syncPhases } from "./review/phases";
import { composeError, composeTeardown } from "./session/needs";
import { dispose, KeptClone } from "./session/dispose";
import { agentPane, commentsBeforePr, deliverAnswer, deliverMessages, deliveryPane, givenComments, liveStates, notesFrame, nudge, prWritten, stillWaits, syncQuestion, takeAnswer, unstarted } from "./session/question";
import { lastFailure, lastSay, stamp } from "./ui/tail";
import { type Grant, hubTicket, NATIVE, tenderTracker, unnamed } from "./node/tender";
import { runTask } from "./session/intake";
import { isOpen, nextChange } from "./start-window";
import { INTAKE_KIND, MAX_NOTES_ARTIFACT, MAX_PAUSE } from "./protocol";
import type { Worker } from "./node/worker";
import type { Config, HubTracker, Io, NotifyAbout, Repo, Source, Ticket } from "./types";
import { fault, reporting } from "./warnings";
import { exitLines, noteExcerpt, paneText, redactedFirstLine } from "./redact";
import { agentBranch, TENDER_DIR, clean, Kept, GIT, hasLabel, localGit, mtime, put, read, readRun, remove, removeTree, SAFE_ID, once, step, strip, subdirs, SYSTEMD, warned, write } from "./util";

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
    if (!(await read(io, [...GIT, ...forge.gitAuth, "-C", r.path, "ls-remote", "origin", `refs/heads/${branch}`])).trim()) throw bad(`${branch} is not pushed`);
    const a = recordedAgentConfig(dir, t.id);
    const closes = t.hub?.closes;
    const lines = [...(t.url ? [`Ticket: ${t.url}`] : []), ...(closes ? [closes] : []), ...(r.attribution ? [`Opened by tender for ${t.id}${a ? ` with ${agentLabel(a.name, a.model)}` : ""}.`] : [])];
    const footer = lines.length ? ["---", ...lines].join("\n") : "";
    await fresh();
    const url = await forge.openPr(io, dir, { repo: t.repo, id: t.id, base: await baseBranch(io, r), title, body: body && footer ? `${body}\n\n${footer}` : body || footer });
    if (!url) return;
    put(io, mark, hash);
    await forge.label(io, t.repo, url).catch((e) => io.log(`${t.id}: tender label not added: ${(e as Error).message}`));
    return url;
  } catch (e) {
    throw e instanceof Kept ? e : new Kept((e as Error).message, `${t.repo}/${t.id}:pr:${(e as Error).message}`);
  }
}

/** Pushes `agent/<ID>` from the host once per phase the agent marks done while the clone has commits beyond the base branch, keys recorded in `<ID>.pushed`; a failed push throws and is tried again next pass. */
export async function pushPhases(r: Repo, t: Ticket & { repo: string }, io: Io, dir: string, tenderDir: string, worker: Pick<Worker, "fresh">, secrets: string[]) {
  const phases = readPhases(join(dir, t.id));
  if (!phases) return;
  const file = join(dir, `${t.id}.pushed`);
  const pushed = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
  const due = phases.filter((p) => p.status === "done" && !pushed.has(p.key));
  if (!due.length) return;
  const wt = join(dir, t.id);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${wt}/.git is not a directory`);
  const ref = `refs/heads/${agentBranch(t.id)}`;
  const nono = r.sandbox === "nono";
  const objects = join(r.path, ".git", "objects");
  const pinned = [`--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt];
  // The session controls this .git, so on nono lanes git reads it read-only, with no network or credentials; a branch with nothing beyond the base would only leave an empty agent/<ID> on the remote.
  // Only the base clone's tip counts: the clone's other refs/remotes may be stale, and a missing base means push.
  const base = (await read(io, [...GIT, "-C", r.path, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${await baseBranch(io, r)}`])).trim();
  const check = nono ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", objects]]) : [];
  // C locale, so git's errors and the pre-push hook read the same whatever locale the runner inherited.
  const hostEnv = { ...Object.fromEntries(Object.entries(withoutSessionSecrets(secrets)).filter(([k]) => !k.startsWith("LC_"))), LC_ALL: "C" };
  const ahead = (await read(io, [...check, ...GIT, "-c", "core.commitGraph=false", ...pinned, "rev-list", "-n", "1", ref, ...(base ? ["--not", base] : [])], undefined, undefined, { env: localGit(hostEnv) })).trim();
  if (ahead) {
    await worker.fresh(t.repo, t.id);
    // The push runs where the session's own would: its sandbox and credential, its pre-push hook.
    const box = nono ? nonoRun("tender-push", tenderDir, [["--allow", wt], ["--read", objects]]) : [];
    const env = { ...hostEnv, ...forgeOf(t.repo).sessionEnv(wt, nono) };
    await write(io, [...box, ...GIT, "-c", `core.hooksPath=${join(wt, ".git", "hooks")}`, ...pinned, "push", "origin", `${ref}:${ref}`], undefined, undefined, { env });
  }
  for (const p of due) pushed.add(p.key);
  put(io, file, JSON.stringify([...pushed]));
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
  if (running() >= cfg.maxConcurrent || running(key) >= (r.maxConcurrent ?? Infinity) || (!g.task.feedback && ((reviewing.get(key) ?? 0) >= (r.maxInReview ?? Infinity) || [...reviewing.values()].reduce((a, b) => a + b, 0) >= (cfg.maxInReview ?? Infinity)))) return `${key} is at its cap`;
  if (!g.task.feedback && !isOpen(cfg.startWindow, Date.now())) return "outside the start window";
  const owner = sourceOf(repoDir(cfg, key), t.id);
  if (owner !== undefined && owner !== s.name) return `${key}/${t.id} belongs to source ${JSON.stringify(owner)}`;
  // Uncached: a transfer must stop new clones and starts at once, not after the listing cache expires.
  const name = await forgeOf(key).canonical(io, key, true).catch(() => undefined);
  if (!name) return `${key} does not resolve on its forge`;
  if (!forgeOf(key).sameRepo(name, key)) return once(io, `skip ${t.id}: repo ${key} now resolves to ${name} on GitHub, which is not in the tender allowlist`), `${key} moved to ${name}`;
  const bounds = await worker.hold(key, t.id, g);
  await step(io, `start ${t.id}`, async () => {
    let started = false;
    let held: { broken: AgentName } | { paused: AgentName } | undefined;
    let parked: string | undefined;
    const wt = join(repoDir(cfg, key), t.id);
    try {
      const coAuthor = await worker.github(key, t.id);
      const notes = t.attempted ? await worker.notes(key, t.id) : undefined;
      launchValues.set(wt, secretValues(cfg));
      started = await start(cfg, s, r, { ...t, repo: key }, tr, io, tenderDir, { ...bounds, coAuthor }, (open) => worker.held(key, t.id, open), g.task.feedback ?? undefined, notes && notesFrame(notes, t.id), g.comments_after);
      // The launch script reads the files after start returns, once its services are up.
      if (started) launchValues.set(wt, secretValues(cfg, wt));
    } catch (e) {
      // Before the release, so it binds to this attempt.
      fault(io, e instanceof KeptClone ? "clone_cleanup" : "session_start", key, t.id, e);
      if (e instanceof BrokenAuth) {
        await worker.waitFor(g.task.id, e.agent);
        held = e.until === undefined ? { broken: e.agent } : { paused: e.agent };
      } else if (e instanceof KeptClone) {
        parked = e.reason;
      }
      throw e;
    } finally {
      worker.started(key, t.id);
      if (!started) {
        launchValues.delete(wt);
        const ok = await worker.release(key, t.id, parked ?? "session not started", parked ? { park: true } : held).catch((e) => (io.log(`release ${t.id} failed: ${e.message}`), false));
        if (parked && ok) {
          setParked(io, repoDir(cfg, key), t.id, parked);
          io.event?.("park", key, t.id, { why: parked }, undefined, { title: t.title, url: t.url });
        }
      }
    }
    if (!started) return;
    wins.set(winName(key, t.id), "new");
    if (!g.task.feedback) reviewing.set(key, (reviewing.get(key) ?? 0) + 1);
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

// A session keeps the values its launch exported after the files are replaced; memory only, so a runner restart forgets them.
const launchValues = new Map<string, string[]>();

// No shape catches a repo secret's own value, which a sandbox "none" session holds in its env and can read from any repo's file, nor a URL value's password printed alone.
function secretValues(cfg: Config, wt?: string) {
  const now = [...new Set(Object.values(cfg.repos).flatMap((r) => Object.values(r.secrets).map((s) => s.file)))].flatMap((file) => {
    const v = readKey(file);
    const password = v && /^[a-z][a-z0-9+.-]*:\/\/[^/?#:@]*:([^/?#]+)@/i.exec(v)?.[1];
    return v ? [v, ...(password ? [password] : [])] : [];
  });
  return [...new Set([...now, ...((wt && launchValues.get(wt)) || [])])];
}

// The workspace and base clones may sit outside the home directory under a path that names the user or host.
const noteDirs = (cfg: Config, io: Io): [string, string][] => [[io.home, "~"], ...Object.values(cfg.repos).map((r): [string, string] => [r.path, `<${r.key} clone>`]), [cfg.workspaceRoot, "<workspaceRoot>"], [cfg.reposRoot, "<reposRoot>"]];

// The launch script's pane history, agent-written as a stall note is, then its exit status.
function exitNote(dir: string, id: string, values: string[]) {
  try {
    return exitLines(readFileSync(join(dir, `${id}.exit`), "utf8"), values) || undefined;
  } catch {
    return undefined;
  }
}

function reported(dir: string, id: string) {
  const wt = join(dir, id);
  try {
    const a = recordedAgentConfig(dir, id);
    const since = mtime(`${wt}.sh`) ?? mtime(wt) ?? 0;
    const f = a && lastFailure(wt, a.name, since);
    return f && { ...f, agent: a.name, model: a.model, since };
  } catch {
    return undefined;
  }
}

// The provider error the session's transcript ends on; its CLI then waits at the prompt, holding its slot, or has exited.
function failureOf(dir: string, id: string) {
  const f = reported(dir, id);
  return f?.waitingSince === undefined ? f : undefined;
}

function waitOf(dir: string, id: string) {
  const f = reported(dir, id);
  return f?.waitingSince === undefined || f.until === undefined ? undefined : { ...f, until: f.until, waitingSince: f.waitingSince };
}

// The other causes' pauses clear within minutes, so an alert would be noise.
const pausedEvent = (io: Io, t: Ticket & { repo: string }, { agent, cause }: Pick<NonNullable<ReturnType<typeof reported>>, "agent" | "cause">, about: NotifyAbout) => (end: number) => {
  if (cause === "quota" || cause === "auth") io.event?.("agent-paused", t.repo, t.id, { agent, cause, until: end }, `${agent}:${end}`, about);
};

// Pauses the agent while a session of it waits for its usage limit, until the session goes on; one that died waiting leaves its pause to run out.
function syncWait(cfg: Config, io: Io, t: Ticket & { repo: string }, dir: string, open: boolean, pr: string | undefined) {
  const session = winName(t.repo, t.id);
  const f = waitOf(dir, t.id);
  if (!f) return void endWait(cfg, io, session);
  // Capped from the notice, not from now, so a restarted runner reaches the same end.
  const until = Math.min(f.until, f.waitingSince + MAX_PAUSE);
  if (!open || until <= Date.now()) return;
  once(io, `wait ${t.id}: ${f.agent} ${f.cause} until ${new Date(f.until).toISOString()}`, `${session}:wait:${f.waitingSince}`);
  pauseAgent(cfg, io, f.agent, f.cause, until, f.since, pausedEvent(io, t, f, { title: t.title, url: t.url, ...(pr && { pr }) }), { session, since: f.waitingSince });
}

// Pauses the agent per its cause, so the hub hears it and this host gives that agent's tasks back until then; the exit sends the same end.
function stopped(cfg: Config, io: Io, t: Ticket & { repo: string }, f: NonNullable<ReturnType<typeof failureOf>>, about: NotifyAbout) {
  io.log(`stop ${t.id}: ${f.agent} ${f.cause}`);
  const until = pauseAgent(cfg, io, f.agent, f.cause, f.until, f.since, pausedEvent(io, t, f, about));
  return { cause: f.cause, until, agent: f.agent, model: f.model };
}

// Agent-written: read pinned, stripped, and cut to the head so its JSON, at most 2 characters per one kept, fits the hub's cap.
async function storeNotes(worker: Worker, key: string, dir: string, id: string) {
  const text = readRun(join(dir, id), "handoff.md", MAX_NOTES_ARTIFACT);
  const handoff = [...(text ?? "").split("\n").map((l) => strip(l).trimEnd()).join("\n").trim()].slice(0, MAX_NOTES_ARTIFACT / 2 - 16).join("");
  if (handoff) await worker.attach(key, id, "notes", { handoff });
}

export const RESUME = "If a command is hung (no output and no progress), stop it; a long review or test run that is progressing can keep going. If you are blocked, ask in .tender/run/question.md.";

// Transcript writes, not tmux activity: the agent's spinner redraws the pane while it is busy, even when stuck.
// One resume prompt half way (`<ID>.resumed`, kept until it stops working); `<ID>.stall` holds the stamp reported, so one stall gets one comment.
// True when the prompt went through `.tender/run/inbox`.
async function checkStall(cfg: Config, s: Source, t: Ticket, tr: HubTracker, io: Io, dir: string, win: string, state: ReturnType<typeof liveStates>, about?: NotifyAbout) {
  const now = Date.now();
  const wt = join(dir, t.id);
  const started = mtime(`${wt}.sh`) ?? mtime(wt) ?? now;
  const limit = cfg.repos[t.repo!]!.stallMinutes * 60_000;
  const quiet = (since: number, ms = limit) => now - since >= ms;
  const resumed = join(dir, `${t.id}.resumed`);
  if (!quiet(started, limit / 2)) return;
  const agent = recordedAgent(dir, t.id);
  const live = await state(dir, t.id, now, true);
  const silent = unstarted(agent, live);
  if (live !== "working" && !silent) return void remove(io, resumed);
  const at = Math.max(started, stamp(wt, agent, io.home, started) ?? 0, waitOf(dir, t.id)?.until ?? 0);
  if (!/^@\d+$/.test(win)) return;
  if (!quiet(at)) {
    if (silent || !quiet(at, limit / 2) || existsSync(resumed)) return;
    const pane = await deliveryPane(io, agent, win, `${wt}.sh`, scopeUnit(cfg, t.repo!, t.id)).catch(() => undefined);
    if (pane === undefined) return;
    put(io, resumed, String(now));
    io.log(`resume ${t.id}: no activity for ${Math.floor((now - at) / 60_000)} min`);
    await nudge(io, t.id, wt, pane, RESUME);
    return pane === null;
  }
  const file = join(dir, `${t.id}.stall`);
  if (existsSync(file) && readFileSync(file, "utf8").trim() === String(at)) return;
  // The launcher's own pane only: a human's split may hold secrets.
  const pane = await agentPane(io, win, `${wt}.sh`).catch(() => undefined);
  const rows = pane ? await read(io, ["tmux", "capture-pane", "-J", "-p", "-t", pane, "-S", "-20"]).catch(() => "") : "";
  const note = noteExcerpt(paneText(rows), secretValues(cfg, wt), noteDirs(cfg, io));
  await tr.park(t);
  // The hub comments from the stall event.
  io.event?.("stall", t.repo!, t.id, { quietMinutes: Math.floor((now - at) / 60_000), ...(note && { note }) }, String(at));
  io.event?.("park", t.repo!, t.id, { why: "stall" }, undefined, about);
  t.labels = [...(t.labels ?? []), s.needsHumanLabel];
  put(io, file, String(at));
}

// The sessions stopped while their question waits whose claims this node still holds.
const waitingClaims = (cfg: Config, worker: Worker) =>
  Object.keys(cfg.repos).flatMap((key) => {
    const dir = repoDir(cfg, key);
    return worktreeIds(dir).flatMap((id) => (existsSync(waitingFile(dir, id)) && worker.holds(key, id) ? [{ key, id }] : []));
  });

// `<ID>.waiting` goes first: a crash before the stop leaves a live window, which the next pass stops or keeps; the other order would report the session dead.
async function releaseSlot(cfg: Config, t: Ticket & { repo: string }, io: Io, dir: string, wins: Map<string, string>, worker: Worker, state: ReturnType<typeof liveStates>) {
  const after = cfg.releaseWaitingAfter;
  const full = () => waitingClaims(cfg, worker).filter((x) => x.key !== t.repo || x.id !== t.id).length >= cfg.maxConcurrent;
  if (after === undefined || full() || !(await stillWaits(dir, t.id, after * 60_000, () => state(dir, t.id), (askId) => worker.answer(t.repo, t.id, askId)))) return;
  put(io, waitingFile(dir, t.id), new Date().toISOString());
  await stopSession(cfg, io, t.repo, t.id, wins);
  io.log(`stopped ${t.repo}/${t.id}: its question waits for an answer; claim and clone kept`);
}

// The stopped sessions whose answer is here but found no free slot at their last pass; one that failed to restart for another reason holds no slot back.
const queued = new Set<string>();

// `<ID>.waiting` goes last: until then a crash or a failed launch is tried again next pass.
async function restartAnswered(cfg: Config, t: Ticket & { repo: string }, io: Io, dir: string, wins: Map<string, string>, tenderDir: string, worker: Worker) {
  const { repo: key, id } = t;
  const win = winName(key, id);
  queued.delete(win);
  if (!(await takeAnswer(io, dir, id, (askId) => worker.answer(key, id, askId)))) return;
  const host = cfg.repos[key]!;
  const agent = recordedAgent(dir, id);
  const auth = agent && authState(cfg, io, agent, host.sandbox === "nono");
  if (auth?.status === "broken" || auth?.status === "paused") throw new Kept(new BrokenAuth(agent!, auth.reason!, auth.until).message, `${win}:restart:${auth.until ?? auth.reason}`);
  if (!hasRoom(cfg, wins, key, worker.intakeRuns())) return void queued.add(win);
  await restart(cfg, io, host, id, tenderDir, (open) => worker.resumed(key, id, open), () => worker.seated(key, id));
  launchValues.set(join(dir, id), secretValues(cfg, join(dir, id)));
  wins.set(win, "new");
  remove(io, waitingFile(dir, id));
  io.log(`restarted ${win}: its question is answered`);
}

async function reconcileSource(cfg: Config, s: Source, tr: HubTracker, io: Io, wins: Map<string, string>, state: ReturnType<typeof liveStates>, tenderDir: string, parks: ParkPoll, worker: Worker) {
  await step(io, "list in-progress", async () => {
    for (const t of await reporting(io, "source_pass", Object.keys(cfg.repos)[0]!, "-", () => tr.listInProgress()))
      await step(io, `check ${t.id}`, async () => {
        const key = SAFE_ID.test(t.id) && workRepo(cfg, s, t);
        if (!key) return;
        if ((await worker.check({ ...t, repo: key })) !== "mine") {
          if (worker.mine(key, t.id) && hasLabel(t.labels, s.needsHumanLabel)) return parks.listed(io, key, repoDir(cfg, key), t.id, true);
          return clearParked(io, repoDir(cfg, key), t.id);
        }
        const w = { ...t, repo: key };
        const dir = repoDir(cfg, key);
        parks.listed(io, key, dir, t.id, hasLabel(t.labels, s.needsHumanLabel));
        const parked = hasLabel(t.labels, s.needsHumanLabel) || handedOff(dir, t.id);
        let pr: string | undefined;
        try {
          pr = await forgeOf(key).findPr(key, t.id, io, dir);
        } finally {
          await step(io, `usage limit ${t.id}`, async () => syncWait(cfg, io, w, dir, wins.has(winName(key, t.id)), pr));
        }
        // A PR file that could still become a PR holds back the ended notice for that poll.
        let pending = false;
        // Read once: a file written after the comments check below waits for the next poll's.
        const written = prWritten(dir, t.id);
        let held = false;
        const open = wins.get(winName(key, t.id));
        if (written && open && (!pr || t.round))
          await step(io, `comments ${t.id}`, async () => {
            held = true;
            held = await commentsBeforePr(t.id, io, dir, open, scopeUnit(cfg, key, t.id), () => state(dir, t.id), (after) => worker.comments(key, t.id, after));
          });
        if (!pr && !parked && !t.round && !held)
          await step(io, `open pr ${t.id}`, async () => {
            try {
              pr = await openPr(cfg.repos[key]!, w, io, dir, () => worker.fresh(key, t.id));
            } catch (e) {
              pending = !(e instanceof BadPr);
              throw e;
            }
          });
        await step(io, `phases ${t.id}`, () => syncPhases(w, io, dir, !!pr, worker));
        if (!pr && !parked) await step(io, `push ${t.id}`, () => pushPhases(cfg.repos[key]!, w, io, dir, tenderDir, worker, secretNames(cfg)));
        // A feedback round ends when the agent writes pr.md again, after its push.
        const round = !!t.round && !written;
        if (pr && !round && !held) {
          // Before the report, while the claim still holds the task.
          if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, io, dir, worker));
          await step(io, `notes ${t.id}`, () => storeNotes(worker, key, dir, t.id));
          // The hub moves the ticket to review with the report.
          if (!(await worker.report(key, t.id, pr, mergeFile(io, dir, t.id), givenComments(dir, t.id)))) return;
          return io.event?.("review", key, t.id, { pr });
        }
        const ended = join(dir, `${t.id}.ended`);
        const live = !parked && wins.has(winName(key, t.id)) ? failureOf(dir, t.id) : undefined;
        const about = { title: t.title, url: t.url, ...(pr && { pr }) };
        const failure = live && stopped(cfg, io, w, live, about);
        if (failure) await stopSession(cfg, io, key, t.id, wins);
        const win = wins.get(winName(key, t.id));
        if (win) {
          let sent = false;
          if (!parked) await step(io, `stall ${t.id}`, async () => void (sent = (await checkStall(cfg, s, w, tr, io, dir, win, state, about)) === true));
          await step(io, `question ${t.id}`, () => syncQuestion(w, tr, io, dir, join(dir, t.id), (q, round) => worker.ask(key, t.id, q, round), (askId) => worker.answer(key, t.id, askId), about, cfg.notifyQuestion && ((q) => redactedFirstLine(q, secretValues(cfg, join(dir, t.id))))));
          // The inbox holds one line: a message waits a pass behind a resume prompt, an answer behind either.
          if (sent) return;
          const unit = scopeUnit(cfg, key, t.id);
          await step(io, `message ${t.id}`, async () => void (sent = await deliverMessages(w, io, dir, win, unit, (raw) => state(dir, t.id, undefined, raw), (after) => worker.comments(key, t.id, after), worker.inbox(key, t.id), !pr)));
          if (sent) return;
          await step(io, `answer ${t.id}`, () => deliverAnswer(w, io, dir, win, unit, () => state(dir, t.id), (askId) => worker.answer(key, t.id, askId), !pr));
          if (pr || pending || held || handedOff(dir, t.id)) return;
          return step(io, `waiting ${t.id}`, () => releaseSlot(cfg, w, io, dir, wins, worker, state));
        }
        if (pending || handedOff(dir, t.id)) return;
        if (existsSync(waitingFile(dir, t.id))) return step(io, `restart ${t.id}`, () => reporting(io, "session_start", key, t.id, () => restartAnswered(cfg, w, io, dir, wins, tenderDir, worker)));
        // The in-progress listing can lag a close that cleanup already acted on.
        if (parked) return;
        if (existsSync(ended) || (await tr.closed(t.id, key))) return;
        await step(io, `notes ${t.id}`, () => storeNotes(worker, key, dir, t.id));
        const dead = failure ? undefined : failureOf(dir, t.id);
        const ending = failure || (dead && stopped(cfg, io, w, dead, about));
        const said = lastMessage(dir, t.id);
        const values = secretValues(cfg, join(dir, t.id));
        const composed = said === undefined ? composeError(join(dir, `${t.id}.compose`)) : undefined;
        const exited = said === undefined && composed === undefined ? exitNote(dir, t.id, values) : undefined;
        const launch = composed ?? exited;
        // exitLines took the values out already; a second pass could match inside its `[redacted]`.
        const note = noteExcerpt(said ?? launch, exited === undefined ? values : [], noteDirs(cfg, io));
        if (!(await worker.exited(key, t.id, note, ending))) return;
        if (launch && note) io.log(`${t.id}: session ended before its agent said anything: ${clean(note, Infinity).slice(-500)}`);
        dropLogins(io, join(dir, t.id));
        // The hub comments from the exit (`alert.session_dead`).
        put(io, ended, new Date().toISOString());
        launchValues.delete(join(dir, t.id));
      });
  });
}

// For status, once per kind of close; a failed PR lookup is retried at the next cleanup.
async function recordClose(io: Io, repo: string, dir: string, id: string, ended: "done" | "completed" | "canceled" | "deleted") {
  const end = ended === "completed" ? "done" : ended;
  const f = join(dir, `${id}.closed`);
  const was = existsSync(f) ? readFileSync(f, "utf8") : undefined;
  if (was === end || (was === "merged" && end === "done")) return;
  const n = end === "done" && existsSync(join(dir, `${id}.pr`)) && forgeOf(repo).numberOf(readFileSync(join(dir, `${id}.pr`), "utf8").trim());
  const state = n ? (await forgeOf(repo).prState(io, repo, n).catch(() => undefined))?.state : undefined;
  if (n && (!state || state === "unknown")) return;
  put(io, f, state === "merged" ? "merged" : end);
}

export const worktreeIds = (dir: string) => subdirs(dir).filter((d) => SAFE_ID.test(d));

export const IN_REVIEW_FILE = ".in-review";

// This host's In Review plus Ready to merge tickets per repo, and the claims it still holds that will open a PR, only when a limit is set (else an empty map); undefined if a listing failed.
async function countInReview(cfg: Config, io: Io, x: { s: Source; io: Io; tr: HubTracker }, worker: Worker) {
  const counts = new Map<string, number>();
  if (cfg.maxInReview === undefined && Object.values(cfg.repos).every((r) => r.maxInReview === undefined)) return counts;
  try {
    const add = (t: Ticket, counted: (repo: string, id: string) => boolean) => {
      const key = SAFE_ID.test(t.id) && workRepo(cfg, x.s, t);
      if (key && counted(key, t.id)) counts.set(key, (counts.get(key) ?? 0) + 1);
    };
    for (const t of await x.tr.listInReview()) add(t, worker.mine);
    // A round's ticket is listed in review already.
    for (const t of await x.tr.listInProgress()) if (!t.round) add(t, worker.holds);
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
    // The server's global env is every window's and any session's `tmux show-environment -g`, so it gets no tracker, agent or repo secret.
    // tmux 3.7+ makes each pane PartOf the server's unit; a server started in tender-run would lose panes on its restart.
    await write(io, [...(SYSTEMD ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--"] : []), "tmux", "new-session", "-d", "-s", cfg.tmuxSession], undefined, undefined, { env: withoutSessionSecrets(secretNames(cfg)) }).catch((e) => io.log(`tmux: ${e.message}`));
  worker.newPass();
  worker.auth(authStates(cfg, io));
  const x = native(cfg, io, worker);
  const wins = await windows(cfg, io);
  // Every start, count and ended notice reads `wins`; an empty map from a failed listing would read as no live sessions.
  if (!wins.listed) return io.log("tmux windows unknown, so this pass is skipped");
  await step(io, "sweep scopes", () => sweepScopes(cfg, io));
  const live = () => Object.values(cfg.repos).flatMap((r) => worktreeIds(repoDir(cfg, r.key)).flatMap((t) => (wins.has(winName(r.key, t)) ? [{ win: winName(r.key, t), wid: wins.get(winName(r.key, t))!, wt: join(repoDir(cfg, r.key), t) }] : [])));
  // A crash can leave `<ID>.waiting` beside a live window, where it would hide the end of that session; `releaseSlot` writes it again while the question waits.
  for (const { wt } of live()) remove(io, waitingFile(dirname(wt), basename(wt)));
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
        if (!end && (wins.has(winName(r.key, id)) || setAside(dir, id)) && existsSync(pending) && worker.mine(r.key, id)) {
          // Only a task the hub still holds for this node, so a newer move by a human wins.
          const t = (await x.tr.listInProgress()).find((k) => k.id === id && allowedRepo(cfg, k.repo) === r.key);
          if (t) await claim(x.io, x.tr, pending, { ...t, repo: r.key }).catch((e) => Promise.reject(new Kept(e.message, `${r.key}/${id}: claim: ${e.message}`)));
        }
        if (!end) {
          remove(x.io, join(dir, `${id}.kept`));
          remove(x.io, join(dir, `${id}.closed`));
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
        if (end === "canceled" && !w && existsSync(join(dir, `${id}.ended`))) return recordClose(x.io, r.key, dir, id, end);
        if (end !== "canceled" && !w && (mtime(join(dir, `${id}.kept`)) ?? 0) > Date.now() - 3_600_000) return;
        await stopSession(cfg, x.io, r.key, id, wins);
        // A hub cancel is acked only by the holder's proof of exit.
        if (end === "canceled" || end === "completed") await worker.exited(r.key, id);
        await composeTeardown(x.io, join(dir, `${id}.compose`)).catch((e) => Promise.reject(new Kept(`${r.key}/${id}: services not taken down, so everything is kept: ${e.message}`)));
        await recordClose(x.io, r.key, dir, id, end);
        // The claim row maps the worktree to its task, so it goes only with the worktree.
        if (end === "canceled") {
          remove(x.io, waitingFile(dir, id));
          if (existsSync(join(dir, `${id}.ended`))) return;
          put(x.io, join(dir, `${id}.ended`), new Date().toISOString());
          remove(x.io, join(dir, `${id}.kept`));
          return x.io.log(`stopped ${r.key}/${id}: ticket canceled; clone and files kept`);
        }
        await reporting(x.io, "clone_cleanup", r.key, id, async () => {
          await dispose(x.io, r, dir, id, tenderDir, secretNames(cfg)).catch((e) => {
            if (e instanceof KeptClone) put(x.io, join(dir, `${id}.kept`), e.reason);
            throw e;
          });
          // After the clone, so a delete that fails keeps the transcripts too.
          for (const p of [...Object.values(AGENTS).map((a) => a.home(join(dir, id))), tmpHome(join(dir, id))]) await removeTree(x.io, p);
          // Before its files go: it revokes the App token in one of them.
          worker.drop(r.key, id);
          for (const f of readdirSync(dir)) {
            if (f.startsWith(`${id}.`) && lstatSync(join(dir, f), { throwIfNoEntry: false })?.isFile()) remove(x.io, join(dir, f));
          }
        });
        launchValues.delete(join(dir, id));
      });
    }
  }

  await reconcileSource(cfg, x.s, x.tr, x.io, wins, state, tenderDir, parks, worker).catch((e) => {
    x.io.log(`source failed: ${(e as Error).message}`);
    fault(x.io, "source_pass", Object.keys(cfg.repos)[0]!, "-", e);
  });
  await parks.reread();
  const reviewing = await countInReview(cfg, io, x, worker);
  if (reviewing) await pull(cfg, x, worker, wins, reviewing, tenderDir);
}

// Only repos that resolve on their forge (cached), so an outage grants nothing to give back; with no room for a session, only intake work.
async function ask(cfg: Config, io: Io, wins: Map<string, string>, reviewing: Map<string, number>, worker: Worker) {
  const waiting = queued.size ? waitingClaims(cfg, worker).filter((c) => queued.has(winName(c.key, c.id))) : [];
  const room = (k: string) => Math.max(0, (cfg.repos[k]!.maxConcurrent ?? Infinity) - running(wins, k));
  // Slots kept for answered sessions, which start again before new work.
  const due = (k: string) => Math.min(room(k), waiting.filter((c) => c.key === k).length);
  const free = cfg.maxConcurrent - running(wins) - worker.intakeRuns() - Object.keys(cfg.repos).reduce((n, k) => n + due(k), 0);
  if (free <= 0) return;
  const intake = takesIntake(cfg);
  const keys: string[] = [];
  for (const key of Object.keys(cfg.repos)) if (forgeOf(key).sameRepo((await forgeOf(key).canonical(io, key)) ?? "", key)) keys.push(key);
  const hostFull = [...reviewing.values()].reduce((a, b) => a + b, 0) >= (cfg.maxInReview ?? Infinity);
  const open = keys.filter((k) => room(k) > due(k));
  if (!open.length) return intake && keys.length ? { max: free, repos: keys, kinds: [INTAKE_KIND], intake } : undefined;
  const repos = intake ? keys : open;
  const limits = Object.fromEntries(repos.flatMap((k) => (!open.includes(k) ? [[k, 0]] : cfg.repos[k]!.maxConcurrent === undefined ? [] : [[k, room(k) - due(k)]])));
  const closed = !isOpen(cfg.startWindow, Date.now());
  // A feedback round's ticket is already in review, so a repo at its review cap or outside the start window still takes rounds.
  const reviewFull = open.filter((k) => closed || hostFull || (reviewing.get(k) ?? 0) >= (cfg.repos[k]!.maxInReview ?? Infinity));
  return { max: free, repos, ...(Object.keys(limits).length && { limits }), ...(reviewFull.length && { review_full: reviewFull }), intake };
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
      : await startGrant(cfg, x.s, x.tr, x.io, g, wins, (key) => (key === undefined ? busy() : running(wins, key)), reviewing, tenderDir, worker).catch((e: Error) => (fault(x.io, "session_start", g.task.repo, hubTicket(g.task).id, e), `start failed: ${e.message}`));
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
  // Ends at the window's next edge: the hub keeps the request, so a longer wait would claim by the old answer.
  if (cfg.startWindow) wait = Math.min(wait, Math.max(1, (nextChange(cfg.startWindow, Date.now()) - Date.now()) / 1000));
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
