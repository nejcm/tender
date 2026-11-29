import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { openHubDb, tx } from "../db";

// More events than a hub writes between two backups: ids handed out after the backup are never given out again.
export const ID_GAP = 1_000_000_000;

const rmSidecars = (file: string) => {
  for (const f of [`${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
};

/** Writes a consistent copy of the hub store `file` to `to` with `VACUUM INTO`, while the hub keeps writing; returns `to`. */
export function backup(file: string, to = `${file}.bak`) {
  if (!existsSync(file)) throw new Error(`${file}: no hub store to back up`);
  const db = openHubDb(file);
  const tmp = `${to}.tmp`;
  try {
    rmSync(tmp, { force: true });
    db.run("VACUUM INTO ?", [tmp]);
    renameSync(tmp, to);
    return to;
  } finally {
    db.close();
  }
}

/** Replaces the stopped hub's store `file` with the backup `from` and appends `hub.restored` past an `ID_GAP`, so a feed cursor past the backup stays refused; returns that event's id. */
export function restore(from: string, file: string) {
  const tmp = `${file}.restore`;
  rmSync(tmp, { force: true });
  rmSidecars(tmp);
  try {
    copyFileSync(from, tmp);
    const raw = new Database(tmp);
    try {
      const ok = raw.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
      if (ok.length !== 1 || ok[0]!.integrity_check !== "ok") throw new Error(`${from}: integrity check failed: ${ok.map((r) => r.integrity_check).join("; ")}`);
      if (!raw.query("SELECT 1 FROM sqlite_master WHERE name = 'events'").get()) throw new Error(`${from}: not a tender store`);
    } finally {
      raw.close();
    }
    const db = openHubDb(tmp);
    let id: number;
    try {
      id = tx(db, () => {
        const head = db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM events").get()?.id ?? 0;
        db.run("INSERT INTO events (id, at, host, repo, ticket, kind, data, subject_type, subject_id) VALUES (?, ?, '', '', '', 'hub.restored', ?, 'hub', 0)", [head + ID_GAP, new Date().toISOString(), JSON.stringify({ from, head })]);
        return head + ID_GAP;
      });
      // Back out of WAL, so the renamed file holds every page and leaves no -wal behind.
      db.run("PRAGMA journal_mode = DELETE");
    } finally {
      db.close();
    }
    rmSidecars(file);
    renameSync(tmp, file);
    return id;
  } catch (e) {
    rmSync(tmp, { force: true });
    rmSidecars(tmp);
    throw e;
  }
}
