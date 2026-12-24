import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { originRepo, validRepo } from "../config/config";
import { AGENT_NAMES, AGENTS, type AgentName } from "../agents";
import { nodeHooks } from "../agents/agent";
import type { Config, Io, Share } from "../types";
import { call } from "./cli";
import { DEAD_MS } from "./client";

export type Cli = AgentName;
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
/** Whether the session acts without asking; one whose mode never reached a hook is treated so. */
export const bypasses = (s: Pick<Session, "mode">) => s.mode === null || s.mode === "bypassPermissions";
type Proc = { pid: number; start: string };

// The agent CLI caps a hook's additionalContext at 10,000 characters.
const MAX_CONTEXT = 10_000;
const SHELL = /^(ba|da|z)?sh$/;
const ID = /^[\w.:-]{1,128}$/;
const ABSOLUTE = /^\/.{0,4095}$/;

const procStat = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { comm: s.slice(s.indexOf("(") + 1, s.lastIndexOf(")")), ppid: Number(f[1]), start: f[19]! };
};
/** A process's parent, start time and command name from `ps`, for hosts without `/proc` such as macOS. */
export const psStat = (pid: number) => {
  const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*?)\s*$/.exec(Bun.spawnSync(["ps", "-o", "ppid=", "-o", "lstart=", "-o", "comm=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stderr: "ignore" }).stdout.toString());
  if (!m) throw new Error(`no process ${pid}`);
  // macOS prints comm as a path, and a login shell's as `-zsh`.
  return { comm: basename(m[3]!).replace(/^-/, ""), ppid: Number(m[1]), start: m[2]!.replace(/\s+/g, " ") };
};
const stat = existsSync("/proc/self/stat") ? procStat : psStat;

/** The CLI process a hook runs under: the first ancestor from `pid` that is not a shell, with its start time. */
export function sessionProcess(pid = process.ppid): Proc | undefined {
  try {
    for (let p = stat(pid); ; p = stat((pid = p.ppid))) if (!SHELL.test(p.comm) || p.ppid <= 1) return { pid, start: p.start };
  } catch {
    return undefined;
  }
}

/** Ancestors from `pid` up to PID 1, with each process's start time; stops on an unreadable process or cycle. */
export function ancestors(pid = process.ppid, readStat: (pid: number) => { ppid: number; start: string } = stat): Proc[] {
  const out: Proc[] = [];
  const seen = new Set<number>();
  try {
    while (pid > 0 && !seen.has(pid)) {
      seen.add(pid);
      const p = readStat(pid);
      out.push({ pid, start: p.start });
      if (pid === 1 || p.ppid <= 0) break;
      pid = p.ppid;
    }
  } catch {}
  return out;
}

/** Whether any ancestor up to PID 1 matches a live registered session in `db`. */
export function inLiveSession(db: Database | undefined, procs?: Proc[]): boolean {
  if (!db) return false;
  const live = db.query<{ pid: number; proc_start: string }, []>("SELECT pid, proc_start FROM sessions WHERE dead_at IS NULL AND pid IS NOT NULL AND proc_start IS NOT NULL").all();
  if (!live.length) return false;
  const chain = procs ?? ancestors();
  return live.some((s) => chain.some((p) => p.pid === s.pid && p.start === s.proc_start));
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
  // A pending link lives until a hook reports another repo than its own; its key replays only once `tend` reads that repo again.
  db.run(
    "INSERT INTO sessions (cli, id, address, repo, mode, pid, proc_start, registered_at, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET head = iif(cwd IS excluded.cwd AND repo IS excluded.repo, head, NULL), branch = iif(task IS NULL AND repo IS NOT excluded.repo, NULL, branch), link = iif(task IS NULL AND excluded.repo IS NOT NULL AND coalesce(link ->> '$.repo', repo) IS NOT excluded.repo, NULL, link), address = excluded.address, repo = excluded.repo, mode = excluded.mode, pid = excluded.pid, proc_start = excluded.proc_start, cwd = excluded.cwd, dead_at = NULL",
    [s.cli, s.id, s.address, s.repo, s.mode, proc?.pid ?? null, proc?.start ?? null, now, s.cwd ?? null],
  );
}

/** Makes `task` the task of the live registered session this process runs under, if any, so the node delivers that task's messages to it, and with `hold` renews that claim while the session lives; a task it was linked to keeps its ticket. */
export const bind = (db: Database, task: string, proc = sessionProcess(), hold?: { attempt_id: number; fence: number }) =>
  !!proc && db.run("UPDATE sessions SET ticket = iif(task IS ?1, ticket, NULL), task = ?1, attempt_id = ?2, fence = ?3, link = NULL WHERE pid = ?4 AND proc_start = ?5 AND dead_at IS NULL", [task, hold?.attempt_id ?? null, hold?.fence ?? null, proc.pid, proc.start]).changes > 0;

/** Sets how the live registered session this process runs under shares (`tender private`, `tender share`); false when there is none. */
export const setShare = (db: Database, share: "private" | Share, proc = sessionProcess()) => !!proc && db.run("UPDATE sessions SET share = ?, branch = NULL, link = NULL WHERE pid = ? AND proc_start = ? AND dead_at IS NULL", [share, proc.pid, proc.start]).changes > 0;

/** `given`, else the task bound to the live registered session this process runs under; throws when neither. */
export function taskOf(db: Database | undefined, given?: string, proc = sessionProcess()) {
  const bound = db && proc ? db.query<{ task: string }, [number, string]>("SELECT task FROM sessions WHERE pid = ? AND proc_start = ? AND dead_at IS NULL AND task IS NOT NULL").get(proc.pid, proc.start)?.task : undefined;
  const t = given ?? bound;
  if (!t) throw new Error("no <task> given and none bound to this session; pass one, or `tender task claim <task>` first");
  return t;
}

// A session holding a claim is only marked dead, so the node releases the claim.
export function unregister(db: Database, now: number, cli: Cli, id: string) {
  db.run("DELETE FROM sessions WHERE cli = ? AND id = ? AND attempt_id IS NULL", [cli, id]);
  db.run("UPDATE sessions SET dead_at = ? WHERE cli = ? AND id = ? AND dead_at IS NULL", [now, cli, id]);
}

/** Marks dead every live session whose process is gone. */
export function reap(db: Database, now: number, isAlive = alive) {
  for (const s of db.query<Session, []>("SELECT * FROM sessions WHERE dead_at IS NULL AND pid IS NOT NULL").all())
    if (!isAlive({ pid: s.pid!, start: s.proc_start ?? "" })) db.run("UPDATE sessions SET dead_at = ? WHERE cli = ? AND id = ? AND pid = ? AND proc_start IS ? AND dead_at IS NULL", [now, s.cli, s.id, s.pid, s.proc_start]);
}

/** This node's live sessions that are not private, for `POST /v1/presence`: working mid-turn, else idle, with the task each is bound or linked to and, with `full`, the claim's attempt, the branch `tend` last read, the session's repo and whether `tend` found the origin on it (`verified`). */
export const presence = (db: Database, full = false, verified = new Set<string>()) =>
  db
    .query<{ session_ref: string; state: string; task: string | null; attempt_id: number | null; head: string | null; repo: string | null }, []>("SELECT cli || ':' || id AS session_ref, iif(busy, 'working', 'idle') AS state, task, attempt_id, head, repo FROM sessions WHERE dead_at IS NULL AND share IS NOT 'private' ORDER BY registered_at, cli, id")
    .all()
    .map(({ task, attempt_id, head, repo, ...s }) => ({ ...s, ...(task && { task }), ...(full && task && attempt_id !== null && { attempt_id }), ...(full && head && { branch: head }), ...(full && repo && { repo }), ...(full && verified.has(`${s.session_ref} ${repo}`) && { verified: true }) }));

/** Sends the hub this node's sessions, replacing its last report; `tender node` sends one every minute. */
export const reportPresence = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, db: Database, verified?: Set<string>) => call(io, node, "POST", "/v1/presence", { sessions: presence(db, true, verified) }, { signal: AbortSignal.timeout(DEAD_MS) });

/** The task messages queued for a worker ticket's session, oldest first, less those queued for an earlier attempt, and their removal once delivered. */
export const ticketInbox = (db: Database, repo: string, ticket: string) => ({
  list: () => db.query<{ seq: number; text: string }, [string, string]>("SELECT seq, text FROM ticket_inbox WHERE repo = ?1 AND ticket = ?2 AND (attempt_id IS NULL OR attempt_id = (SELECT attempt_id FROM attempts WHERE repo = ?1 AND ticket = ?2)) ORDER BY seq").all(repo, ticket),
  drop: (through: number) => void db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ? AND seq <= ?", [repo, ticket, through]),
});

/** Queues `text` for the session's next hook pull; `unvetted` is the message and its event when a session that bypasses permissions may not pull it. */
export const enqueue = (db: Database, cli: Cli, session: string, text: string, unvetted?: object) => db.run("INSERT INTO inbox (cli, session, text, unvetted) VALUES (?, ?, ?, ?)", [cli, session, text, unvetted ? JSON.stringify(unvetted) : null]);

/** An overlap notice's envelope; attribute values escape `"` and `>`, so only the tag can match. */
export const OVERLAP = /^<hub-message [^>]* kind="overlap">/;

/** Removes and returns the session's oldest pending messages, as many as fit one hook's context (always at least one); a private session's overlap notices are dropped, and what a session that now bypasses permissions may not take stays for `holdQueued`. */
export const pull = (db: Database, cli: Cli, session: string) =>
  db.transaction(() => {
    const out: string[] = [];
    let size = 0;
    const taken: number[] = [];
    const s = db.query<{ mode: string | null; share: string | null }, [string, string]>("SELECT mode, share FROM sessions WHERE cli = ? AND id = ?").get(cli, session);
    for (const m of db.query<{ seq: number; text: string; unvetted: string | null }, [string, string]>("SELECT seq, text, unvetted FROM inbox WHERE cli = ? AND session = ? ORDER BY seq").all(cli, session)) {
      if (s?.share === "private" && OVERLAP.test(m.text)) {
        taken.push(m.seq);
        continue;
      }
      if (m.unvetted !== null && bypasses(s ?? { mode: null })) continue;
      size += m.text.length + 2;
      if (out.length && size > MAX_CONTEXT) break;
      out.push(m.text);
      taken.push(m.seq);
    }
    db.run("DELETE FROM inbox WHERE seq IN (SELECT value FROM json_each(?))", [JSON.stringify(taken)]);
    return out;
  }).immediate();

const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);

