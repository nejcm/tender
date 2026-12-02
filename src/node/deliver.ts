import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { tx } from "../db";
import type { FeedEvent } from "../hub/feed";
import type { Config, Io } from "../types";
import { call } from "./cli";
import { DEAD_MS, fatal } from "./client";
import { type Cli, enqueue, type Session, sessions } from "./registry";

export type Trust = "owner" | "allowlisted-human" | "local-agent" | "cloud-agent" | "external";
export type Message = { from: string; trust: Trust; task: string; kind: string; body: string };
/** A CLI's native last hop: `inject` into a busy session's turn, or `wake` an idle one. */
export type Deliverer = { inject(s: Session, text: string): Promise<void>; wake(s: Session, text: string): Promise<void> };
export type Deliverers = Partial<Record<Cli, Deliverer>>;
/** Keeps a held message for its owner to release; without one it stays in `node.db`. */
export type Holder = (s: Session, m: Message, text: string, event?: number) => Promise<unknown>;

const SOCKET_MS = 5000;
const QUEUE_SECS = 30;
const ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const TRACKER_TRUST: Record<string, Trust> = { owner: "owner", allowlisted: "allowlisted-human" };
// The hub sets trust against the message's own task's owner, who need not own a task it was routed to.
const ROUTED_TRUST: Partial<Record<Trust, Trust>> = { owner: "allowlisted-human", "local-agent": "cloud-agent" };

