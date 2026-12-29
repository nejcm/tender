import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES, AGENTS, authSource, withNodeDb } from "../agents";
import { repoDir, validRepo } from "../config/config";
import { NODE_DB } from "../db";
import { NATIVE_ID } from "../protocol";
import { type Config, type Io } from "../types";
import { read, SAFE_ID, subdirs, SYSTEMD, write } from "../util";
import { stallOf } from "./parked";
import { openQuestion } from "./question";
import type { CloneState } from "./state";

export function dropLogins(io: Io, wt: string) {
  if (io.dry) return;
  for (const a of Object.values(AGENTS))
    try {
      a.dropLogin?.(wt);
    } catch (e) {
      io.log(`${wt}: login copy not removed: ${(e as Error).message}`);
    }
}

export const scopePrefix = (cfg: Config) => `tender-${createHash("sha256").update(cfg.workspaceRoot).digest("hex").slice(0, 8)}`;

/** The session's systemd user scope, prefixed per workspace; ':' is in no repo key or ticket id, so names never collide. */
export const scopeUnit = (cfg: Config, key: string, id: string) => `${scopePrefix(cfg)}:${key.replace("/", ":")}:${id}.scope`;

/** SIGKILLs the session's scope, setsid'd children included (kill-window leaves them); throws if systemd --user is unreachable. */
export const stopScope = (cfg: Config, io: Io, key: string, id: string) => (!SYSTEMD ? Promise.resolve() : killScope(io, scopeUnit(cfg, key, id)));

const killScope = (io: Io, unit: string) =>
  write(io, ["systemctl", "--user", "kill", "--signal=KILL", unit]).catch((e) => {
    if (!/ not loaded\.$/.test(e.message)) throw e;
  });

const cgroupOf = (pid: string) => {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return "";
  }
};

/** Must run before any start this pass. */
export async function sweepScopes(cfg: Config, io: Io, cgroup = cgroupOf) {
  if (!SYSTEMD) return;
  // Units before panes, and only these states: a scope listed then already holds its pane's pid, while systemd lists a starting one as inactive before its pid is inside.
  const out = await read(io, ["systemctl", "--user", "list-units", "--type=scope", "--state=active,deactivating", "--plain", "--no-legend", `${scopePrefix(cfg)}:*`]);
  const pids = await read(io, ["tmux", "list-panes", "-s", "-t", `=${cfg.tmuxSession}`, "-F", "#{pane_pid}"]);
  const live = new Set(pids.split("\n").filter(Boolean).map((pid) => /\/(tender-[^/]+\.scope)$/m.exec(cgroup(pid))?.[1]));
  for (const unit of out.split("\n").map((l) => l.trim().split(/\s+/)[0])) if (unit && !live.has(unit)) await killScope(io, unit);
}

