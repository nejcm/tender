import { Database } from "bun:sqlite";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDamage, named, openExisting, RESTORE_HINT, SCHEMA, tx, upgrade, upgradesFrom } from "../db";
import { links, type Trust, unlink } from "./auth";
import { MOVES, TICKET_ROW } from "./outbox";
import { inSet, TASK_HEAD } from "./tasks";
import { CLOSED, ID_GAP } from "../protocol";
import { adapter } from "../trackers";
import { clean, flock } from "../util";

const headOf = (db: Database) => db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;

const sizeOf = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;

/** As SQLite sees it: also for a file of 1 byte it starts a new store, and it deletes the -wal beside either, even when only reading. */
export const emptyStore = (file: string) => sizeOf(file) <= 1;

function ofReplaced<T>(file: string, read: (old: Database) => T) {
  if (emptyStore(file)) return undefined;
  try {
    const old = new Database(file, { readonly: true });
    try {
      return read(old);
    } finally {
      old.close();
    }
  } catch {
    return undefined;
  }
}

// The store being replaced may have handed out ids past the backup's (a restore of the same backup twice); a missing or unreadable one counts as 0, and the clock covers that for events.
const liveHead = (file: string) => ofReplaced(file, (old) => ({ events: headOf(old), tasks: old.query<{ id: number }, []>(`SELECT ${TASK_HEAD} AS id`).get()!.id })) ?? { events: 0, tasks: 0 };

const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

const UNREAD = "WARN the replaced store is missing, could not be read or does not continue this backup: tokens revoked and tracker users unlinked since this backup may count again; revoke and unlink them before you start the hub. Tickets claimed since may sit in progress or in review, where the restored hub does not take them unless they stay ready, as GitHub's do: look for them in the tracker and, once the hub runs, move them back to Todo without a needs-human label";

function broughtBack(old: Database, db: Database, now: number) {
  // Each enrollment of a pool instance revokes its last token; only `pool revoke` disables it.
  const ended = old.query("SELECT 1 FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE t.hash = ? AND ((t.revoked_at IS NOT NULL AND i.pool_id IS NULL) OR i.disabled_at IS NOT NULL)");
  const tokens = db
    .query<{ hash: string; kind: string; name: string; pool: string | null }, [number]>("SELECT t.hash, i.kind, i.name, p.name AS pool FROM tokens t JOIN identities i ON i.id = t.identity_id LEFT JOIN pools p ON p.id = i.pool_id WHERE t.attempt_id IS NULL AND t.revoked_at IS NULL AND t.idle_expires_at > ?1 AND t.expires_at > ?1 AND i.disabled_at IS NULL ORDER BY t.id")
    .all(now)
    .filter((t) => ended.get(t.hash));
  const endedPool = old.query("SELECT 1 FROM pools WHERE secret_hash = ? AND revoked_at IS NOT NULL");
  const pools = db.query<{ name: string; secret_hash: string }, []>("SELECT name, secret_hash FROM pools WHERE revoked_at IS NULL ORDER BY id").all().filter((p) => endedPool.get(p.secret_hash));
  const revokes = new Set([
    ...tokens.filter((t) => !pools.some((p) => p.name === t.pool)).map((t) => (t.kind === "human" ? `tender hub revoke-owner ${t.name}` : t.pool ? `tender pool revoke ${t.pool} ${t.name}` : `tender agent revoke ${t.name}`)),
    ...pools.map((p) => `tender pool revoke ${p.name}`),
  ]);
  const was = old.query<{ name: string; trust: Trust }, [string, string]>("SELECT i.name, e.trust FROM external_identities e JOIN identities i ON i.id = e.identity_id WHERE e.tracker = ? AND e.external_user_id = ?");
  const last = db.query<{ id: number; at: string }, []>("SELECT id, at FROM events ORDER BY id DESC LIMIT 1 OFFSET 1").get();
  const continues = !last || old.query("SELECT 1 FROM events WHERE id = ?1 AND at = ?2 AND NOT EXISTS (SELECT 1 FROM events WHERE id > ?1 AND kind = 'hub.restored')").get(last.id, last.at);
  return [
    ...(continues ? [] : [UNREAD]),
    ...(revokes.size ? [`WARN ${many(tokens.length, "token")} and ${many(pools.length, "pool secret")} revoked since this backup work again; before you start the hub, revoke them: ${[...revokes].join("; ")}`] : []),
    ...links(db).flatMap((l) => {
      const w = was.get(l.tracker, l.user);
      return w && (w.name !== l.name || w.trust === "other" || (w.trust === "allowlisted" && l.trust === "owner")) ? [`WARN ${l.tracker} user ${l.user} is linked to ${l.name} again, trust ${l.trust} (was ${w.name}, ${w.trust}); ${unlink(l)}`] : [];
    }),
  ];
}

