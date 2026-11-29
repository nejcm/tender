import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import type { Changes, Tracker } from "../types";
import { trackerAnswer } from "./asks";
import { createIdentity, trustOf } from "./auth";
import { fromHub } from "./outbox";
import { findTask, follow, propose } from "./tasks";

export const POLL_MS = 20_000;

/** A tracker source the hub polls: `adapter` names its cursor and its identity, `system` its refs. */
export type Watch = { adapter: string; system: string; tracker: Tracker & Required<Pick<Tracker, "changes">> };

/** The `adapter` identity a source writes as, created on first use. */
export const adapterIdentity = (db: Database, at: number, name: string) =>
  db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE kind = 'adapter' AND owner_id IS NULL AND name = ?").get(name)?.id ?? createIdentity(db, at, "adapter", name);

/** Applies `seen` inside the caller's transaction: a ready ticket without a task gets one, a known ticket's task follows the tracker, and comments not written by the hub are added to their task with the author's trust (one by the owner answers its open question). Returns how many changes it made. */
export function apply(db: Database, at: number, w: Pick<Watch, "adapter" | "system">, seen: Changes, log: (m: string) => void) {
  const actor = adapterIdentity(db, at, w.adapter);
  let changed = 0;
  for (const t of seen.tickets) {
    try {
      const task = findTask(db, `${w.system}:${t.externalId}`);
      const to = t.state === "closed" ? "closed" : t.otherAssignee ? "taken" : t.state === "ready" ? "ready" : undefined;
      if (task) {
        if (to && follow(db, at, actor, task.id, to)) changed++;
      } else if (to === "ready" && propose(db, at, actor, { repo: t.repo ?? "", title: t.title, body: t.body, refs: [{ system: w.system, externalId: t.externalId, kind: "ticket", url: t.url }] }).result === "created") changed++;
    } catch (e) {
      log(`${w.adapter}: ${t.externalId} skipped: ${(e as Error).message}`);
    }
  }
  for (const c of seen.comments) {
    const task = findTask(db, `${w.system}:${c.externalId}`);
    const once = `${w.system}:${c.id}`;
    if (!task || fromHub(c.body) || db.query("SELECT 1 FROM events WHERE kind = 'task.tracker_comment' AND repo = '' AND ticket = '' AND once = ?").get(once)) continue;
    const trust = c.authorId ? trustOf(db, w.system, c.authorId) : "other";
    append(db, { at, actorId: actor, kind: "task.tracker_comment", subjectType: "task", subjectId: task.id, payload: { comment_id: c.id, author: c.author ?? null, trust, body: c.body, created_at: c.createdAt }, once });
    trackerAnswer(db, at, w.system, task.id, c);
    changed++;
  }
  return changed;
}

const queues = new WeakMap<Watch, Promise<unknown>>();

/** Runs `fn` after every earlier `serial` call for `w`, so a tracker read is applied before the next read starts and an older snapshot never lands after a newer one. */
export function serial<T>(w: Watch, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(w) ?? Promise.resolve()).then(fn);
  queues.set(w, run.catch(() => {}));
  return run;
}

/** One poll from the stored cursor, applied with `apply`. */
export const poll = (db: Database, now: () => number, w: Watch, log: (m: string) => void) =>
  serial(w, async () => {
    const cursor = db.query<{ cursor: string }, [string]>("SELECT cursor FROM tracker_cursors WHERE adapter_id = ?").get(w.adapter)?.cursor;
    const seen = await w.tracker.changes(cursor);
    // The cursor moves in the same transaction as the changes, so a hub that dies first polls the same window again.
    return tx(db, () => {
      const at = now();
      const changed = apply(db, at, w, seen, log);
      db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at", [w.adapter, seen.cursor, at]);
      return changed;
    });
  });
