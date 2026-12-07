import type { Database } from "bun:sqlite";
import { hub, MAX_WAIT } from "./api";
import { poll, POLL_MS, printable, readBlockers, unlinkedSources, type Watch } from "./intake";
import { MAX_REQUEST } from "../protocol";
import type { Io } from "../types";
import { drain, notifyOwners, type Route } from "./outbox";
import { sweep } from "./tasks";
import type { HubLogins } from "./logins";

export const SWEEP_MS = 10_000;

/** Serves the hub API on `hostname:port`, with webhooks for `watches`, named areas from `areasOf`, reply chains capped at `hopLimit` and claims paced by `pace` and worker GitHub tokens minted by `app` and agent logins served from `logins`, and runs `loops` beside it. */
export function serve(db: Database, hostname: string, port: number, log: (m: string) => void = console.error, route: Route = () => undefined, watches: Watch[] = [], gate: () => Promise<number> = async () => 0, gateMs = POLL_MS, areasOf?: Parameters<typeof hub>[4], hopLimit?: number, mention: Record<string, string> = {}, pace?: Parameters<typeof hub>[6], app?: Parameters<typeof hub>[8], io?: Io, logins?: HubLogins) {
  const api = hub(db, Date.now, watches, log, areasOf, hopLimit, pace, route, app, undefined, true, logins);
  // Bun closes a connection idle for 10 s by default, which would cut every long poll short.
  const server = Bun.serve({ hostname, port, fetch: api.fetch, idleTimeout: MAX_WAIT + 10, maxRequestBodySize: MAX_REQUEST });
  const stop = loops(db, api, log, route, watches, gate, gateMs, mention, Date.now, io, logins);
  return {
    url: server.url,
    stop: () => {
      stop();
      return server.stop(true);
    },
  };
}

/** The hub's timers: first it logs each source with no linked user whose comments only a link can trust (`unlinkedSources`), then every `SWEEP_MS` it sweeps expired leases, queues owner alerts as ticket comments starting with `mention[tracker]` (or PR comments, sent with `io`, for a task with no ticket) and sends due outbox rows through `route` and refreshes each due agent login of `logins`, every `POLL_MS` it polls `watches` and then starts a blocker pass unless one is still running, every `gateMs` it runs a `gate` round, and it wakes `api`'s feed waiters on a change. Returns a stop. */
export function loops(db: Database, api: ReturnType<typeof hub>, log: (m: string) => void, route: Route, watches: Watch[], gate: () => Promise<number>, gateMs: number, mention: Record<string, string> = {}, now = Date.now, io?: Io, logins?: HubLogins) {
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
    logins?.tick(now());
    if (!draining) {
      draining = true;
      drain(db, now, route, log, io)
        .then((n) => n && api.notify(), (e) => log(`outbox failed: ${(e as Error).message}`))
        .finally(() => (draining = false));
    }
  };
  let reading = false;
  const readAll = () => {
    if (reading) return;
    reading = true;
    readBlockers(db, now, route, log, undefined, api.notify)
      .catch((e) => log(`blocker reads failed: ${printable(e)}`))
      .finally(() => (reading = false));
  };
  let polling = false;
  const pollAll = async () => {
    if (polling) return;
    polling = true;
    for (const w of watches) if (w.tracker.changes) await poll(db, now, w, log).then((n) => n && api.notify(), (e) => log(`${w.adapter}: poll failed: ${(e as Error).message}`));
    readAll();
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
  for (const m of unlinkedSources(db, watches)) log(m);
  tick();
  pollAll();
  gateAll();
  const timers = [setInterval(tick, SWEEP_MS), setInterval(pollAll, POLL_MS), setInterval(gateAll, gateMs)];
  return () => timers.forEach(clearInterval);
}
