import type { Database } from "bun:sqlite";
import { hub, type HubOptions } from "./api";
import { poll, POLL_MS, printable, readBlockers, unlinkedSources, type Watch } from "./intake";
import { MAX_REQUEST } from "../protocol";
import type { Io } from "../types";
import { drain, notifyOwners, type Route } from "./outbox";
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
    if ((e as { code?: string }).code !== "SQLITE_FULL") return log(Bun.inspect(e));
    // Every write fails until space is freed, and a stack for each would fill the log's disk too.
    if (performance.now() - fullSaid < 60_000) return;
    fullSaid = performance.now();
    log(`${db.filename}: ${(e as Error).message}: writes are refused until there is space`);
  };
  const api = hub(db, Date.now, watches, log, { areasOf, hopLimit, pace, spelled, route, app, logins, judge, maxFindings, version, health: health.report, crashed });
  // Bun's maximum: its 10 s default cuts long polls short, and a proxy that keeps idle connections longer than this answers 502 when it reuses one just closed.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: 255, maxRequestBodySize: MAX_REQUEST });
  const stop = loops(db, api, log, { route, watches, gate, gateMs, mention, now: Date.now, io, logins, attribution, health });
  let stopping: Promise<void> | undefined;
  return {
    url: server.url,
    // Long polls answer as on their timeout, in-flight requests get up to DRAIN_MS, then what is left is cut; the loops' work is always waited for.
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
  const track = (p: Promise<unknown>) => (busy.add(p), void p.finally(() => busy.delete(p)));
  // Once stopped, work already running finishes its current item and starts no other.
  let stopped = false;
  const isStopped = () => stopped;
  let draining = false;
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
    if (!draining) {
      draining = true;
      track(
        drain(db, now, route, log, io, isStopped, attribution)
          .then((n) => n && api.notify(), (e) => log(`outbox failed: ${(e as Error).message}`))
          .finally(() => (draining = false)),
      );
    }
  };
  let reading = false;
  const readAll = () => {
    if (reading || stopped) return;
    reading = true;
    track(
      readBlockers(db, now, route, log, undefined, api.notify)
        .catch((e) => log(`blocker reads failed: ${printable(e)}`))
        .finally(() => (reading = false)),
    );
  };
  let polling = false;
  const pollAll = async () => {
    if (polling) return;
    polling = true;
    for (const w of watches) if (w.tracker.changes && !stopped) await poll(db, now, w, log, () => health?.read(w)).then((n) => n && api.notify(), (e) => log(`${w.adapter}: poll failed: ${(e as Error).message}`));
    if (!stopped) {
      readAll();
      try {
        track(api.reconcile());
      } catch (e) {
        log(`reconcile failed: ${(e as Error).message}`);
      }
    }
    polling = false;
  };
  let gating = false;
  const gateAll = () => {
    if (gating) return;
    gating = true;
    track(
      gate(isStopped)
        .then((n) => n && api.notify(), (e) => log(`gate failed: ${(e as Error).message}`))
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
    timers.forEach(clearInterval);
    while (busy.size) await Promise.allSettled(busy);
  };
}
