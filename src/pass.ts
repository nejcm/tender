import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { allowedRepo, repoDir } from "./config/config";
import { fileFindings, tellUnfiled } from "./review/findings";
import { AGENT_NAMES, AGENTS, type AgentName, authState, BrokenAuth, endWait, pauseAgent, recordedAgent, recordedAgentConfig } from "./agents";
import { configCache } from "./config/repo-config";
import { tmpHome } from "./agents/agent";
import { readKey } from "./agents/api-key";
import { clearParked, parkPoll, setParked, type ParkPoll, stallOf } from "./session/parked";
import { forgeOf } from "./forges";
import { BadPr } from "./forges/forge";
import { claim, newTmux, restart, start } from "./session/launcher";
import { secretNames } from "./session/grants";
import { cloneState, dropLogins, handedOff, hasRoom, idleParked, IN_REVIEW_FILE, overParked, running, scopeUnit, setAside, sourceOf, stopSession, sweepScopes, takesIntake, waitingFile, windows, winName, worktreeIds } from "./session/windows";
import { MAX_MERGE_BYTES } from "./review/merge";
import { BadPhases, syncPhases } from "./review/phases";
import { composeError, composeTeardown } from "./session/needs";
import { dispose, KeptClone, pushedHead } from "./session/dispose";
import { agentPane, commentsBeforePr, deliverAnswer, deliverMessages, deliveryPane, givenComments, lastWrite, liveStates, notesFrame, nudge, openQuestion, prWritten, readQuestion, stillWaits, syncQuestion, takeAnswer, tell, tellOnce, typing, unstarted } from "./session/question";
import { lastFailure, lastSay, stamp } from "./ui/tail";
import { type Grant, hubTicket, NATIVE, tenderTracker, unnamed } from "./node/tender";
import { runTask } from "./session/intake";
import { isOpen, nextChange } from "./start-window";
import { type HubJudge, INTAKE_KIND, MAX_NOTES_ARTIFACT, MAX_PAUSE, PR_REFUSED } from "./protocol";
import type { Worker } from "./node/worker";
import type { Config, HubTracker, Io, NotifyAbout, Source, Ticket } from "./types";
import { fault, reporting } from "./warnings";
import { exitLines, hide, noteExcerpt, paneExcerpt, redact, redactedFirstLine } from "./redact";
import { TENDER_DIR, agentBranch, clean, diskFull, excerpt, Kept, hasLabel, mtime, noSpace, put, read, readRun, remove, removeTree, runMtime, SAFE_ID, once, step, strip, warned } from "./util";
import { busy } from "./session/idle";
import { labelFails, labelPr, openPr, pushPhases } from "./session/publish";

