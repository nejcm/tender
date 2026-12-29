import type { Database } from "bun:sqlite";
import { hub, type HubOptions } from "./api";
import { BLOCKER_READ_MS, poll, POLL_MS, printable, readBlockers, unlinkedSources, type Watch } from "./intake";
import { MAX_REQUEST } from "../protocol";
import type { Io } from "../types";
import { within } from "../util";
import { drain, dueSystems, notifyOwners, type Route } from "./outbox";
import { sweep } from "./tasks";
import type { HubLogins } from "./logins";
import { hubHealth } from "./health";

export const SWEEP_MS = 10_000;
export const DRAIN_MS = 5_000;

export type LoopOptions = {
  route: Route;
  watches: Watch[];
  gate: (stopped: () => boolean) => Promise<number>;
  gateMs: number;
  mention?: Record<string, string>;
  now?: () => number;
  io?: Io;
  logins?: HubLogins;
  attribution?: (repo: string) => boolean;
  health?: Pick<ReturnType<typeof hubHealth>, "tick" | "read">;
};

export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, o: Partial<Omit<LoopOptions, "now" | "health">> & Omit<HubOptions, "nodeCap" | "health" | "crashed"> & { heartbeat?: string } = {}) {
  const { route = () => undefined, watches = [], gate = async () => 0, gateMs = POLL_MS, areasOf, hopLimit, mention, pace, spelled, app, io, logins, judge, maxFindings, attribution, version, heartbeat } = o;
  const health = hubHealth(db, watches, log, heartbeat === undefined ? undefined : { url: heartbeat, fetch: io?.fetch ?? fetch });
  let fullSaid = -Infinity;
  const crashed = (e: unknown) => {
    if ((e as { code?: string } | null)?.code !== "SQLITE_FULL") return log(Bun.inspect(e));
    // Every write fails until space is freed, and a stack for each would fill the log's disk too.
    if (performance.now() - fullSaid < 60_000) return;
    fullSaid = performance.now();
    log(`${db.filename}: ${(e as Error).message}: writes are refused until there is space`);
  };
  const api = hub(db, Date.now, watches, log, { areasOf, hopLimit, pace, spelled, route, app, logins, judge, maxFindings, version, started: Date.now(), health: health.report, crashed });
  // Bun's maximum: its 10 s default cuts long polls short, and a proxy that keeps idle connections longer than this answers 502 when it reuses one just closed.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: 255, maxRequestBodySize: MAX_REQUEST });
  const stop = loops(db, api, log, { route, watches, gate, gateMs, mention, now: Date.now, io, logins, attribution, health });
  let stopping: Promise<void> | undefined;
  return {
    url: server.url,
    // Long polls answer as on their timeout, in-flight requests get up to DRAIN_MS, then what is left is cut; the loops' own work is always waited for, a tracker's answer as long as a request.
    stop: () =>
      (stopping ??= (async () => {
        api.close();
        health.close();
        const loopsDone = stop();
        let timer: Timer | undefined;
        await Promise.race([server.stop(), new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))]);
        clearTimeout(timer);
        await server.stop(true);
        await loopsDone;
      })()),
  };
}

export function loops(db: Database, api: ReturnType<typeof hub>, log: (m: string) => void, o: LoopOptions) {
  const { route, watches, gate, gateMs, mention = {}, now = Date.now, io, logins, attribution, health } = o;
  const busy = new Set<Promise<unknown>>();
  // Work a tracker's silence can hold up. A stop may leave it: a write cut off there is looked for at the next start, as after a crash.
  const calls = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>, set = busy) => (set.add(p), void p.finally(() => set.delete(p)));
  const halted = Promise.withResolvers<void>();
  // Once stopped, work already running finishes its current item and starts no other.
  let stopped = false;
  const isStopped = () => stopped;
  const draining = new Set<string>();
  const tick = () => {
    // Queued, so it runs whatever throws below, and at start after `hub serve` printed its start lines but before any request.
    if (health)
      queueMicrotask(() => {
        try {
          if (!stopped) health.tick();
        } catch (e) {
          log(`health failed: ${printable(e)}`);
        }
      });
    try {
      const r = sweep(db, now());
      if (r.orphaned.length || r.requeued.length || r.blocked.length) api.notify();
    } catch (e) {
      log(`sweep failed: ${(e as Error).message}`);
    }
    try {
      if (api.checkRunners(now())) api.notify();
    } catch (e) {
      log(`runner check failed: ${(e as Error).message}`);
    }
    try {
      if (notifyOwners(db, now(), mention)) api.notify();
    } catch (e) {
      log(`alerts failed: ${(e as Error).message}`);
    }
    if (logins) track(logins.tick(now()));
    try {
      for (const system of dueSystems(db, now())) {
        if (draining.has(system)) continue;
        draining.add(system);
        track(
          drain(db, now, route, log, io, isStopped, attribution, system)
            .then((n) => n && api.notify(), (e) => log(`outbox failed: ${printable(e)}`))
            .finally(() => draining.delete(system)),
          calls,
        );
      }
    } catch (e) {
      log(`outbox failed: ${printable(e)}`);
    }
  };
  const polling = new Set<string>();
  // "" stands for the systems no watch covers, whose tasks still get their blocker reads.
  const bySystem = Map.groupBy(watches, (w) => w.system).set("", []);
  const inSystem = (system: string) => (s: string) => (bySystem.has(s) ? s : "") === system;
  const pollSystem = async (system: string, ws: Watch[]) => {
    polling.add(system);
    try {
      for (const w of ws) if (w.tracker.changes && !stopped) await poll(db, now, w, log, () => health?.read(w)).then((n) => n && api.notify(), (e) => log(`${w.adapter}: poll failed: ${printable(e)}`));
    } finally {
      // `polling` keeps the next poll off until these end. Outside the system's queue, where a silent ticket read would hold up its webhooks.
      const reads = stopped ? Promise.resolve() : readBlockers(db, now, route, log, undefined, api.notify, inSystem(system));
      track(reads.catch((e) => log(`blocker reads failed: ${printable(e)}`)).finally(() => polling.delete(system)), calls);
    }
  };
  const pollAll = async () => {
    const started = [...bySystem].filter(([system]) => !polling.has(system)).map(([system, ws]) => pollSystem(system, ws));
    for (const p of started) track(p, calls);
    // A tracker silent for longer does not hold up the PR recheck.
    await Promise.race([within(BLOCKER_READ_MS, Promise.all(started)).catch(() => {}), halted.promise]);
    if (stopped) return;
    try {
      track(api.reconcile());
    } catch (e) {
      log(`reconcile failed: ${(e as Error).message}`);
    }
  };
  let gating = false;
  const gateAll = () => {
    if (gating) return;
    gating = true;
    track(
      gate(isStopped)
        .then((n) => n && api.notify(), (e) => log(`gate failed: ${printable(e)}`))
        .finally(() => (gating = false)),
    );
  };
  for (const m of unlinkedSources(db, watches)) log(m);
  const pollTracked = () => track(pollAll());
  tick();
  pollTracked();
  gateAll();
  const timers = [setInterval(tick, SWEEP_MS), setInterval(pollTracked, POLL_MS), setInterval(gateAll, gateMs)];
  return async () => {
    stopped = true;
    halted.resolve();
    timers.forEach(clearInterval);
    const settled = async (set: typeof busy) => {
      while (set.size) await Promise.allSettled(set);
    };
    await Promise.all([settled(busy), within(DRAIN_MS, settled(calls)).catch(() => log("stopped without waiting for a tracker that does not answer"))]);
  };
}