/** Handles one hook call from `cli` with its stdin JSON: registers the session, unregisters it on SessionEnd, and on Stop or UserPromptSubmit returns the pending inbox as the hook's stdout. */
export function hook(db: Database, now: number, cli: Cli, input: any, proc = sessionProcess(), env = process.env, repoOf = originRepo) {
  const id = str(input?.session_id ?? input?.conversationId, ID);
  const event = input?.hook_event_name ?? input?.hookEventName;
  if (!id) return "";
  if (event === "SessionEnd") return void unregister(db, now, cli, id), "";
  const repo = typeof input.cwd === "string" ? repoOf(input.cwd) : undefined;
  const address = AGENTS[cli].hooks.address?.(env, id) ?? null;
  register(db, now, { cli, id, address, repo: validRepo(repo) ? repo! : null, mode: str(input.permission_mode, /^[\w-]{1,32}$/), cwd: str(input.cwd, ABSOLUTE) }, proc);
  const busy = event === "UserPromptSubmit" ? 1 : event === "Stop" || event === "SessionStart" ? 0 : undefined;
  if (busy !== undefined) db.run("UPDATE sessions SET busy = ? WHERE cli = ? AND id = ?", [busy, cli, id]);
  if (event !== "Stop" && event !== "UserPromptSubmit") return "";
  if (AGENTS[cli].hooks.pull?.(event, input) === false) return "";
  const text = pull(db, cli, id).join("\n\n");
  if (!text) return "";
  return JSON.stringify(AGENTS[cli].hooks.reply(event, text));
}