// Sent with the PR report, since the hub's gate has no clone to read it from; the hub reads it as untrusted.
const mergeFile = (io: Io, dir: string, id: string) => {
  try {
    return readRun(join(dir, id), "merge.json", MAX_MERGE_BYTES);
  } catch (e) {
    io.log(`merge ${id}: .tender/run/merge.json not sent: ${(e as Error).message}`);
  }
};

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
    let held: { broken: AgentName } | { paused: AgentName } | { disk_full: true } | undefined;
    let parked: string | undefined;
    let cause = `${key}'s .tender/ on its base branch is invalid; tender check names what`;
    const wt = join(repoDir(cfg, key), t.id);
    try {
      const coAuthor = await worker.github(key, t.id);
      const notes = t.attempted ? await worker.notes(key, t.id) : undefined;
      launchValues.set(wt, secretValues(cfg));
      started = await start(cfg, s, r, { ...t, repo: key }, tr, io, tenderDir, { ...bounds, coAuthor }, (open) => worker.held(key, t.id, open), g.task.feedback ?? undefined, notes && notesFrame(notes, t.id), g.comments_after);
      // The launch script reads the files after start returns, once its services are up.
      if (started) launchValues.set(wt, secretValues(cfg, wt));
    } catch (e) {
      cause = noteExcerpt((e as Error).message, secretValues(cfg), noteDirs(cfg, io)) ?? "its error had no text";
      // Before the release, so it binds to this attempt.
      fault(io, e instanceof KeptClone ? "clone_cleanup" : "session_start", key, t.id, e);
      if (e instanceof BrokenAuth) {
        await worker.waitFor(g.task.id, e.agent);
        held = e.until === undefined ? { broken: e.agent } : { paused: e.agent };
      } else if (e instanceof KeptClone) {
        parked = e.reason;
      } else if (noSpace((e as Error).message)) {
        held = { disk_full: true };
      }
      throw e;
    } finally {
      worker.started(key, t.id);
      if (!started) {
        launchValues.delete(wt);
        const ok = await worker.release(key, t.id, parked ?? `session not started: ${cause}`, parked ? { park: true } : held).catch((e) => (io.log(`release ${t.id} failed: ${e.message}`), false));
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

function stopped(cfg: Config, io: Io, t: Ticket & { repo: string }, f: NonNullable<ReturnType<typeof failureOf>>, about: NotifyAbout) {
  io.log(`stop ${t.id}: ${f.agent} ${f.cause}`);
  const until = pauseAgent(cfg, io, f.agent, f.cause, f.until, f.since, pausedEvent(io, t, f, about));
  return { cause: f.cause, until, agent: f.agent, model: f.model };
}

// Agent-written: read pinned, stripped, and cut to the head so its JSON, at most 2 characters per one kept, fits the hub's cap.
async function storeNotes(worker: Worker, key: string, dir: string, id: string) {
  const text = readRun(join(dir, id), "handoff.md", MAX_NOTES_ARTIFACT);
  const handoff = [...redact(text ?? "").split("\n").map((l) => strip(l).trimEnd()).join("\n").trim()].slice(0, MAX_NOTES_ARTIFACT / 2 - 16).join("");
  if (handoff) await worker.attach(key, id, "notes", { handoff });
}

export const RESUME = "If a command is hung (no output and no progress), stop it; a long review or test run that is progressing can keep going. If you are blocked, ask in .tender/run/question.md.";

// Transcript writes, not tmux activity: the agent's spinner redraws the pane while it is busy, even when stuck.
// One resume prompt half way (`<ID>.resumed`, kept until it stops working); `<ID>.stall` holds the stamp reported, so one stall gets one comment.
// True when the prompt went through `.tender/run/inbox`.
async function checkStall(cfg: Config, s: Source, t: Ticket & { repo: string }, tr: HubTracker, io: Io, dir: string, win: string, state: ReturnType<typeof liveStates>, about: NotifyAbout) {
  const now = Date.now();
  const wt = join(dir, t.id);
  const started = mtime(`${wt}.sh`) ?? mtime(wt) ?? now;
  const limit = cfg.repos[t.repo]!.stallMinutes * 60_000;
  const quiet = (since: number, ms = limit) => now - since >= ms;
  const resumed = join(dir, `${t.id}.resumed`);
  if (!quiet(started, limit / 2)) return;
  const agent = recordedAgent(dir, t.id);
  if ((await state(dir, t.id, now, true)) !== "working") return void remove(io, resumed);
  const at = Math.max(started, stamp(wt, agent, io.home, started) ?? 0, waitOf(dir, t.id)?.until ?? 0);
  if (!/^@\d+$/.test(win)) return;
  if (!quiet(at)) {
    if (!quiet(at, limit / 2) || existsSync(resumed)) return;
    const pane = await deliveryPane(io, agent, win, `${wt}.sh`, scopeUnit(cfg, t.repo, t.id)).catch(() => undefined);
    if (pane === undefined || (pane !== null && (await typing(io, win, limit)))) return;
    put(io, resumed, String(now));
    io.log(`resume ${t.id}: no activity for ${Math.floor((now - at) / 60_000)} min`);
    await nudge(io, t.id, wt, pane, RESUME);
    return pane === null;
  }
  if (stallOf(dir, t.id) === String(at)) return;
  await parkQuiet(cfg, s, t, tr, io, dir, String(at), { quietMinutes: Math.floor((now - at) / 60_000) }, await paneNote(cfg, io, dir, t.id, win, started), about);
}

// The launcher's own pane only: a human's split may hold secrets. Nothing of a window a person may have typed in since `started`, as it may show their draft, sent or not.
async function paneNote(cfg: Config, io: Io, dir: string, id: string, win: string, started: number) {
  const wt = join(dir, id);
  const pane = await agentPane(io, win, `${wt}.sh`).catch(() => undefined);
  const rows = pane ? await read(io, ["tmux", "capture-pane", "-J", "-p", "-t", pane, "-S", "-20"]).catch(() => "") : "";
  // Asked after the capture, which may hold what a person has just typed.
  if (rows && (await typing(io, win, Date.now() - started).catch((e) => (io.log(`park ${id}: its pane lines are left out: ${(e as Error).message}`), true)))) return;
  const prompt = existsSync(`${wt}.prompt.md`) ? readFileSync(`${wt}.prompt.md`, "utf8") : undefined;
  return paneExcerpt(rows, secretValues(cfg, wt), noteDirs(cfg, io), prompt);
}

async function parkQuiet(cfg: Config, s: Source, t: Ticket & { repo: string }, tr: HubTracker, io: Io, dir: string, stamp: string, data: { quietMinutes: number; at?: "idle" | "start" | "unknown" }, note: string | undefined, about: NotifyAbout) {
  await tr.park(t);
  // The hub comments from the stall event.
  io.event?.("stall", t.repo, t.id, { ...data, ...(note && { note }) }, stamp);
  io.event?.("park", t.repo, t.id, { why: "stall" }, undefined, about);
  t.labels = [...(t.labels ?? []), s.needsHumanLabel];
  put(io, join(dir, `${t.id}.stall`), stamp);
}

export const IDLE = "Your turn ended, but tender has no PR file and no question from you. If .tender/run/answer.md holds an answer you have not read, go on with it. If the work is done, finish the last steps of your instructions and write .tender/run/pr.md; if nothing needs to change or you cannot go on, say so in .tender/run/question.md.";

export const UNPARKED = "A person removed the park from your ticket, so go on: finish what is left and write .tender/run/pr.md, or say in .tender/run/question.md why you cannot.";

// In `<ID>.waiting` in place of a time: no answer is awaited.
const NEVER_STARTED = "never started";
const neverStarted = (dir: string, id: string) => existsSync(waitingFile(dir, id)) && readFileSync(waitingFile(dir, id), "utf8") === NEVER_STARTED;

// A turn that ended with nothing handed in, or an agent that never started, is parked with its window left open. `<ID>.stall` then holds `idle:` or `start:` until the park is removed and acted on, once, which starts the clock again.
async function checkIdle(cfg: Config, s: Source, t: Ticket & { repo: string }, tr: HubTracker, io: Io, dir: string, win: string, wins: Map<string, string>, tenderDir: string, worker: Worker, state: ReturnType<typeof liveStates>, refusal: string | undefined, about: NotifyAbout) {
  const now = Date.now();
  const wt = join(dir, t.id);
  if (!/^@\d+$/.test(win) || asks(wt)) return;
  const agent = recordedAgent(dir, t.id);
  const limit = cfg.repos[t.repo]!.stallMinutes * 60_000;
  const started = mtime(`${wt}.sh`) ?? mtime(wt) ?? now;
  const why = stallOf(dir, t.id);
  if (!why && now - started < limit / 2) return;
  const live = await state(dir, t.id, now, true);
  // Once parked as idle it did start, whatever its state reads now.
  const silent = !why?.startsWith("idle:") && unstarted(dir, t.id, live, io.home);
  const unit = scopeUnit(cfg, t.repo, t.id);
  const stall = `${wt}.stall`;
  const goOn = () => put(io, stall, "unparked");
  if (why?.startsWith("idle:")) {
    // At work again, or given a comment or an answer since the park, it needs no line; one whose state is lost can get none.
    if (live === "working" || live === "unknown" || ["steer", "question"].some((x) => (mtime(`${wt}.${x}`) ?? 0) > mtime(stall)!)) return goOn();
    if (!hasRoom(cfg, wins, t.repo, worker.intakeRuns())) {
      const name = winName(t.repo, t.id);
      queued.add(name);
      return void once(io, `${name} was unparked; it goes on once a slot is free`);
    }
    return void (await tell(io, dir, t.id, win, unit, UNPARKED, limit, () => state(dir, t.id), goOn));
  }
  if (why?.startsWith("start:")) {
    if (!silent || !unstarted(dir, t.id, await state(dir, t.id, Date.now(), true, true), io.home)) return goOn();
    const auth = brokenLogin(cfg, io, t.repo, dir, t.id);
    if (auth) throw auth;
    if ((await split(io, win)) || !(await agentPane(io, win, `${wt}.sh`)) || (await busy(io, agent, unit)) || (await typing(io, win, limit))) return void once(io, `${t.repo}/${t.id} never started; it starts again once nobody uses its window, no second pane is open and no command runs in it`);
    return reporting(io, "session_start", t.repo, t.id, async () => {
      put(io, waitingFile(dir, t.id), NEVER_STARTED);
      await stopSession(cfg, io, t.repo, t.id, wins);
      await restartStopped(cfg, t, tr, io, dir, wins, tenderDir, worker);
    });
  }
  // One that reports no state shows only by its writes that it started: it can be told nothing, but is parked.
  if (live !== "idle" && live !== "unknown") return;
  // An answer or a message just sent counts as activity.
  const last = () => Math.max(started, lastWrite(wt, agent, io.home, started), waitOf(dir, t.id)?.until ?? 0, ...["question", "steer", "stall"].map((x) => mtime(`${wt}.${x}`) ?? 0), ...["message.md", "pr.md", "question.md"].map((f) => runMtime(wt, f) ?? 0));
  const at = last();
  if (now - at < (silent ? limit : limit / 2)) return;
  // Read once a pass, so a command that ends in between cannot get the session parked untold.
  let running: Promise<boolean> | undefined;
  const inUse = () => (running ??= busy(io, agent, unit));
  if (live === "idle" && !refusal && (await tellOnce(io, dir, t.id, win, unit, IDLE, limit, async () => ((await inUse()) ? "working" : state(dir, t.id))))) return;
  // One told late, as after a sleep, still has half the limit to answer.
  if (now - at < limit || now - (mtime(`${wt}.told`) ?? 0) < limit / 2) return;
  if (!silent && ((await inUse()) || (await typing(io, win, limit)))) return;
  const said = silent ? undefined : lastMessage(dir, t.id);
  const note = said === undefined ? await paneNote(cfg, io, dir, t.id, win, started) : noteExcerpt(said, secretValues(cfg, wt), noteDirs(cfg, io));
  // The refusal last, as the hub keeps the end of a long note.
  const all = [note, refusal && `${PR_REFUSED}${refusal}`, silent && (await split(io, win)) && "A second pane is open in its window; close it too, as the session starts again only then."].filter(Boolean).join("\n\n") || undefined;
  // A PR file, a question or other activity may have come in meanwhile.
  if (asks(wt) || last() !== at) return;
  await parkQuiet(cfg, s, t, tr, io, dir, `${silent ? "start" : "idle"}:${at}`, { quietMinutes: Math.floor((now - at) / 60_000), at: silent ? "start" : live }, all, about);
}

// Closing the window would close a person's shell with it.
const split = async (io: Io, win: string) => (await read(io, ["tmux", "list-panes", "-t", win, "-F", "#{pane_id}"])).trim().includes("\n");

// One that cannot be read counts: syncQuestion parks for it.
function asks(wt: string) {
  try {
    return !!readQuestion(wt);
  } catch {
    return true;
  }
}

const waitingClaims = (cfg: Config, worker: Worker) =>
  Object.keys(cfg.repos).flatMap((key) => {
    const dir = repoDir(cfg, key);
    return worktreeIds(dir).flatMap((id) => (existsSync(waitingFile(dir, id)) && worker.holds(key, id) ? [{ key, id }] : []));
  });

// `<ID>.waiting` goes first: a crash before the stop leaves a live window, which the next pass stops or keeps; the other order would report the session dead.
async function releaseSlot(cfg: Config, t: Ticket & { repo: string }, io: Io, dir: string, wins: Map<string, string>, worker: Worker, state: ReturnType<typeof liveStates>) {
  const after = cfg.releaseWaitingAfter;
  const name = winName(t.repo, t.id);
  const full = () => [...waitingClaims(cfg, worker).map((x) => winName(x.key, x.id)), ...idleParked(cfg, wins)].filter((n) => n !== name).length >= cfg.maxConcurrent;
  // Beside a stale `<ID>.ended`, which wins once the window is gone, the answer would never restart the session.
  if (after === undefined || existsSync(join(dir, `${t.id}.ended`)) || full() || !(await stillWaits(dir, t.id, after * 60_000, () => state(dir, t.id), (askId) => worker.answer(t.repo, t.id, askId)))) return;
  put(io, waitingFile(dir, t.id), new Date().toISOString());
  await stopSession(cfg, io, t.repo, t.id, wins);
  io.log(`stopped ${t.repo}/${t.id}: its question waits for an answer; claim and clone kept`);
}

// The stopped or idle parked sessions due to go on that found no free slot at their last pass; one that failed to restart for another reason holds no slot back.
const queued = new Set<string>();

function brokenLogin(cfg: Config, io: Io, key: string, dir: string, id: string) {
  const agent = recordedAgent(dir, id);
  const auth = agent && authState(cfg, io, agent, cfg.repos[key]!.sandbox === "nono");
  return auth?.status === "broken" || auth?.status === "paused" ? new Kept(new BrokenAuth(agent!, auth.reason!, auth.until).message, `${winName(key, id)}:restart:${auth.until ?? auth.reason}`) : undefined;
}

// `<ID>.waiting` goes last: until then a crash or a failed launch is tried again next pass.
async function restartStopped(cfg: Config, t: Ticket & { repo: string }, tr: HubTracker, io: Io, dir: string, wins: Map<string, string>, tenderDir: string, worker: Worker) {
  const { repo: key, id } = t;
  const win = winName(key, id);
  const waiting = waitingFile(dir, id);
  queued.delete(win);
  // A dry run wrote no `<ID>.waiting` for one that never started.
  const answered = existsSync(waiting) && !neverStarted(dir, id);
  if (answered && !(await takeAnswer(t, tr, io, dir, (askId) => worker.answer(key, id, askId)))) return;
  const auth = brokenLogin(cfg, io, key, dir, id);
  if (auth) throw auth;
  if (!hasRoom(cfg, wins, key, worker.intakeRuns())) return void queued.add(win);
  await restart(cfg, io, cfg.repos[key]!, id, tenderDir, (open) => worker.resumed(key, id, open), () => worker.seated(key, id), answered);
  launchValues.set(join(dir, id), secretValues(cfg, join(dir, id)));
  wins.set(win, "new");
  remove(io, waiting);
  io.log(`restarted ${win}: ${answered ? "its question is answered" : "it never started, and its ticket was unparked"}`);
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
        if (pr) await step(io, `label pr ${t.id}`, () => labelPr(io, dir, key, t.id, pr!));
        // A PR file that could still become a PR holds back the ended notice for that poll.
        let pending = false;
        const reason = (e: Error) => clean(hide(e.message, secretValues(cfg, join(dir, t.id)), noteDirs(cfg, io)), 300);
        let refusal: string | undefined;
        let phases: string | undefined;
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
              if (e instanceof BadPr) refusal = reason(e);
              throw e;
            }
          });
        await step(io, `phases ${t.id}`, () =>
          syncPhases(w, io, dir, !!pr, worker).catch((e) => {
            if (e instanceof BadPhases) phases = reason(e);
            throw e;
          }));
        if (!pr && !parked) await step(io, `push ${t.id}`, () => pushPhases(cfg.repos[key]!, w, io, dir, tenderDir, worker, secretNames(cfg)));
        // A feedback round ends when the agent writes pr.md again, after its push.
        const round = !!t.round && !written;
        const wasIdle = () => stallOf(dir, t.id)?.startsWith("idle:");
        // Its slot counts again, its park still on or not.
        const woken = () => wasIdle() && put(io, join(dir, `${t.id}.stall`), "unparked");
        if (pr && !round && !held) {
          // Before the report, while the claim still holds the task.
          if (!parked) await step(io, `findings ${t.id}`, () => fileFindings(w, io, dir, worker).catch((e) => tellUnfiled(w, tr, io, dir, e)));
          await step(io, `notes ${t.id}`, () => storeNotes(worker, key, dir, t.id));
          // The hub moves the ticket to review with the report.
          const head = await pushedHead(io, cfg.repos[key]!, join(dir, t.id), agentBranch(t.id), tenderDir, secretNames(cfg));
          if (!(await worker.report(key, t.id, pr, mergeFile(io, dir, t.id), givenComments(dir, t.id), head))) return;
          woken();
          return io.event?.("review", key, t.id, { pr });
        }
        const live = !parked && wins.has(winName(key, t.id)) ? failureOf(dir, t.id) : undefined;
        const about = { title: t.title, url: t.url, ...(pr && { pr }) };
        const failure = live && stopped(cfg, io, w, live, about);
        if (failure) await stopSession(cfg, io, key, t.id, wins);
        const win = wins.get(winName(key, t.id));
        if (win) {
          // Only `checkIdle` below finds that it still waits for a slot.
          queued.delete(winName(key, t.id));
          if (wasIdle() && (await state(dir, t.id, undefined, true)) === "working") woken();
          let sent = false;
          if (!parked) await step(io, `stall ${t.id}`, async () => void (sent = (await checkStall(cfg, s, w, tr, io, dir, win, state, about)) === true));
          await step(io, `question ${t.id}`, () => syncQuestion(w, tr, io, dir, join(dir, t.id), (q, round) => worker.ask(key, t.id, q, round), (askId) => worker.answer(key, t.id, askId), about, cfg.notifyQuestion && ((q) => redactedFirstLine(q, secretValues(cfg, join(dir, t.id))))));
          // The inbox holds one line: a message waits a pass behind a resume prompt, an answer behind either.
          if (sent) return void woken();
          const unit = scopeUnit(cfg, key, t.id);
          await step(io, `message ${t.id}`, async () => void (sent = await deliverMessages(w, io, dir, win, unit, (raw) => state(dir, t.id, undefined, raw), (after) => worker.comments(key, t.id, after), worker.inbox(key, t.id), !pr)));
          if (sent) return void woken();
          // An answer just delivered may still lie in the inbox.
          const asking = openQuestion(dir, t.id);
          await step(io, `answer ${t.id}`, () => deliverAnswer(w, tr, io, dir, win, unit, (raw) => state(dir, t.id, undefined, raw), (askId) => worker.answer(key, t.id, askId), !pr));
          if (asking && !openQuestion(dir, t.id)) woken();
          const bad = refusal ? `tender could not open your PR: ${refusal}. Fix that, and write .tender/run/pr.md again if its text must change; tender tries again by itself.` : phases && `tender could not read your phases file: ${phases}. Write .tender/run/phases.json again.`;
          if (bad && !parked && !asking && !(wasIdle() && !hasRoom(cfg, wins, key, worker.intakeRuns()))) await step(io, `tell ${t.id}`, async () => void (sent = await tellOnce(io, dir, t.id, win, unit, bad, cfg.repos[key]!.stallMinutes * 60_000, () => state(dir, t.id))));
          if (sent) return void woken();
          if (pending || held || handedOff(dir, t.id)) return;
          if (!pr) await step(io, `waiting ${t.id}`, () => releaseSlot(cfg, w, io, dir, wins, worker, state));
          if (!asking && !parked && !hasLabel(w.labels, s.needsHumanLabel)) await step(io, `idle ${t.id}`, () => checkIdle(cfg, s, w, tr, io, dir, win, wins, tenderDir, worker, state, refusal, about));
          return;
        }
        const clone = cloneState(dir, t.id, false);
        if (pending || clone === "handoff" || clone === "ended") return;
        // Parked again after a restart that failed: the next unpark starts it.
        if (parked && neverStarted(dir, t.id)) return void queued.delete(winName(key, t.id));
        if (clone === "awaiting" || clone === "answered") return step(io, `restart ${t.id}`, () => reporting(io, "session_start", key, t.id, () => restartStopped(cfg, w, tr, io, dir, wins, tenderDir, worker)));
        // The in-progress listing can lag a close that cleanup already acted on.
        if (parked) return;
        if (await tr.closed(t.id, key)) return;
        await step(io, `notes ${t.id}`, () => storeNotes(worker, key, dir, t.id));
        const dead = failure ? undefined : failureOf(dir, t.id);
        const ending = failure || (dead && stopped(cfg, io, w, dead, about));
        const said = lastMessage(dir, t.id);
        const values = secretValues(cfg, join(dir, t.id));
        const composed = said === undefined ? composeError(join(dir, `${t.id}.compose`)) : undefined;
        const exit = exitNote(dir, t.id, values);
        const exited = said === undefined && composed === undefined ? exit : undefined;
        const launch = composed ?? exited;
        // exitLines took the values out already; a second pass could match inside its `[redacted]`.
        const killed = exited === undefined && /(?:^|\n)exit status \d+\n(memory: .*)$/.exec(exit ?? "")?.[1];
        // Joined after the redaction: an unfinished key block in the agent's text takes out everything below it.
        const note = [noteExcerpt(said ?? launch, exited === undefined ? values : [], noteDirs(cfg, io)), killed].filter(Boolean).join("\n\n") || undefined;
        if (!(await worker.exited(key, t.id, note, ending, diskFull(cfg.workspaceRoot)))) return;
        if (launch && note) io.log(`${t.id}: session ended before its agent said anything: ${excerpt(clean(note, Infinity), 500)}`);
        dropLogins(io, join(dir, t.id));
        // The hub comments from the exit (`alert.session_dead`).
        put(io, join(dir, `${t.id}.ended`), new Date().toISOString());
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

