import type { Database } from "bun:sqlite";
import { NODE_DB, openNodeDb } from "../db";
import { type FeedEvent, ID_GAP } from "../protocol";
import type { Config, EventKind, Io } from "../types";
import { call, fatal, FEED_WAIT, MAX_RETRY_MS, RETRY_MS, type Sleep, sleep, token } from "./cli";

export { fatal, NODE_DB, openNodeDb, type Sleep };
type Node = NonNullable<Config["node"]>;

/** The URL a local hub answers on, in-process only. */
export const LOCAL_HUB = "http://tender.local";
export const DEAD_MS = (FEED_WAIT + 10) * 1000;

/** The last event this node delivered, or undefined before its first page. */
export const cursor = (db: Database) => db.query<{ event_id: number }, []>("SELECT event_id FROM feed_cursor").get()?.event_id;
const save = (db: Database, eventId: number) => db.run("INSERT INTO feed_cursor VALUES (1, ?) ON CONFLICT DO UPDATE SET event_id = excluded.event_id", [eventId]);

/** Hands each feed event to `deliver` in order, from the cursor in `db`, until `stop` aborts; the cursor is saved and acked only after delivery, and a refused, silent or failed step is retried with backoff, and a cursor the hub no longer knows is dropped for the hub's read position. */
export async function follow(io: Pick<Io, "fetch" | "log">, node: Node, db: Database, deliver: (e: FeedEvent) => unknown, stop = new AbortController().signal, wait: Sleep = sleep) {
  const bearer = token(node);
  const request = async (method: "GET" | "POST", path: string, body?: object) => {
    const ctrl = new AbortController();
    const relay = () => ctrl.abort(stop.reason);
    stop.addEventListener("abort", relay, { once: true });
    void wait(DEAD_MS, ctrl.signal).then(() => ctrl.abort(new Error(`no answer from the hub in ${DEAD_MS / 1000}s`)));
    try {
      return await call(io, node, method, path, body, { bearer, signal: ctrl.signal });
    } finally {
      ctrl.abort();
      stop.removeEventListener("abort", relay);
    }
  };
  let acked = 0;
  let retry = RETRY_MS;
  let dropped: number | undefined;
  while (!stop.aborted) {
    try {
      if (dropped !== undefined) {
        // Only `hub restore` jumps the head past ID_GAP and past every cursor it refuses; the events up to `dropped` then came from the backup, delivered already.
        let page = await request("GET", "/v1/feed?wait=0");
        while (page.events.length) page = await request("GET", `/v1/feed?wait=0&after=${page.next}`);
        if (page.next > Math.max(dropped, ID_GAP)) db.run("INSERT INTO feed_replayed VALUES (1, ?) ON CONFLICT DO UPDATE SET event_id = excluded.event_id", [dropped]);
        else db.run("DELETE FROM feed_replayed");
        db.run("DELETE FROM feed_cursor");
        dropped = undefined;
        acked = 0;
      }
      const at = cursor(db);
      if (at !== undefined && at > acked) {
        await request("POST", "/v1/ack", { event_id: at });
        acked = at;
      }
      const page = await request("GET", `/v1/feed?${new URLSearchParams({ wait: String(FEED_WAIT), ...(at !== undefined && { after: String(at) }) })}`);
      const replayed = db.query<{ event_id: number }, []>("SELECT event_id FROM feed_replayed").get()?.event_id ?? 0;
      for (const e of page.events as FeedEvent[]) {
        if (e.id > replayed) await deliver(e);
        save(db, e.id);
      }
      save(db, page.next);
      retry = RETRY_MS;
    } catch (e) {
      if (stop.aborted) break;
      // A restored hub no longer has the saved cursor; the read position it falls back to is always known, so this cannot loop.
      if ((e as { code?: string }).code === "cursor_unknown" && cursor(db) !== undefined) {
        dropped = cursor(db);
        io.log(`node: ${(e as Error).message}; the hub was restored or replaced, so the saved cursor is cleared and the feed resumes from the hub's read position`);
        continue;
      }
      if (fatal(e)) throw e;
      io.log(`node: ${(e as Error).message}; retrying in ${retry / 1000}s`);
      await wait(retry, stop);
      retry = Math.min(retry * 2, MAX_RETRY_MS);
    }
  }
}

/** The `Io.event` of a host with a hub: each event goes to the hub, with the task this node holds for its ticket; a failed send is logged, never thrown. */
export function forward(io: Pick<Io, "fetch">, node: Node, file: string | Database, log: (m: string) => void) {
  let db: Database | undefined;
  // A reader may hit the same bad file every pass; the hub would ignore the repeats, so they are not posted.
  const sentWarnings = new Set<string>();
  const send = async (kind: EventKind, repo: string, ticket: string, data?: object, once?: string) => {
    db ??= typeof file === "string" ? openNodeDb(file) : file;
    const a = db.query<{ task: string; attempt_id: number; fence: number }, [string, string]>("SELECT task, attempt_id, fence FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket);
    if (kind === "warning") {
      const key = JSON.stringify([data, repo, ticket, a?.attempt_id ?? new Date().toISOString().slice(0, 13)]);
      if (sentWarnings.has(key)) return;
      if (sentWarnings.size >= 1000) sentWarnings.clear();
      sentWarnings.add(key);
    }
    // An intake run's task is in no `attempts` row; the hub binds it only while this node holds it.
    const task = a?.task ?? (kind === "warning" && /^T-\d+$/.test(ticket) ? ticket : undefined);
    // A stall binds to its attempt, which the hub counts it against alone.
    const hold = a && kind === "stall" ? { attempt_id: a.attempt_id } : {};
    await call(io, node, "POST", "/v1/events", { kind, repo, ticket, data, once, task, ...hold }, { signal: AbortSignal.timeout(DEAD_MS) });
  };
  return (kind: EventKind, repo: string, ticket: string, data?: object, once?: string) => send(kind, repo, ticket, data, once).catch((e) => log(`event ${kind} ${repo}/${ticket} not sent: ${(e as Error).message}`));
}