// A ticket that stays ready is taken again on its own; one of an unknown tracker is listed. Only a reopening by the tracker, its ticket back in Todo, names an attempt, so only a later one's move counts.
// A live task of the backup is worked wherever its ticket is, except one intake made and no one claimed: `follow` blocks that one, also once another task's area frees it.
function stuckTickets(old: Database, db: Database) {
  const followed = db.query(
    "SELECT 1 FROM external_refs r JOIN tasks t ON t.id = r.task_id WHERE r.system = ? AND r.external_id = ? AND NOT (t.state = 'canceled' OR t.block_cause IS 'tracker' OR ((t.state = 'open' OR t.block_cause IS 'scope') AND t.attempt_id IS NULL AND t.created_by IN (SELECT id FROM identities WHERE kind = 'adapter')))",
  );
  const stuck = old
    .query<{ system: string; id: string; url: string | null }, []>(
      `SELECT r.system, r.external_id AS id, r.url FROM tasks t JOIN external_refs r ON r.rowid = (${TICKET_ROW("t.id")}) WHERE t.state NOT IN ${inSet(CLOSED)} AND t.block_cause IS NOT 'tracker' AND EXISTS (SELECT 1 FROM outbox o WHERE o.task_id = t.id AND o.op IN ${MOVES} AND o.attempts > 0 AND o.attempt_id > ifnull((SELECT max(json_extract(e.data, '$.attempt_id')) FROM events e WHERE e.subject_type = 'task' AND e.subject_id = t.id AND e.kind = 'task.reopened'), 0)) ORDER BY t.id`,
    )
    .all()
    .filter((r) => !adapter(r.system)?.staysReady && !followed.get(r.system, r.id));
  return stuck.length ? [`WARN ${many(stuck.length, "ticket")} claimed since this backup left Todo, so the restored hub will not take them; once it runs, move each back to Todo without a needs-human label: ${stuck.map((r) => clean(`${r.system}:${r.id}${r.url ? ` ${r.url}` : ""}`, 500)).join("; ")}`] : [];
}

// A rename is durable only once its directory is synced too.
function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const SIDES = ["-journal", "-wal", ""];

// A damaged store may still give its newest rows to sqlite3's `.recover`, so a restore over it keeps it.
function keepDamaged(file: string, dir: string) {
  // The main file last, so `<store>.damaged.<n>` is never there without the rest.
  const parts = SIDES.filter((s) => existsSync(file + s));
  let n = 1;
  while (SIDES.some((s) => existsSync(`${file}.damaged.${n}${s}`))) n++;
  const kept = `${file}.damaged.${n}`;
  const copy = join(dir, "damaged");
  try {
    for (const s of parts) {
      copyFileSync(file + s, copy + s, constants.COPYFILE_FICLONE);
      chmodSync(copy + s, 0o600);
      sync(copy + s);
    }
    for (const s of parts) renameSync(copy + s, kept + s);
    sync(dirname(file));
  } catch (e) {
    for (const s of parts) rmSync(kept + s, { force: true });
    throw new Error(`${file} is damaged or unreadable and could not be kept as ${kept}: ${(e as Error).message}; move it and its -wal away yourself, then restore again`);
  }
  return kept;
}

function healthy(file: string) {
  try {
    const db = new Database(file, { readonly: true });
    try {
      return db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").get()!.quick_check === "ok";
    } finally {
      db.close();
    }
  } catch (e) {
    if (isDamage(e)) return false;
    throw e;
  }
}

// Writes the -wal into the store, as the next open would, so that it is whole without it. False for a damaged one, left as it is.
function settled(file: string) {
  if (emptyStore(file)) return !SIDES.some((s) => sizeOf(file + s));
  try {
    if (!healthy(file)) return false;
    if (!sizeOf(`${file}-wal`)) return true;
    const db = openExisting(file);
    try {
      if (db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy) throw new Error("it is in use");
    } finally {
      db.close();
    }
    return true;
  } catch (e) {
    throw new Error(`${file} is not replaced, since checking it or writing its -wal into it failed: ${(e as Error).message}; stop any process that has it open or free some space, or move it and its -wal or -journal away yourself, then restore again`);
  }
}

