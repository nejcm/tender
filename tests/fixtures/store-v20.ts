import { Database } from "bun:sqlite";

// The schema v0.27.0 released, which real stores hold: never edit it.
const SQL = [
  "CREATE TABLE events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, host TEXT NOT NULL, repo TEXT NOT NULL, ticket TEXT NOT NULL, kind TEXT NOT NULL, data TEXT, once TEXT, actor_id INTEGER, subject_type TEXT, subject_id INTEGER); CREATE UNIQUE INDEX events_once ON events (kind, repo, ticket, once) WHERE once IS NOT NULL; CREATE INDEX events_subject ON events (subject_id, subject_type, kind) WHERE subject_id IS NOT NULL; CREATE INDEX events_kind ON events (kind, repo, ticket)",
  "CREATE TABLE intake_seen (rule TEXT NOT NULL, key TEXT NOT NULL, ticket_url TEXT, filed_at TEXT, last_seen_at TEXT, state TEXT, facts TEXT, commented_at TEXT, done_at TEXT, PRIMARY KEY (rule, key)); CREATE TABLE intake_runs (rule TEXT PRIMARY KEY, ran_at TEXT NOT NULL, error TEXT, task_id INTEGER, state TEXT, pending_state TEXT, filed INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE identities (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('human', 'agent', 'node', 'adapter')), name TEXT NOT NULL, owner_id INTEGER, created_at INTEGER NOT NULL, disabled_at INTEGER, last_seen_at INTEGER, pool_id INTEGER, auth TEXT, CHECK (kind <> 'agent' OR owner_id IS NOT NULL)); CREATE UNIQUE INDEX identities_name ON identities (kind, ifnull(owner_id, 0), ifnull(pool_id, 0), name); CREATE INDEX identities_pool ON identities (pool_id) WHERE pool_id IS NOT NULL",
  "CREATE TABLE pools (id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, secret_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, max_instances INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER); CREATE UNIQUE INDEX pools_name ON pools (name) WHERE revoked_at IS NULL",
  "CREATE TABLE tokens (id INTEGER PRIMARY KEY, identity_id INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, session_key TEXT, attempt_id INTEGER, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, idle_expires_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER); CREATE INDEX tokens_identity ON tokens (identity_id); CREATE INDEX tokens_attempt ON tokens (attempt_id) WHERE attempt_id IS NOT NULL",
  "CREATE TABLE join_codes (code_hash TEXT PRIMARY KEY, agent_id INTEGER NOT NULL, created_by INTEGER NOT NULL, force INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, used_at INTEGER, scopes TEXT)",
  "CREATE TABLE external_identities (identity_id INTEGER NOT NULL, tracker TEXT NOT NULL, external_user_id TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('owner', 'allowlisted', 'other')), PRIMARY KEY (tracker, external_user_id))",
  "CREATE TABLE repos (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, default_branch TEXT, tracker_id TEXT, config_ref TEXT)",
  "CREATE TABLE tasks (id INTEGER PRIMARY KEY, repo_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'claimed', 'working', 'in_review', 'verifying', 'done', 'blocked', 'failed', 'canceled', 'orphaned')), parent_id INTEGER, dedupe_key TEXT, reserved_for INTEGER, claimed_by INTEGER, attempt_id INTEGER, fence INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, requeue_ok INTEGER NOT NULL DEFAULT 0, handoff_state TEXT, created_by INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paths TEXT, paused INTEGER NOT NULL DEFAULT 0, merging TEXT, labels TEXT, priority INTEGER, blocked TEXT, blocked_at INTEGER, feedback TEXT, feedback_cursor TEXT, UNIQUE (repo_id, dedupe_key)); CREATE INDEX tasks_state ON tasks (state, lease_expires_at); CREATE INDEX tasks_parent ON tasks (parent_id) WHERE parent_id IS NOT NULL",
  "CREATE TABLE task_needs (task_id INTEGER NOT NULL, needs_task_id INTEGER NOT NULL, PRIMARY KEY (task_id, needs_task_id)); CREATE INDEX task_needs_needed ON task_needs (needs_task_id, task_id)",
  "CREATE TABLE external_refs (task_id INTEGER NOT NULL, system TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('ticket', 'error', 'pr', 'other')), external_id TEXT NOT NULL, url TEXT, role TEXT NOT NULL CHECK (role IN ('origin', 'mirror', 'link')), linked_at INTEGER NOT NULL, UNIQUE (system, external_id)); CREATE INDEX external_refs_task ON external_refs (task_id)",
  "CREATE TRIGGER tasks_unread AFTER UPDATE OF state, requeue_ok ON tasks WHEN (NEW.state = 'open' OR (NEW.state = 'orphaned' AND NEW.requeue_ok)) AND NOT (OLD.state = 'open' OR (OLD.state = 'orphaned' AND OLD.requeue_ok)) AND NEW.feedback IS NULL AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = NEW.id AND kind = 'ticket') BEGIN UPDATE tasks SET blocked = 'blockers not read yet', blocked_at = NULL WHERE id = NEW.id; END",
  "CREATE TRIGGER tasks_round_closed AFTER UPDATE OF state ON tasks WHEN NEW.state IN ('failed', 'canceled') AND NEW.feedback IS NOT NULL BEGIN UPDATE tasks SET feedback = NULL WHERE id = NEW.id; END",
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
];

export type Row = Record<string, string | number>;

