import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { printable, type Watch } from "./intake";

const LOOP_STALE = 60_000;
const TRACKER_STALE = 5 * 60_000;
const BACKUP_STALE = 3 * 3_600_000;
const PING_TICKS = 6;
const PING_TIMEOUT = 10_000;

/** `hub serve`'s own checks: `tick` (every `SWEEP_MS`) runs them, `report` answers from memory. */
export function hubHealth(db: Database, watches: Watch[], log: (m: string) => void, now: () => number = Date.now, heartbeat?: { url: string; fetch: typeof fetch }) {
  const copy = `${db.filename}.bak`;
  const polled = new Map(watches.filter((w) => w.tracker.changes).map((w) => [w, now()]));
  const failing = new Set<string>();
  const closing = new AbortController();
  let ticked: number | undefined;
  let written: number | undefined;
  let storeError: string | undefined;
  let copiedAt: number | undefined;
  let copyError: string | undefined;
  // The first check, at start, never pings: a hub that crashes soon after each start must not look alive.
  let quiet = PING_TICKS - 2;

  const report = () => {
    const at = now();
    const within = (since: number | undefined, limit: number) => since !== undefined && at - since <= limit;
    const check = (ok: boolean, since?: number) => ({ ok, ...(since !== undefined && { age_ms: Math.max(0, Math.round(at - since)) }) });
    const oldest = polled.size ? Math.min(...polled.values()) : undefined;
    const checks = {
      store: check(written !== undefined && storeError === undefined, written),
      tracker: check(oldest === undefined || within(oldest, TRACKER_STALE), oldest),
      backup: check(within(copiedAt, BACKUP_STALE), copiedAt),
    };
    return { ok: within(ticked, LOOP_STALE) && Object.values(checks).every((c) => c.ok), checks };
  };

  const say = (name: string, ok: boolean, why: string) => {
    if (ok !== failing.has(name)) return;
    if (ok) failing.delete(name);
    else failing.add(name);
    log(ok ? `health: ${name} recovered` : `health: ${name} failing: ${why}`);
  };

  // The URL is a secret and fetch's error text may hold it, so neither is logged.
  const ping = async (to: NonNullable<typeof heartbeat>) => {
    let why = "";
    try {
      const res = await to.fetch(to.url, { signal: AbortSignal.any([closing.signal, AbortSignal.timeout(PING_TIMEOUT)]) });
      void res.body?.cancel().catch(() => {});
      if (!res.ok) why = `HTTP ${res.status}`;
    } catch {
      why = "no answer";
    }
    if (!closing.signal.aborted) say("heartbeat", !why, why);
  };

  return {
    report,
    /** A poll of `w` read its tracker and stored what it found. */
    read: (w: Watch) => void polled.set(w, now()),
    tick() {
      try {
        // Identity 0 is the hub. The value must change: SQLite may write nothing for an equal one, and a full disk would pass.
        db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (0, 'health', 1) ON CONFLICT DO UPDATE SET event_id = event_id + 1");
        written = now();
        storeError = undefined;
      } catch (e) {
        storeError = printable(e);
      }
      try {
        copiedAt = statSync(copy).mtimeMs;
        copyError = undefined;
      } catch (e) {
        copiedAt = undefined;
        copyError = printable(e);
      }
      ticked = now();
      const { ok, checks } = report();
      const late = [...polled].filter(([, at]) => ticked! - at > TRACKER_STALE).map(([w]) => w.adapter);
      say("store", checks.store.ok, storeError ?? "");
      say("tracker", checks.tracker.ok, `no good poll of ${late.join(", ")} for 5 minutes`);
      say("backup", checks.backup.ok, copyError ?? `${copy} is over 3 hours old`);
      quiet++;
      if (!heartbeat || !ok || quiet < PING_TICKS) return;
      quiet = 0;
      void ping(heartbeat);
    },
    close: () => closing.abort(),
  };
}