function replace(next: string, file: string, dir: string) {
  const old = join(dir, "old");
  const sides = ["-journal", "-wal", "-shm"].filter((s) => existsSync(file + s));
  try {
    for (const s of sides) renameSync(file + s, old + s);
    // On disk before the rename: a power cut must not leave an old -wal beside the new store.
    sync(dirname(file));
    renameSync(next, file);
  } catch (e) {
    // The old store stays, and `settled` may have taken a read error for damage: its newest writes are then still in its -wal.
    for (const s of sides) if (existsSync(old + s)) renameSync(old + s, file + s);
    if ((e as NodeJS.ErrnoException).code !== "EBUSY") throw e;
    throw new Error(`${file} cannot be replaced: ${(e as Error).message}; if it is mounted as a single file, mount its directory instead`);
  }
  sync(dirname(file));
}

const rolledBack = new Error("rolled back");

function prepare(db: Database, from: string, live: { events: number; tasks: number }, now: number, asIs = false) {
  const ok = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  if (ok.length !== 1 || ok[0]!.integrity_check !== "ok") throw new Error(`${from}: integrity check failed: ${ok.map((r) => r.integrity_check).join("; ")}`);
  if (!db.query("SELECT 1 FROM sqlite_master").get()) throw new Error(`${from}: not a tender store: it is empty`);
  if (!asIs) upgrade(db, SCHEMA, from, "");
  try {
    const head = headOf(db);
    const marker = Math.max(head, live.events, now) + ID_GAP;
    db.run("INSERT INTO events (id, at, host, repo, ticket, kind, data, subject_type, subject_id) VALUES (?, ?, '', '', '', 'hub.restored', ?, 'hub', 0)", [marker, new Date().toISOString(), JSON.stringify({ from, head, live: live.events, tasks: live.tasks })]);
    return marker;
  } catch (e) {
    // Any other code is the disk's or the file's trouble, not a missing table or column.
    if ((e as { code?: string }).code !== "SQLITE_ERROR") throw e;
    throw new Error(`${from}: not a tender store: ${(e as Error).message}`);
  }
}