// An empty map when no limit is set; undefined if a listing failed.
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

export async function pass(cfg: Config, io: Io, worker: Worker, tenderDir = TENDER_DIR, state = liveStates()) {
  if ((await io.run(["tmux", "has-session", "-t", `=${cfg.tmuxSession}`])).code !== 0) await newTmux(cfg, io);
  worker.newPass();
  // A remote hub names its judge's agent, whose login decides whether it grants this runner judge tasks.
  const hubJudge = !cfg.judge && !cfg.node?.local && takesIntake(cfg) ? await worker.get("/v1/status").then((s) => s.judge as HubJudge | undefined, () => undefined) : undefined;
  const judge = hubJudge?.repos.some((r) => allowedRepo(cfg, r)) ? hubJudge.agent : cfg.judge?.agent;
  worker.auth(authStates(cfg, io, judge));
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
          // One still held may have opened a newer PR than `<ID>.pr` names.
          const pr = join(dir, `${id}.pr`);
          if (!worker.holds(r.key, id) && existsSync(pr)) await labelPr(x.io, dir, r.key, id, readFileSync(pr, "utf8").trim());
          return;
        }
        parks.ended(x.io, dir, id);
        const w = wins.get(winName(r.key, id));
        if (end === "canceled" && !w && existsSync(join(dir, `${id}.ended`))) return recordClose(x.io, r.key, dir, id, end);
        if (end !== "canceled" && !w && (mtime(join(dir, `${id}.kept`)) ?? 0) > Date.now() - 3_600_000) return;
        if (end === "done") {
          const pr = existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8") : "";
          // Keyed like merge's: a cleanup retried every poll, or after tender's own done, records it once.
          x.io.event?.("done", r.key, id, pr ? { pr } : undefined, pr);
        }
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
        labelFails.delete(join(dir, `${id}.unlabeled`));
      });
    }
  }

  await reconcileSource(cfg, x.s, x.tr, x.io, wins, state, tenderDir, parks, worker).catch((e) => {
    x.io.log(`source failed: ${(e as Error).message}`);
    fault(x.io, "source_pass", Object.keys(cfg.repos)[0]!, "-", e);
  });
  await parks.reread();
  const reviewing = await countInReview(cfg, io, x, worker);
  // A session that stopped in this pass may have paused its agent.
  worker.auth(authStates(cfg, io, judge));
  if (reviewing) await pull(cfg, x, worker, wins, reviewing, tenderDir);
}

