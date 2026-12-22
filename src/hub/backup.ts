import { Database } from "bun:sqlite";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { openExisting, SCHEMA, tx, upgrade, upgradesFrom } from "../db";
import { TASK_HEAD } from "./tasks";
import { ID_GAP } from "../protocol";
import { flock } from "../util";

const headOf = (db: Database) => db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;

// The store being replaced may have handed out ids past the backup's (a restore of the same backup twice); a missing or unreadable one counts as 0, and the clock covers that for events.
function liveHead(file: string) {
  if (!existsSync(file)) return { events: 0, tasks: 0 };
  try {
    const db = new Database(file, { readonly: true });
    try {
      return { events: headOf(db), tasks: db.query<{ id: number }, []>(`SELECT ${TASK_HEAD} AS id`).get()!.id };
    } finally {
      db.close();
    }
  } catch {
    return { events: 0, tasks: 0 };
  }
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

const rmSidecars = (file: string) => {
  for (const f of [`${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
};

const rolledBack = new Error("rolled back");

// Restore's own work on a staged copy, inside the caller's transaction: check it is a whole tender store, bring it to this version unless `asIs`, and append `hub.restored`; returns that event's id.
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

/** Writes a consistent copy of the hub store `file` to `to` with `VACUUM INTO`, while the hub keeps writing, and keeps the copy it replaces in `<file>.backups`; returns `to`. The store is only read. */
export function backup(file: string, to = `${file}.bak`) {
  const dir = `${file}.backups`;
  if (!existsSync(file)) throw new Error(`${file}: no hub store to back up`);
  const lock = openSync(dirname(to), "r");
  try {
    if (!flock(lock, false, 60)) throw new Error(`another backup into ${dirname(to)} is still running after a minute`);
    copyStore(file, to, () => keepGeneration(to, dir));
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

/** The schema `migrateStore` would migrate the store `file` from; undefined when it is missing, empty, current, or a file `openDb` refuses. */
export function migratesFrom(file: string) {
  if (!existsSync(file)) return undefined;
  const db = openExisting(file);
  try {
    return upgradesFrom(db);
  } finally {
    db.close();
  }
}

/** Backs an older store up to `<file>.v<schema>.bak`, then migrates it to this version's schema; undefined when `migratesFrom` finds nothing to migrate. The caller keeps every other process off the store. */
export function migrateStore(file: string) {
  const from = migratesFrom(file);
  if (from === undefined) return undefined;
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

/** Replaces the stopped hub's store `file` with the backup `from` and appends `hub.restored` an `ID_GAP` past the newest id of either and past `now`, and records the replaced store's newest task id, when it can still be read, so `propose` numbers past it, so no event id is given out twice and a feed cursor past the backup stays refused; returns that event's id. */
export function restore(from: string, file: string, now = Date.now()) {
  const live = liveHead(file);
  const dir = mkdtempSync(join(dirname(file), ".restore-"));
  const tmp = join(dir, "store");
  try {
    copyFileSync(from, tmp);
    chmodSync(tmp, 0o600);
    const db = new Database(tmp);
    let id: number;
    try {
      id = tx(db, () => prepare(db, from, live, now));
      // Back out of WAL, so the renamed file holds every page and leaves no -wal behind.
      db.run("PRAGMA journal_mode = DELETE");
    } finally {
      db.close();
    }
    sync(tmp);
    rmSidecars(file);
    renameSync(tmp, file);
    sync(dirname(file));
    return id;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
