import { closeSync, constants as C, existsSync, fstatSync, openSync, readlinkSync, readSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentName, AGENTS, recordedAgent } from "../agents";
import { type Agent, jsonl } from "../agents/agent";
import type { Failure } from "../agents/failure";
import { repoDir, validRepo } from "../config/config";
import type { Config } from "../types";
import { clean, diskRepos, mtime, SAFE_ID } from "../util";

const CHUNK = 256 * 1024;

const seg = new Intl.Segmenter();

/** `s` truncated (with …) or padded to exactly `w` terminal columns. */
export function fit(s: string, w: number) {
  if (w <= 0) return "";
  const sw = Bun.stringWidth(s);
  if (sw <= w) return s + " ".repeat(w - sw);
  let out = "";
  let n = 0;
  for (const { segment } of seg.segment(s)) {
    const cw = Bun.stringWidth(segment);
    if (n + cw > w - 1) break;
    out += segment;
    n += cw;
  }
  return out + "…" + " ".repeat(w - 1 - n);
}

// Transcript dirs are agent-writable: never follow a symlink or block on a FIFO; undefined if gone, unreadable or not a regular file.
export function withFile<T>(path: string, fn: (fd: number, st: Stats) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() ? fn(fd, st) : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Complete lines in [pos, size) of the open file, capped to the last CHUNK bytes; `next` is where the following read starts. */
export function lines(fd: number, size: number, pos: number) {
  const from = Math.max(pos, size - CHUNK - 1);
  const buf = Buffer.alloc(size - from);
  const b = buf.subarray(0, readSync(fd, buf, 0, buf.length, from));
  const nl = b.indexOf(10);
  if (from > pos && nl < 0) return { text: "", next: pos };
  const begin = from > pos ? nl + 1 : 0;
  const end = Math.max(begin, b.lastIndexOf(10) + 1);
  return { text: b.toString("utf8", begin, end), next: from + end };
}

export const KIND = 6;

const hhmmss = (ts: unknown) => {
  const d = new Date(typeof ts === "string" ? ts : NaN);
  return isNaN(d.getTime()) ? "--:--:--" : d.toTimeString().slice(0, 8);
};

/** Condensed one-line events (assistant text, tool calls, tool errors) from one agent transcript JSONL line; [] for anything else. */
export function events(line: string): string[] {
  try {
    return lineEvents(JSON.parse(line));
  } catch {
    return [];
  }
}

function lineEvents(o: any): string[] {
  if (!o || typeof o !== "object") return [];
  const at = hhmmss(o.timestamp);
  return Object.values(AGENTS).flatMap((a) => a.events(o)).map(([kind, detail]) => `${at} ${fit(clean(kind, 24), KIND)} ${detail}`);
}

const sayText = (o: any) => Object.values(AGENTS).map((a) => a.say(o)).find(Boolean) ?? "";

/** Raw, untrusted text of the last non-empty assistant message in `wt`'s newest transcript (since `since` ms). */
export function lastSay(wt: string, agent: AgentName, since = 0) {
  const o = tailRecords(wt, agent, since)?.find((o) => sayText(o).trim());
  return o && sayText(o);
}

/** The provider error `wt`'s newest transcript (since `since` ms) ends on: a line that reports one with no assistant text or tool call after it. */
export function lastFailure(wt: string, agent: AgentName, since: number): Failure | undefined {
  const rs = tailRecords(wt, agent, since) ?? [];
  for (let i = 0; i < rs.length; i++) {
    const f = AGENTS[agent].failure?.(rs[i], since, () => rs.slice(i + 1));
    if (f) return f;
    if (AGENTS[agent].events(rs[i]).length) return undefined;
  }
}

function tailRecords(wt: string, agent: AgentName, since: number): any[] | undefined {
  const p = transcript(wt, agent, "", since);
  if (!p) return undefined;
  const [home, sub] = AGENTS[agent].store(wt);
  const own = join(realpathSync(home), sub) + "/";
  // One open: where the fd really points and what it records, so a dir swapped in after the lookup is refused.
  return withFile(p, (fd, st) => {
    if (!readlinkSync(`/proc/self/fd/${fd}`).startsWith(own) || fdCwd(fd, AGENTS[agent].cwd) !== wt) return undefined;
    const from = Math.max(0, st.size - CHUNK - 1);
    const buf = Buffer.alloc(st.size - from);
    const b = buf.subarray(0, readSync(fd, buf, 0, buf.length, from));
    const nl = from > 0 ? b.indexOf(10) : -1;
    if (from > 0 && nl < 0) return undefined;
    return b
      .toString("utf8", nl + 1)
      .split("\n")
      .reverse()
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  });
}

export function newest(paths: string[]) {
  return paths.map((p) => ({ p, m: mtime(p) ?? -1 })).filter((x) => x.m >= 0).sort((a, b) => b.m - a.m)[0]?.p;
}

/** The first cwd recorded in an open transcript's head. */
function fdCwd(fd: number, cwdOf: Agent["cwd"]) {
  const buf = Buffer.alloc(CHUNK);
  for (const l of buf.toString("utf8", 0, readSync(fd, buf, 0, CHUNK, 0)).split("\n"))
    try {
      const c = cwdOf(JSON.parse(l));
      if (typeof c === "string") return c;
    } catch {}
}

const headCwd = (file: string, cwdOf: Agent["cwd"]) => withFile(file, (fd) => fdCwd(fd, cwdOf));

// A store's dir name can collide (a-b vs a.b) or hold every cwd, so transcripts are matched on the recorded cwd.
const ownedBy = (a: Agent, wt: string, home: string, since: number) =>
  a
    .transcripts(wt, home)
    .map((p) => ({ p, m: mtime(p) ?? -1 }))
    .filter((x) => x.m >= since)
    .sort((a, b) => b.m - a.m)
    .find((x) => headCwd(x.p, a.cwd) === wt)?.p;

/** Newest transcript written for `wt` since `since` (ms) whose recorded cwd is `wt`. */
export function transcript(wt: string, agent?: AgentName, home = homedir(), since = 0) {
  return newest((agent ? [AGENTS[agent]] : Object.values(AGENTS)).flatMap((a) => ownedBy(a, wt, home, since) ?? []));
}

/** Last write (ms) to any transcript `transcript()` could pick, or under its same-named dir, where an agent may keep that session's subagent transcripts. */
export function stamp(wt: string, agent?: AgentName, home = homedir(), since = 0) {
  const files = (agent ? [AGENTS[agent]] : Object.values(AGENTS)).flatMap((a) => {
    const listed = new Set(a.transcripts(wt, home));
    const owned = [...listed].filter((p) => (mtime(p) ?? -1) >= since && headCwd(p, a.cwd) === wt);
    // A transcript the agent lists already had its cwd checked, so a nested one recorded for another worktree is not counted again.
    return [...owned, ...owned.flatMap((p) => jsonl(p.replace(/\.jsonl$/, ""), true)).filter((f) => !listed.has(f))];
  });
  const writes = files.map((f) => mtime(f) ?? 0);
  return writes.length ? Math.max(...writes) : undefined;
}

/** Worktree paths for a ticket id; falls back to configured repos so a finished ticket's transcript is still found. */
export function worktreesFor(cfg: Config, id: string) {
  if (!SAFE_ID.test(id)) throw new Error(`invalid ticket id ${JSON.stringify(id.slice(0, 70))}`);
  const onDisk = diskRepos(cfg).filter((k) => existsSync(join(repoDir(cfg, k), id)));
  return (onDisk.length ? onDisk : Object.keys(cfg.repos)).map((k) => ({ key: k, wt: join(repoDir(cfg, k), id) }));
}

/** Incremental event reader for one transcript: each call returns the events written since the last. */
export function reader(path: string) {
  let pos = 0;
  let file = "";
  return () =>
    withFile(path, (fd, st) => {
      // Replaced (new inode) or truncated: start over on the new content.
      if (`${st.dev}:${st.ino}` !== file || st.size < pos) [file, pos] = [`${st.dev}:${st.ino}`, 0];
      const r = lines(fd, st.size, pos);
      pos = r.next;
      return r.text.split("\n").flatMap(events);
    }) ?? [];
}

/** Events from the transcript at `p`, restarting on a new `p`; `switched` is true on the call where it changed. */
export function follower() {
  let path: string | null = null;
  let next: (() => string[]) | undefined;
  return (p: string | null) => {
    const switched = p !== path;
    if (switched) [path, next] = [p, p ? reader(p) : undefined];
    return { switched, events: next?.() ?? [] };
  };
}

/** Prints the last `n` events of `<ID>` or `<owner/repo>/<ID>`'s newest transcript; with `follow`, keeps printing (switching to a newer transcript) until `wait` resolves false. */
export async function tail(cfg: Config, target: string, n: number, follow: boolean, home = homedir(), print = (s: string) => console.log(s), wait = () => Bun.sleep(1000).then(() => true)) {
  const i = target.lastIndexOf("/");
  const [repo, id] = [i < 0 ? undefined : target.slice(0, i), target.slice(i + 1)];
  if (repo !== undefined && !validRepo(repo)) throw new Error(`invalid repo ${JSON.stringify(repo.slice(0, 70))}`);
  const all = worktreesFor(cfg, id);
  const candidates = repo ? [{ key: repo, wt: join(repoDir(cfg, repo), id) }] : all;
  const found = candidates.flatMap(({ key, wt }) => {
    const p = transcript(wt, recordedAgent(repoDir(cfg, key), id), home);
    return p ? [{ key, wt, p }] : [];
  });
  if (found.length > 1) throw new Error(`${id} is in several repos (${found.map((f) => clean(f.key)).sort().join(", ")}); use bun tender.ts runner tail <owner/repo>/${id}`);
  if (!found[0]) throw new Error(`no transcript found for ${clean(target)}`);
  const { key, wt } = found[0];
  let path = found[0].p;
  const read = follower();
  const next = () => {
    const r = read(path);
    if (r.switched) print(`# ${clean(path, 4096)}`);
    return r.events;
  };
  for (const e of next().slice(-n)) print(e);
  // Only a transcript newer than the current one's last write: a gone current one must not send it back to an older one.
  let at = mtime(path) ?? 0;
  while (follow && (await wait())) {
    const p = transcript(wt, recordedAgent(repoDir(cfg, key), id), home, at);
    if (p && (mtime(p) ?? 0) > at) path = p;
    at = mtime(path) ?? at;
    for (const e of next()) print(e);
  }
}
