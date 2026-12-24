import type { Database } from "bun:sqlite";
import { hub, type HubOptions, MAX_WAIT } from "./api";
import { poll, POLL_MS, printable, readBlockers, unlinkedSources, type Watch } from "./intake";
import { MAX_REQUEST } from "../protocol";
import type { Io } from "../types";
import { drain, notifyOwners, type Route } from "./outbox";
import { sweep } from "./tasks";
import type { HubLogins } from "./logins";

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
};

/** Serves the hub API on `hostname:port`, with webhooks for `watches`, named areas from `areasOf`, reply chains capped at `hopLimit` and claims paced by `pace` and worker GitHub tokens minted by `app` and agent logins served from `logins`, shows its runners `judge`, refuses machines not on the minor of `version`, and runs `loops` beside it. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, o: Partial<Omit<LoopOptions, "now">> & Omit<HubOptions, "nodeCap"> = {}) {
  const { route = () => undefined, watches = [], gate = async () => 0, gateMs = POLL_MS, areasOf, hopLimit, mention, pace, app, io, logins, judge, attribution, version } = o;
  const api = hub(db, Date.now, watches, log, { areasOf, hopLimit, pace, route, app, logins, judge, version });
  // Bun closes a connection idle for 10 s by default, which would cut every long poll short.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: MAX_WAIT + 10, maxRequestBodySize: MAX_REQUEST });
  const stop = loops(db, api, log, { route, watches, gate, gateMs, mention, now: Date.now, io, logins, attribution });
  let stopping: Promise<void> | undefined;
  return {
    url: server.url,
    // Long polls answer as on their timeout, in-flight requests get up to DRAIN_MS, then what is left is cut; the loops' work is always waited for.
    stop: () =>
      (stopping ??= (async () => {
        api.close();
        const loopsDone = stop();
        let timer: Timer | undefined;
        await Promise.race([server.stop(), new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))]);
        clearTimeout(timer);
        await server.stop(true);
        await loopsDone;
      })()),
  };
}

/** The hub's timers: first it logs each source with no linked user whose comments only a link can trust (`unlinkedSources`), then every `SWEEP_MS` it sweeps expired leases, queues owner alerts as ticket comments starting with `mention[tracker]` (or PR comments, sent with `io`, for a task with no ticket) and sends due outbox rows through `route` and refreshes each due agent login of `logins`, every `POLL_MS` it polls `watches` and then starts a blocker pass unless one is still running, every `gateMs` it runs a `gate` round, and it wakes `api`'s feed waiters on a change. Returns a stop, which resolves once the work it started has ended. */
export function loops(db: Database, api: ReturnType<typeof hub>, log: (m: string) => void, o: LoopOptions) {
  const { route, watches, gate, gateMs, mention = {}, now = Date.now, io, logins, attribution } = o;
  const busy = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => (busy.add(p), void p.finally(() => busy.delete(p)));
  // Once stopped, work already running finishes its current item and starts no other.
  let stopped = false;
  const isStopped = () => stopped;
  let draining = false;
  const tick = () => {
    try {
      const r = sweep(db, now());
      if (r.orphaned.length || r.requeued.length || r.blocked.length) api.notify();
    } catch (e) {
      log(`sweep failed: ${(e as Error).message}`);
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
    for (const w of watches) if (w.tracker.changes && !stopped) await poll(db, now, w, log).then((n) => n && api.notify(), (e) => log(`${w.adapter}: poll failed: ${(e as Error).message}`));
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
