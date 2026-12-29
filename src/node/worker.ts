import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type AgentName, authState, hearHub } from "../agents";
import { repoDir } from "../config/config";
import { forgeOf } from "../forges";
import { type AuthState, COMMENTS_PAGE, type FailureCause, LAUNCH_MARGIN, START_LEASE, type State } from "../protocol";
import type { Bounds } from "../session/launcher";
import { INTAKE_CMD_MS } from "../session/intake";
import { hubTokenFile } from "../session/launcher";
import { handedOff, intakeRuns, setAside, stopSession, waitingFile, windows, winName } from "../session/windows";
import { clearParked } from "../session/parked";
import { claimFiles } from "./claim-files";
import { backfill } from "./deliver";
import { intakeRunner } from "./intake-run";
import type { Grant } from "./tender";
import { redact } from "../redact";
import type { Config, Io, Ticket, TicketComment } from "../types";
import { call, fatal, renewed, type Sent, sleep, stamp, TOKEN_EXIT, token, type Wire } from "./cli";
import { ticketInbox } from "./registry";
import { remove, truncate } from "../util";

// `lease_until`: when the hub may requeue the claim, by this clock, from its last lease answer; kept across restarts.
export type Row = { repo: string; ticket: string; task: string; attempt_id: number; fence: number; state: "held" | "ended" | "lost"; lease_until: number | null };
type HubTask = { attempt_id: number | null; fence: number; state: State; kind: string };
type Standing = { as: "holder" | "orphan" | "review" | "canceled" | "stale"; of?: "work" | "plan"; ended?: boolean };

