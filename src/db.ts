import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config, EventKind, Io } from "./types";
import { real } from "./util";

export const DB_FILE = "tender.db";

// A task with a ticket that comes back to claimable, whichever path moved it, waits for a new blocker read.
const UNREAD_TRIGGER = "CREATE TRIGGER tasks_unread AFTER UPDATE OF state ON tasks WHEN NEW.state IN ('open', 'requeued') AND OLD.state NOT IN ('open', 'requeued') AND NEW.feedback IS NULL AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = NEW.id AND kind = 'ticket') BEGIN UPDATE tasks SET blocked = 'blockers not read yet', blocked_at = NULL WHERE id = NEW.id; END";
// A failed or canceled task's round is over, so it no longer holds a review slot or reopens as a round; only a review, never a round, goes done.
const ROUND_TRIGGER = "CREATE TRIGGER tasks_round_closed AFTER UPDATE OF state ON tasks WHEN NEW.state IN ('failed', 'canceled') AND NEW.feedback IS NOT NULL BEGIN UPDATE tasks SET feedback = NULL WHERE id = NEW.id; END";

// Agents outside pools and live pools share one namespace, `RUNNER_NAMED` in src/hub/auth.ts; no index spans both tables.
// A person renames them, not a migration: which one keeps the name decides where `runner:<name>` tickets go.
function refuseNameClashes(db: Database) {
  const clashes = db
    .query<{ who: string }, []>("SELECT group_concat(who, ' and ') AS who FROM (SELECT name, 'agent ' || name || ' (id ' || id || ')' AS who FROM identities WHERE kind = 'agent' AND pool_id IS NULL UNION ALL SELECT name, 'pool ' || name || ' (id ' || id || ')' FROM pools WHERE revoked_at IS NULL) GROUP BY lower(name) HAVING count(*) > 1 ORDER BY lower(name)")
    .all();
  if (clashes.length) throw new Error(`runner names must be unique in any case, but these clash: ${clashes.map((c) => c.who).join("; ")}; rename all but one of each in the store with sqlite3 and start again`);
}

