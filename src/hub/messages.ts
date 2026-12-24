import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { append } from "../db";
import { type Caller, HubError, Limited } from "./auth";
import { mirror } from "./outbox";
import { accepted, type Hold, standing, type Task } from "./tasks";

export const MESSAGE_KINDS = ["question", "finding", "handoff", "status"] as const;
export const ARTIFACT_KINDS = ["plan", "finding", "contract", "phases", "result", "verdict", "notes"] as const;
/** The default `hub.limits.hopLimit`: the most replies a chain of `reply_to` may hold. */
export const HOP_LIMIT = 4;
export const MESSAGES_PER_HOUR = 30;
export const MAX_MESSAGE = 8000;
// A 64 KiB phases file grows when sent: the `{phases, final}` wrapper plus a `body` parsePhases fills in per phase.
export const MAX_PHASES_ARTIFACT = 65 * 1024;
export const MAX_ARTIFACTS = 100;
/** SQL: the tasks that need task `?1`. */
export const NEEDING = "SELECT task_id FROM task_needs WHERE needs_task_id = ? ORDER BY task_id";
export const MENTIONS = ["holder", "owner"] as const;

const HOUR = 3_600_000;

export type Post = { kind: (typeof MESSAGE_KINDS)[number]; body: string; replyTo?: number; mentions?: (typeof MENTIONS)[number][] };

/** The trust a caller's messages on a task with human `owner` carry: an interactive (reserved-claims) agent runs on its owner's machine, so it is local only on its owner's tasks; a session token is its sandboxed session's, whoever runs it. */
export const callerTrust = (c: Caller, owner: number | null) =>
  c.bound ? "cloud-agent" : c.kind === "human" ? (c.identityId === owner ? "owner" : "allowlisted-human") : c.kind === "agent" ? (c.scopes.claim === "reserved" && c.ownerId === owner ? "local-agent" : "cloud-agent") : "external";

/** The human behind identity `id`: itself, or an agent's owner. */
export const human = (db: Database, id: number | null) => (id === null ? null : (db.query<{ id: number | null }, [number]>("SELECT iif(kind = 'human', id, owner_id) AS id FROM identities WHERE id = ?").get(id)?.id ?? null));

/** The human a task's messages count as its owner: its holder's, else the one it is reserved for, else its creator's; null when none. */
export const ownerOf = (db: Database, t: Task) => human(db, t.claimed_by) ?? t.reserved_for ?? human(db, t.created_by);
/** The name of a task's `ownerOf`; null when none. */
export const ownerName = (db: Database, t: Task) => db.query<{ name: string }, [number | null]>("SELECT name FROM identities WHERE id = ?").get(ownerOf(db, t))?.name ?? null;