/** Any tender node hook's command, from any binary or config path. */
export const TENDER_HOOK = new RegExp(`^cd \\/ && exec .* hook (?:${AGENT_NAMES.join("|")}) --config `);

/** An agent CLI's `hooks.file` text with the node hook `command` on each of its events, replacing tender's older node hooks; other settings and hooks stay. */
export function withHooks(text: string, command: string) {
  const s = text.trim() ? JSON.parse(text) : {};
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("not a JSON object");
  s.hooks ??= {};
  if (typeof s.hooks !== "object" || Array.isArray(s.hooks)) throw new Error("hooks is not an object");
  let changed = false;
  const commands = (g: any): unknown[] => (Array.isArray(g?.hooks) ? g.hooks.map((h: { command?: unknown }) => h?.command) : []);
  // A group of only tender node hooks, from an older binary or config path, is replaced.
  const stale = (g: any) => !g?.matcher && commands(g).length > 0 && commands(g).every((c) => typeof c === "string" && c !== command && TENDER_HOOK.test(c));
  for (const [event, groups] of Object.entries(nodeHooks(command))) {
    const have = (s.hooks[event] ??= []);
    if (!Array.isArray(have)) throw new Error(`hooks.${event} is not an array`);
    const kept = have.filter((g) => !stale(g));
    const present = kept.some((g) => !g?.matcher && commands(g).includes(command));
    if (kept.length === have.length && present) continue;
    s.hooks[event] = present ? kept : [...kept, ...groups];
    changed = true;
  }
  return changed ? `${JSON.stringify(s, null, 2)}\n` : text;
}

/** Merges the node hook `command` into `file`, the CLI's own config; false when it already had it. */
export function installHooks(file: string, command: string, merge: (text: string, command: string, ours: RegExp) => string = withHooks) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let out: string;
  try {
    out = merge(text, command, TENDER_HOOK);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  if (out === text) return false;
  // Renamed over the symlink's target, with its mode, so an interrupted write leaves the old file whole.
  const target = existsSync(file) ? realpathSync(file) : file;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tender-${process.pid}`;
  try {
    writeFileSync(tmp, out, { mode: 0o600 });
    chmodSync(tmp, (statSync(target, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o7777);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}