export const SCHEMA: Schema = {
  name: "tender store",
  id: 0x74656e64,
  version: 28,
  floor: 20,
  // A released step never changes, even when `sql` does: existing stores have already run it.
  migrations: [
    (db) => {
      refuseNameClashes(db);
      db.run("CREATE UNIQUE INDEX identities_runner ON identities (lower(name)) WHERE kind = 'agent' AND pool_id IS NULL");
      db.run("DROP INDEX pools_name");
      db.run("CREATE UNIQUE INDEX pools_name ON pools (lower(name)) WHERE revoked_at IS NULL");
    },
    (db) => void db.run("ALTER TABLE identities ADD COLUMN accept TEXT"),
    (db) => {
      db.run("ALTER TABLE tasks ADD COLUMN author_tracker TEXT");
      db.run("ALTER TABLE tasks ADD COLUMN author_id TEXT");
    },
    (db) => void db.run("ALTER TABLE external_refs ADD COLUMN completed INTEGER"),
    (db) => void db.run("ALTER TABLE intake_seen ADD COLUMN seq INTEGER NOT NULL DEFAULT 1"),
    (db) => {
      db.run("ALTER TABLE intake_runs RENAME COLUMN pending_state TO next_state");
      db.run("ALTER TABLE intake_runs ADD COLUMN unfiled TEXT");
      db.run("UPDATE intake_runs SET unfiled = next_state, next_state = NULL WHERE task_id IS NULL");
      // It also meant a return's reopen, which the store cannot tell apart; the sweep finishes either the way the rule reopens now.
      db.run("UPDATE intake_seen SET state = 'rechecking' WHERE state = 'reopening'");
    },
    (db) => {
      const kept = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE tbl_name = 'tasks' AND type IN ('index', 'trigger') AND name <> 'tasks_unread' AND sql IS NOT NULL ORDER BY rowid").all();
      // The old table is renamed, not the new one, whose stored SQL then reads as a new store's; a trigger would follow the rename.
      db.run("DROP TRIGGER tasks_unread; DROP TRIGGER tasks_round_closed; ALTER TABLE tasks RENAME TO tasks_26");
      db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'claimed', 'working', 'in_review', 'verifying', 'done', 'blocked', 'failed', 'canceled', 'orphaned', 'requeued')), block_cause TEXT CHECK (block_cause IN ('awaiting_human', 'scope', 'retries_exhausted', 'agent_model', 'possible_duplicate', 'pr_unmergeable', 'tracker')), parent_id INTEGER, dedupe_key TEXT, reserved_for INTEGER, claimed_by INTEGER, attempt_id INTEGER, fence INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, handoff_state TEXT, created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paths TEXT, paused INTEGER NOT NULL DEFAULT 0, merging TEXT, labels TEXT, priority INTEGER, blocked TEXT, blocked_at INTEGER, feedback TEXT, feedback_cursor TEXT, author_tracker TEXT, author_id TEXT, UNIQUE (repo_id, dedupe_key), CHECK ((state = 'blocked') = (block_cause IS NOT NULL)))");
      // A block without a cause was the tracker's.
      db.run(`INSERT INTO tasks (state, block_cause, id, repo_id, title, body, kind, parent_id, dedupe_key, reserved_for, claimed_by, attempt_id, fence, lease_expires_at, handoff_state, created_by, created_at, updated_at, paths, paused, merging, labels, priority, blocked, blocked_at, feedback, feedback_cursor, author_tracker, author_id)
        SELECT iif(state = 'orphaned' AND requeue_ok, 'requeued', state),
        iif(state = 'blocked', ifnull((SELECT json_extract(e.data, '$.cause') FROM events e WHERE e.subject_type = 'task' AND e.subject_id = tasks_26.id AND e.kind = 'task.blocked' ORDER BY e.id DESC LIMIT 1), 'tracker'), NULL),
        id, repo_id, title, body, kind, parent_id, dedupe_key, reserved_for, claimed_by, attempt_id, fence, lease_expires_at, handoff_state, created_by, created_at, updated_at, paths, paused, merging, labels, priority, blocked, blocked_at, feedback, feedback_cursor, author_tracker, author_id FROM tasks_26`);
      db.run("DROP TABLE tasks_26");
      for (const { sql } of kept) db.run(sql);
      db.run("CREATE TRIGGER tasks_unread AFTER UPDATE OF state ON tasks WHEN NEW.state IN ('open', 'requeued') AND OLD.state NOT IN ('open', 'requeued') AND NEW.feedback IS NULL AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = NEW.id AND kind = 'ticket') BEGIN UPDATE tasks SET blocked = 'blockers not read yet', blocked_at = NULL WHERE id = NEW.id; END");
    },
    (db) => {
      db.run("UPDATE outbox SET outcome = 'sent' WHERE done_at IS NOT NULL AND outcome IS NULL");
      // Only '' meant a create that may have landed: a `maybe_try` alone did not, so it goes.
      db.run("UPDATE outbox SET maybe_try = iif(result = '', ifnull(maybe_try, attempts), NULL), result = NULL WHERE result = '' OR (result IS NULL AND maybe_try IS NOT NULL)");
    },
  ],
  sql: [
    "CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, host TEXT NOT NULL, repo TEXT NOT NULL, ticket TEXT NOT NULL, kind TEXT NOT NULL, data TEXT, once TEXT, actor_id INTEGER, subject_type TEXT, subject_id INTEGER); CREATE UNIQUE INDEX events_once ON events (kind, repo, ticket, once) WHERE once IS NOT NULL; CREATE INDEX events_subject ON events (subject_id, subject_type, kind) WHERE subject_id IS NOT NULL; CREATE INDEX events_kind ON events (kind, repo, ticket)",
    "CREATE TABLE intake_seen (rule TEXT NOT NULL, key TEXT NOT NULL, ticket_url TEXT, filed_at TEXT, last_seen_at TEXT, state TEXT, facts TEXT, commented_at TEXT, done_at TEXT, seq INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (rule, key)); CREATE TABLE intake_runs (rule TEXT PRIMARY KEY, ran_at TEXT NOT NULL, error TEXT, task_id INTEGER, state TEXT, next_state TEXT, filed INTEGER NOT NULL DEFAULT 0, unfiled TEXT)",
    "CREATE TABLE identities (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('human', 'agent', 'node', 'adapter')), name TEXT NOT NULL, owner_id INTEGER, created_at INTEGER NOT NULL, disabled_at INTEGER, last_seen_at INTEGER, pool_id INTEGER, auth TEXT, accept TEXT, CHECK (kind <> 'agent' OR owner_id IS NOT NULL)); CREATE UNIQUE INDEX identities_name ON identities (kind, ifnull(owner_id, 0), ifnull(pool_id, 0), name); CREATE INDEX identities_pool ON identities (pool_id) WHERE pool_id IS NOT NULL; CREATE UNIQUE INDEX identities_runner ON identities (lower(name)) WHERE kind = 'agent' AND pool_id IS NULL",
    "CREATE TABLE pools (id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, secret_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, max_instances INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER); CREATE UNIQUE INDEX pools_name ON pools (lower(name)) WHERE revoked_at IS NULL",
    "CREATE TABLE tokens (id INTEGER PRIMARY KEY, identity_id INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, session_key TEXT, attempt_id INTEGER, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, idle_expires_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER); CREATE INDEX tokens_identity ON tokens (identity_id); CREATE INDEX tokens_attempt ON tokens (attempt_id) WHERE attempt_id IS NOT NULL",
    "CREATE TABLE join_codes (code_hash TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, created_by INTEGER NOT NULL, force INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, used_at INTEGER, scopes TEXT)",
    "CREATE TABLE external_identities (identity_id INTEGER NOT NULL, tracker TEXT NOT NULL, external_user_id TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('owner', 'allowlisted', 'other')), PRIMARY KEY (tracker, external_user_id))",
    "CREATE TABLE repos (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, default_branch TEXT, tracker_id TEXT, config_ref TEXT)",
    "CREATE TABLE tasks (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'claimed', 'working', 'in_review', 'verifying', 'done', 'blocked', 'failed', 'canceled', 'orphaned', 'requeued')), block_cause TEXT CHECK (block_cause IN ('awaiting_human', 'scope', 'retries_exhausted', 'agent_model', 'possible_duplicate', 'pr_unmergeable', 'tracker')), parent_id INTEGER, dedupe_key TEXT, reserved_for INTEGER, claimed_by INTEGER, attempt_id INTEGER, fence INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, handoff_state TEXT, created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paths TEXT, paused INTEGER NOT NULL DEFAULT 0, merging TEXT, labels TEXT, priority INTEGER, blocked TEXT, blocked_at INTEGER, feedback TEXT, feedback_cursor TEXT, author_tracker TEXT, author_id TEXT, UNIQUE (repo_id, dedupe_key), CHECK ((state = 'blocked') = (block_cause IS NOT NULL))); CREATE INDEX tasks_state ON tasks (state, lease_expires_at); CREATE INDEX tasks_parent ON tasks (parent_id) WHERE parent_id IS NOT NULL",
    "CREATE TABLE task_needs (task_id INTEGER NOT NULL, needs_task_id INTEGER NOT NULL, PRIMARY KEY (task_id, needs_task_id)); CREATE INDEX task_needs_needed ON task_needs (needs_task_id, task_id)",
    "CREATE TABLE external_refs (task_id INTEGER NOT NULL, system TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('ticket', 'error', 'pr', 'other')), external_id TEXT NOT NULL, url TEXT, role TEXT NOT NULL CHECK (role IN ('origin', 'mirror', 'link')), linked_at INTEGER NOT NULL, completed INTEGER, UNIQUE (system, external_id)); CREATE INDEX external_refs_task ON external_refs (task_id)",
    UNREAD_TRIGGER,
    ROUND_TRIGGER,
    "CREATE TABLE attempts (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, fence INTEGER NOT NULL, node_id INTEGER, agent_id INTEGER NOT NULL, token_id INTEGER, cli TEXT, model TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT CHECK (end_reason IN ('completed', 'failed', 'timed_out', 'stalled', 'canceled', 'never_started', 'session_dead', 'lease_lost', 'released', 'given_back', 'agent_auth', 'agent_quota', 'agent_rate_limit', 'agent_context', 'agent_model', 'agent_network', 'agent_refused')), tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL, session INTEGER); CREATE INDEX attempts_task ON attempts (task_id)",
    "CREATE TABLE read_positions (identity_id INTEGER NOT NULL, scope TEXT NOT NULL, event_id INTEGER NOT NULL, PRIMARY KEY (identity_id, scope))",
    "CREATE TABLE idempotency (identity_id INTEGER NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (identity_id, key)); CREATE INDEX idempotency_created ON idempotency (created_at)",
    "CREATE TABLE tracker_cursors (adapter_id TEXT PRIMARY KEY, cursor TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE outbox (id INTEGER PRIMARY KEY, adapter_id TEXT NOT NULL, task_id INTEGER NOT NULL, op TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, requested_by INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER, error TEXT, attempt_id INTEGER, fence INTEGER, outcome TEXT, result TEXT, maybe_try INTEGER); CREATE INDEX outbox_due ON outbox (next_try_at) WHERE done_at IS NULL; CREATE INDEX outbox_task ON outbox (task_id)",
    "CREATE TABLE areas (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, holder_type TEXT NOT NULL CHECK (holder_type IN ('attempt', 'session')), holder_id INTEGER NOT NULL, task_id INTEGER, paths TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('exclusive', 'shared')), source TEXT NOT NULL CHECK (source IN ('declared', 'observed')), fence INTEGER, expires_at INTEGER, released_at INTEGER, session_ref TEXT, observed_task INTEGER, truncated INTEGER, observed_attempt INTEGER); CREATE INDEX areas_active ON areas (repo_id) WHERE released_at IS NULL; CREATE INDEX areas_task ON areas (task_id)",
    "CREATE TABLE messages (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, reply_to INTEGER, author_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('question', 'finding', 'handoff', 'status', 'system', 'tracker')), body TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('owner', 'allowlisted-human', 'local-agent', 'cloud-agent', 'external')), payload_hash TEXT NOT NULL, hops INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE (task_id, payload_hash)); CREATE INDEX messages_author ON messages (task_id, author_id, created_at); CREATE TABLE mentions (message_id INTEGER NOT NULL, identity_id INTEGER NOT NULL, PRIMARY KEY (message_id, identity_id))",
    "CREATE TABLE artifacts (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('plan', 'finding', 'contract', 'phases', 'result', 'verdict', 'notes')), body TEXT NOT NULL, author_id INTEGER NOT NULL, attempt_id INTEGER, fence INTEGER, created_at INTEGER NOT NULL); CREATE INDEX artifacts_task ON artifacts (task_id)",
    "CREATE TABLE presence (identity_id INTEGER NOT NULL, session_ref TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('working', 'idle')), last_seen_at INTEGER NOT NULL, task_id INTEGER, branch TEXT, repo TEXT, attempt_id INTEGER, verified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (identity_id, session_ref))",
    "CREATE TABLE asks (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('question', 'hold')), from_id INTEGER NOT NULL, to_owner_id INTEGER NOT NULL, attempt_id INTEGER, session TEXT, question TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'dismissed')), from_state TEXT, answer TEXT, answered_by INTEGER, answered_at INTEGER, answer_ref TEXT, created_at INTEGER NOT NULL); CREATE INDEX asks_task ON asks (task_id, state); CREATE INDEX asks_owner ON asks (to_owner_id, state)",
    "CREATE TABLE prs (url TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT, state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')), draft INTEGER NOT NULL DEFAULT 0, on_base INTEGER NOT NULL DEFAULT 0, seen_at INTEGER NOT NULL); CREATE INDEX prs_branch ON prs (branch)",
  ],
};
/** `migrations[i]` takes a store from version `floor + i` to the next. */
export type Schema = { name: string; id: number; version: number; sql: string[]; floor?: number; migrations?: ((db: Database) => void)[] };