// Only repos that resolve on their forge (cached), so an outage grants nothing to give back; with no room for a session, only intake work.
async function ask(cfg: Config, io: Io, wins: Map<string, string>, reviewing: Map<string, number>, worker: Worker) {
  const waiting = queued.size ? [...waitingClaims(cfg, worker).map((c) => winName(c.key, c.id)), ...idleParked(cfg, wins)].filter((n) => queued.has(n)) : [];
  const room = (k: string) => Math.max(0, (cfg.repos[k]!.maxConcurrent ?? Infinity) - running(cfg, wins, k));
  // Slots kept for answered and unparked sessions, which go on before new work.
  const due = (k: string) => Math.min(room(k), waiting.filter((n) => n.startsWith(`${k}/`)).length);
  const free = cfg.maxConcurrent - running(cfg, wins) - overParked(cfg, wins) - worker.intakeRuns() - Object.keys(cfg.repos).reduce((n, k) => n + due(k), 0);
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

async function startAll(cfg: Config, x: Native, worker: Worker, grants: Grant[], wins: Map<string, string>, reviewing: Map<string, number>, tenderDir: string) {
  let started = 0;
  const busy = () => running(cfg, wins) + overParked(cfg, wins) + worker.intakeRuns();
  const run = (signal: AbortSignal, cap: (secs: number) => number): Io => ({ ...x.io, run: async (a, c, s = 60, o) => x.io.run(a, c, cap(s), { ...o, signal }) });
  for (const g of grants) {
    const open = wins.size;
    const intake = g.task.kind === INTAKE_KIND;
    let full = false;
    const failed = (e: Error) => ((full = noSpace(e.message)), `start failed: ${e.message}`);
    // A throw escapes startGrant only before its claim is held, so the grant is still this host's to give back.
    const why = intake
      ? await Promise.resolve()
          .then(() => (busy() < cfg.maxConcurrent ? worker.intake(g, (root, signal, cap) => runTask(cfg, run(signal, cap), tenderDir, g.task, g.state, undefined, root)) : "this host is at its cap"))
          .catch(failed)
      : await startGrant(cfg, x.s, x.tr, x.io, g, wins, (key) => (key === undefined ? busy() : running(cfg, wins, key)), reviewing, tenderDir, worker).catch((e: Error) => (fault(x.io, "session_start", g.task.repo, hubTicket(g.task).id, e), failed(e)));
    if (intake ? !why : wins.size > open) {
      started++;
      continue;
    }
    if (why) x.io.log(`gave back ${g.task.id}: ${why}`), await worker.giveBack(g, why, full);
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

function authStates(cfg: Config, io: Io, judge?: string) {
  const used = new Set<AgentName>(Object.keys(cfg.agentAuth ?? {}) as AgentName[]);
  if (AGENT_NAMES.includes(judge as AgentName)) used.add(judge as AgentName);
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