export const RENEW_MS = 60_000;
const CALL_MS = 30_000;
// A give-back sent again, or a lost claim's proof of exit, waits less, so a hub that never answers cannot hold the pass lock or the tick.
const RETRY_MS = 5_000;
/** How long before the hub may requeue an unrenewed claim its session is stopped. */
export const STOP_MS = 10_000;
const LOST = ["fence_stale", "forbidden", "not_found"];
const HELD: unknown[] = ["broken", "paused"];
// A claim-next the hub may have run with no answer back: a timeout, a dropped connection, a 408 or a 5xx.
const unknown = (e: { status?: number }) => e.status === undefined || e.status === 408 || e.status >= 500;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export function worker(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database, { callMs = CALL_MS, retryMs = RETRY_MS, waitMs = 1_000 } = {}) {
  token(cfg.node);
  // Set once the hub refused this node's token (`tender join` refuses while a run lives); every claim then counts as lost.
  let dead: Error | undefined;
  // Aborted on that refusal, so no call in flight holds the queue `halt` needs; after it only `halt`'s exit proofs go out.
  const refusal = new AbortController();
  const hubCall = async (method: "GET" | "POST", path: string, body: object | undefined, signal: AbortSignal, key?: string, proof = false) => {
    if (dead && !proof) throw dead;
    try {
      return await call(io, cfg.node, method, path, body, { signal: proof ? signal : AbortSignal.any([signal, refusal.signal]), key, strict: true });
    } catch (e) {
      if ((e as Wire).status === 401 && Object.hasOwn(TOKEN_EXIT, (e as Wire).code ?? "")) {
        dead ??= e as Error;
        refusal.abort(dead);
      }
      throw dead && !proof ? dead : e;
    }
  };
  const send = (method: "GET" | "POST", path: string, body?: object, key?: string, ms = callMs) => hubCall(method, path, body, AbortSignal.timeout(ms), key);
  const post = (path: string, body?: object, key?: string, ms?: number) => send("POST", path, body, key, ms);
  const row = (repo: string, ticket: string) => db.query<Row, [string, string]>("SELECT * FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket) ?? undefined;
  // Only from the state `r` was read in, so a stop never overwrites a report that landed meanwhile.
  const mark = (r: Row, state: Row["state"]) => {
    if (db.run("UPDATE attempts SET state = ? WHERE repo = ? AND ticket = ? AND attempt_id = ? AND state = ?", [state, r.repo, r.ticket, r.attempt_id, r.state]).changes) disarm(r);
    if (state !== "held") unseat(r), unloginLater(r), unmint(r);
  };
  // Ended claims whose stop or file cleanup failed, retried by the tick.
  const unstopped = new Set<string>();
  const at = (r: Row, op: string) => `/v1/tasks/${r.task}/${op}`;
  const hold = (r: Row) => ({ attempt_id: r.attempt_id, fence: r.fence });
  const claimOf = (r: Row) => ({ task: r.task, ...hold(r) });
  const grantOf = (g: Grant) => ({ task: g.task.id, attempt_id: g.attempt_id, fence: g.fence });
  let auth: Record<string, AuthState> | undefined;
  let told: string | undefined;
  // Sent with every claim-next and renew: one without it clears what the hub shows this runner accepts.
  const accept = cfg.accept && { accept: { ...(cfg.accept.routedOnly && { routed_only: true }), ...(cfg.accept.from && { from: cfg.accept.from }) } };
  const waiting = new Map<string, string>();
  // The configured repos the token leaves out, by the hub's last answer.
  const uncovered = new Set<string>();
  let [calls, last] = [0, 0];
  // Made as a call is sent: an answer to one sent before the last one heard may hold an older scope.
  const hears = (n = ++calls) => (x: Wire) => {
    if (n < last) return x;
    last = n;
    hearHub(x.logins);
    const beyond = Object.keys(cfg.repos).filter((k) => x.repos && !x.repos.includes(k));
    const fresh = beyond.filter((k) => !uncovered.has(k));
    uncovered.clear();
    for (const k of beyond) uncovered.add(k);
    if (fresh.length) io.log(`WARN this runner's token does not cover ${fresh.join(", ")}: it gets no work there; on the hub host, run tender agent new <name> --force --repos <all its repos> and join again, or drop them from repos`);
    return x;
  };
  const tell = () => {
    const said = JSON.stringify(auth);
    const heard = hears();
    return post("/v1/renew", { holds: [], auth, ...accept }).then((x) => ((told = said), heard(x)), (e: Error) => io.log(`heartbeat failed: ${e.message}`));
  };
  // One request for every hold; each answer settles as that claim's own call would, and a failed request fails them all.
  const renew = (holds: object[], ms?: number): Promise<Wire>[] => {
    if (!holds.length) return [];
    const got = post("/v1/renew", { holds, ...(auth && { auth }), ...accept }, undefined, ms).then(hears());
    return holds.map((_, i) => got.then((x) => renewed(x.leases?.[i])));
  };
  const refused = (e: unknown) => LOST.includes((e as { code?: string }).code ?? "") || (!!dead && Object.hasOwn(TOKEN_EXIT, (e as { code?: string }).code ?? ""));
  const same = (r: Row, t: HubTask) => t.attempt_id === r.attempt_id && t.fence === r.fence;
  const { emptyApp, expiry, fresh, logins, mint, minted, revoked, seat, unlogin, unloginLater, unmint, unseat } = claimFiles(cfg, io, { post, row, at, hold, refused, revive: (r) => revive(r), due: (r) => due(r), unstopped });
  const settled = () => Promise.race([revoked(), Bun.sleep(retryMs)]);
  const fenced = (r: Row) => `/v1/tasks/${r.task}?attempt_id=${r.attempt_id}&fence=${r.fence}`;
  // A held row whose report the hub took, but whose answer was lost or never recorded.
  const reported = (r: Row) => send("GET", fenced(r)).then((got) => (got.standing as Standing).as === "review", (e) => (refused(e) ? false : Promise.reject(e)));
  // Claimed and still in start(), which can fetch or clone for longer than a lease, so renewed with no window.
  const starting = new Set<string>();
  const opening = new Set<string>();
  // A claim-next whose answer was lost, sent again unchanged so the hub replays a grant it made.
  let unanswered: { key: string; body: object } | undefined;
  // When the hub's last Retry-After to a pull or startup call runs out; no pull goes out before.
  let pullAt = 0;
  const holdOff = (e: Wire) => void (pullAt = Math.max(pullAt, performance.now() + (e.retryAfter ?? 0) * 1000));
  // Tasks this host gave back or failed to start since the last pass began.
  const passed = new Set<string>();
  let countLogged = false;
  const unclaimedLogged = new Set<string>();
  // Grants whose give-back never reached the hub, sent again before the next pull.
  const unreturned = new Map<string, { g: Grant; reason: string; full: boolean }>();
  // Releases of failed starts that never reached the hub: a kept clone would otherwise pass for a live session until the lease lapses.
  const unreleased = new Map<string, { attempt_id: number; body: object }>();
  // Grants `next` answered that are not held or given back yet, renewed by the tick while earlier grants of their batch start, or while an intake grant runs.
  const granted = new Map<string, Grant>();
  let swept = performance.now();
  let announced = false;
  let announcing: Promise<boolean> | undefined;
  // One fenced hub write at a time per node, so the renew timer never races a pass's report, release or exit; pure reads skip it.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const p = queue.then(f);
    queue = p.catch(() => {});
    return p;
  };
  const { deliver, intake, intakeLease, intakeLeft, intakeReport, intakes, sweepIntake, unsent } = intakeRunner(cfg, io, { post, renew, grantOf, refused, serial, giveBack: (g, reason) => giveBack(g, reason), granted });
  // Marked lost only once stopped, so a failed stop is tried again; the exit proof then lets the hub requeue at once.
  const lose = async (r: Row, why: string, ms?: number) => {
    // Once the token is refused, `halt` stops every session first and then sends the proofs.
    if (dead) return;
    await stopHeld(r);
    // Refused while it stopped: `halt` proves this row after every other stop.
    if (dead) return;
    await prove(r, why, ms).catch((e: Error) => {
      throw new Error(`its session is stopped, but the hub has not heard so: ${e.message}`, { cause: e });
    });
  };
  const stopHeld = async (r: Row) => {
    const wins = await windows(cfg, io);
    await stopSession(cfg, io, r.repo, r.ticket, wins);
    if (!wins.listed && !wins.absent) throw new Error(`tmux windows unknown, so ${winName(r.repo, r.ticket)} may still run`);
    // Before the exit proof: once the window is gone no renew retries, so a lost answer would strand it.
    const failed = [() => clearParked(io, repoDir(cfg, r.repo), r.ticket), () => remove(io, waitingFile(repoDir(cfg, r.repo), r.ticket)), () => emptyApp(r), () => unseat(r), () => unlogin(r)].flatMap((f) => {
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
  const stopLost = (r: Row) => stopHeld(r).then(() => mark(r, "lost"), (e: Error) => io.log(`stop ${r.repo}/${r.ticket} failed: ${e.message}`));
  const prove = async (r: Row, why: string, ms?: number, shutdown = false) => {
    let to: Row["state"] = "lost";
    try {
      await hubCall("POST", at(r, "exited"), hold(r), AbortSignal.timeout(ms ?? callMs), undefined, shutdown);
    } catch (e) {
      // A dead token's exit proof is best-effort: its stop is confirmed, and the hub requeues the claim at the deadline this runner last heard.
      if (!refused(e) && !dead) throw e;
      if (!dead && r.state === "held" && (await reported(r))) to = "ended";
    }
    mark(r, to);
    io.log(`stopped ${r.repo}/${r.ticket}: ${r.task} ${why}; ${existsSync(join(repoDir(cfg, r.repo), r.ticket)) ? "clone and files" : "its other files"} kept`);
  };
  // False when the hub refused the attempt, which is then stopped; true also when no live claim of this node backs the session.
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

  // `<ID>.waiting` keeps the claim renewed until the hub has the PR; it goes before the stop, so a stop that fails leaves none.
  const stopEnded = (r: Row) =>
    (async () => (remove(io, waitingFile(repoDir(cfg, r.repo), r.ticket)), stopHeld(r)))().then(
      () => (unstopped.delete(winName(r.repo, r.ticket)), io.log(`stopped ${r.repo}/${r.ticket}: PR in review; clone kept`)),
      (e: Error) => (unstopped.add(winName(r.repo, r.ticket)), io.log(`stop ${r.repo}/${r.ticket} failed: ${e.message}`)),
    );

  let ticking = false;
  let renewing: Promise<void> | undefined;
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
          if (now?.state === "held" && now.attempt_id === r.attempt_id && (had || due(now))) await lose(now, "lease ran out unrenewed", retryMs);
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
  const revive = async (r: Row, ms?: number) => {
    if (r.state !== "held" || due(r)) return false;
    const sent = stamp();
    try {
      leased(r, sent, await renew([claimOf(r)], ms)[0]!);
      return true;
    } catch (e) {
      if (refused(e)) return false;
      throw e;
    }
  };
  // A session this node still runs: its window is open (or tmux could not say), it is starting, or it is set aside.
  const alive = (r: Row, wins: Awaited<ReturnType<typeof windows>>) => !wins.listed || wins.has(winName(r.repo, r.ticket)) || starting.has(winName(r.repo, r.ticket)) || setAside(repoDir(cfg, r.repo), r.ticket);
  const renewOne = async (r: Row, wins: Awaited<ReturnType<typeof windows>>, sent: Sent, got: Promise<Wire>) => {
    const k = winName(r.repo, r.ticket);
    try {
      if (leased(r, sent, await got) === "claimed" && !starting.has(k) && (wins.has(k) || handedOff(repoDir(cfg, r.repo), r.ticket))) await working(r);
    } catch (e) {
      const why = (e as Error).message;
      if (!refused(e) && !due(r)) return io.log(`renew ${r.task} failed: ${why}`);
      if (refused(e) && (await reported(r))) return mark(r, "ended"), void (await stopEnded(r));
      await lose(r, refused(e) ? `lease lost: ${why}` : `lease ran out unrenewed: ${why}`, retryMs).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
    }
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
      if (!rows.length && !grants.length) return void (await post("/v1/renew", { holds: [], ...(auth && { auth }), ...accept }).then(hears()).catch((e: Error) => io.log(`heartbeat failed: ${e.message}`)));
      const sent = stamp();
      const late: Row[] = [], rest: Row[] = [];
      for (const r of rows) (due(r) ? late : rest).push(r);
      for (const r of rest) arm(r);
      // A due claim must hear back before the hub's requeue, so its own request is aborted at a retry's timeout and never lands after its stop.
      const gotLate = renew(late.map(claimOf), retryMs);
      const got = renew([...rest.map(claimOf), ...grants.map(grantOf)]);
      const one = (r: Row, p: Promise<Wire>) => renewOne(r, wins, sent, p).catch((e: Error) => io.log(`renew ${r.task} failed: ${e.message}`));
      await Promise.allSettled([...late.map((r, i) => one(r, gotLate[i]!)), ...rest.map((r, i) => one(r, got[i]!)), ...grants.map((g, i) => renewGrant(g, sent, got[rest.length + i]!))]);
    });

  const renewLive = (wins?: Awaited<ReturnType<typeof windows>>) => (renewing ??= (wins ? Promise.resolve(wins) : windows(cfg, io)).then(renewAll).finally(() => (renewing = undefined)));

  // The tick sends it again while the hub's lease still says `claimed`.
  const report = (r: Row, ms?: number) => {
    const sent = stamp();
    return post(at(r, "report"), { ...hold(r), outcome: "working" }, undefined, ms).then(
      (got) => void leased(r, sent, got),
      (e: Error) => e,
    );
  };
  const working = async (r: Row, ms?: number) => {
    const e = await report(r, ms);
    if (e) io.log(`working ${r.task}: not reported: ${e.message}`);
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
    const ms = Math.max(1_000, left(now) - STOP_MS);
    let e = await report(r, ms);
    // A refusal here is a cancel during the launch, or a lease that lapsed in a slow open, which one renew tells apart.
    if (e && refused(e)) {
      const cur = row(r.repo, r.ticket);
      const back = cur?.attempt_id === r.attempt_id && (await revive(cur).catch((x: Error) => ((e = x), false)));
      if (back) e = await report(r, ms);
    }
    if (!e) return true;
    if (!refused(e)) return io.log(`working ${r.task}: not reported: ${e.message}`), true;
    // `lose` stops nothing once the token is refused; `halt` stops this session with the others.
    if (dead) throw new Error(`${what} ${r.task}: the hub refused this node's token, so the session waits for the runner's halt`);
    await lose(r, `no longer held after ${what}: ${e.message}`);
    return false;
  };
  const held = (repo: string, ticket: string, open: () => Promise<unknown>) =>
    serial(async () => {
      const r = row(repo, ticket);
      return r?.state === "held" && confirmed(r, open, "start");
    });
  // A write tried again keeps its key, so the hub replays one whose reply was lost. A tracker write keeps it for later passes too, or its comment would be posted twice; not a park, which may be meant again after an unpark.
  const keys = new Map<string, string>();
  // Some go out just before a report, with no later pass to send them in, so each gets the report's own renew of a lapsed lease and, when the hub does not answer, two more tries.
  const holderWrite = async (r: Row, op: string, fields: Record<string, unknown>) => {
    const body = { ...hold(r), ...fields };
    const write = `${r.task}\n${JSON.stringify(body)}`;
    let key = keys.get(write) ?? crypto.randomUUID();
    for (let tries = 0, revived = false, lost: unknown; ; )
      try {
        // Renewed once only: `r` keeps the old lease time, so a second renew could give up a write that already landed.
        if (lost && !revived && !(revived = await revive(r, tries ? retryMs : undefined))) throw lost;
        if (op === "tracker" && fields.op !== "park") keys.set(write, key);
        const got = await post(at(r, op), body, key, tries ? retryMs : undefined);
        keys.delete(write);
        return got;
      } catch (e) {
        if (fatal(e)) {
          // A definite refusal is stored under its key, so a retry with it would only replay that.
          keys.delete(write);
          key = crypto.randomUUID();
          if (lost || !refused(e)) throw e;
          lost = e;
        } else if (++tries > 2) throw e;
        else await sleep(tries * waitMs, refusal.signal);
      }
  };
  const track = (repo: string, ticket: string, op: Record<string, unknown>) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to write its ticket through the hub with`);
      await holderWrite(r, "tracker", op);
    });

  // A release the hub refuses (a lapsed lease, a started claim) falls back to proof of exit, which frees the task at once.
  const giveBack = (g: Grant, why: string, full = false, ms?: number) =>
    serial(async () => {
      // The hub refuses a long reason for good; redacted before the cut, which could split a token past the hub's redaction.
      const reason = truncate(redact(why), 500);
      if (granted.get(g.task.id) === g) granted.delete(g.task.id);
      const mine = () => unreturned.get(g.task.id)?.g === g;
      const h = { attempt_id: g.attempt_id, fence: g.fence, ...(full && { disk_full: true }) };
      const release = () => post(`/v1/tasks/${g.task.id}/release`, { ...h, reason }, undefined, ms);
      try {
        await release().catch((e: Wire) => (refused(e) || e.code === "not_releasable" ? post(`/v1/tasks/${g.task.id}/exited`, h, undefined, ms) : Promise.reject(e)));
        if (mine()) unreturned.delete(g.task.id);
      } catch (e) {
        if (refused(e)) {
          if (mine()) unreturned.delete(g.task.id);
        } else if (g.fence >= (unreturned.get(g.task.id)?.g.fence ?? 0)) unreturned.set(g.task.id, { g, reason, full });
        io.log(`${g.task.id}: not given back: ${(e as Error).message}`);
      }
    });


  const startup = () =>
    serial(async (): Promise<string[]> => {
      const holds = db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all().map((r) => ({ task: r.task, ...hold(r) }));
      const got = await post("/v1/startup", { holds }).then(hears());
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
            (e: Error) => (holdOff(e), io.log(`startup call failed: ${e.message}`), false),
          )
          .finally(() => (announcing = undefined)));
  const giveBackAgain = async () => {
    for (const { g, reason, full } of [...unreturned.values()]) await giveBack(g, reason, full, retryMs);
  };

  const check = async (t: Ticket & { repo: string }): Promise<"mine" | undefined> => {
    const r = row(t.repo, t.id);
    const read = r && r.state !== "lost" ? r : undefined;
    if (!read) return;
    // Read outside the queue, so no renew waits on it; a row that changed meanwhile is checked again.
    const got: Wire = await send("GET", fenced(read)).catch((e: Error) => (refused(e) ? e : Promise.reject(e)));
    const settled = await serial(async (): Promise<"mine" | "again" | undefined> => {
      const live = row(t.repo, t.id);
      if (!live || live.state !== read.state || live.attempt_id !== read.attempt_id) return "again";
      if (got instanceof Error) return void (await lose(live, `refused: ${got.message}`));
      const task = got.task;
      const s: Standing = got.standing;
      const free = task.state === "requeued" || (task.state === "open" && task.attempt_id !== null);
      if (s.as === "review") {
        if (live.state !== "held") return;
        mark(live, "ended");
        return void (await stopEnded(live));
      }
      if (live.state === "held" && s.as === "holder") {
        const k = winName(t.repo, t.id);
        const failed = unreleased.get(k);
        const wins = failed && (await windows(cfg, io));
        // A resume may have started it since.
        if (wins?.listed && (failed!.attempt_id !== live.attempt_id || alive(live, wins))) unreleased.delete(k);
        const again = wins?.listed ? unreleased.get(k)?.body : undefined;
        // A claim recorded but never started (a restart mid-start) has no clone, so it goes back to the hub.
        if (again || (!starting.has(k) && !existsSync(join(repoDir(cfg, t.repo), t.id)))) {
          await post(at(live, "release"), { ...hold(live), reason: "never started", ...again }).then(
            () => void mark(live, "ended"),
            // A started claim is not released: proof of exit ends it instead.
            (e) => (refused(e) || e.code === "not_releasable" ? lose(live, `${e.code !== "not_releasable" ? "refused" : again ? "not released" : "clone gone"}: ${e.message}`) : Promise.reject(e)),
          );
          unreleased.delete(k);
          return;
        }
        return "mine";
      }
      if (s.as === "orphan" && !s.ended && live.state === "held") {
        // A dead session's orphan is not revived: its PR report or proof of exit follows in this pass, or it lapses.
        if (alive(live, await windows(cfg, io)) ? await revive(live) : !due(live)) return "mine";
        return void (await lose(live, `no longer held: ${task.state}, fence ${task.fence}`));
      }
      // Another runner took its next round: no exit proof is owed; a failed stop is tried again at the next check.
      if (live.state === "ended" && s.as === "stale" && task.attempt_id !== live.attempt_id)
        return void (await stopLost(live));
      // An ended attempt left no session to stop.
      if (live.state === "held" || !free) await lose(live, `no longer held: ${task.state}, fence ${task.fence}`);
    });
    return settled === "again" ? check(t) : settled;
  };

  return {
    next: async (o: { max: number; repos: string[]; limits?: Record<string, number>; review_full?: string[]; kinds?: string[]; intake?: boolean; wait?: number }): Promise<Grant[]> => {
      let wait = o.wait ?? 0;
      // Checked again after the sleep: a tick's startup call may have moved `pullAt`, and a refused token ends the sleep early.
      for (let early; (early = pullAt - performance.now()) > 0; ) {
        if (early >= wait * 1000 || refusal.signal.aborted) return [];
        await sleep(early, refusal.signal);
        wait -= early / 1000;
      }
      if (!(await announce())) return [];
      await giveBackAgain();
      // The hub leaves out judge tasks by the logins it last heard.
      if (o.intake && auth && JSON.stringify(auth) !== told) await tell();
      const repos = o.repos.filter((k) => !uncovered.has(k));
      if (!repos.length && !unanswered) return [];
      const req = unanswered ?? { key: crypto.randomUUID(), body: { max: o.max, repos, ...(o.limits && { limits: o.limits }), ...(o.review_full && { review_full: o.review_full }), ...(o.kinds && { kinds: o.kinds }), ...(o.intake && { intake: true }), ...accept, skip: [...passed, ...waiting.keys(), ...[...intakes.keys()].map((g) => g.task.id)] } };
      const sent = Date.now();
      const mono = performance.now();
      let got: Wire;
      try {
        got = await hubCall("POST", `/v1/claim-next${wait ? `?wait=${wait}` : ""}`, req.body, AbortSignal.timeout(callMs + wait * 1000), req.key);
      } catch (e) {
        holdOff(e as Wire);
        // A 401, 404 or 429 came before the hub ran the request, so one still unanswered stays; any other answer ends it.
        const status = (e as Wire).status as number | undefined;
        if (unknown(e as Wire)) unanswered = req;
        else if (![401, 404, 429].includes(status!)) unanswered = undefined;
        const why = `not claimed: ${(e as Error).message}`;
        if (!unclaimedLogged.has(why)) unclaimedLogged.add(why), io.log(why);
        return [];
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
    passOver: (id: string) => void passed.add(id),
    auth: (states: Record<string, AuthState>) => {
      auth = states;
      for (const [id, agent] of waiting) if (!HELD.includes(states[agent]?.status)) waiting.delete(id);
    },
    /** Tells the hub before the give-back, which it then may leave uncounted. */
    waitFor: async (id: string, agent: AgentName) => {
      waiting.set(id, agent);
      auth = { ...auth, [agent]: authState(cfg, io, agent) };
      await tell();
    },
    newPass: () => void (passed.clear(), unclaimedLogged.clear(), (countLogged = false)),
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
    giveBack,
    /** A run whose claim the hub refuses, or whose lease nears its requeue, is stopped through `work`'s signal and reports nothing. */
    intake,
    /** Past a failed count, no slot is free. */
    intakeRuns: () => {
      try {
        return intakeRuns(cfg);
      } catch (e) {
        if (!countLogged) io.log(`intake: runs in flight unknown, so nothing starts this pass: ${(e as Error).message}`), (countLogged = true);
        return Infinity;
      }
    },
    held,
    track,
    taskOf: (repo: string, ticket: string) => row(repo, ticket)?.task,
    attach: (repo: string, ticket: string, kind: "phases" | "finding" | "notes", body: object) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to attach its ${kind} with`);
        return (await holderWrite(r, "artifacts", { kind, body })) as { artifact_id: number | null; dropped?: string[] };
      }),
    comments: async (repo: string, ticket: string, after = 0): Promise<TicketComment[]> => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") return [];
      const all: TicketComment[] = [];
      for (;;) {
        const { comments } = await send("GET", `${at(r, "comments")}?${new URLSearchParams({ attempt_id: String(r.attempt_id), fence: String(r.fence), after: String(all.at(-1)?.seq ?? after) })}`);
        all.push(...(comments as { seq: number; id: string; author: string; trust: string; body: string; created_at: string; answer?: boolean }[]).map((c) => ({ seq: c.seq, id: c.id, author: c.author, trust: c.trust, body: c.body, createdAt: c.created_at, answer: c.answer })));
        if (comments.length < COMMENTS_PAGE) return all;
      }
    },
    notes: async (repo: string, ticket: string) => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") return;
      const { artifacts } = await send("GET", fenced(r));
      return (artifacts as { kind: string; body: { handoff: string } }[]).findLast((a) => a.kind === "notes")?.body;
    },
    get: (path: string) => send("GET", path),
    /** A resume then opens no session and frees the clone for its next feedback round. */
    reviewing: async (repo: string, ticket: string) => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") return false;
      const got = await send("GET", fenced(r));
      const s: Standing = got.standing;
      if (!(s.as === "review" && s.of === "work" && typeof got.pr === "string")) return false;
      if (r.state === "held") mark(r, "ended");
      io.log(`${repo}/${ticket}: PR in review, no session opened`);
      return true;
    },
    resumed: (repo: string, ticket: string, open: () => Promise<unknown>) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return false;
        const got = await send("GET", fenced(r));
        const task: HubTask = got.task;
        if (same(r, task) && r.state === "held") return confirmed(r, open, "resume");
        if (r.state === "held") await lose(r, `no longer held at resume: ${task.state}, fence ${task.fence}`).catch((x) => io.log(`stop ${repo}/${ticket} failed: ${x.message}`));
        return false;
      }),
    seated: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r) return unseat({ repo, ticket }), unlogin({ repo, ticket });
        await seat(r);
        // A `none` lane's script is built from this file, so one emptied, or left from before the hub dropped its App, is settled first.
        if (r.state === "held")
          await mint(r).catch(async (e) => {
            if (!refused(e)) throw e;
            await lose(r, `no longer held at resume: ${(e as Error).message}`).catch((x) => io.log(`stop ${repo}/${ticket} failed: ${x.message}`));
            throw new Error(`${ticket}: its hub claim no longer holds or is unconfirmed, so no session started`);
          });
        if (r.state === "lost") unlogin(r);
        else await logins(r);
      }),
    github: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r && r.state !== "lost") return seat(r).then(() => mint(r)).then(async (co) => (await logins(r), co));
        rmSync(forgeOf(repo).tokenFile(repoDir(cfg, repo), ticket), { force: true });
        unlogin({ repo, ticket });
        rmSync(hubTokenFile(repoDir(cfg, repo), ticket), { force: true });
      }),
    settled,
    fresh,
    started: (repo: string, ticket: string) => void starting.delete(winName(repo, ticket)),
    release: (repo: string, ticket: string, reason: string, held?: { broken: AgentName } | { paused: AgentName } | { park: true } | { disk_full: true }) => {
      const r = row(repo, ticket);
      const body = { reason, ...held };
      return end(repo, ticket, "release", body)
        .catch((e) => (r && unreleased.set(winName(repo, ticket), { attempt_id: r.attempt_id, body }), Promise.reject(e)))
        .finally(() => unloginLater({ repo, ticket }));
    },
    check,
    mine: (repo: string, ticket: string) => ["held", "ended"].includes(row(repo, ticket)?.state ?? ""),
    holds: (repo: string, ticket: string) => row(repo, ticket)?.state === "held",
    /** The hub follows the tracker's close itself. */
    drop: (repo: string, ticket: string) => {
      db.transaction(() => {
        disarm({ repo, ticket });
        db.run("DELETE FROM attempts WHERE repo = ? AND ticket = ?", [repo, ticket]);
        unstopped.delete(winName(repo, ticket));
        db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ?", [repo, ticket]);
      })();
      unseat({ repo, ticket });
      unmint({ repo, ticket });
      unlogin({ repo, ticket });
    },
    inbox: (repo: string, ticket: string) => ticketInbox(db, repo, ticket),
    ask: (repo: string, ticket: string, question: string, round = "") =>
      serial(async (): Promise<number | undefined> => {
        const r = row(repo, ticket);
        if (r?.state !== "held") return;
        const got = await post("/v1/asks", { task: r.task, question, ...hold(r) }, `ask:${r.attempt_id}:${sha(`${round}\n${question}`)}`).catch((e) => {
          if (!refused(e)) throw e;
          io.log(`ask ${r.task}: not opened: ${(e as Error).message}`);
        });
        return got?.ask_id;
      }),
    /** Once that ask is answered, takes the task's latest question ask when it asks the same question, as one asked again after a failed answer.md write does. */
    answer: async (repo: string, ticket: string, askId: number): Promise<TicketComment | undefined> => {
      const r = row(repo, ticket);
      if (!r) return;
      const { asks } = await send("GET", `/v1/asks?${new URLSearchParams({ task: r.task })}`);
      const questions = (asks as { id: number; kind: string; question: string; state: string; answer: string; answered_by: string; answered_at: number; answer_ref: string | null }[]).filter((a) => a.kind === "question");
      const own = questions.find((a) => a.id === askId);
      const latest = questions.at(-1);
      const a = own?.state === "answered" && latest?.question === own.question ? latest : own;
      return a?.state === "answered" ? { id: a.answer_ref ?? `ask:${a.id}`, body: a.answer, createdAt: new Date(a.answered_at).toISOString(), author: a.answered_by } : undefined;
    },
    report: (repo: string, ticket: string, pr: string, merge?: string, comments?: number, head?: string) => end(repo, ticket, "report", { outcome: "in_review", pr, merge, comments, head }),
    exited: (repo: string, ticket: string, note?: string, failure?: { cause: FailureCause; until?: number; agent: AgentName; model?: string }, full = false) => end(repo, ticket, "exited", { ...(note && { note }), ...failure, ...(full && { disk_full: true }) }),
    refusedToken: () => (dead as Wire | undefined)?.code as string | undefined,
    async stopAll(wait: (ms: number) => Promise<unknown> = Bun.sleep) {
      for (;;) {
        if (await this.halt().catch((e: Error) => (io.log(`stopping sessions failed: ${e.message}`), false))) return;
        io.log(`the hub refused this node's token (${(dead as Wire | undefined)?.code}); a session stop failed, trying again`);
        await wait(5_000);
      }
    },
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
            emptyApp(r);
          } catch (x) {
            io.log(`${r.repo}/${r.ticket}: stopped, but its files were not cleared: ${(x as Error).message}`);
          }
        }
        // Proofs only once every stop held, each on a short timeout, so an unreachable hub delays no stop or retry; stopped rows stay held for the next pass.
        if (!stopped) return false;
        for (const r of unproven) await prove(r, why, retryMs, true).catch((x) => io.log(`exit proof for ${r.repo}/${r.ticket} failed: ${x.message}`));
        await settled();
        return stopped;
      });
    },
    renew: () => renewLive(),
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        // Renews first, so a restart learns a claim's lease before a slow startup call.
        const wins = await windows(cfg, io);
        await renewLive(wins);
        await announce();
        // Once, after any command a crashed run left has run out.
        if (!io.dry && performance.now() - swept >= INTAKE_CMD_MS) {
          try {
            await sweepIntake();
            swept = performance.now();
          } catch (e) {
            io.log(`intake: sweep failed, tried again next tick: ${(e as Error).message}`);
          }
        }
        await giveBackAgain();
        // No renew asks about a claim with no window, so one whose report's answer was lost before a restart is found here.
        await Promise.all(
          db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all().filter((r) => !alive(r, wins)).map(async (r) => {
            const got = await send("GET", fenced(r), undefined, undefined, retryMs).catch(() => undefined);
            const as = (got?.standing as Standing | undefined)?.as;
            // Another runner took its next round, so the hub never says `review` for this attempt again.
            const taken = as === "stale" && got!.task.attempt_id !== r.attempt_id;
            if (as !== "review" && !taken) return;
            await serial(async () => {
              const now = row(r.repo, r.ticket);
              if (now?.state !== "held" || now.attempt_id !== r.attempt_id) return;
              if (taken) return void (await stopLost(now));
              mark(now, "ended");
              await stopEnded(now);
            });
          }),
        );
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state != 'held'").all()) unloginLater(r);
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state = 'ended'").all()) if (wins.has(winName(r.repo, r.ticket)) || unstopped.has(winName(r.repo, r.ticket)) || minted(r))
            // A round may have been claimed for this window since the read.
            await serial(async () => {
              const now = row(r.repo, r.ticket);
              if (now?.state === "ended" && now.attempt_id === r.attempt_id) await stopEnded(now);
            });
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all()) if (wins.has(winName(r.repo, r.ticket))) {
          await fresh(r.repo, r.ticket).catch((e: Error) => io.log(`github token ${r.task}: not refreshed: ${e.message}`));
          const now = row(r.repo, r.ticket);
          if (now) await logins(now, false);
        }
      } finally {
        ticking = false;
      }
    },
    /** Before the caller closes the store the timers read. */
    close: () => {
      for (const t of stops.values()) clearTimeout(t);
      stops.clear();
      for (const run of intakes.values()) clearTimeout(run.timer);
      // Forgotten, so a lease answer still on its way arms no new timer.
      intakes.clear();
    },
  };
}

export type Worker = ReturnType<typeof worker>;
