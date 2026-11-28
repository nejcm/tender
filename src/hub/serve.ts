import type { Database } from "bun:sqlite";
import { hub, MAX_WAIT } from "./api";
import { drain, type Route } from "./outbox";
import { sweep } from "./tasks";

export const SWEEP_MS = 10_000;
export const MAX_BODY = 1 << 20;

/** Serves the hub API on `hostname:port`; every `SWEEP_MS` it sweeps expired leases and sends due outbox rows through `route`, waking feed waiters on a change. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, route: Route = () => undefined) {
  const api = hub(db);
  let draining = false;
  const tick = () => {
    if (!draining) {
      draining = true;
      drain(db, Date.now, route, log)
        .then((n) => n && api.notify(), (e) => log(`outbox failed: ${(e as Error).message}`))
        .finally(() => (draining = false));
    }
    try {
      const r = sweep(db, Date.now());
      if (r.orphaned.length || r.requeued.length) api.notify();
    } catch (e) {
      log(`sweep failed: ${(e as Error).message}`);
    }
  };
  tick();
  // Bun closes a connection idle for 10 s by default, which would cut every long poll short.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: MAX_WAIT + 10, maxRequestBodySize: MAX_BODY });
  const timer = setInterval(tick, SWEEP_MS);
  return {
    url: server.url,
    stop: () => {
      clearInterval(timer);
      return server.stop(true);
    },
  };
}
