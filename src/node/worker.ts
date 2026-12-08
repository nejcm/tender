import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_NAMES, AGENTS, type AgentName, authSource, authState } from "../agents";
import { repoDir } from "../config/config";
import { forgeOf } from "../forges";
import { type AuthState, COMMENTS_PAGE, type HubLoginState, LAUNCH_MARGIN, START_LEASE, type State } from "../protocol";
import type { Bounds } from "../session/launcher";
import { INTAKE_CMD_MS } from "../session/intake";
import { handedOff, hubTokenFile, INTAKE_ATTEMPT, INTAKE_OWNER, intakeRoot, intakeRootOk, intakeRuns, stopSession, windows, winName } from "../session/launcher";
import { clearParked } from "../session/parked";
import { backfill } from "./deliver";
import type { Grant } from "./tender";
import type { Config, Io, Ticket, TicketComment } from "../types";
import { call, renewed, TOKEN_EXIT, token, type Wire } from "./cli";
import { ticketInbox } from "./registry";
import { once, save } from "../util";

// `lease_until`: when the hub may requeue the claim, by this clock, from its last lease answer; kept across restarts.
type Row = { repo: string; ticket: string; task: string; attempt_id: number; fence: number; state: "held" | "ended" | "lost"; lease_until: number | null };
type HubTask = { attempt_id: number | null; fence: number; state: State; kind: string; requeue_ok: number; awaiting_human?: true };
type Sent = { wall: number; mono: number };
const stamp = (): Sent => ({ wall: Date.now(), mono: performance.now() });
type Standing = { as: "holder" | "orphan" | "review" | "canceled" | "stale"; of?: "work" | "plan"; ended?: boolean };

export const RENEW_MS = 60_000;
const CALL_MS = 30_000;
// A give-back sent again, or a lost claim's proof of exit, waits less, so a hub that never answers cannot hold the pass lock or the tick.
const RETRY_MS = 5_000;
/** How long before the hub may requeue an unrenewed claim its session is stopped. */
export const STOP_MS = 10_000;
// Above nono's 15 min capture cache plus a tick, so a cached App token never outlives its hour.
export const APP_REFRESH_MS = 20 * 60_000;
// A hub-held agent login is asked for again hourly, so a session's copy follows the hub's weekly refresh, and sooner once under 20 h is left.
export const LOGIN_REFRESH_MS = 20 * 3_600_000;
export const LOGIN_ASK_MS = 3_600_000;
const LOGIN_RETRY_MS = 5 * 60_000;
const LOST = ["fence_stale", "forbidden", "not_found"];
const hubLogin = (s: any): HubLoginState | undefined => (s?.status === "broken" ? { status: "broken", reason: String(s.reason).slice(0, 500) } : s?.status === "ok" ? { status: "ok" } : undefined);
// A claim-next the hub may have run with no answer back: a timeout, a dropped connection or a 5xx.
const unknown = (e: { status?: number }) => e.status === undefined || e.status >= 500;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// An attempt dir, running or finished (`.done`), whose removal failed.
const LEFT = /^T-\d+\.\d+(\.done|\.tmp)?$/;
type IntakeRun = { stop: AbortController; wall: number; mono: number; timer?: ReturnType<typeof setTimeout>; ended?: Promise<unknown> };