// Short: under contention an event is dropped and logged rather than holding up ticket handling.
const BUSY_MS = 250;
// The hub must not drop a write: three times the longest lock wait measured with 50 writer processes on one file.
export const HUB_BUSY_MS = 5000;

const DELETE_HINT = "; delete it and its -wal and -shm to start fresh";
export const RESTORE_HINT = "; put a backup back with tender hub restore <file>";
const MIGRATE_HINT = "; start tender hub serve or tender runner run of this version: it backs the store up and migrates it";

// One statement, so one snapshot: a store another process creates meanwhile is seen empty or whole. `temp.` keeps a same-named table from answering.
const header = (db: Database) =>
  db.query<{ id: number; version: number; tables: number }, []>("SELECT (SELECT application_id FROM temp.pragma_application_id()) AS id, (SELECT user_version FROM temp.pragma_user_version()) AS version, EXISTS (SELECT 1 FROM sqlite_master) AS tables").get()!;

export class StoreRefused extends Error {}
const notOurs = (file: string, schema: Schema, id: number, version: number, hint: string) => new StoreRefused(`${file} is not a ${schema.name} of this tender version (application_id ${id}, schema ${version})${hint}`);
const newerThan = (schema: Schema, version: number) => `newer than this tender's schema ${schema.version}; use a tender version that reads schema ${version}`;