export async function stopSession(cfg: Config, io: Io, key: string, id: string, wins: Map<string, string>) {
  await stopScope(cfg, io, key, id);
  const w = wins.get(winName(key, id));
  // Killing the scope usually closes the window first.
  if (w)
    await write(io, ["tmux", "kill-window", "-t", w]).catch((e) => {
      if (!/can't find window/.test(e.message)) throw e;
    });
  wins.delete(winName(key, id));
  dropLogins(io, join(repoDir(cfg, key), id));
}

// Only tmux's own "no server" or "no session" answer proves there is no window; a timeout or any other error does not.
export const NO_SESSION = /^(can't find session|no server running on |error connecting to .* \(No such file or directory\))/;

const repoOf = (win: string) => win.slice(0, win.lastIndexOf("/"));
/** The windows of sessions parked as idle: each frees its slot. */
export const idleParked = (cfg: Config, wins: Map<string, string>) =>
  [...wins.keys()].filter((n) => {
    const [key, id] = [repoOf(n), n.slice(n.lastIndexOf("/") + 1)];
    return validRepo(key) && SAFE_ID.test(id) && stallOf(repoDir(cfg, key), id)?.startsWith("idle:");
  });
// A repo dropped from `repos` may still run one; read from `wins` each time, so a start or stop counts at once.
export const running = (cfg: Config, wins: Map<string, string>, key?: string) => {
  const parked = idleParked(cfg, wins);
  return [...wins.keys()].filter((n) => !parked.includes(n)).map(repoOf).filter((k) => (key === undefined ? validRepo(k) : k === key)).length;
};
/** The slots new work leaves free: one for each session past `maxConcurrent` that is parked as idle, which bounds the host's memory. */
export const overParked = (cfg: Config, wins: Map<string, string>) => Math.max(0, idleParked(cfg, wins).length - cfg.maxConcurrent);
export const intakeRoot = (cfg: Config) => join(cfg.workspaceRoot, ".intake");
export const INTAKE_ATTEMPT = /^T-\d+\.\d+$/;
/** The record a runner writes into each attempt dir it makes; its sweep removes only dirs that hold one. */
export const INTAKE_OWNER = ".tender-attempt";
/** Whether the intake root is a real dir or absent: no attempt is made, counted or swept through a symlink. */
export const intakeRootOk = (cfg: Config) => lstatSync(intakeRoot(cfg), { throwIfNoEntry: false })?.isDirectory() ?? true;
/** Whether this runner takes intake work: not with `runner.accept`, as intake runs and judge tasks are unrouted and have no human author, nor with an agent source whose login the hub holds, which serves no judge (judge and intake tasks are claimed alike). */
export const takesIntake = (cfg: Config) => !cfg.accept && !AGENT_NAMES.some((n) => authSource(cfg, n).broker);
export const intakeRuns = (cfg: Config) => {
  if (!takesIntake(cfg)) return 0;
  if (!intakeRootOk(cfg)) return 0;
  try {
    return readdirSync(intakeRoot(cfg)).filter((f) => INTAKE_ATTEMPT.test(f)).length;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
};
/** Whether a session that holds its claim already may go on. */
export const hasRoom = (cfg: Config, wins: Map<string, string>, key: string, inFlight = intakeRuns(cfg)) => running(cfg, wins) + inFlight < cfg.maxConcurrent && running(cfg, wins, key) < (cfg.repos[key]!.maxConcurrent ?? Infinity);

/** `listed` only if every row parsed; `absent` when tmux confirmed there is no session. */
export async function windows(cfg: Config, io: Io, secs?: number) {
  const r = await io.run(["tmux", "list-windows", "-t", `=${cfg.tmuxSession}`, "-F", "#{window_id} #{window_activity} #{window_name}"], undefined, secs);
  const m = new Map<string, string>();
  const activity = new Map<string, number>();
  let listed = r.code === 0;
  for (const l of listed ? r.out.split("\n").filter(Boolean) : []) {
    const [, id, at, name] = /^(@\d+) (\S*) (.*)$/.exec(l) ?? [];
    if (name === undefined) {
      listed = false;
      continue;
    }
    m.set(name, id!);
    activity.set(name, /^\d+$/.test(at!) ? Number(at) : NaN);
  }
  return Object.assign(m, { listed, activity, absent: r.code !== 0 && NO_SESSION.test(r.err.trim()) });
}

export const winName = (key: string, id: string) => `${key}/${id}`;

export const handedOff = (dir: string, id: string) => existsSync(join(dir, `${id}.handoff`));
export const waitingFile = (dir: string, id: string) => join(dir, `${id}.waiting`);
export const setAside = (dir: string, id: string) => handedOff(dir, id) || existsSync(waitingFile(dir, id));

/** `live` is whether the clone has a tmux window: list the windows before this reads the markers, as `<ID>.handoff` and `<ID>.waiting` are written before the window closes. */
export function cloneState(dir: string, id: string, live: boolean): CloneState {
  if (live) return "running";
  if (existsSync(join(dir, `${id}.ended`))) return "ended";
  // A hand-off removes `<ID>.waiting` after it writes its own marker, so a crash can leave both.
  if (handedOff(dir, id)) return "handoff";
  if (existsSync(waitingFile(dir, id))) return openQuestion(dir, id) ? "awaiting" : "answered";
  return "orphan";
}

export const sourceOf = (dir: string, id: string) => {
  const f = join(dir, `${id}.source`);
  return existsSync(f) ? readFileSync(f, "utf8").trim() : undefined;
};

/** Where a clone goes for its delete, which a stop can cut short. */
export const trashOf = (wt: string) => `${wt}.trash`;
/** One whose clone is only half deleted counts too, so its delete is finished. */
export const worktreeIds = (dir: string) => [...new Set(subdirs(dir).map((d) => d.replace(/\.trash$/, "")))].filter((d) => SAFE_ID.test(d));

export const IN_REVIEW_FILE = ".in-review";

/** The hub task of each clone by its window name, from `node.db`; none when that cannot be read. */
export function tasksOf(cfg: Config) {
  if (!existsSync(join(cfg.workspaceRoot, NODE_DB))) return new Map<string, string>();
  try {
    return withNodeDb(cfg, (db) => new Map(db.query<{ repo: string; ticket: string; task: string }, []>("SELECT repo, ticket, task FROM attempts").all().map((a) => [winName(a.repo, a.ticket), a.task])));
  } catch {
    return new Map<string, string>();
  }
}

/** A runner's `<ID>` as given, or the clone it holds for a task named by its hub ID. */
export function cloneTarget(cfg: Config, target: string) {
  if (!NATIVE_ID.test(target)) return target;
  const held = [...tasksOf(cfg)].filter(([, task]) => task === target).map(([clone]) => clone);
  if (held.length > 1) throw new Error(`${target} names several clones (${held.sort().join(", ")}); use one of them`);
  return held[0] ?? target;
}