function sameBytes(a: string, b: string) {
  const fds = [openSync(a, "r"), openSync(b, "r")] as const;
  const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
  try {
    for (;;) {
      const n = readSync(fds[0], x);
      if (readSync(fds[1], y) !== n || !x.subarray(0, n).equals(y.subarray(0, n))) return false;
      if (!n) return true;
    }
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}

// `VACUUM INTO` of an unchanged store gives the same bytes, so a service that retries a refused start adds no copies.
function setAside(old: string, next: string) {
  if (!existsSync(old) || sameBytes(old, next)) return;
  let n = 1;
  while (existsSync(`${old}.${n}`)) n++;
  renameSync(old, `${old}.${n}`);
}

// A start or backup killed while it copies leaves a whole store behind; the next one, alone at it, takes the same name and clears it.
function emptied(dir: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

const HOURS = 24;
const DAYS = 7;
const GENERATION = /^(\d{4}-\d\d-\d\d)T\d\d\.bak$/;

const generationAt = (at: Date) => `${at.toISOString().slice(0, 13)}.bak`;

// Counted by name, not age, so a hub that made none for weeks keeps its old ones. Names past `now`, from a clock that ran ahead, neither count nor go: they would push out every new one.
function expired(names: string[], now: Date) {
  const generations = names.filter((n) => GENERATION.test(n) && n <= generationAt(now)).sort();
  const firstOfDay = new Map(generations.toReversed().map((n) => [GENERATION.exec(n)![1]!, n]));
  const keep = new Set([...generations.slice(-HOURS), ...[...firstOfDay.values()].slice(0, DAYS)]);
  return generations.filter((n) => !keep.has(n));
}

// The first backup of an hour keeps its place, so backups in quick succession push no older one out. A link, not a rename: `latest` never goes missing.
function keepGeneration(latest: string, dir: string) {
  const made = statSync(latest, { throwIfNoEntry: false })?.mtime;
  if (!made) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const generation = join(dir, generationAt(made));
  try {
    linkSync(latest, generation);
  } catch (e) {
    // Not every filesystem has hard links, and `dir` may be a link to another one.
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") copyGeneration(latest, generation);
  }
  sync(dir);
}

function copyGeneration(latest: string, generation: string) {
  if (existsSync(generation)) return;
  const tmp = emptied(join(dirname(generation), "writing"));
  try {
    const copy = join(tmp, "store");
    copyFileSync(latest, copy);
    chmodSync(copy, 0o600);
    sync(copy);
    renameSync(copy, generation);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function backup(file: string, to = `${file}.bak`) {
  const dir = `${file}.backups`;
  if (!existsSync(file)) throw new Error(`${file}: no hub store to back up`);
  const lock = openSync(dirname(to), "r");
  try {
    for (const end = performance.now() + 60_000; !flock(lock); Bun.sleepSync(20)) if (performance.now() >= end) throw new Error(`another backup into ${dirname(to)} is still running after a minute`);
    named(file, () => copyStore(file, to, () => keepGeneration(to, dir)));
    if (existsSync(dir)) for (const n of expired(readdirSync(dir), new Date())) rmSync(join(dir, n), { force: true });
  } finally {
    closeSync(lock);
  }
  return to;
}

// `keepOld(copy)` runs once the new copy is whole and checked, before it replaces `to`. `asIs`, for the copy before a migration: a store this version cannot migrate is copied too.
function copyStore(file: string, to: string, keepOld: (copy: string) => void, asIs = false) {
  // A private directory (mode 700) beside `to`: no one else reads the copy while it is written.
  const dir = emptied(`${to}.${asIs ? "partial" : "writing"}`);
  const tmp = join(dir, "store");
  let db: Database | undefined;
  try {
    // Read-write but never written: closing the last connection checkpoints and removes the -wal and -shm a read-only one would leave.
    db = openExisting(file);
    db.run("VACUUM INTO ?", [tmp]);
    chmodSync(tmp, 0o600);
    // A dry run of restore, rolled back: the copy keeps its version.
    const trial = new Database(tmp);
    try {
      trial.transaction(() => {
        prepare(trial, file, { events: 0, tasks: 0 }, Date.now(), asIs);
        throw rolledBack;
      })();
    } catch (e) {
      if (e !== rolledBack) throw e;
    } finally {
      trial.close();
    }
    sync(tmp);
    keepOld(tmp);
    renameSync(tmp, to);
    sync(dirname(to));
    return to;
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function migratesFrom(file: string) {
  if (!existsSync(file)) return undefined;
  return named(file, () => {
    const db = openExisting(file);
    try {
      return upgradesFrom(db);
    } finally {
      db.close();
    }
  }, RESTORE_HINT);
}

/** The caller keeps every other process off the store. */
export function migrateStore(file: string) {
  const from = migratesFrom(file);
  if (from === undefined) return undefined;
  // Not `<store>.bak`, which the hourly backup replaces.
  const copy = `${file}.v${from}.bak`;
  try {
    copyStore(file, copy, (next) => setAside(copy, next), true);
  } catch (e) {
    throw new Error(`${file} is unchanged: it could not be copied to ${copy}: ${(e as Error).message}`);
  }
  const db = openExisting(file);
  try {
    tx(db, () => upgrade(db, SCHEMA, file));
  } catch (e) {
    throw new Error(`${(e as Error).message}; the store is unchanged, and copied to ${copy}`);
  } finally {
    db.close();
  }
  return { from, to: SCHEMA.version, backup: copy };
}

/** Skips `ID_GAP` past the newest id of either store and past `now`, so no event id is given out twice and a feed cursor past the backup stays refused. The caller keeps every other process off the store. */
export function restore(from: string, file: string, now = Date.now(), warn: (line: string) => void = () => {}) {
  const live = liveHead(file);
  const scratch = `${file}.restoring`;
  if (existsSync(from) && existsSync(scratch) && `${realpathSync(from)}/`.startsWith(`${realpathSync(scratch)}/`)) throw new Error(`${from} is where a restore puts its working copy: move it elsewhere, then restore it`);
  const dir = emptied(scratch);
  const tmp = join(dir, "store");
  try {
    try {
      copyFileSync(from, tmp);
    } catch (e) {
      throw new Error(`${from} could not be copied: ${(e as Error).message.replace(/, copyfile .*/s, "")}`);
    }
    chmodSync(tmp, 0o600);
    let id: number;
    let warnings: string[];
    const db = named(from, () => new Database(tmp));
    try {
      id = named(from, () => tx(db, () => prepare(db, from, live, now)));
      // Read apart, so a store too old to name its tickets still names its revokes.
      warnings = [...new Set([broughtBack, stuckTickets].flatMap((f) => ofReplaced(file, (old) => f(old, db, now)) ?? [UNREAD]))];
      // Back out of WAL, so the renamed file holds every page and leaves no -wal behind.
      named(from, () => db.run("PRAGMA journal_mode = DELETE"));
    } finally {
      db.close();
    }
    sync(tmp);
    if (!settled(file)) warn(`WARN ${file} is damaged or unreadable, so it is kept as ${keepDamaged(file, dir)}, for sqlite3's .recover: delete it once you need nothing from it`);
    replace(tmp, file, dir);
    warnings.forEach(warn);
    return id;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
