import { Database } from "bun:sqlite";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { HUB_BUSY_MS, isStore, SCHEMA, tx, upgrade } from "../db";
import { TASK_HEAD } from "./tasks";

// More events than a hub writes between two backups: ids handed out after the backup are never given out again.
export const ID_GAP = 1_000_000_000;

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

// Restore's own work on a staged copy, inside the caller's transaction: upgrade an older store, check it is a tender store at this version and append `hub.restored`; returns that event's id.
function prepare(db: Database, from: string, live: { events: number; tasks: number }, now: number) {
  const ok = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  if (ok.length !== 1 || ok[0]!.integrity_check !== "ok") throw new Error(`${from}: integrity check failed: ${ok.map((r) => r.integrity_check).join("; ")}`);
  upgrade(db);
  if (!isStore(db, SCHEMA, from)) throw new Error(`${from}: not a tender store: it is empty`);
  try {
    const head = headOf(db);
    const marker = Math.max(head, live.events, now) + ID_GAP;
    db.run("INSERT INTO events (id, at, host, repo, ticket, kind, data, subject_type, subject_id) VALUES (?, ?, '', '', '', 'hub.restored', ?, 'hub', 0)", [marker, new Date().toISOString(), JSON.stringify({ from, head, live: live.events, tasks: live.tasks })]);
    return marker;
  } catch (e) {
    throw new Error(`${from}: not a tender store: ${(e as Error).message}`);
  }
}

/** Writes a consistent copy of the hub store `file` to `to` with `VACUUM INTO`, while the hub keeps writing; returns `to`. The store is only read. */
export function backup(file: string, to = `${file}.bak`) {
  if (!existsSync(file)) throw new Error(`${file}: no hub store to back up`);
  // A directory of this run's own (mode 700) beside `to`: no one else reads the copy while it is written, nor shares its name.
  const dir = mkdtempSync(join(dirname(to), ".backup-"));
  const tmp = join(dir, "store");
  let db: Database | undefined;
  try {
    // Read-write but never written: closing the last connection checkpoints and removes the -wal and -shm a read-only one would leave.
    db = new Database(file, { readwrite: true, create: false });
    db.run(`PRAGMA busy_timeout = ${HUB_BUSY_MS}`);
    db.run("VACUUM INTO ?", [tmp]);
    chmodSync(tmp, 0o600);
    // A dry run of restore, rolled back: the copy keeps its version.
    const trial = new Database(tmp);
    try {
      trial.transaction(() => {
        prepare(trial, file, { events: 0, tasks: 0 }, Date.now());
        throw rolledBack;
      })();
    } catch (e) {
      if (e !== rolledBack) throw e;
    } finally {
      trial.close();
    }
    sync(tmp);
    renameSync(tmp, to);
    sync(dirname(to));
    return to;
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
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