const AT = Date.UTC(2026, 9, 1);
const ISO = new Date(AT).toISOString();
const ROWS: Record<string, Row[]> = {
  events: [
    { id: 1, at: ISO, host: "box", repo: "acme/web", ticket: "gh-1", kind: "start", data: '{"attempt":1}', once: "1" },
    { id: 2, at: ISO, host: "", repo: "acme/web", ticket: "", kind: "task.done", data: '{"attempt_id":1}', actor_id: 3, subject_type: "task", subject_id: 1 },
  ],
  intake_seen: [{ rule: "sentry", key: "WEB-1", ticket_url: "https://github.com/acme/web/issues/1", filed_at: ISO, last_seen_at: ISO, state: "filed", facts: "{}" }],
  intake_runs: [{ rule: "sentry", ran_at: ISO, state: "{}", filed: 1 }],
  identities: [
    { id: 1, kind: "human", name: "nejc", created_at: AT },
    { id: 2, kind: "human", name: "ana", created_at: AT },
    { id: 3, kind: "agent", name: "Mac", owner_id: 1, created_at: AT, last_seen_at: AT, auth: '{"claude":{"status":"ok","source":"host"}}' },
    { id: 4, kind: "agent", name: "vm-1", owner_id: 1, pool_id: 1, created_at: AT, disabled_at: AT },
  ],
  pools: [
    { id: 1, name: "Cloud", owner_id: 1, secret_hash: "s1", scopes: '{"repos":["*"],"actions":["*"]}', max_instances: 2, created_at: AT },
    { id: 2, name: "old", owner_id: 1, secret_hash: "s2", scopes: '{"repos":["*"],"actions":["*"]}', max_instances: 1, created_at: AT, revoked_at: AT },
  ],
  tokens: [{ id: 1, identity_id: 3, hash: "t1", scopes: '{"repos":["*"],"actions":["*"]}', session_key: "k1", created_at: AT, last_used_at: AT, idle_expires_at: AT + 1, expires_at: AT + 2 }],
  join_codes: [{ code_hash: "c1", agent_id: 3, created_by: 1, expires_at: AT + 1, used_at: AT }],
  external_identities: [{ identity_id: 1, tracker: "github", external_user_id: "42", trust: "owner" }],
  repos: [{ id: 1, slug: "acme/web", default_branch: "main" }],
  tasks: [
    { id: 1, repo_id: 1, title: "Shipped", body: "b", kind: "task", state: "done", dedupe_key: "d1", claimed_by: 3, attempt_id: 1, fence: 1, created_by: 1, created_at: AT, updated_at: AT, paths: '["src/**"]', labels: '["ready"]', priority: 2 },
    { id: 2, repo_id: 1, title: "Waiting", body: "b", kind: "task", state: "open", created_by: 1, created_at: AT, updated_at: AT },
  ],
  task_needs: [{ task_id: 2, needs_task_id: 1 }],
  external_refs: [
    { task_id: 1, system: "github", kind: "ticket", external_id: "acme/web#1", url: "https://github.com/acme/web/issues/1", role: "origin", linked_at: AT },
    { task_id: 1, system: "github", kind: "pr", external_id: "acme/web!7", url: "https://github.com/acme/web/pull/7", role: "link", linked_at: AT },
  ],
  attempts: [{ id: 1, task_id: 1, fence: 1, agent_id: 3, token_id: 1, cli: "claude", model: "opus", started_at: AT, ended_at: AT + 1, end_reason: "completed", tokens_in: 10, tokens_out: 5, cost_usd: 0.25 }],
  read_positions: [{ identity_id: 1, scope: "feed", event_id: 2 }],
  idempotency: [{ identity_id: 3, key: "i1", request_hash: "h", status: 200, body: "{}", created_at: AT }],
  tracker_cursors: [{ adapter_id: "gh", cursor: "c", updated_at: AT }],
  outbox: [{ id: 1, adapter_id: "gh", task_id: 1, op: "to_review", payload: "{}", idempotency_key: "o1", requested_by: 3, attempts: 1, next_try_at: AT, created_at: AT, done_at: AT, attempt_id: 1, fence: 1, outcome: "ok" }],
  areas: [{ id: 1, repo_id: 1, holder_type: "attempt", holder_id: 1, task_id: 1, paths: '["src/**"]', mode: "exclusive", source: "declared", fence: 1, released_at: AT }],
  messages: [{ id: 1, task_id: 1, author_id: 1, kind: "finding", body: "note", trust: "owner", payload_hash: "p1", hops: 0, created_at: AT }],
  mentions: [{ message_id: 1, identity_id: 3 }],
  artifacts: [{ id: 1, task_id: 1, kind: "notes", body: "n", author_id: 3, attempt_id: 1, fence: 1, created_at: AT }],
  presence: [{ identity_id: 3, session_ref: "s", state: "idle", last_seen_at: AT, task_id: 1, branch: "agent/gh-1", repo: "acme/web", attempt_id: 1, verified: 1 }],
  asks: [{ id: 1, task_id: 1, kind: "question", from_id: 3, to_owner_id: 1, attempt_id: 1, question: "q", state: "answered", answer: "a", answered_by: 1, answered_at: AT, created_at: AT }],
  prs: [{ url: "https://github.com/acme/web/pull/7", repo: "acme/web", branch: "agent/gh-1", state: "merged", on_base: 1, seen_at: AT }],
};

export function insert(db: Database, table: string, row: Row) {
  const columns = Object.keys(row);
  db.run(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, Object.values(row));
}

/** A tender store as v0.27.0 made it, at schema 20, with rows in every table. */
export function storeV20(file = ":memory:") {
  const db = new Database(file, { create: true });
  for (const sql of SQL) db.run(sql);
  db.run("PRAGMA application_id = 1952804452");
  db.run("PRAGMA user_version = 20");
  for (const [table, rows] of Object.entries(ROWS)) for (const row of rows) insert(db, table, row);
  return db;
}
