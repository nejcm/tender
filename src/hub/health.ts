import type { Database } from "bun:sqlite";
import { accessSync, constants, statSync } from "node:fs";
import { printable, type Watch } from "./intake";
import { ALERT_AFTER, QUEUED } from "./outbox";

const LOOP_STALE = 60_000;
const TRACKER_STALE = 5 * 60_000;
const BACKUP_STALE = 3 * 3_600_000;
const WRITES_STALE = 3_600_000;
const CLOCK_SLACK = 60_000;
const PING_TICKS = 6;
const PING_TIMEOUT = 10_000;

/** `hub serve`'s own checks: `tick` (every `SWEEP_MS`) runs them, `report` answers from memory. */
export function hubHealth(db: Database, watches: Watch[], log: (m: string) => void, heartbeat?: { url: string; fetch: typeof fetch }, clock = { wall: Date.now, elapsed: () => performance.now() }) {
  // The wall clock can be set back, which would make an old poll look new; only the backup's mtime needs it.
  const { wall, elapsed } = clock;
  const copy = `${db.filename}.bak`;
  const polled = new Map(watches.filter((w) => w.tracker.changes).map((w) => [w, elapsed()]));
  const failing = new Set<string>();
  const closing = new AbortController();
  let ticked: number | undefined;
  let written: number | undefined;
  let storeError: string | undefined;
  let copiedAt: number | undefined;
  let copyError: string | undefined;
  let refusing: string[] = [];
  // The first check, at start, never pings: a hub that crashes soon after each start must not look alive.
  let quiet = PING_TICKS - 2;

  const report = (at = elapsed()) => {
    const within = (since: number | undefined, limit: number) => since !== undefined && at - since <= limit;
    const check = (ok: boolean, age?: number) => ({ ok, ...(age !== undefined && { age_ms: Math.max(0, Math.round(age)) }) });
    const copyAge = copiedAt === undefined ? undefined : wall() - copiedAt;
    const oldest = polled.size ? Math.min(...polled.values()) : undefined;
    const checks = {
      store: check(written !== undefined && storeError === undefined, written === undefined ? undefined : at - written),
      tracker: check(oldest === undefined || within(oldest, TRACKER_STALE), oldest === undefined ? undefined : at - oldest),
      backup: check(copyAge !== undefined && copyAge >= -CLOCK_SLACK && copyAge <= BACKUP_STALE, copyAge),
      writes: check(!refusing.length),
    };
    return { ok: within(ticked, LOOP_STALE) && Object.values(checks).every((c) => c.ok), checks };
  };

  // Trackers that took no write since at least two tickets' were queued over an hour ago: one ticket alone may be deleted, and writes older than the last good one are such tickets'.
  const refusers = () => {
    const stuck = db.query<{ system: string; task: number; at: number }, [number, number]>(`SELECT adapter_id AS system, task_id AS task, created_at AS at FROM outbox WHERE ${QUEUED} AND error IS NOT NULL AND attempts >= ? AND created_at <= ?`).all(ALERT_AFTER, wall() - WRITES_STALE);
    return [...Map.groupBy(stuck, (r) => r.system)].flatMap(([system, rows]) => {
      // The newest write of each stuck ticket; one sent since the second newest leaves at most one ticket refused.
      const [, second] = [...Map.groupBy(rows, (r) => r.task).values()].map((of) => Math.max(...of.map((r) => r.at))).sort((a, b) => b - a);
      // From the newest row on, so a tracker that takes writes ends the search at once.
      return second !== undefined && !db.query("SELECT 1 FROM outbox WHERE adapter_id = ? AND outcome = 'sent' AND done_at >= ? ORDER BY id DESC LIMIT 1").get(system, second) ? [system] : [];
    });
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
      const res = await to.fetch(to.url, { redirect: "manual", signal: AbortSignal.any([closing.signal, AbortSignal.timeout(PING_TIMEOUT)]) });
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
    read: (w: Watch) => void polled.set(w, elapsed()),
    tick() {
      try {
        // Identity 0 is the hub. The value must change: SQLite may write nothing for an equal one, and a full disk would pass.
        db.run("INSERT INTO read_positions (identity_id, scope, event_id) VALUES (0, 'health', 1) ON CONFLICT DO UPDATE SET event_id = event_id + 1");
        written = elapsed();
        refusing = refusers();
        storeError = undefined;
      } catch (e) {
        storeError = printable(e);
      }
      try {
        const st = statSync(copy);
        if (!st.isFile() || !st.size) throw new Error(`${copy} is ${st.isFile() ? "empty" : "not a file"}`);
        accessSync(copy, constants.R_OK);
        copiedAt = st.mtimeMs;
        copyError = undefined;
      } catch (e) {
        copiedAt = undefined;
        copyError = printable(e);
      }
      const at = elapsed();
      const gap = ticked === undefined ? 0 : at - ticked;
      if (gap > LOOP_STALE) log(`health: the loop stood still for ${Math.round(gap / 1000)} s and runs again`);
      ticked = at;
      const { ok, checks } = report(at);
      const late = [...polled].filter(([, last]) => at - last > TRACKER_STALE).map(([w]) => w.adapter);
      say("store", checks.store.ok, storeError ?? "");
      say("tracker", checks.tracker.ok, `no good poll of ${late.join(", ")} for 5 minutes`);
      say("backup", checks.backup.ok, copyError ?? `${copy} is ${copiedAt! > wall() ? "dated in the future" : "over 3 hours old"}`);
      say("writes", checks.writes.ok, `${refusing.join(", ")} took no write for over an hour; \`tender status\` shows the last error`);
      quiet++;
      if (!heartbeat || !ok || quiet < PING_TICKS) return;
      quiet = 0;
      void ping(heartbeat);
    },
    close: () => closing.abort(),
  };
}