const behind = (schema: Schema, id: number, version: number) => id === schema.id && version >= (schema.floor ?? schema.version) && version < schema.version;

export function upgradesFrom(db: Database) {
  const { id, version } = header(db);
  return behind(SCHEMA, id, version) ? version : undefined;
}

/** False for a still-empty file; throws for any other that is not a `schema` store at its version. */
export function isStore(db: Database, schema: Schema = SCHEMA, file = "the file", hint = "") {
  const { id, version, tables } = header(db);
  if (id === schema.id && version === schema.version) return true;
  if (id === 0 && version === 0 && !tables) return false;
  if (behind(schema, id, version)) throw notOurs(file, schema, id, version, MIGRATE_HINT);
  if (schema.floor !== undefined && id === schema.id && version > schema.version) throw notOurs(file, schema, id, version, `, ${newerThan(schema, version)}, or put back its backup from before the upgrade, if there is one: tender hub restore ${file}.v${schema.version}.bak (it needs a "hub" section: add "hub": {} to a config without one)`);
  throw notOurs(file, schema, id, version, hint);
}

/** Runs inside the caller's transaction. */
export function upgrade(db: Database, schema: Schema = SCHEMA, file = "the file", hint = DELETE_HINT) {
  if (!db.inTransaction) throw new Error(`${file} upgraded outside a transaction`);
  const { id, version } = header(db);
  const { floor = schema.version, migrations = [] } = schema;
  if (id !== schema.id || version < floor) throw notOurs(file, schema, id, version, hint);
  if (version > schema.version) throw new Error(`${file} is a ${schema.name} at schema ${version}, ${newerThan(schema, version)}`);
  migrations.slice(version - floor).forEach((migrate, i) => {
    try {
      migrate(db);
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
    db.run(`PRAGMA user_version = ${version + i + 1}`);
  });
  return version;
}

const MIN_SQLITE = "3.51.3";

/** On macOS bun has no other SQLite to use, so there it only warns. */
export function sqliteCheck(version: string, platform: string, warn: (line: string) => void = console.error) {
  const old = Bun.semver.order(version, MIN_SQLITE) < 0;
  const bug = `SQLite ${version} has a bug that can corrupt a store two processes write (https://sqlite.org/wal.html#walresetbug)`;
  let warned = false;
  return (say = warn) => {
    if (!old || warned) return;
    if (platform !== "darwin") throw new Error(`${bug}; tender needs ${MIN_SQLITE} or later: update bun to 1.3.14 or later`);
    warned = true;
    say(`WARN ${bug}; ${MIN_SQLITE} fixes it: bun uses the one macOS ships, so update macOS`);
  };
}

function sqliteVersion() {
  const db = new Database(":memory:");
  try {
    return db.query<{ v: string }, []>("SELECT sqlite_version() AS v").get()!.v;
  } finally {
    db.close();
  }
}

export const checkSqlite = sqliteCheck(sqliteVersion(), process.platform);

// Reading the schema or switching to WAL fails at once, without the busy timeout, while another process opens the same new file.
function retryBusy<T>(f: () => T): T {
  for (let tries = 1; ; tries++) {
    try {
      return f();
    } catch (e) {
      if (tries * 20 >= BUSY_MS || !/locked|busy/i.test((e as Error).message)) throw e;
    }
    Bun.sleepSync(20);
  }
}

function walMode(db: Database) {
  const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()?.journal_mode;
  if (mode !== "wal") throw new Error(`journal_mode is ${mode}, not wal`);
}

/** The file itself is broken, not the disk or a lock. */
export const isDamage = (e: unknown) => e instanceof SQLiteError && /^SQLITE_(NOTADB|CORRUPT)/.test(e.code ?? "");

/** SQLite's errors name no file. */
export function named<T>(file: string, f: () => T, damagedHint = ""): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof SQLiteError && !e.message.includes(file)) e.message = `${file}: ${e.message}${isDamage(e) ? damagedHint : ""}`;
    throw e;
  }
}

