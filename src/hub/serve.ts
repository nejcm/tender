import type { Database } from "bun:sqlite";
import { hub, MAX_WAIT } from "./api";
import { inheritCursors, POLL_MS, pollAll, type Watch } from "./intake";
import { drain, notifyOwners, type Route } from "./outbox";
import { sweep } from "./tasks";

export const SWEEP_MS = 10_000;
export const MAX_BODY = 1 << 20;

/** Serves the hub API on `hostname:port`, with webhooks for `watches`, named areas from `areasOf`, reply chains capped at `hopLimit` and claims paced by `pace` and worker GitHub tokens minted by `app`, and runs `loops` beside it. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, route: Route = () => undefined, watches: Watch[] = [], gate: () => Promise<number> = async () => 0, gateMs = POLL_MS, areasOf?: Parameters<typeof hub>[4], hopLimit?: number, mention: Record<string, string> = {}, pace?: Parameters<typeof hub>[6], app?: Parameters<typeof hub>[8]) {
  const api = hub(db, Date.now, watches, log, areasOf, hopLimit, pace, route, app);
  // Bun closes a connection idle for 10 s by default, which would cut every long poll short.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: MAX_WAIT + 10, maxRequestBodySize: MAX_BODY });
  const stop = loops(db, api, log, route, watches, gate, gateMs, mention);
  return {
    url: server.url,
    stop: () => {
      stop();
      return server.stop(true);
    },
  };
}

/** The hub's timers: every `SWEEP_MS` it sweeps expired leases, queues owner alerts as ticket comments starting with `mention[tracker]` and sends due outbox rows through `route`, every `POLL_MS` it polls `watches`, every `gateMs` it runs a `gate` round, and it wakes `api`'s feed waiters on a change. Returns a stop. */
export function loops(db: Database, api: ReturnType<typeof hub>, log: (m: string) => void, route: Route, watches: Watch[], gate: () => Promise<number>, gateMs: number, mention: Record<string, string> = {}, now = Date.now) {
  inheritCursors(db, watches, log);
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
    if (!draining) {
      draining = true;
      drain(db, now, route, log)
        .then((n) => n && api.notify(), (e) => log(`outbox failed: ${(e as Error).message}`))
        .finally(() => (draining = false));
    }
  };
  let polling = false;
  const pollRound = async () => {
    if (polling) return;
    polling = true;
    await pollAll(db, now, watches.filter((w) => w.tracker.changes), log, (w, r) => (r.error ? log(`${w.adapter}: poll failed: ${r.error.message}`) : r.changed && api.notify()));
    try {
      api.reconcile();
    } catch (e) {
      log(`reconcile failed: ${(e as Error).message}`);
    }
    polling = false;
  };
  let gating = false;
  const gateAll = () => {
    if (gating) return;
    gating = true;
    gate()
      .then((n) => n && api.notify(), (e) => log(`gate failed: ${(e as Error).message}`))
      .finally(() => (gating = false));
  };
  tick();
  pollRound();
  gateAll();
  const timers = [setInterval(tick, SWEEP_MS), setInterval(pollRound, POLL_MS), setInterval(gateAll, gateMs)];
  return () => timers.forEach(clearInterval);
}
