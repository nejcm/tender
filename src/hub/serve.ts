import type { Database } from "bun:sqlite";
import { hub, MAX_WAIT } from "./api";
import { poll, POLL_MS, type Watch } from "./intake";
import { drain, notifyOwners, type Route } from "./outbox";
import { sweep } from "./tasks";

export const SWEEP_MS = 10_000;
export const MAX_BODY = 1 << 20;

/** Serves the hub API on `hostname:port`, with webhooks for `watches`, named areas from `areasOf`, reply chains capped at `hopLimit` and claims paced by `pace` and worker GitHub tokens minted by `app`; every `SWEEP_MS` it sweeps expired leases, queues owner alerts as ticket comments starting with `mention[tracker]` and sends due outbox rows through `route`, every `POLL_MS` it polls `watches`, every `gateMs` it runs a `gate` round, and it wakes feed waiters on a change. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, route: Route = () => undefined, watches: Watch[] = [], gate: () => Promise<number> = async () => 0, gateMs = POLL_MS, areasOf?: Parameters<typeof hub>[4], hopLimit?: number, mention: Record<string, string> = {}, pace?: Parameters<typeof hub>[6], app?: Parameters<typeof hub>[8]) {
  const api = hub(db, Date.now, watches, log, areasOf, hopLimit, pace, route, app);
  let draining = false;
  const tick = () => {
    try {
      const r = sweep(db, Date.now());
      if (r.orphaned.length || r.requeued.length || r.blocked.length) api.notify();
    } catch (e) {
      log(`sweep failed: ${(e as Error).message}`);
    }
    try {
      if (notifyOwners(db, Date.now(), mention)) api.notify();
    } catch (e) {
      log(`alerts failed: ${(e as Error).message}`);
    }
    if (!draining) {
      draining = true;
      drain(db, Date.now, route, log)
        .then((n) => n && api.notify(), (e) => log(`outbox failed: ${(e as Error).message}`))
        .finally(() => (draining = false));
    }
  };
  let polling = false;
  const pollAll = async () => {
    if (polling) return;
    polling = true;
    for (const w of watches) if (w.tracker.changes) await poll(db, Date.now, w, log).then((n) => n && api.notify(), (e) => log(`${w.adapter}: poll failed: ${(e as Error).message}`));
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
  pollAll();
  gateAll();
  // Bun closes a connection idle for 10 s by default, which would cut every long poll short.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: MAX_WAIT + 10, maxRequestBodySize: MAX_BODY });
  const timer = setInterval(tick, SWEEP_MS);
  const poller = setInterval(pollAll, POLL_MS);
  const gater = setInterval(gateAll, gateMs);
  return {
    url: server.url,
    stop: () => {
      clearInterval(timer);
      clearInterval(poller);
      clearInterval(gater);
      return server.stop(true);
    },
  };
}