/** A worker node's hub claims in `node.db`: a session starts only under a lease, which `tick` renews; one that loses its lease is stopped. */
export function worker(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database) {
  token(cfg.node);
  // Set once the hub refused this node's token (`tender join` refuses while a run lives); every claim then counts as lost.
  let dead: Error | undefined;
  // Aborted on that refusal, so no call in flight holds the queue `halt` needs; after it only `halt`'s exit proofs go out.
  const refusal = new AbortController();
  const hubCall = async (method: "GET" | "POST", path: string, body: object | undefined, signal: AbortSignal, key?: string, proof = false) => {
    if (dead && !proof) throw dead;
    try {
      return await call(io, cfg.node, method, path, body, undefined, proof ? signal : AbortSignal.any([signal, refusal.signal]), key);
    } catch (e) {
      if ((e as Wire).status === 401 && Object.hasOwn(TOKEN_EXIT, (e as Wire).code ?? "")) {
        dead ??= e as Error;
        refusal.abort(dead);
      }
      throw dead && !proof ? dead : e;
    }
  };
  const send = (method: "GET" | "POST", path: string, body?: object, key?: string, ms = CALL_MS) => hubCall(method, path, body, AbortSignal.timeout(ms), key);
  const post = (path: string, body?: object, key?: string, ms?: number) => send("POST", path, body, key, ms);
  const row = (repo: string, ticket: string) => db.query<Row, [string, string]>("SELECT * FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket) ?? undefined;
  // Only from the state `r` was read in, so a stop never overwrites a report that landed meanwhile.
  const mark = (r: Row, state: Row["state"]) => {
    if (db.run("UPDATE attempts SET state = ? WHERE repo = ? AND ticket = ? AND attempt_id = ? AND state = ?", [state, r.repo, r.ticket, r.attempt_id, r.state]).changes) disarm(r);
    if (state !== "held") unseat(r), unloginLater(r), unmint(r);
  };
  // The App token goes with the claim, whether or not its session stopped.
  const unmint = (r: Row) => {
    try {
      if (existsSync(appFile(r))) save(appFile(r), "");
    } catch (e) {
      unstopped.add(winName(r.repo, r.ticket));
      io.log(`${r.repo}/${r.ticket}: App token file not emptied, tried again each tick: ${(e as Error).message}`);
    }
  };
  // Ended claims whose stop or file cleanup failed, retried by the tick.
  const unstopped = new Set<string>();
  const at = (r: Row, op: string) => `/v1/tasks/${r.task}/${op}`;
  const hold = (r: Row) => ({ attempt_id: r.attempt_id, fence: r.fence });
  const claimOf = (r: Row) => ({ task: r.task, ...hold(r) });
  const grantOf = (g: Grant) => ({ task: g.task.id, attempt_id: g.attempt_id, fence: g.fence });
  // One request for every hold; each answer settles as that claim's own call would, and a failed request fails them all.
  // This host's agent credentials, as its last pass read them: sent with every renew.
  let auth: Record<string, AuthState> | undefined;
  // Tasks this host gave back because their agent's credential is broken here, passed over until it is not.
  const waiting = new Map<string, string>();
  // The hub's own state of the agent logins it holds, which a `hub` source's health follows.
  const heard = (x: Wire) => {
    for (const n of AGENT_NAMES) for (const s of Object.values(AGENTS[n].auth)) s.hubState?.(hubLogin(x.logins?.[n]));
    return x;
  };
  const renew = (holds: object[], ms?: number): Promise<Wire>[] => {
    if (!holds.length) return [];
    const got = post("/v1/renew", { holds, ...(auth && { auth }) }, undefined, ms).then(heard);
    return holds.map((_, i) => got.then((x) => renewed(x.leases?.[i])));
  };
  const refused = (e: unknown) => LOST.includes((e as { code?: string }).code ?? "") || (!!dead && Object.hasOwn(TOKEN_EXIT, (e as { code?: string }).code ?? ""));
  const same = (r: Row, t: HubTask) => t.attempt_id === r.attempt_id && t.fence === r.fence;
  const fenced = (r: Row) => `/v1/tasks/${r.task}?attempt_id=${r.attempt_id}&fence=${r.fence}`;
  // A held row whose report the hub took, but whose answer was lost or never recorded.
  const reported = (r: Row) => send("GET", fenced(r)).then((got) => (got.standing as Standing).as === "review", (e) => (refused(e) ? false : Promise.reject(e)));
  // Claimed and still in start(), which can fetch or clone for longer than a lease, so renewed with no window.
  const starting = new Set<string>();
  // Claims whose window `confirmed` is opening right now.
  const opening = new Set<string>();
  // A claim-next whose answer was lost, sent again unchanged so the hub replays a grant it made.
  let unanswered: { key: string; body: object } | undefined;
  // Tasks this host gave back or failed to start since the last pass began.
  const passed = new Set<string>();
  let countLogged = false;
  // Grants whose give-back never reached the hub, sent again before the next pull.
  const unreturned = new Map<string, { g: Grant; reason: string }>();
  // Grants `next` answered that are not held or given back yet, renewed by the tick while earlier grants of their batch start, or while an intake grant runs.
  const granted = new Map<string, Grant>();
  // Intake grants running here, by attempt, each with its stop and the hub's requeue deadline: an answer outlives its lost lease, so its task may be granted again meanwhile.
  const intakes = new Map<Grant, IntakeRun>();
  let swept = performance.now();
  const intakeLeft = (run: IntakeRun) => Math.min(run.wall - Date.now(), run.mono - performance.now()) - INTAKE_CMD_MS;
  // Stopped INTAKE_CMD_MS before the hub may requeue the claim, so no command of the run outlives it, even when this runner dies first.
  const intakeArm = (run: IntakeRun) => {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => (intakeLeft(run) > 0 ? intakeArm(run) : run.stop.abort(new Error("lease ran out unrenewed"))), Math.max(0, intakeLeft(run))).unref();
  };
  // Checked at each launch as well, since a suspend can hold the stop timer past the cutoff; 10 s cover the kill grace and the drain.
  const intakeSecs = (run: IntakeRun) => (secs: number) => {
    if (intakeLeft(run) <= 0) run.stop.abort(new Error("lease ran out unrenewed"));
    run.stop.signal.throwIfAborted();
    return Math.min(secs, Math.floor((intakeLeft(run) + INTAKE_CMD_MS) / 1000) - 10);
  };
  // A malformed renew answer leaves the last cutoff in place.
  const intakeLease = (g: Grant, sent: Sent, got: Wire) => {
    const run = intakes.get(g);
    // A `claimed` lease has no grace, and the run starts only once the hub has it `working`.
    if (!run || unsent.has(g) || !lease(got) || got.state !== "working") return;
    run.wall = sent.wall + (got.requeue_ms as number);
    run.mono = sent.mono + (got.requeue_ms as number);
    intakeArm(run);
  };
  const lease = (w: unknown): w is { state: string; requeue_ms: number } => typeof (w as Wire | null)?.state === "string" && Number.isFinite((w as Wire).requeue_ms);
  // Out of the counted names first, so a removal that fails frees the slot all the same; the owner record goes last, so the sweep can try again.
  const removeAttempt = (dir: string) => {
    const done = INTAKE_ATTEMPT.test(basename(dir)) ? `${dir}.done` : dir;
    if (done !== dir) renameSync(dir, done);
    for (const e of readdirSync(done)) if (e !== INTAKE_OWNER) rmSync(join(done, e), { recursive: true, force: true });
    rmSync(done, { recursive: true, force: true });
  };
  const attemptDir = (g: Grant) => join(intakeRoot(cfg), `${g.task.id}.${g.attempt_id}`);
  // Answers not yet recorded by the hub, sent again by the tick until it records them or no longer lets this host hold the task.
  const unsent = new Map<Grant, { answer: object; key: string; fallback?: true }>();
  // Whether the hub has this run's startup call, which requeues the claims this node no longer holds, and the call in flight.
  let announced = false;
  let announcing: Promise<boolean> | undefined;
  // One hub call at a time per node, so the renew timer never races a pass's report, release or exit.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const p = queue.then(f);
    queue = p.catch(() => {});
    return p;
  };
  // Marked lost only once stopped, so a failed stop is tried again; the exit proof then lets the hub requeue at once.
  const lose = async (r: Row, why: string, ms?: number) => {
    // Once the token is refused, `halt` stops every session first and then sends the proofs.
    if (dead) return;
    await stopHeld(r);
    // Refused while it stopped: `halt` proves this row after every other stop.
    if (dead) return;
    await prove(r, why, ms);
  };
  const stopHeld = async (r: Row) => {
    const wins = await windows(cfg, io);
    await stopSession(cfg, io, r.repo, r.ticket, wins);
    if (!wins.listed && !wins.absent) throw new Error(`tmux windows unknown, so ${winName(r.repo, r.ticket)} may still run`);
    // Before the exit proof: once the window is gone no renew retries, so a lost answer would strand it.
    const failed = [() => clearParked(io, repoDir(cfg, r.repo), r.ticket), () => existsSync(appFile(r)) && save(appFile(r), ""), () => unseat(r), () => unlogin(r)].flatMap((f) => {
      try {
        f();
        return [];
      } catch (e) {
        return [e as Error];
      }
    });
    // A dead token's run exits once every session is stopped; files left behind must not hold it up.
    if (failed[0] && !dead) throw failed[0];
    for (const e of failed) io.log(`${r.repo}/${r.ticket}: stopped, but its files were not cleared: ${e.message}`);
    expiry.delete(winName(r.repo, r.ticket));
  };
  const prove = async (r: Row, why: string, ms?: number, shutdown = false) => {
    let to: Row["state"] = "lost";
    try {
      await hubCall("POST", at(r, "exited"), hold(r), AbortSignal.timeout(ms ?? CALL_MS), undefined, shutdown);
    } catch (e) {
      // A dead token's exit proof is best-effort: its stop is confirmed, and the hub requeues the claim at the deadline this runner last heard.
      if (!refused(e) && !dead) throw e;
      if (!dead && r.state === "held" && (await reported(r))) to = "ended";
    }
    mark(r, to);
    io.log(`stopped ${r.repo}/${r.ticket}: ${r.task} ${why}; clone and files kept`);
  };
  // False when the hub refused the attempt, which is then stopped; true when written, or when no live claim of this node backs the session.
  const end = (repo: string, ticket: string, op: string, body: object = {}) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (r?.state !== "held") return r?.state !== "lost";
      const write = () => post(at(r, op), { ...hold(r), ...body }).then(() => undefined, (e) => (refused(e) ? (e as Error) : Promise.reject(e)));
      let no = await write();
      if (no && op !== "exited" && (await revive(r))) no = await write();
      if (no) {
        await lose(r, `refused: ${no.message}`);
        return false;
      }
      mark(r, "ended");
      // A PR in review holds no claim, so no session or token either; the tick retries a failed stop.
      if (op === "report") await stopEnded(r);
      return true;
    });

  const stopEnded = (r: Row) =>
    stopHeld(r).then(
      () => (unstopped.delete(winName(r.repo, r.ticket)), io.log(`stopped ${r.repo}/${r.ticket}: PR in review; clone kept`)),
      (e: Error) => (unstopped.add(winName(r.repo, r.ticket)), io.log(`stop ${r.repo}/${r.ticket} failed: ${e.message}`)),
    );
  // When each claim's App token expires, by this clock; unknown after a restart, so refreshed at once.
  const expiry = new Map<string, number>();
  const appFile = (r: Row) => forgeOf(r.repo).tokenFile(repoDir(cfg, r.repo), r.ticket);
  // A local hub with no App leaves the session on the host's gh login; a remote one fails the start. A refusal empties the file, so nono's capture fails instead.
  const mint = async (r: Row, revived = false): Promise<string | undefined> => {
    const k = winName(r.repo, r.ticket);
    try {
      const got = await post(at(r, "github-token"), hold(r));
      save(appFile(r), got.token);
      expiry.set(k, Date.parse(got.expires_at));
      return got.co_author;
    } catch (e) {
      expiry.delete(k);
      if ((e as { code?: string }).code === "not_configured" && cfg.node.local) return void rmSync(appFile(r), { force: true });
      if (!refused(e)) throw e;
      if (!revived && (await revive(r))) return mint(r, true);
      save(appFile(r), "");
      throw e;
    }
  };
  // When each claim's hub-held agent logins (`runner.auth` source `hub`) are next asked for, by this clock; unknown after a restart, so asked at once.
  const loginDue = new Map<string, number>();
  const claimFiles = (r: Pick<Row, "repo" | "ticket">, all = false) => AGENT_NAMES.flatMap((n) => {
    const sources = all ? Object.values(AGENTS[n].auth) : [authSource(cfg, n)];
    return sources.flatMap((s) => {
      const file = s.claimFile?.(join(repoDir(cfg, r.repo), r.ticket));
      return file ? [[n, file] as const] : [];
    });
  });
  // Gone with the live claim, whichever source wrote it.
  const unlogin = (r: Pick<Row, "repo" | "ticket">) => {
    for (const [n, file] of claimFiles(r, true)) {
      rmSync(file, { force: true });
      loginDue.delete(`${winName(r.repo, r.ticket)} ${n}`);
    }
  };
  // A failure is logged, and the tick removes the files of every row no longer held again.
  const unloginLater = (r: Pick<Row, "repo" | "ticket">) => {
    try {
      unlogin(r);
    } catch (e) {
      once(io, `${r.repo}/${r.ticket}: agent login files not removed, tried again each tick: ${(e as Error).message}`);
    }
  };
  // Asked for only by the live holder: at a start for the configured sources, where a failed ask empties the file, so only a session that needs the login fails; then by the tick for the files the session started with, keeping a served one.
  const logins = async (r: Row, start = true) => {
    if (start) unlogin(r);
    if (r.state !== "held") return;
    for (const [n, file] of start ? claimFiles(r) : claimFiles(r, true).filter(([, f]) => existsSync(f))) {
      const k = `${winName(r.repo, r.ticket)} ${n}`;
      if (!start && (loginDue.get(k) ?? 0) > Date.now()) continue;
      let got: Wire | undefined;
      try {
        got = await post(at(r, "agent-token"), { ...hold(r), agent: n });
        loginDue.set(k, Math.max(Math.min(Number(got.expires_at) - LOGIN_REFRESH_MS, Date.now() + LOGIN_ASK_MS), Date.now() + LOGIN_RETRY_MS));
      } catch (e) {
        loginDue.set(k, Date.now() + LOGIN_RETRY_MS);
        once(io, `${n} login ${r.task}: the hub served none: ${(e as Error).message}`);
      }
      // An answer that lands after the claim ended would bring back a file its end removed.
      const now = row(r.repo, r.ticket);
      if (now?.state !== "held" || now.attempt_id !== r.attempt_id) return;
      if (got) save(file, String(got.login));
      else if (start) save(file, "");
    }
  };
  const hubFile = (r: Pick<Row, "repo" | "ticket">) => hubTokenFile(repoDir(cfg, r.repo), r.ticket);
  const unseat = (r: Pick<Row, "repo" | "ticket">) => {
    try {
      rmSync(hubFile(r), { force: true });
    } catch (e) {
      io.log(`${r.repo}/${r.ticket}: session token file not removed: ${(e as Error).message}`);
    }
  };
  // A remote hub's session calls it with a token of its own attempt; a local hub's session goes through this runner's files. Gone once no claim backs it.
  const seat = async (r: Row, revived = false): Promise<void> => {
    if (cfg.node.local || r.state !== "held") return unseat(r);
    try {
      const got = await post(at(r, "session-token"), hold(r));
      save(hubFile(r), JSON.stringify({ hub: cfg.node.hub, task: got.task, token: got.token }));
    } catch (e) {
      // A resume's lease may have lapsed while handed off; renewing revives it, as for the App token.
      if (!revived && refused(e) && (await revive(r).catch(() => false))) return seat(r, true);
      unseat(r);
      io.log(`session token ${r.task}: not minted, so its session uses the run files: ${(e as Error).message}`);
    }
  };
  const minted = (r: Row) => (statSync(appFile(r), { throwIfNoEntry: false })?.size ?? 0) > 0;
  const fresh = (repo: string, ticket: string) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (r?.state !== "held" || due(r)) throw new Error(`${repo}/${ticket}: no live claim of this node to push with`);
      if (!minted(r) || (expiry.get(winName(repo, ticket)) ?? 0) - Date.now() > APP_REFRESH_MS) return;
      await mint(r).catch((e) => io.log(`github token ${r.task}: not refreshed: ${(e as Error).message}`));
    });

  let ticking = false;
  // Each claim's deadline on the monotonic clock, beside `lease_until` on the wall clock: due once either says so, so neither a clock stepped back nor a suspend extends it.
  const monos = new Map<string, number>();
  const left = (r: Row) => Math.min((r.lease_until ?? 0) - Date.now(), (monos.get(winName(r.repo, r.ticket)) ?? Infinity) - performance.now());
  // A claim with no lease kept (none answered yet) counts as due: it may be past the hub's requeue.
  const due = (r: Row) => left(r) <= STOP_MS;
  const until = (r: Row, wall: number, mono = performance.now() + wall - Date.now()) => {
    monos.set(winName(r.repo, r.ticket), mono);
    arm({ ...r, lease_until: wall });
  };
  // Stops a session on time even while the hub hangs the tick or the queue; armed only by a lease answer or a tick, never when a worker is built.
  const stops = new Map<string, ReturnType<typeof setTimeout>>();
  const disarm = (r: Pick<Row, "repo" | "ticket">) => {
    const k = winName(r.repo, r.ticket);
    clearTimeout(stops.get(k));
    stops.delete(k);
    monos.delete(k);
  };
  const arm = (r: Row) => {
    const k = winName(r.repo, r.ticket);
    // A restart's kept lease, pinned to this clock at once so a later step back cannot stretch it.
    if (!monos.has(k) && r.lease_until !== null) monos.set(k, performance.now() + r.lease_until - Date.now());
    clearTimeout(stops.get(k));
    const timer = setTimeout(() => {
      if (stops.get(k) === timer) stops.delete(k);
      const lapsing = () => {
        const now = row(r.repo, r.ticket);
        return now?.state === "held" && now.attempt_id === r.attempt_id && due(now) ? now : undefined;
      };
      // A timer may fire a fraction early by the clocks `due` reads.
      const early = row(r.repo, r.ticket);
      if (early?.state === "held" && early.attempt_id === r.attempt_id && !due(early)) return arm(early);
      // The window goes on time; the hub calls wait their turn, so they never race this claim's report or start.
      (async () => {
        if (!lapsing()) return;
        const wins = await windows(cfg, io);
        if (!lapsing()) return;
        const had = wins.has(k);
        // A window that `confirmed` is still opening is left to the turn below, which stops it if still due.
        if (had || !wins.listed || !opening.has(k)) await stopSession(cfg, io, r.repo, r.ticket, wins);
        if (had) io.log(`stopped ${r.repo}/${r.ticket}: lease ran out unrenewed`);
        await serial(async () => {
          // A renew answered after the stop does not bring the stopped session back.
          const now = row(r.repo, r.ticket);
          if (now?.state === "held" && now.attempt_id === r.attempt_id && (had || due(now))) await lose(now, "lease ran out unrenewed", RETRY_MS);
        });
      })().catch((x: Error) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
    }, Math.max(0, Math.ceil(left(r) - STOP_MS))).unref();
    stops.set(k, timer);
  };
  const leased = (r: Row, sent: Sent, got: Wire) => {
    const wall = sent.wall + (got.requeue_ms as number);
    if (db.run("UPDATE attempts SET lease_until = ? WHERE repo = ? AND ticket = ? AND attempt_id = ? AND state = 'held'", [wall, r.repo, r.ticket, r.attempt_id]).changes) until(r, wall, sent.mono + (got.requeue_ms as number));
    return got.state as string;
  };
  // A lapsed lease, or an orphan the hub has not requeued, is renewed before its session is given up; false when the hub refuses it.
  const revive = async (r: Row) => {
    if (r.state !== "held" || due(r)) return false;
    const sent = stamp();
    try {
      leased(r, sent, await renew([claimOf(r)])[0]!);
      return true;
    } catch (e) {
      if (refused(e)) return false;
      throw e;
    }
  };
  // A session this node still runs: its window is open (or tmux could not say), it is starting, or it is handed off.
  const alive = (r: Row, wins: Awaited<ReturnType<typeof windows>>) => !wins.listed || wins.has(winName(r.repo, r.ticket)) || starting.has(winName(r.repo, r.ticket)) || handedOff(repoDir(cfg, r.repo), r.ticket);
  const renewOne = async (r: Row, wins: Awaited<ReturnType<typeof windows>>, sent: Sent, got: Promise<Wire>) => {
    const k = winName(r.repo, r.ticket);
    try {
      if (leased(r, sent, await got) === "claimed" && !starting.has(k) && (wins.has(k) || handedOff(repoDir(cfg, r.repo), r.ticket))) await working(r);
    } catch (e) {
      const why = (e as Error).message;
      if (!refused(e) && !due(r)) return io.log(`renew ${r.task} failed: ${why}`);
      if (refused(e) && (await reported(r))) return mark(r, "ended"), void (await stopEnded(r));
      await lose(r, refused(e) ? `lease lost: ${why}` : `lease ran out unrenewed: ${why}`, RETRY_MS).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
    }
  };
  const intakeReport = (g: Grant, body: object, key?: string) => post(`/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, ...body }, key);
  const finish = (g: Grant) => {
    unsent.delete(g);
    clearTimeout(intakes.get(g)?.timer);
    intakes.delete(g);
    if (granted.get(g.task.id) === g) granted.delete(g.task.id);
    try {
      removeAttempt(attemptDir(g));
    } catch (e) {
      io.log(`intake ${g.task.id}: its run dir not removed: ${(e as Error).message}`);
    }
  };
  // An unsure send goes again under its key, so a report the hub recorded is answered, not redone; a refused one goes once more after a renew, under a new key, since the hub keeps the refusal under the old.
  const deliver = async (g: Grant, again = true): Promise<void> => {
    const p = unsent.get(g);
    if (!p) return;
    const e = await intakeReport(g, p.answer, p.key).then(() => undefined, (x: Wire) => x);
    if (!e) return finish(g);
    if (e.status === 400 && !p.fallback) {
      const error = `the hub refused the answer: ${e.message}`.slice(0, 500);
      unsent.set(g, { answer: "verdict" in p.answer ? { verdict: { error } } : { result: { error, rechecks: [] } }, key: `${p.key}:refused`, fallback: true });
      return deliver(g, again);
    }
    if (!refused(e) || !again) return io.log(`intake ${g.task.id}: answer not recorded yet, sent again: ${e.message}`);
    const back = await renew([grantOf(g)])[0]!.then(() => true, (x: Error) => (refused(x) ? false : (io.log(`intake ${g.task.id}: answer not recorded yet, renew failed: ${x.message}`), undefined)));
    if (back === false) return io.log(`intake ${g.task.id}: answer lost, the hub took the task back: ${e.message}`), finish(g);
    if (back) return (p.key = crypto.randomUUID()), deliver(g, false);
  };
  const renewGrant = (g: Grant, sent: Sent, got: Promise<Wire>) =>
    got.then(
      async (w) => {
        g.at = sent.wall;
        g.mono = sent.mono;
        intakeLease(g, sent, w);
        if (unsent.has(g)) await deliver(g);
        else if (w.state === "claimed" && intakes.has(g)) await intakeReport(g, { outcome: "working" }).catch((e: Error) => io.log(`working ${g.task.id}: not reported: ${e.message}`));
      },
      async (e) => {
        if (unsent.has(g)) await deliver(g);
        else if (refused(e) && intakes.has(g)) intakes.get(g)!.stop.abort(new Error(`lease lost: ${(e as Error).message}`));
        else if (refused(e) && granted.get(g.task.id) === g) granted.delete(g.task.id);
      },
    );
  // At most two requests in one turn of the queue, so a hanging hub holds the tick for one call's timeout, whatever the claim count.
  const renewAll = (wins: Awaited<ReturnType<typeof windows>>) =>
    serial(async () => {
      const rows = db
        .query<Row, []>("SELECT * FROM attempts WHERE state = 'held'")
        .all()
        .filter((r) => alive(r, wins));
      // A suspend stalls the stop timers, so a deadline already past stops its run here; a stopped run is never renewed.
      for (const [g, run] of intakes) if (!unsent.has(g) && intakeLeft(run) <= 0) run.stop.abort(new Error("lease ran out unrenewed"));
      const grants = [...granted.values()].filter((g) => !intakes.get(g)?.stop.signal.aborted);
      // An idle runner still heartbeats, so the hub keeps its pool slot and the runner learns of a refused token.
      if (!rows.length && !grants.length) return void (await post("/v1/renew", { holds: [], ...(auth && { auth }) }).then(heard).catch((e: Error) => io.log(`heartbeat failed: ${e.message}`)));
      const sent = stamp();
      const late: Row[] = [], rest: Row[] = [];
      for (const r of rows) (due(r) ? late : rest).push(r);
      for (const r of rest) arm(r);
      // A due claim must hear back before the hub's requeue, so its own request is aborted at a retry's timeout and never lands after its stop.
      const gotLate = renew(late.map(claimOf), RETRY_MS);
      const got = renew([...rest.map(claimOf), ...grants.map(grantOf)]);
      const one = (r: Row, p: Promise<Wire>) => renewOne(r, wins, sent, p).catch((e: Error) => io.log(`renew ${r.task} failed: ${e.message}`));
      await Promise.allSettled([...late.map((r, i) => one(r, gotLate[i]!)), ...rest.map((r, i) => one(r, got[i]!)), ...grants.map((g, i) => renewGrant(g, sent, got[rest.length + i]!))]);
    });

  // Ends the start lease once the window is open; the tick sends it again while the hub's lease still says `claimed`.
  const working = (r: Row, ms?: number) => {
    const sent = stamp();
    return post(at(r, "report"), { ...hold(r), outcome: "working" }, undefined, ms).then(
      (got) => void leased(r, sent, got),
      (e) => io.log(`working ${r.task}: not reported: ${(e as Error).message}`),
    );
  };
  // Opens right after the hub confirms this attempt holds the task with launch margin left; gives up the claim only on the hub's no.
  const confirmed = async (r: Row, open: () => Promise<unknown>, what: string, renewed = false): Promise<boolean> => {
    const sent = stamp();
    // A short, lapsed or orphaned lease is renewed once, then checked again.
    const reconfirm = async () => {
      try {
        leased(r, sent, await renew([claimOf(r)])[0]!);
      } catch (e) {
        if (!refused(e)) return io.log(`${what} ${r.task}: claim unconfirmed: ${(e as Error).message}`), false;
        await lose(r, `no longer held at ${what}: ${(e as Error).message}`).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
        return false;
      }
      return confirmed(r, open, what, true);
    };
    let got: Wire | undefined;
    try {
      got = await send("GET", fenced(r));
    } catch (e) {
      if (!refused(e)) return io.log(`${what} ${r.task}: claim unconfirmed: ${(e as Error).message}`), false;
    }
    // A reply buffered past its lease margin may predate a reassignment, so it is not trusted.
    if (Math.max(performance.now() - sent.mono, Date.now() - sent.wall) >= LAUNCH_MARGIN) return io.log(`${what} ${r.task}: claim unconfirmed: the hub answered too late for its lease margin`), false;
    // shortcut: a cancel landing between this answer and the window is stopped by the next renew (60 s), not before.
    if (got?.holds !== true) {
      if (!renewed && !due(r)) return reconfirm();
      await lose(r, `no longer held at ${what}: ${got?.task.state ?? "refused"}`).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
      return false;
    }
    if (got.launch_ok !== true) {
      if (renewed || got.launch_ok !== false) return io.log(`${what} ${r.task}: claim unconfirmed: its lease is too short to launch on`), false;
      return reconfirm();
    }
    const now = row(r.repo, r.ticket);
    if (now?.state !== "held" || now.attempt_id !== r.attempt_id) return io.log(`${what} ${r.task}: claim dropped while confirming`), false;
    if (due(now)) return renewed ? (io.log(`${what} ${r.task}: claim unconfirmed: its stop deadline here is near`), false) : reconfirm();
    opening.add(winName(r.repo, r.ticket));
    try {
      await open();
    } finally {
      opening.delete(winName(r.repo, r.ticket));
    }
    // Ends by the stop deadline, so the stop timer's queued turn is never held past it.
    await working(r, Math.max(1_000, left(now) - STOP_MS));
    return true;
  };
  const held = (repo: string, ticket: string, open: () => Promise<unknown>) =>
    serial(async () => {
      const r = row(repo, ticket);
      return r?.state === "held" && confirmed(r, open, "start");
    });
  // A write sent again unchanged after a failure keeps its key, so the hub replays one whose reply was lost.
  const keys = new Map<string, string>();
  // A held claim, or one whose PR is in review.
  const track = (repo: string, ticket: string, op: object) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to write its ticket through the hub with`);
      const body = { ...hold(r), ...op };
      const write = `${r.task}\n${JSON.stringify(body)}`;
      const key = keys.get(write) ?? `track:${crypto.randomUUID()}`;
      keys.set(write, key);
      await post(at(r, "tracker"), body, key).catch((e) => {
        const status = (e as { status?: number }).status ?? 0;
        // A definite refusal is stored under its key, so a retry with it would only replay that.
        if (status >= 400 && status < 500 && status !== 429) keys.delete(write);
        throw e;
      });
      keys.delete(write);
    });

  // A release the hub refuses (a lapsed lease, a started claim) falls back to proof of exit, which frees the task at once.
  const giveBack = (g: Grant, reason: string, ms?: number) =>
    serial(async () => {
      if (granted.get(g.task.id) === g) granted.delete(g.task.id);
      const mine = () => unreturned.get(g.task.id)?.g === g;
      const h = { attempt_id: g.attempt_id, fence: g.fence };
      const release = () => post(`/v1/tasks/${g.task.id}/release`, { ...h, reason }, undefined, ms);
      try {
        await release().catch((e: Wire) => (refused(e) || e.code === "not_releasable" ? post(`/v1/tasks/${g.task.id}/exited`, h, undefined, ms) : Promise.reject(e)));
        if (mine()) unreturned.delete(g.task.id);
      } catch (e) {
        if (refused(e)) {
          if (mine()) unreturned.delete(g.task.id);
        } else if (g.fence >= (unreturned.get(g.task.id)?.g.fence ?? 0)) unreturned.set(g.task.id, { g, reason });
        io.log(`${g.task.id}: not given back: ${(e as Error).message}`);
      }
    });

  // The attempt dirs a crashed run or a failed removal left, once any command a crashed run started has run out; only real dirs this runner marked, never through a symlink.
  const sweepIntake = () => {
    const root = intakeRoot(cfg);
    if (!intakeRootOk(cfg)) return io.log(`intake: ${root} is not a dir, so its attempts were left alone`);
    if (!existsSync(root)) return;
    const live = new Set([...intakes.keys()].map((g) => `${g.task.id}.${g.attempt_id}`));
    for (const a of readdirSync(root)) {
      const dir = join(root, a);
      if (!LEFT.test(a) || live.has(a) || !lstatSync(dir).isDirectory() || !lstatSync(join(dir, INTAKE_OWNER), { throwIfNoEntry: false })?.isFile()) continue;
      try {
        removeAttempt(dir);
      } catch (e) {
        io.log(`intake: ${dir} not removed: ${(e as Error).message}`);
      }
    }
  };

  const startup = () =>
    serial(async (): Promise<string[]> => {
      const holds = db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all().map((r) => ({ task: r.task, ...hold(r) }));
      const got = heard(await post("/v1/startup", { holds }));
      announced = true;
      return got.requeued;
    });
  // True once the hub has this run's startup call; the tick and each pull send it until then, one call at a time.
  const announce = (): Promise<boolean> =>
    announced
      ? Promise.resolve(true)
      : (announcing ??= startup()
          .then(
            (moved) => (moved.length && io.log(`hub requeued ${moved.join(", ")}: not held here at startup`), true),
            (e: Error) => (io.log(`startup call failed: ${e.message}`), false),
          )
          .finally(() => (announcing = undefined)));
  const giveBackAgain = async () => {
    for (const { g, reason } of [...unreturned.values()]) await giveBack(g, reason, RETRY_MS);
  };

  return {
    /** Claims up to `max` hub tasks in `repos`, passing over those `passOver` named, waiting up to `wait` s for one; none when the hub refuses or is unreachable. */
    next: async (o: { max: number; repos: string[]; limits?: Record<string, number>; review_full?: string[]; kinds?: string[]; intake?: boolean; wait?: number }): Promise<Grant[]> => {
      if (!(await announce())) return [];
      await giveBackAgain();
      const req = unanswered ?? { key: crypto.randomUUID(), body: { max: o.max, repos: o.repos, ...(o.limits && { limits: o.limits }), ...(o.review_full && { review_full: o.review_full }), ...(o.kinds && { kinds: o.kinds }), ...(o.intake && { intake: true }), skip: [...passed, ...waiting.keys(), ...[...intakes.keys()].map((g) => g.task.id)] } };
      const wait = o.wait ?? 0;
      const sent = Date.now();
      const mono = performance.now();
      let got: Wire;
      try {
        got = await hubCall("POST", `/v1/claim-next${wait ? `?wait=${wait}` : ""}`, req.body, AbortSignal.timeout(CALL_MS + wait * 1000), req.key);
      } catch (e) {
        // A 401, 404 or 429 came before the hub ran the request, so one still unanswered stays; any other answer ends it.
        const status = (e as Wire).status as number | undefined;
        if (unknown(e as Wire)) unanswered = req;
        else if (![401, 404, 429].includes(status!)) unanswered = undefined;
        return io.log(`not claimed: ${(e as Error).message}`), [];
      }
      const replayed = req === unanswered;
      unanswered = undefined;
      const grants = ((got.grants ?? []) as Omit<Grant, "at">[]).map((g) => ({ ...g, at: sent, mono }));
      if (!replayed || !grants.length) return grants.forEach((g) => granted.set(g.task.id, g)), grants;
      // A replayed grant may be older than its lease, or its task since canceled: renewed, else given back.
      const live: Grant[] = [];
      const lapsed: [Grant, Error][] = [];
      await serial(() => {
        const fresh = grants.map((g) => ({ ...g, at: Date.now(), mono: performance.now() }));
        const got = renew(grants.map(grantOf));
        return Promise.allSettled(fresh.map((f, i) => got[i]!.then(() => void (live.push(f), granted.set(f.task.id, f)), (e: Error) => void lapsed.push([grants[i]!, e]))));
      });
      for (const [g, e] of lapsed) await giveBack(g, `replayed claim not renewed: ${e.message}`);
      return live;
    },
    /** Has this host's pulls pass over task `id` until `newPass`. */
    passOver: (id: string) => void passed.add(id),
    /** Sets the agent credential states each renew reports; a task waiting on an agent no longer broken may be claimed again. */
    auth: (states: Record<string, AuthState>) => {
      auth = states;
      for (const [id, agent] of waiting) if (states[agent]?.status !== "broken") waiting.delete(id);
    },
    /** Has this host's pulls pass over task `id` while `agent`'s credential stays broken, and tells the hub so before the give-back, which it then may leave uncounted. */
    waitFor: async (id: string, agent: AgentName) => {
      waiting.set(id, agent);
      auth = { ...auth, [agent]: authState(cfg, io, agent) };
      await post("/v1/renew", { holds: [], auth }).then(heard, (e: Error) => io.log(`heartbeat failed: ${e.message}`));
    },
    /** Lets the next pull try again the tasks passed over. */
    newPass: () => void (passed.clear(), (countLogged = false)),
    /** Records grant `g` as the ticket's claim before its session starts, answering the areas its PR must keep to. */
    hold: (repo: string, ticket: string, g: Grant) =>
      serial(async () => {
        const k = winName(repo, ticket);
        db.transaction(() => {
          db.run("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?, ?, ?, 'held', ?, ?)", [repo, ticket, g.task.id, g.attempt_id, g.fence, g.at + START_LEASE, g.through ?? null]);
          backfill(db, repo, ticket, g.task.id, g.backlog ?? []);
        })();
        unstopped.delete(k);
        if (granted.get(g.task.id) === g) granted.delete(g.task.id);
        until(row(repo, ticket)!, g.at + START_LEASE, g.mono === undefined ? undefined : g.mono + START_LEASE);
        starting.add(k);
        return { area: g.area?.paths, taken: g.taken } as Bounds;
      }),
    /** Gives back a grant this host will not start, before it is recorded. */
    giveBack,
    /** Runs intake grant `g` in the background in `root`, its attempt dir, once the hub has it `working`, then reports what `work` answers; the tick renews it meanwhile, and its slot is held until the hub records the answer or takes the task back. A run whose claim the hub refuses, or whose lease nears its requeue, is stopped through `work`'s signal and reports nothing, and `secs` caps each command's timeout to the time left, throwing past the cutoff; an answer the hub rejects is reported as an error instead. Answers why `g` did not start (its attempt dir could not be made), else undefined. */
    intake: (g: Grant, work: (root: string, signal: AbortSignal, secs: (secs: number) => number) => Promise<{ result: object } | { verdict: object }>) => {
      const root = attemptDir(g);
      // Counted only once it holds the owner record, so the sweep can always take a dir a crash left.
      const tmp = `${root}.tmp`;
      let made = false;
      try {
        mkdirSync(intakeRoot(cfg), { recursive: true });
        if (!intakeRootOk(cfg)) throw new Error(`${intakeRoot(cfg)} is not a dir`);
        mkdirSync(tmp);
        made = true;
        writeFileSync(join(tmp, INTAKE_OWNER), "");
        renameSync(tmp, root);
      } catch (e) {
        try {
          if (made) rmSync(tmp, { recursive: true, force: true });
        } catch {} // A `.tmp` left holds no slot, and the sweep takes it once marked.
        return `its run dir: ${(e as Error).message}`;
      }
      const run: IntakeRun = { stop: new AbortController(), wall: Infinity, mono: Infinity };
      intakes.set(g, run);
      void (async () => {
        // A run starts only once the hub has it `working`, whose requeue waits out the grace its commands need.
        const usable = (w: unknown) => lease(w) && w.state === "working" && w.requeue_ms > INTAKE_CMD_MS;
        let sent = stamp();
        let got: unknown = await serial(() => intakeReport(g, { outcome: "working" })).catch((e: Error) => e);
        // A report the hub may have committed (a lost or malformed reply) is settled by one renew, so it charges no retry.
        if (!usable(got) && !(got instanceof Error && refused(got))) (sent = stamp()), (got = await serial(() => renew([grantOf(g)])[0]!).catch((e: Error) => e));
        const why = got instanceof Error ? got.message : !usable(got) ? `the hub answered ${String(JSON.stringify(got)).slice(0, 200)}, not a working lease` : undefined;
        if (why) {
          io.log(`intake ${g.task.id}: not run: ${why}`);
          finish(g);
          return void ((got instanceof Error && refused(got)) || (await giveBack(g, `its working report failed: ${why}`.slice(0, 500))));
        }
        intakeLease(g, sent, got as Wire);
        const answer = await (run.ended = work(root, run.stop.signal, intakeSecs(run)).catch((e: Error) => e));
        clearTimeout(run.timer);
        if (run.stop.signal.aborted) {
          const why = `stopped: ${(run.stop.signal.reason as Error).message}`;
          return io.log(`intake ${g.task.id}: ${why}`), finish(g), void (await giveBack(g, why.slice(0, 500)));
        }
        if (answer instanceof Error) return io.log(`intake ${g.task.id}: failed: ${answer.message}`), finish(g), void (await giveBack(g, `intake run failed: ${answer.message}`.slice(0, 500)));
        unsent.set(g, { answer, key: `intake:${g.task.id}:${g.attempt_id}` });
        await serial(() => deliver(g));
      })().catch((e: Error) => io.log(`intake ${g.task.id}: ${e.message}`));
    },
    /** Intake runs in flight on this host, its own and any other process's in the workspace; past a failed count, no slot is free. */
    intakeRuns: () => {
      try {
        return intakeRuns(cfg);
      } catch (e) {
        if (!countLogged) io.log(`intake: runs in flight unknown, so nothing starts this pass: ${(e as Error).message}`), (countLogged = true);
        return Infinity;
      }
    },
    held,
    /** Queues `op` on the hub for the ticket's claim here. */
    track,
    /** The hub task this node last claimed for the ticket. */
    taskOf: (repo: string, ticket: string) => row(repo, ticket)?.task,
    /** Attaches a `kind` artifact to the ticket's task, while its claim here holds it or has its PR in review. */
    attach: (repo: string, ticket: string, kind: "phases" | "finding" | "notes", body: object) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to attach its ${kind} with`);
        await post(at(r, "artifacts"), { ...hold(r), kind, body });
      }),
    /** The ticket's tracker comments the hub took in after hub event `after`, in that order, page by page, while this node holds its task. */
    comments: (repo: string, ticket: string, after = 0) =>
      serial(async (): Promise<TicketComment[]> => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return [];
        const all: TicketComment[] = [];
        for (;;) {
          const { comments } = await send("GET", `${at(r, "comments")}?${new URLSearchParams({ attempt_id: String(r.attempt_id), fence: String(r.fence), after: String(all.at(-1)?.seq ?? after) })}`);
          all.push(...(comments as { seq: number; id: string; author: string; trust: string; body: string; created_at: string; answer?: boolean }[]).map((c) => ({ seq: c.seq, id: c.id, author: c.author, trust: c.trust, body: c.body, createdAt: c.created_at, answer: c.answer })));
          if (comments.length < COMMENTS_PAGE) return all;
        }
      }),
    /** The task's latest run notes, while this node's claim holds it. */
    notes: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return;
        const { artifacts } = await send("GET", fenced(r));
        return (artifacts as { kind: string; body: { handoff: string } }[]).findLast((a) => a.kind === "notes")?.body;
      }),
    /** A hub read with this node's token. */
    get: (path: string) => send("GET", path),
    /** Whether this node's attempt of a handed-off ticket has its PR in review, so a resume opens no session and frees the clone for its next feedback round. */
    reviewing: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return false;
        const got = await send("GET", fenced(r));
        const s: Standing = got.standing;
        if (!(s.as === "review" && s.of === "work" && typeof got.pr === "string")) return false;
        if (r.state === "held") mark(r, "ended");
        io.log(`${repo}/${ticket}: PR in review, no session opened`);
        return true;
      }),
    /** Opens a resumed hand-off's window past a start's check while this attempt holds the task. */
    resumed: (repo: string, ticket: string, open: () => Promise<unknown>) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return false;
        const got = await send("GET", fenced(r));
        const task: HubTask = got.task;
        if (same(r, task) && r.state === "held") {
          // Before the check, so the mint's round trips never eat into the launch margin; a refusal is left for the check to lose.
          await mint(r).catch((e) => { if (!refused(e)) throw e; });
          return confirmed(r, open, "resume");
        }
        if (r.state === "held") await lose(r, `no longer held at resume: ${task.state}, fence ${task.fence}`).catch((x) => io.log(`stop ${repo}/${ticket} failed: ${x.message}`));
        return false;
      }),
    /** Mints the claim's session token into `<ID>.hubtoken` and fetches its hub-held agent logins, or removes them, before a resume builds its session. */
    seated: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r) return unseat({ repo, ticket }), unlogin({ repo, ticket });
        await seat(r);
        if (r.state === "lost") unlogin(r);
        else await logins(r);
      }),
    /** Mints the claim's GitHub App token into `<ID>.ghtoken` before its session starts, answering the `Co-authored-by` trailer for its task's human; a local hub with no App leaves the host's gh login. */
    github: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r && r.state !== "lost") return seat(r).then(() => mint(r)).then(async (co) => (await logins(r), co));
        rmSync(forgeOf(repo).tokenFile(repoDir(cfg, repo), ticket), { force: true });
        unlogin({ repo, ticket });
        rmSync(hubTokenFile(repoDir(cfg, repo), ticket), { force: true });
      }),
    /** Mints the claim's App token again when it nears expiry; the tick does this for every live session. */
    fresh,
    /** Ends the start of a claimed ticket: from now on its claim is renewed only while its session lives. */
    started: (repo: string, ticket: string) => void starting.delete(winName(repo, ticket)),
    /** Gives back a claim whose session did not start, because `broken`'s credential is, if set. */
    release: (repo: string, ticket: string, reason: string, broken?: AgentName) => end(repo, ticket, "release", { reason, ...(broken && { broken }) }).finally(() => unloginLater({ repo, ticket })),
    /** "mine" while the hub counts this node's attempt on `t` current; a claim recorded but never started is given back, and a session of this node that is neither is stopped. */
    check: (t: Ticket & { repo: string }) =>
      serial(async (): Promise<"mine" | undefined> => {
        const r = row(t.repo, t.id);
        const live = r && r.state !== "lost" ? r : undefined;
        if (!live) return;
        let got: Wire;
        try {
          got = await send("GET", fenced(live));
        } catch (e) {
          if (!refused(e)) throw e;
          await lose(live, `refused: ${(e as Error).message}`);
          return;
        }
        const task = got.task;
        const s: Standing = got.standing;
        const free = (task.state === "orphaned" && task.requeue_ok === 1) || (task.state === "open" && task.attempt_id !== null);
        if (s.as === "review") {
          if (live.state !== "held") return;
          mark(live, "ended");
          return void (await stopEnded(live));
        }
        if (live.state === "held" && s.as === "holder") {
          // A claim recorded but never started (a restart mid-start) has no clone, so it goes back to the hub.
          if (live.state === "held" && s.as === "holder" && !starting.has(winName(t.repo, t.id)) && !existsSync(join(repoDir(cfg, t.repo), t.id))) {
            await post(at(live, "release"), { ...hold(live), reason: "never started" }).then(
              () => void mark(live, "ended"),
              // A started claim is not released: proof of exit ends it instead.
              (e) => (refused(e) || e.code === "not_releasable" ? lose(live, `${e.code === "not_releasable" ? "clone gone" : "refused"}: ${e.message}`) : Promise.reject(e)),
            );
            return;
          }
          return "mine";
        }
        if (s.as === "orphan" && !s.ended && live.state === "held") {
          // A dead session's orphan is not revived: its PR report or proof of exit follows in this pass, or it lapses.
          if (alive(live, await windows(cfg, io)) ? await revive(live) : !due(live)) return "mine";
          return void (await lose(live, `no longer held: ${task.state}, fence ${task.fence}`));
        }
        // An ended attempt left no session to stop.
        if (live.state === "held" || !free) await lose(live, `no longer held: ${task.state}, fence ${task.fence}`);
      }),
    /** Whether a session is this node's and not lost; false for one started without a claim. */
    mine: (repo: string, ticket: string) => ["held", "ended"].includes(row(repo, ticket)?.state ?? ""),
    /** Whether this node still holds the ticket's claim: a session not ended, released or lost. */
    holds: (repo: string, ticket: string) => row(repo, ticket)?.state === "held",
    /** Forgets the claim of a closed ticket; the hub follows the tracker's close itself. */
    drop: (repo: string, ticket: string) => {
      db.transaction(() => {
        disarm({ repo, ticket });
        db.run("DELETE FROM attempts WHERE repo = ? AND ticket = ?", [repo, ticket]);
        unstopped.delete(winName(repo, ticket));
        db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ?", [repo, ticket]);
      })();
      unseat({ repo, ticket });
      unlogin({ repo, ticket });
    },
    /** The task messages `tender node` queued for the ticket's session. */
    inbox: (repo: string, ticket: string) => ticketInbox(db, repo, ticket),
    /** Opens the session's question as a hub ask, once per `round`, which blocks its task `awaiting_human` until the owner answers; a lost attempt asks nothing. */
    ask: (repo: string, ticket: string, question: string, round = "") =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r?.state !== "held") return;
        await post("/v1/asks", { task: r.task, question, ...hold(r) }, `ask:${r.attempt_id}:${sha(`${round}\n${question}`)}`).catch((e) => {
          if (!refused(e)) throw e;
          io.log(`ask ${r.task}: not opened: ${(e as Error).message}`);
        });
      }),
    /** The owner's hub answer to the latest ask of the session's question with sha256 `hash`, as the comment `deliverAnswer` takes. */
    answer: (repo: string, ticket: string, hash: string) =>
      serial(async (): Promise<TicketComment | undefined> => {
        const r = row(repo, ticket);
        if (!r) return;
        const { asks } = await send("GET", `/v1/asks?${new URLSearchParams({ task: r.task })}`);
        const a = (asks as { id: number; kind: string; question: string; state: string; answer: string; answered_by: string; answered_at: number; answer_ref: string | null }[]).findLast((a) => a.kind === "question" && sha(a.question) === hash);
        return a?.state === "answered" ? { id: a.answer_ref ?? `ask:${a.id}`, body: a.answer, createdAt: new Date(a.answered_at).toISOString(), author: a.answered_by } : undefined;
      }),
    report: (repo: string, ticket: string, pr: string, merge?: string) => end(repo, ticket, "report", { outcome: "in_review", pr, merge }),
    exited: (repo: string, ticket: string, note?: string) => end(repo, ticket, "exited", note ? { note } : {}),
    /** The code of the hub's refusal of this node's token, once a call met one and no new join replaced it. */
    refusedToken: () => (dead as Wire | undefined)?.code as string | undefined,
    /** Halts until every stop is confirmed, a failed or thrown one retried every 5 seconds. */
    async stopAll(wait: (ms: number) => Promise<unknown> = Bun.sleep) {
      for (;;) {
        if (await this.halt().catch((e: Error) => (io.log(`stopping sessions failed: ${e.message}`), false))) return;
        io.log(`the hub refused this node's token (${(dead as Wire | undefined)?.code}); a session stop failed, trying again`);
        await wait(5_000);
      }
    },
    /** Stops every session once the hub refused this node's token: a held claim's, which no renew can keep, and any an ended claim left; then sends the held claims' exit proofs, best-effort. False while a stop failed, so the caller tries again before it exits. */
    halt: async () => {
      const runs = [...intakes.values()];
      for (const run of runs) run.stop.abort(new Error(`token refused: ${dead?.message}`));
      // A command's group is killed again once it ends, which a foreground exit right after would skip.
      await Promise.all(runs.map((r) => r.ended));
      return serial(async () => {
        const why = `token refused: ${dead?.message}`;
        const [held, ended] = (["held", "ended"] as const).map((s) => db.query<Row, [string]>("SELECT * FROM attempts WHERE state = ?").all(s));
        if (!held.length && !ended.length) return true;
        const wins = await windows(cfg, io);
        let stopped = wins.listed || wins.absent;
        const unproven: Row[] = [];
        for (const r of held) {
          try {
            await stopHeld(r);
            unproven.push(r);
          } catch (x) {
            stopped = false;
            io.log(`stop ${r.repo}/${r.ticket} failed: ${(x as Error).message}`);
          }
        }
        for (const r of ended) {
          try {
            // Even with no window: its scope may hold detached children.
            const open = wins.has(winName(r.repo, r.ticket));
            await stopSession(cfg, io, r.repo, r.ticket, wins);
            if (open) io.log(`stopped ${r.repo}/${r.ticket}: ended claim's session ${why}`);
          } catch (x) {
            stopped = false;
            io.log(`stop ${r.repo}/${r.ticket} failed: ${(x as Error).message}`);
            continue;
          }
          try {
            if (minted(r)) save(appFile(r), "");
          } catch (x) {
            io.log(`${r.repo}/${r.ticket}: stopped, but its files were not cleared: ${(x as Error).message}`);
          }
        }
        // Proofs only once every stop held, each on a short timeout, so an unreachable hub delays no stop or retry; stopped rows stay held for the next pass.
        if (!stopped) return false;
        for (const r of unproven) await prove(r, why, RETRY_MS, true).catch((x) => io.log(`exit proof for ${r.repo}/${r.ticket} failed: ${x.message}`));
        return stopped;
      });
    },
    /** Renews every held claim whose session lives (or whose windows are unknown); a refused renew stops its session. */
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        // Renews first, so a restart learns a claim's lease before a slow startup call.
        const wins = await windows(cfg, io);
        await renewAll(wins);
        await announce();
        // Once, after any command a crashed run left has run out.
        if (!io.dry && performance.now() - swept >= INTAKE_CMD_MS) {
          try {
            sweepIntake();
            swept = performance.now();
          } catch (e) {
            io.log(`intake: sweep failed, tried again next tick: ${(e as Error).message}`);
          }
        }
        await giveBackAgain();
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state != 'held'").all()) unloginLater(r);
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state = 'ended'").all()) if (wins.has(winName(r.repo, r.ticket)) || unstopped.has(winName(r.repo, r.ticket)) || minted(r))
            // A round may have been claimed for this window since the read.
            await serial(async () => {
              const now = row(r.repo, r.ticket);
              if (now?.state === "ended" && now.attempt_id === r.attempt_id) await stopEnded(now);
            });
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all()) if (wins.has(winName(r.repo, r.ticket))) {
          await fresh(r.repo, r.ticket).catch((e: Error) => io.log(`github token ${r.task}: not refreshed: ${e.message}`));
          await serial(async () => {
            const now = row(r.repo, r.ticket);
            if (now) await logins(now, false);
          });
        }
      } finally {
        ticking = false;
      }
    },
  };
}

export type Worker = ReturnType<typeof worker>;