export const openDb = (file: string, busyMs = BUSY_MS, schema: Schema = SCHEMA) => named(file, () => open(file, busyMs, schema), schema === SCHEMA ? RESTORE_HINT : DELETE_HINT);

function open(file: string, busyMs: number, schema: Schema) {
  checkSqlite();
  // Private to its owner: SQLite gives -wal and -shm the main file's mode.
  if (file !== ":memory:" && !existsSync(file)) closeSync(openSync(file, "a", 0o600));
  const db = new Database(file, { create: true });
  try {
    db.run(`PRAGMA busy_timeout = ${busyMs}`);
    // A file this tender did not make, or at another version, is refused before WAL mode rewrites its header.
    const ours = retryBusy(() => isStore(db, schema, file, DELETE_HINT));
    // Before WAL mode, which writes the first page: SQLite ignores a change after that.
    if (!ours) retryBusy(() => db.run("PRAGMA auto_vacuum = INCREMENTAL"));
    retryBusy(() => walMode(db));
    // Bun's default, stated so a Bun change cannot lose committed writes at a power cut.
    db.run("PRAGMA synchronous = FULL");
    db.run(`PRAGMA journal_size_limit = ${64 << 20}`);
    if (ours) return db;
    // IMMEDIATE: a second process creating the same new file waits, then finds it made.
    db.run(`PRAGMA busy_timeout = ${Math.max(busyMs, HUB_BUSY_MS)}`);
    db.transaction(() => create(db, schema, file, DELETE_HINT)).immediate();
    db.run(`PRAGMA busy_timeout = ${busyMs}`);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

// Inside the caller's transaction.
function create(db: Database, schema: Schema = SCHEMA, file = ":memory:", hint = "") {
  if (isStore(db, schema, file, hint)) return;
  for (const sql of schema.sql) db.run(sql);
  db.run(`PRAGMA application_id = ${schema.id}`);
  db.run(`PRAGMA user_version = ${schema.version}`);
}

export function openExisting(file: string) {
  checkSqlite();
  const db = new Database(file, { readwrite: true, create: false });
  db.run(`PRAGMA busy_timeout = ${HUB_BUSY_MS}`);
  return db;
}

export const openHubDb = (file: string) => openDb(file, HUB_BUSY_MS);

export const NODE_DB = "node.db";
const NODE_SCHEMA: Schema = {
  name: "node store",
  id: 0x746e6f64,
  version: 6,
  sql: [
    "CREATE TABLE feed_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), event_id INTEGER NOT NULL); CREATE TABLE feed_replayed (id INTEGER PRIMARY KEY CHECK (id = 1), event_id INTEGER NOT NULL)",
    "CREATE TABLE sessions (cli TEXT NOT NULL, id TEXT NOT NULL, address TEXT, repo TEXT, mode TEXT, pid INTEGER, proc_start TEXT, registered_at INTEGER NOT NULL, dead_at INTEGER, busy INTEGER NOT NULL DEFAULT 0, task TEXT, cwd TEXT, attempt_id INTEGER, fence INTEGER, ticket TEXT, branch TEXT, share TEXT, link TEXT, head TEXT, PRIMARY KEY (cli, id))",
    "CREATE TABLE inbox (seq INTEGER PRIMARY KEY, cli TEXT NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL, unvetted TEXT); CREATE INDEX inbox_session ON inbox (cli, session, seq); CREATE TABLE held (seq INTEGER PRIMARY KEY, cli TEXT NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL)",
    "CREATE TABLE attempts (repo TEXT NOT NULL, ticket TEXT NOT NULL, task TEXT NOT NULL, attempt_id INTEGER NOT NULL, fence INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('held', 'ended', 'lost')), lease_until INTEGER, through INTEGER, PRIMARY KEY (repo, ticket))",
    "CREATE TABLE ticket_inbox (seq INTEGER PRIMARY KEY, repo TEXT NOT NULL, ticket TEXT NOT NULL, text TEXT NOT NULL, attempt_id INTEGER, event INTEGER); CREATE INDEX ticket_inbox_ticket ON ticket_inbox (repo, ticket, seq); CREATE UNIQUE INDEX ticket_inbox_event ON ticket_inbox (repo, ticket, event)",
    "CREATE TABLE pauses (home TEXT NOT NULL, agent TEXT NOT NULL, source TEXT NOT NULL, cause TEXT NOT NULL, until INTEGER NOT NULL, since REAL NOT NULL, stamp TEXT, PRIMARY KEY (home, agent, source))",
  ],
};

// The hub's wait, not the recorder's: hooks, the node and workers share it, and its claims must not be dropped.
export const openNodeDb = (file: string) => openDb(file, HUB_BUSY_MS, NODE_SCHEMA);

export const tx = <T>(db: Database, fn: () => T): T => db.transaction(fn).immediate();

/** `tx` whose commit does not wait for the disk, so a power cut may lose it: only for last-use times and acks, which then merely look older, and which the next synced commit (a claim, a renew) makes durable too. */
export function txUnsynced<T>(db: Database, fn: () => T): T {
  // SQLite refuses the switch inside a transaction, whose own commit then decides.
  if (db.inTransaction) return tx(db, fn);
  db.run("PRAGMA synchronous = NORMAL");
  try {
    return tx(db, fn);
  } finally {
    db.run("PRAGMA synchronous = FULL");
  }
}

type HubEvent = { at: number; actorId: number | null; kind: string; subjectType: string; subjectId: number; payload?: object; once?: string; repo?: string };

/** Unlike `recorder`, throws on any failure, a repeated `kind` and `once` included. */
export function append(db: Database, e: HubEvent) {
  if (!db.inTransaction) throw new Error(`event ${e.kind} appended outside a transaction`);
  const row = db.run("INSERT INTO events (at, host, repo, ticket, kind, data, actor_id, subject_type, subject_id, once) VALUES (?, '', ?, '', ?, ?, ?, ?, ?, ?)", [new Date(e.at).toISOString(), e.repo ?? '', e.kind, e.payload ? JSON.stringify(e.payload) : null, e.actorId, e.subjectType, e.subjectId, e.once ?? null]);
  return Number(row.lastInsertRowid);
}

export function memoryDb() {
  const db = new Database(":memory:");
  create(db);
  return db;
}

/** Frees a `once` key a hub token's event holds, so the local writer about to use it records its own, authoritative, event. */
export const releaseOnce = (db: Database, kind: string, repo: string, ticket: string, once: string) =>
  void db.run("UPDATE events SET once = NULL WHERE kind = ? AND repo = ? AND ticket = ? AND once = ? AND actor_id IS NOT NULL", [kind, repo, ticket, once]);

export function recorder(file: string, host: string, log: (m: string) => void): NonNullable<Io["event"]> {
  let db: Database | undefined;
  let ino: number | undefined;
  return (kind: EventKind, repo: string, ticket: string, data?: object, once?: string) => {
    try {
      // A deleted or replaced file is reopened, so later events never land in an unlinked inode.
      if (!db || statSync(file, { throwIfNoEntry: false })?.ino !== ino) {
        db?.close();
        db = undefined;
        db = openDb(file);
        ino = statSync(file).ino;
      }
      const d = db;
      d.transaction(() => {
        if (once !== undefined) releaseOnce(d, kind, repo, ticket, once);
        d.run("INSERT OR IGNORE INTO events (at, host, repo, ticket, kind, data, once) VALUES (?, ?, ?, ?, ?, ?, ?)", [new Date().toISOString(), host, repo, ticket, kind, data ? JSON.stringify(data) : null, once ?? null]);
      })();
    } catch (e) {
      log(`event ${kind} ${repo}/${ticket} not recorded: ${(e as Error).message}`);
    }
  };
}

/** Through symlinks, as SQLite opens it, so every name of a store gives the same lock, sidecars and backups. */
export const hubFile = (cfg: Config) => real(cfg.hub?.db ?? join(cfg.workspaceRoot, DB_FILE));

export const events = (cfg: Config, dry: boolean, log: (m: string) => void) => (dry ? undefined : recorder(hubFile(cfg), cfg.host, log));