const attr = (v: string) => v.replace(/[\x00-\x1f\x7f]/g, " ").replace(/[&<>"]/g, (c) => ENTITY[c]!);

/** The message as the agent sees it; nothing in a field or the body can close or rewrite the tag. */
export const envelope = (m: Message) => `<hub-message from="${attr(m.from)}" trust="${attr(m.trust)}" task="${attr(m.task)}" kind="${attr(m.kind)}">${m.body.replace(/[&<>]/g, (c) => ENTITY[c]!)}</hub-message>`;

// A session whose mode never reached a hook is treated as bypassing.
const bypasses = (s: Session) => s.mode === null || s.mode === "bypassPermissions";

/** `now` may interrupt a turn, `turn` waits for the turn boundary, `hold` keeps it from the session for the owner. */
export function policy(m: Message, s: Session): "now" | "turn" | "hold" {
  if (m.trust === "cloud-agent" && bypasses(s)) return "hold";
  return (m.trust === "owner" && (m.kind === "status" || m.kind === "system")) || m.task === s.task ? "now" : "turn";
}

/** Delivers `m` to `s` by policy: natively when it may go now or the session is idle, else, or when the native hop fails, through the session's hook pull. */
export async function deliver(db: Database, native: Deliverers, s: Session, m: Message, log: (line: string) => void, holder?: Holder, event?: number) {
  const text = envelope(m);
  const how = policy(m, s);
  if (how === "hold") {
    try {
      if (holder) return void (await holder(s, m, text, event));
    } catch (e) {
      if (!fatal(e)) throw e;
      log(`node: ${s.cli} ${s.id}: hold refused by the hub, kept in node.db: ${(e as Error).message}`);
    }
    return void db.run("INSERT INTO held (cli, session, text) VALUES (?, ?, ?)", [s.cli, s.id, text]);
  }
  const hop = s.address ? native[s.cli] : undefined;
  if (!hop) return void enqueue(db, s.cli, s.id, text);
  // The busy check and the insert share a transaction, so a Stop hook that lands in between still pulls the message.
  const busy = () => (db.query<{ busy: number }, [string, string]>("SELECT busy FROM sessions WHERE cli = ? AND id = ?").get(s.cli, s.id) ?? s).busy;
  if (how === "turn" && tx(db, () => busy() && (enqueue(db, s.cli, s.id, text), true))) return;
  try {
    return await (how === "now" && busy() ? hop.inject(s, text) : hop.wake(s, text));
  } catch (e) {
    log(`node: ${s.cli} ${s.id}: native delivery failed, left for its hook: ${(e as Error).message}`);
  }
  enqueue(db, s.cli, s.id, text);
}

/** The message a feed event carries for sessions, if any. */
export function message(e: FeedEvent): Message | undefined {
  // The counterpart's node reported these paths and its task, so the notice carries that node's trust.
  if (e.kind === "task.overlap") {
    const o = (e.payload ?? {}) as { task?: string; with?: string | null; by?: string | null; files?: string | null; dirs?: string[]; from?: string; trust?: string };
    const who = o.with ? `${o.with} (${o.by ?? "no owner"})` : o.by ? `a session with no task (${o.by})` : "a session";
    return { from: o.from ?? "unknown", trust: o.trust === "local-agent" ? "local-agent" : "cloud-agent", task: String(o.task ?? "?"), kind: "overlap", body: `${who} overlaps your changes ${o.files ? `on ${o.files} ${o.files === "1" ? "file" : "files"}: ` : "in "}${(o.dirs ?? []).join(", ")}` };
  }
  if (e.subject_type !== "task") return;
  // The reason can quote the PR's paths and the agent's own merge file, so it is not marked as the owner's.
  if (e.kind === "task.bounced") {
    const g = (e.payload ?? {}) as { pr?: string; reason?: string };
    return { from: "gate", trust: "external", task: `T-${e.subject_id}`, kind: "gate", body: `not merged: ${g.reason ?? "?"} (${g.pr ?? "?"})` };
  }
  if (e.kind === "task.message") {
    const p = (e.payload ?? {}) as { from?: string; trust?: Trust; kind?: string; body?: string; owner_checked?: boolean };
    // An older hub tagged every interactive agent `local-agent`, whoever owned the task.
    const trust = p.trust === "local-agent" && !p.owner_checked ? "cloud-agent" : (p.trust ?? "external");
    return { from: p.from ?? "unknown", trust, task: `T-${e.subject_id}`, kind: p.kind ?? "status", body: String(p.body ?? "") };
  }
  if (e.kind !== "task.tracker_comment") return;
  const p = (e.payload ?? {}) as { author?: string | null; trust?: string; body?: string };
  return { from: p.author ?? "unknown", trust: TRACKER_TRUST[p.trust ?? ""] ?? "external", task: `T-${e.subject_id}`, kind: "tracker", body: String(p.body ?? "") };
}

/** Delivers a feed event's message to every live session holding its task, or one of the tasks the hub routed it `to`; a task message or bounce also to each worker ticket this node still holds or has in review on one of them. An overlap notice goes only to the shared session or worker task it names. A held message the owner released goes to its session's hook pull. */
export async function deliverEvent(db: Database, native: Deliverers, e: FeedEvent, log: (line: string) => void, holder?: Holder) {
  if (e.kind === "hold.released") {
    const p = (e.payload ?? {}) as { ask_id?: number; session?: string; text?: string };
    const s = sessions(db).find((s) => `${s.cli}:${s.id}` === p.session);
    return void (s ? enqueue(db, s.cli, s.id, String(p.text ?? "")) : log(`node: ask ${p.ask_id} released for ${p.session}, which is no longer registered: dropped`));
  }
  const m = message(e);
  if (!m) return;
  // The hub shows an overlap event only to the node it names, so its session ref is this node's; a private session gets none.
  if (e.kind === "task.overlap") {
    const o = (e.payload ?? {}) as { session?: string; attempt?: number };
    if (o.session === undefined) for (const a of db.query<{ repo: string; ticket: string }, [string, number]>("SELECT repo, ticket FROM attempts WHERE state <> 'lost' AND task = ? AND attempt_id = ?").all(m.task, o.attempt ?? 0)) db.run("INSERT INTO ticket_inbox (repo, ticket, text, attempt_id) VALUES (?, ?, ?, ?)", [a.repo, a.ticket, envelope(m), o.attempt!]);
    else for (const s of db.query<Session, [string]>("SELECT * FROM sessions WHERE dead_at IS NULL AND share IS NOT 'private' AND cli || ':' || id = ?").all(o.session)) await deliver(db, native, s, m, log, holder, e.id);
    return;
  }
  const to = new Set([m.task, ...(e.kind === "task.message" ? ((e.payload as { to?: string[] }).to ?? []) : [])]);
  const routed = { ...m, trust: ROUTED_TRUST[m.trust] ?? m.trust };
  for (const s of sessions(db)) if (s.dead_at === null && s.task !== null && to.has(s.task)) await deliver(db, native, s, s.task === m.task ? m : routed, log, holder, e.id);
  // Tracker comments reach a worker session through its own pass; task messages and bounces wait there for its next prompt, in review too.
  if (e.kind === "task.tracker_comment") return;
  for (const a of db.query<{ repo: string; ticket: string; task: string }, []>("SELECT repo, ticket, task FROM attempts WHERE state <> 'lost'").all())
    if (to.has(a.task)) db.run("INSERT INTO ticket_inbox (repo, ticket, text) VALUES (?, ?, ?)", [a.repo, a.ticket, envelope(a.task === m.task ? m : routed)]);
}

/** Holds at the hub, for the human owner of this node's token, who alone may release it (`tender asks release`). */
export const hubHolder =
  (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>): Holder =>
  (s, m, text, event) =>
    call(io, node, "POST", "/v1/asks", { task: m.task, kind: "hold", question: text, session: `${s.cli}:${s.id}` }, undefined, AbortSignal.timeout(DEAD_MS), `hold:${createHash("sha256").update(`${s.cli}:${s.id}\n${event ?? ""}\n${text}`).digest("hex")}`);

const post = (path: string, line: string) =>
  new Promise<void>((done, fail) => {
    const sock = createConnection(path, () => sock.end(line, (e?: Error | null) => (e ? fail(e) : done())));
    // A wall-clock limit: an idle timeout never fires while a write to a peer that does not read is stalled.
    const timer = setTimeout(() => sock.destroy(new Error(`no answer from ${path} in ${SOCKET_MS / 1000}s`)), SOCKET_MS);
    sock.on("close", () => clearTimeout(timer));
    sock.on("error", fail);
  });

// shortcut: unverified line format (the docs name only the auth line); confirm against a live session in the P0b harness.
const socketLine = (s: Session, text: string) => post(s.address!, `${JSON.stringify({ type: "message", text })}\n`);
/** Claude Code's cross-session socket: a message mid-turn is read between tool calls, and one to an idle session starts a turn. */
export const claudeSocket: Deliverer = { inject: socketLine, wake: socketLine };

/** Codex's `codex queue`; `--resume` loads an idle thread. */
export const codexQueue = (io: Pick<Io, "run">): Deliverer => {
  const queue = async (s: Session, text: string, extra: string[]) => {
    const r = await io.run(["codex", "queue", "--thread", s.id, "--message", text, ...extra], undefined, QUEUE_SECS);
    if (r.code) throw new Error(r.err.trim() || `codex queue exited ${r.code}`);
  };
  return { inject: (s, text) => queue(s, text, []), wake: (s, text) => queue(s, text, ["--resume"]) };
};
