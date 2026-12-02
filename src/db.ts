import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { prKey } from "./github";
import type { Config, EventKind, Io } from "./types";

export const DB_FILE = "tender.db";

// Append only: version N is MIGRATIONS[N - 1]. Never edit one that has shipped.
export const MIGRATIONS = [
  "CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, host TEXT NOT NULL, repo TEXT NOT NULL, ticket TEXT NOT NULL, kind TEXT NOT NULL, data TEXT, once TEXT); CREATE UNIQUE INDEX events_once ON events (kind, repo, ticket, once) WHERE once IS NOT NULL",
  "CREATE TABLE intake_seen (rule TEXT NOT NULL, key TEXT NOT NULL, ticket_url TEXT, filed_at TEXT, last_seen_at TEXT, state TEXT, PRIMARY KEY (rule, key))",
  "ALTER TABLE intake_seen ADD COLUMN facts TEXT; ALTER TABLE intake_seen ADD COLUMN commented_at TEXT; ALTER TABLE intake_seen ADD COLUMN done_at TEXT; CREATE TABLE intake_runs (rule TEXT PRIMARY KEY, ran_at TEXT NOT NULL)",
  "ALTER TABLE intake_runs ADD COLUMN error TEXT",
  "ALTER TABLE events ADD COLUMN actor_id INTEGER; ALTER TABLE events ADD COLUMN subject_type TEXT; ALTER TABLE events ADD COLUMN subject_id INTEGER",
  "CREATE TABLE identities (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('human', 'agent', 'node', 'adapter')), name TEXT NOT NULL, owner_id INTEGER, created_at INTEGER NOT NULL, disabled_at INTEGER, CHECK (kind <> 'agent' OR owner_id IS NOT NULL)); CREATE UNIQUE INDEX identities_name ON identities (kind, ifnull(owner_id, 0), name); CREATE TABLE tokens (id INTEGER PRIMARY KEY, identity_id INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, session_key TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, idle_expires_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER); CREATE INDEX tokens_identity ON tokens (identity_id); CREATE TABLE join_codes (code_hash TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, created_by INTEGER NOT NULL, force INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, used_at INTEGER); CREATE TABLE external_identities (identity_id INTEGER NOT NULL, tracker TEXT NOT NULL, external_user_id TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('owner', 'allowlisted', 'other')), PRIMARY KEY (tracker, external_user_id))",
  "CREATE TABLE repos (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, default_branch TEXT, tracker_id TEXT, config_ref TEXT); CREATE TABLE tasks (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'claimed', 'working', 'in_review', 'verifying', 'done', 'blocked', 'failed', 'canceled', 'orphaned')), parent_id INTEGER, dedupe_key TEXT, reserved_for INTEGER, claimed_by INTEGER, attempt_id INTEGER, fence INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, requeue_ok INTEGER NOT NULL DEFAULT 0, handoff_state TEXT, created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (repo_id, dedupe_key)); CREATE INDEX tasks_state ON tasks (state, lease_expires_at); CREATE TABLE task_needs (task_id INTEGER NOT NULL, needs_task_id INTEGER NOT NULL, PRIMARY KEY (task_id, needs_task_id)); CREATE TABLE external_refs (task_id INTEGER NOT NULL, system TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('ticket', 'error', 'pr', 'other')), external_id TEXT NOT NULL, url TEXT, role TEXT NOT NULL CHECK (role IN ('origin', 'mirror', 'link')), linked_at INTEGER NOT NULL, UNIQUE (system, external_id)); CREATE INDEX external_refs_task ON external_refs (task_id); CREATE TABLE attempts (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, fence INTEGER NOT NULL, node_id INTEGER, agent_id INTEGER NOT NULL, cli TEXT, model TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT CHECK (end_reason IN ('completed', 'failed', 'timed_out', 'stalled', 'canceled', 'lease_lost', 'orphaned', 'released')), tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL); CREATE INDEX attempts_task ON attempts (task_id); ALTER TABLE identities ADD COLUMN last_seen_at INTEGER",
  "CREATE TABLE read_positions (identity_id INTEGER NOT NULL, scope TEXT NOT NULL, event_id INTEGER NOT NULL, PRIMARY KEY (identity_id, scope)); CREATE TABLE idempotency (identity_id INTEGER NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (identity_id, key)); CREATE INDEX idempotency_created ON idempotency (created_at)",
  "CREATE TABLE tracker_cursors (adapter_id TEXT PRIMARY KEY, cursor TEXT NOT NULL, updated_at INTEGER NOT NULL); CREATE TABLE outbox (id INTEGER PRIMARY KEY, adapter_id TEXT NOT NULL, task_id INTEGER NOT NULL, op TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, requested_by INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER, error TEXT); CREATE INDEX outbox_due ON outbox (next_try_at) WHERE done_at IS NULL",
  "ALTER TABLE join_codes ADD COLUMN scopes TEXT",
  "CREATE TABLE areas (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, holder_type TEXT NOT NULL CHECK (holder_type IN ('attempt', 'session')), holder_id INTEGER NOT NULL, task_id INTEGER, paths TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('exclusive', 'shared')), source TEXT NOT NULL CHECK (source IN ('declared', 'observed')), fence INTEGER, expires_at INTEGER, released_at INTEGER); CREATE INDEX areas_active ON areas (repo_id) WHERE released_at IS NULL; CREATE INDEX areas_task ON areas (task_id)",
  "ALTER TABLE tasks ADD COLUMN paths TEXT",
  "CREATE TABLE messages (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, reply_to INTEGER, author_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('question', 'finding', 'handoff', 'status', 'system', 'tracker')), body TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('owner', 'allowlisted-human', 'local-agent', 'cloud-agent', 'external')), payload_hash TEXT NOT NULL, hops INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE (task_id, payload_hash)); CREATE INDEX messages_author ON messages (task_id, author_id, created_at); CREATE TABLE mentions (message_id INTEGER NOT NULL, identity_id INTEGER NOT NULL, PRIMARY KEY (message_id, identity_id)); CREATE TABLE artifacts (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('plan', 'finding', 'contract', 'result', 'verdict')), body TEXT NOT NULL, author_id INTEGER NOT NULL, attempt_id INTEGER, fence INTEGER, created_at INTEGER NOT NULL); CREATE INDEX artifacts_task ON artifacts (task_id)",
  "CREATE TABLE presence (identity_id INTEGER NOT NULL, session_ref TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('working', 'idle')), last_seen_at INTEGER NOT NULL, PRIMARY KEY (identity_id, session_ref))",
  "CREATE TABLE asks (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('question', 'hold')), from_id INTEGER NOT NULL, to_owner_id INTEGER NOT NULL, attempt_id INTEGER, session TEXT, question TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'dismissed')), from_state TEXT, answer TEXT, answered_by INTEGER, answered_at INTEGER, created_at INTEGER NOT NULL); CREATE INDEX asks_task ON asks (task_id, state); CREATE INDEX asks_owner ON asks (to_owner_id, state)",
  "ALTER TABLE outbox ADD COLUMN attempt_id INTEGER; ALTER TABLE outbox ADD COLUMN fence INTEGER; ALTER TABLE outbox ADD COLUMN outcome TEXT; UPDATE outbox SET done_at = created_at, outcome = 'superseded' WHERE done_at IS NULL AND requested_by IS NOT NULL AND op IN ('park', 'to_review')",
  "CREATE INDEX events_subject ON events (subject_id, subject_type, kind) WHERE subject_id IS NOT NULL",
  "CREATE INDEX events_kind ON events (kind, repo, ticket)",
  "CREATE INDEX tasks_parent ON tasks (parent_id) WHERE parent_id IS NOT NULL; CREATE INDEX task_needs_needed ON task_needs (needs_task_id, task_id)",
  "ALTER TABLE presence ADD COLUMN task_id INTEGER; ALTER TABLE attempts ADD COLUMN session INTEGER",
  "ALTER TABLE presence ADD COLUMN branch TEXT; ALTER TABLE presence ADD COLUMN repo TEXT; ALTER TABLE presence ADD COLUMN attempt_id INTEGER; CREATE TABLE prs (url TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT, state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')), draft INTEGER NOT NULL DEFAULT 0, on_base INTEGER NOT NULL DEFAULT 0, seen_at INTEGER NOT NULL); CREATE INDEX prs_branch ON prs (branch)",
  "ALTER TABLE areas ADD COLUMN session_ref TEXT; ALTER TABLE areas ADD COLUMN observed_task INTEGER; ALTER TABLE areas ADD COLUMN truncated INTEGER",
  "ALTER TABLE areas ADD COLUMN observed_attempt INTEGER",
];