/** Adds a message to `task`'s thread with the hub's trust tag; it moves nothing. An author's repeat of a kind, body and reply_to already in the thread is dropped; a reply past `hopLimit`, or the author's `MESSAGES_PER_HOUR`-th in the thread within an hour, is refused. A mention goes only to the task's holder or its human owner. */
export function post(db: Database, at: number, c: Caller, task: Task, p: Post, hopLimit = HOP_LIMIT) {
  const parent = p.replyTo === undefined ? undefined : db.query<{ task_id: number; hops: number }, [number]>("SELECT task_id, hops FROM messages WHERE id = ?").get(p.replyTo);
  if (p.replyTo !== undefined && parent?.task_id !== task.id) throw new HubError("bad_request", 400, `reply_to ${p.replyTo} is not a message on T-${task.id}`);
  const hops = parent ? parent.hops + 1 : 0;
  if (hops > hopLimit) throw new HubError("hop_limit", 409, `T-${task.id}: this reply chain is full (at most ${hopLimit} replies); stop replying and ask a person`);
  const hash = createHash("sha256").update(`${c.identityId}\n${p.replyTo ?? ""}\n${p.kind}\n${p.body}`).digest("hex");
  const dupe = db.query<{ id: number }, [number, string]>("SELECT id FROM messages WHERE task_id = ? AND payload_hash = ?").get(task.id, hash);
  if (dupe) return { message_id: dupe.id, dropped: "duplicate" };
  const recent = db.query<{ n: number; first: number }, [number, number, number]>("SELECT count(*) AS n, min(created_at) AS first FROM messages WHERE task_id = ? AND author_id = ? AND created_at > ?").get(task.id, c.identityId, at - HOUR)!;
  if (recent.n >= MESSAGES_PER_HOUR) throw new Limited(Math.ceil((recent.first + HOUR - at) / 1000), `more than ${MESSAGES_PER_HOUR} messages an hour on T-${task.id}; wait and combine updates into one message`);
  const owner = ownerOf(db, task);
  const roles = [...new Set(p.mentions ?? [])];
  const to = roles.map((m) => {
    const id = m === "holder" ? task.claimed_by : owner;
    if (id === null) throw new HubError("bad_request", 400, `T-${task.id} has no ${m} to mention`);
    return id;
  });
  const trust = callerTrust(c, owner);
  const me = db.query<{ name: string; owner: string | null }, [number]>("SELECT i.name, o.name AS owner FROM identities i LEFT JOIN identities o ON o.id = i.owner_id WHERE i.id = ?").get(c.identityId)!;
  const from = me.owner ? `${me.name} via ${me.owner}` : me.name;
  const id = Number(db.run("INSERT INTO messages (task_id, reply_to, author_id, kind, body, trust, payload_hash, hops, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [task.id, p.replyTo ?? null, c.identityId, p.kind, p.body, trust, hash, hops, at]).lastInsertRowid);
  // A finding also reaches the sessions on the tasks that need this one, unless a session token posted it.
  const needing = p.kind === "finding" && !c.bound ? db.query<{ task_id: number }, [number]>(NEEDING).all(task.id).map((r) => `T-${r.task_id}`) : [];
  const said = { message_id: id, kind: p.kind, body: p.body, trust, from, reply_to: p.replyTo ?? null, hops };
  append(db, { at, actorId: c.identityId, kind: "task.message", subjectType: "task", subjectId: task.id, payload: { ...said, owner_id: owner, mentions: roles, to: [`T-${task.id}`, ...needing] } });
  const { slug: repo } = db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(task.repo_id)!;
  for (const who of new Set(to)) {
    db.run("INSERT INTO mentions (message_id, identity_id) VALUES (?, ?)", [id, who]);
    append(db, { at, actorId: c.identityId, kind: "message.mentioned", subjectType: "identity", subjectId: who, payload: { task: `T-${task.id}`, ...said }, repo });
  }
  return { message_id: id, trust };
}

/** Attaches the holder's typed artifact to its task, up to `MAX_ARTIFACTS` a task (`notes` replace the task's earlier ones; equal to the latest, nothing is stored), and queues what it mirrors on the task's ticket (`mirror`, a finding held for triage when `triage`), naming the phase keys it dropped; a `phases` batch whose only new keys were dropped is not stored, so it cannot use up the task's quota (the task's latest `phases` is answered). */
export function attach(db: Database, at: number, actor: number, h: Hold & { kind: (typeof ARTIFACT_KINDS)[number]; body: Record<string, unknown> }, triage = false) {
  const s = standing(db, at, actor, h);
  accepted(s, actor, h, (s.as === "holder" && s.live) || (s.as === "review" && s.of === "work"));
  const last = h.kind === "notes" ? db.query<{ id: number; body: string }, [number]>("SELECT id, body FROM artifacts WHERE task_id = ? AND kind = 'notes' ORDER BY id DESC LIMIT 1").get(h.taskId) : null;
  if (last?.body === JSON.stringify(h.body)) return { artifact_id: last.id };
  if (last) db.run("DELETE FROM artifacts WHERE task_id = ? AND kind = 'notes'", [h.taskId]);
  const { dropped, sent } = mirror(db, at, actor, h, triage);
  if (dropped.length && !sent) return { artifact_id: db.query<{ id: number }, [number]>("SELECT id FROM artifacts WHERE task_id = ? AND kind = 'phases' ORDER BY id DESC LIMIT 1").get(h.taskId)?.id ?? null, dropped };
  if (db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM artifacts WHERE task_id = ?").get(h.taskId)!.n >= MAX_ARTIFACTS) throw new HubError("bad_request", 400, `T-${h.taskId} holds at most ${MAX_ARTIFACTS} artifacts; put further updates in a message instead`);
  const id = Number(db.run("INSERT INTO artifacts (task_id, kind, body, author_id, attempt_id, fence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [h.taskId, h.kind, JSON.stringify(h.body), actor, h.attemptId, h.fence, at]).lastInsertRowid);
  append(db, { at, actorId: actor, kind: "task.artifact", subjectType: "task", subjectId: h.taskId, payload: { artifact_id: id, kind: h.kind, attempt_id: h.attemptId, fence: h.fence } });
  return { artifact_id: id, ...(dropped.length && { dropped }) };
}

export const artifacts = (db: Database, taskId: number) =>
  db
    .query<{ id: number; kind: string; body: string; author_id: number; attempt_id: number; created_at: number }, [number]>("SELECT id, kind, body, author_id, attempt_id, created_at FROM artifacts WHERE task_id = ? ORDER BY id")
    .all(taskId)
    .map((a) => ({ ...a, body: JSON.parse(a.body) }));
