import type { Database } from "bun:sqlite";
import { hub, MAX_WAIT } from "./api";
import { sweep } from "./tasks";

export const SWEEP_MS = 10_000;
export const MAX_BODY = 1 << 20;

/** Serves the hub API on `hostname:port` and sweeps expired leases every `SWEEP_MS`, waking feed waiters on a change. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error) {
  const api = hub(db);
  const tick = () => {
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