// Short: under contention an event is dropped and logged rather than holding up ticket handling.
const BUSY_MS = 250;
// The hub must not drop a write: three times the longest lock wait measured with 50 writer processes on one file.
export const HUB_BUSY_MS = 5000;

export const schemaVersion = (db: Database) => db.query<{ v: number | null }, []>("SELECT max(version) AS v FROM schema_version").get()?.v ?? 0;

// Switching to WAL fails at once, without the busy timeout, while another process opens the same new file.
function walMode(db: Database) {
  for (let tries = 1; ; tries++) {
    try {
      const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (mode === "wal") return;
      throw new Error(`journal_mode is ${mode}, not wal`);
    } catch (e) {
      if (tries * 20 >= BUSY_MS || !/locked|busy/i.test((e as Error).message)) throw e;
    }
    Bun.sleepSync(20);
  }
}

/** Opens `file` in WAL mode and migrates it to the current schema of `migrations`. */
export function openDb(file: string, busyMs = BUSY_MS, migrations = MIGRATIONS) {
  // Private to its owner: SQLite gives -wal and -shm the main file's mode.
  if (file !== ":memory:" && !existsSync(file)) closeSync(openSync(file, "a", 0o600));
  const db = new Database(file, { create: true });
  try {
    db.run(`PRAGMA busy_timeout = ${busyMs}`);
    walMode(db);
    let current = false;
    try {
      current = schemaVersion(db) >= migrations.length;
    } catch {}
    if (current) return db;
    // IMMEDIATE: a second process migrating at the same time waits (long, once per upgrade), then finds nothing left to run.
    db.run(`PRAGMA busy_timeout = ${Math.max(busyMs, HUB_BUSY_MS)}`);
    db.transaction(() => migrate(db, migrations)).immediate();
    db.run(`PRAGMA busy_timeout = ${busyMs}`);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

// The version from which `pr` refs are stored as `prKey`s.
const PR_KEYS = 21;

// Refs that share a `prKey` are kept as written and logged, so each alias still resolves to its task.
function prKeys(db: Database) {
  const refs = db.query<{ id: number; task_id: number; external_id: string }, []>("SELECT rowid AS id, task_id, external_id FROM external_refs WHERE system = 'pr' ORDER BY rowid").all();
  const byKey = Map.groupBy(refs, (r) => prKey(r.external_id));
  for (const [key, group] of byKey) {
    if (group.length > 1) console.error(`migration: ${key} is a pr ref of ${group.map((r) => `T-${r.task_id} as ${r.external_id}`).join(", ")}; kept as written`);
    else if (group[0]!.external_id !== key) db.run("UPDATE external_refs SET external_id = ? WHERE rowid = ?", [key, group[0]!.id]);
  }
}

/** Runs the migrations `db` lacks, inside the caller's transaction. */
export function migrate(db: Database, migrations = MIGRATIONS) {
  db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const v = schemaVersion(db);
  for (const sql of migrations.slice(v)) db.run(sql);
  if (migrations === MIGRATIONS && v < PR_KEYS && v > 0) prKeys(db);
  if (v < migrations.length) db.run("INSERT INTO schema_version VALUES (?)", [migrations.length]);
}

/** `openDb` for the hub: a write waits for another process's lock instead of failing after `BUSY_MS`. */
export const openHubDb = (file: string) => openDb(file, HUB_BUSY_MS);

/** Runs the synchronous `fn` in one `BEGIN IMMEDIATE` transaction: its writes all commit, or none do when it throws. */
export const tx = <T>(db: Database, fn: () => T): T => db.transaction(fn).immediate();

export type HubEvent = { at: number; actorId: number | null; kind: string; subjectType: string; subjectId: number; payload?: object; once?: string; repo?: string };

/** Appends a hub event inside a `tx` and returns its id, the feed cursor; unlike `recorder` it throws on any failure, including a second event with the same `kind` and `once`. */
export function append(db: Database, e: HubEvent) {
  if (!db.inTransaction) throw new Error(`event ${e.kind} appended outside a transaction`);
  const row = db.run("INSERT INTO events (at, host, repo, ticket, kind, data, actor_id, subject_type, subject_id, once) VALUES (?, '', ?, '', ?, ?, ?, ?, ?, ?)", [new Date(e.at).toISOString(), e.repo ?? '', e.kind, e.payload ? JSON.stringify(e.payload) : null, e.actorId, e.subjectType, e.subjectId, e.once ?? null]);
  return Number(row.lastInsertRowid);
}

/** An empty in-memory db at the current schema, for a dry run that must not touch `tender.db` or its sidecars. */
export function memoryDb() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.run(sql);
  return db;
}

/** Frees a `once` key a hub token's event holds, so the local writer about to use it records its own, authoritative, event; for a writer the hub bound to an attempt (`bound`), only an unbound event's key. */
export const releaseOnce = (db: Database, kind: string, repo: string, ticket: string, once: string, bound = false) =>
  void db.run(`UPDATE events SET once = NULL WHERE kind = ? AND repo = ? AND ticket = ? AND once = ? AND actor_id IS NOT NULL${bound ? " AND subject_type IS NOT 'attempt'" : ""}`, [kind, repo, ticket, once]);

/** An `Io.event` that appends to `file`, opened on first use; a failed write is logged, never thrown. An event with `once` is kept only the first time. */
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

/** Where the hub keeps its store, and with it the event log and intake's state: `hub.db`, else `tender.db` in the workspace (single-host mode). */
export const hubFile = (cfg: Config) => cfg.hub?.db ?? join(cfg.workspaceRoot, DB_FILE);

/** The CLI's `Io.event`: none in a dry run, which writes nothing. */
export const events = (cfg: Config, dry: boolean, log: (m: string) => void) => (dry ? undefined : recorder(hubFile(cfg), cfg.host, log));
