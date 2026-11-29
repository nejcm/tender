import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { originRepo, validRepo } from "../config/config";
import type { Config, Io } from "../types";
import { call } from "./cli";
import { DEAD_MS } from "./client";

export type Cli = "claude" | "codex";
export interface Session {
  cli: Cli;
  id: string;
  address: string | null;
  repo: string | null;
  mode: string | null;
  pid: number | null;
  proc_start: string | null;
  registered_at: number;
  dead_at: number | null;
  busy: number;
  task: string | null;
}
type Proc = { pid: number; start: string };

// Claude Code caps a hook's additionalContext at 10,000 characters.
const MAX_CONTEXT = 10_000;
const SHELL = /^(ba|da|z)?sh$/;
const ID = /^[\w.:-]{1,128}$/;
const ABSOLUTE = /^\/.{0,4095}$/;

const stat = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { comm: s.slice(s.indexOf("(") + 1, s.lastIndexOf(")")), ppid: Number(f[1]), start: f[19]! };
};

/** The CLI process a hook runs under: the first ancestor from `pid` that is not a shell, with its start time. */
export function sessionProcess(pid = process.ppid): Proc | undefined {
  try {
    for (let p = stat(pid); ; p = stat((pid = p.ppid))) if (!SHELL.test(p.comm) || p.ppid <= 1) return { pid, start: p.start };
  } catch {
    return undefined;
  }
}

// The recorded start time tells a live session from a recycled pid.
const alive = ({ pid, start }: Proc) => {
  try {
    return stat(pid).start === start;
  } catch {
    return false;
  }
};

export const sessions = (db: Database) => db.query<Session, []>("SELECT * FROM sessions ORDER BY registered_at, cli, id").all();

export function register(db: Database, now: number, s: Pick<Session, "cli" | "id" | "address" | "repo" | "mode"> & { cwd?: string | null }, proc?: Proc) {
  db.run(
    "INSERT INTO sessions (cli, id, address, repo, mode, pid, proc_start, registered_at, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET address = excluded.address, repo = excluded.repo, mode = excluded.mode, pid = excluded.pid, proc_start = excluded.proc_start, cwd = excluded.cwd, dead_at = NULL",
    [s.cli, s.id, s.address, s.repo, s.mode, proc?.pid ?? null, proc?.start ?? null, now, s.cwd ?? null],
  );
}

/** Makes `task` the task of the live registered session this process runs under, if any, so the node delivers that task's messages to it. */
export const bind = (db: Database, task: string, proc = sessionProcess()) => !!proc && db.run("UPDATE sessions SET task = ? WHERE pid = ? AND proc_start = ? AND dead_at IS NULL", [task, proc.pid, proc.start]).changes > 0;

export const unregister = (db: Database, cli: Cli, id: string) => db.run("DELETE FROM sessions WHERE cli = ? AND id = ?", [cli, id]);

/** Marks dead every live session whose process is gone. */
export function reap(db: Database, now: number, isAlive = alive) {
  for (const s of db.query<Session, []>("SELECT * FROM sessions WHERE dead_at IS NULL AND pid IS NOT NULL").all())
    if (!isAlive({ pid: s.pid!, start: s.proc_start ?? "" })) db.run("UPDATE sessions SET dead_at = ? WHERE cli = ? AND id = ? AND pid = ? AND proc_start IS ? AND dead_at IS NULL", [now, s.cli, s.id, s.pid, s.proc_start]);
}

/** This node's live sessions for `POST /v1/presence`: working mid-turn, else idle. */
export const presence = (db: Database) => db.query<{ session_ref: string; state: string }, []>("SELECT cli || ':' || id AS session_ref, iif(busy, 'working', 'idle') AS state FROM sessions WHERE dead_at IS NULL ORDER BY registered_at, cli, id").all();

/** Sends the hub this node's sessions, replacing its last report; `tender node` sends one every minute. */
export const reportPresence = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, db: Database) => call(io, node, "POST", "/v1/presence", { sessions: presence(db) }, undefined, AbortSignal.timeout(DEAD_MS));

/** The task messages queued for a worker ticket's session, oldest first, and their removal once delivered. */
export const ticketInbox = (db: Database, repo: string, ticket: string) => ({
  list: () => db.query<{ seq: number; text: string }, [string, string]>("SELECT seq, text FROM ticket_inbox WHERE repo = ? AND ticket = ? ORDER BY seq").all(repo, ticket),
  drop: (through: number) => void db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ? AND seq <= ?", [repo, ticket, through]),
});

export const enqueue = (db: Database, cli: Cli, session: string, text: string) => db.run("INSERT INTO inbox (cli, session, text) VALUES (?, ?, ?)", [cli, session, text]);

/** Removes and returns the session's oldest pending messages, as many as fit one hook's context (always at least one). */
export const pull = (db: Database, cli: Cli, session: string) =>
  db.transaction(() => {
    const out: string[] = [];
    let size = 0;
    let last = 0;
    for (const m of db.query<{ seq: number; text: string }, [string, string]>("SELECT seq, text FROM inbox WHERE cli = ? AND session = ? ORDER BY seq").all(cli, session)) {
      size += m.text.length + 2;
      if (out.length && size > MAX_CONTEXT) break;
      out.push(m.text);
      last = m.seq;
    }
    db.run("DELETE FROM inbox WHERE cli = ? AND session = ? AND seq <= ?", [cli, session, last]);
    return out;
  }).immediate();

const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);

/** Handles one hook call from `cli` with its stdin JSON: registers the session, unregisters it on SessionEnd, and on Stop or UserPromptSubmit returns the pending inbox as the hook's stdout. */
export function hook(db: Database, now: number, cli: Cli, input: any, proc = sessionProcess(), env = process.env, repoOf = originRepo) {
  const id = str(input?.session_id, ID);
  const event = input?.hook_event_name;
  if (!id) return "";
  if (event === "SessionEnd") return void unregister(db, cli, id), "";
  const repo = typeof input.cwd === "string" ? repoOf(input.cwd) : undefined;
  const address = cli === "claude" ? str(env.CLAUDE_CODE_MESSAGING_SOCKET, ABSOLUTE) : id;
  register(db, now, { cli, id, address, repo: validRepo(repo) ? repo! : null, mode: str(input.permission_mode, /^[\w-]{1,32}$/), cwd: str(input.cwd, ABSOLUTE) }, proc);
  const busy = event === "UserPromptSubmit" ? 1 : event === "Stop" || event === "SessionStart" ? 0 : undefined;
  if (busy !== undefined) db.run("UPDATE sessions SET busy = ? WHERE cli = ? AND id = ?", [busy, cli, id]);
  if (event !== "Stop" && event !== "UserPromptSubmit") return "";
  const text = pull(db, cli, id).join("\n\n");
  if (!text) return "";
  // Codex documents no additionalContext on Stop; a block reason becomes its continuation prompt.
  return JSON.stringify(cli === "codex" && event === "Stop" ? { decision: "block", reason: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}
