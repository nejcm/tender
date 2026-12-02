import type { Database } from "bun:sqlite";
import { HUB_BUSY_MS, openDb } from "../db";
import { ID_GAP } from "../hub/backup";
import type { FeedEvent } from "../hub/feed";
import type { Config, EventKind, Io } from "../types";
import { call, FEED_WAIT, token } from "./cli";

type Node = NonNullable<Config["node"]>;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const NODE_DB = "node.db";
// Append only, like `MIGRATIONS` in src/db.ts.
const NODE_MIGRATIONS = [
  "CREATE TABLE feed_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), event_id INTEGER NOT NULL)",
  "CREATE TABLE sessions (cli TEXT NOT NULL, id TEXT NOT NULL, address TEXT, repo TEXT, mode TEXT, pid INTEGER, proc_start TEXT, registered_at INTEGER NOT NULL, dead_at INTEGER, PRIMARY KEY (cli, id)); CREATE TABLE inbox (seq INTEGER PRIMARY KEY, cli TEXT NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL); CREATE INDEX inbox_session ON inbox (cli, session, seq)",
  "ALTER TABLE sessions ADD COLUMN busy INTEGER NOT NULL DEFAULT 0; ALTER TABLE sessions ADD COLUMN task TEXT; CREATE TABLE held (seq INTEGER PRIMARY KEY, cli TEXT NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL)",
  "CREATE TABLE attempts (repo TEXT NOT NULL, ticket TEXT NOT NULL, task TEXT NOT NULL, attempt_id INTEGER NOT NULL, fence INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('held', 'ended', 'lost')), PRIMARY KEY (repo, ticket))",
  "ALTER TABLE sessions ADD COLUMN cwd TEXT",
  "CREATE TABLE ticket_inbox (seq INTEGER PRIMARY KEY, repo TEXT NOT NULL, ticket TEXT NOT NULL, text TEXT NOT NULL); CREATE INDEX ticket_inbox_ticket ON ticket_inbox (repo, ticket, seq)",
  "CREATE TABLE claim_keys (repo TEXT NOT NULL, ticket TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo, ticket))",
  "CREATE TABLE feed_replayed (id INTEGER PRIMARY KEY CHECK (id = 1), event_id INTEGER NOT NULL)",
  "ALTER TABLE sessions ADD COLUMN attempt_id INTEGER; ALTER TABLE sessions ADD COLUMN fence INTEGER; ALTER TABLE sessions ADD COLUMN ticket TEXT; ALTER TABLE sessions ADD COLUMN branch TEXT; ALTER TABLE sessions ADD COLUMN share TEXT; ALTER TABLE sessions ADD COLUMN link TEXT",
  "ALTER TABLE sessions ADD COLUMN head TEXT",
  "ALTER TABLE ticket_inbox ADD COLUMN attempt_id INTEGER",
];
export const DEAD_MS = (FEED_WAIT + 10) * 1000;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

// The hub's wait, not the recorder's: hooks, the node and workers share it, and its claims must not be dropped.
export const openNodeDb = (file: string) => openDb(file, HUB_BUSY_MS, NODE_MIGRATIONS);

/** The last event this node delivered, or undefined before its first page. */
export const cursor = (db: Database) => db.query<{ event_id: number }, []>("SELECT event_id FROM feed_cursor").get()?.event_id;
const save = (db: Database, eventId: number) => db.run("INSERT INTO feed_cursor VALUES (1, ?) ON CONFLICT DO UPDATE SET event_id = excluded.event_id", [eventId]);

const sleep: Sleep = (ms, signal) =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
  });

/** A refusal that retrying will not fix: a 4xx other than 408/429 (bad token, revoked, unknown cursor). */
export const fatal = (e: unknown) => {
  const status = (e as { status?: number }).status;
  return status !== undefined && status < 500 && status !== 408 && status !== 429;
};

/** Hands each feed event to `deliver` in order, from the cursor in `db`, until `stop` aborts; the cursor is saved and acked only after delivery, and a refused, silent or failed step is retried with backoff, and a cursor the hub no longer knows is dropped for the hub's read position. */
export async function follow(io: Pick<Io, "fetch" | "log">, node: Node, db: Database, deliver: (e: FeedEvent) => unknown, stop = new AbortController().signal, wait: Sleep = sleep) {
  const bearer = token(node);
  const request = async (method: "GET" | "POST", path: string, body?: object) => {
    const ctrl = new AbortController();
    const relay = () => ctrl.abort(stop.reason);
    stop.addEventListener("abort", relay, { once: true });
    void wait(DEAD_MS, ctrl.signal).then(() => ctrl.abort(new Error(`no answer from the hub in ${DEAD_MS / 1000}s`)));
    try {
      return await call(io, node, method, path, body, bearer, ctrl.signal);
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
export function forward(io: Pick<Io, "fetch">, node: Node, file: string, log: (m: string) => void) {
  let db: Database | undefined;
  const send = async (kind: EventKind, repo: string, ticket: string, data?: object, once?: string) => {
    db ??= openNodeDb(file);
    const a = db.query<{ task: string; attempt_id: number; fence: number }, [string, string]>("SELECT task, attempt_id, fence FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket);
    // The attempt binds a feedback round, the one event intake reads from a node.
    const hold = a && kind === "feedback-round" ? { attempt_id: a.attempt_id, fence: a.fence } : {};
    await call(io, node, "POST", "/v1/events", { kind, repo, ticket, data, once, task: a?.task, ...hold }, undefined, AbortSignal.timeout(DEAD_MS));
  };
  return (kind: EventKind, repo: string, ticket: string, data?: object, once?: string) => send(kind, repo, ticket, data, once).catch((e) => log(`event ${kind} ${repo}/${ticket} not sent: ${(e as Error).message}`));
}
