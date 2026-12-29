import { dlopen, FFIType, type Pointer, read as peek } from "bun:ffi";
import { chmodSync, closeSync, constants as C, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as OS } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Config, Io, Run, TicketComment, Tracker, With } from "./types";

export const COMPILED = import.meta.dir.startsWith("/$bunfs/");
// A compiled binary lives in <checkout>/dist and reads profile/, prompts/ and nono/ from that checkout.
export const TENDER_DIR = COMPILED ? dirname(dirname(process.execPath)) : dirname(import.meta.dir);

// Retried every poll but logged once per key while tender runs, whichever step hits it.
export class Kept extends Error {
  constructor(message: string, readonly key = message) {
    super(message);
  }
}

export class NoAnswer extends Error {}

/** A judge's answer that came back but cannot be used, unlike a run that failed. */
export class BadReply extends Error {}

/** Rejects with `NoAnswer` once `ms` pass; the work itself is not stopped. */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: Timer | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new NoAnswer(`no answer in ${ms < 1000 ? `${ms} ms` : `${ms / 1000} s`}`)), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export const warned = new Set<string>();
export const once = (io: Pick<Io, "log">, msg: string, key = msg) => void (warned.has(key) || io.log(msg), warned.add(key));

export const has = <K extends keyof Tracker>(tr: Tracker, ...k: K[]): tr is With<K> => k.every((x) => tr[x] !== undefined);

export function can<K extends keyof Tracker>(io: Io, tr: Tracker, source: string, feature: string, ...k: K[]): tr is With<K> {
  if (has(tr, ...k)) return true;
  lacks(io, source, feature, `its tracker has no ${k.filter((x) => tr[x] === undefined).join(", ")}`);
  return false;
}

export const lacks = (io: Io, source: string, feature: string, why: string) => once(io, `source ${source}: no ${feature}, ${why}`, `lacks\0${source}\0${feature}`);

export async function step(io: Io, what: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    const msg = `${what} failed: ${(e as Error).message}`;
    if (e instanceof Kept && warned.has(e.key)) return;
    if (e instanceof Kept) warned.add(e.key);
    io.log(msg);
  }
}

export const validBranch = (b: string) => /^[\w.][\w./-]*$/.test(b) && !b.includes("..");

export const attr = (s: string) => s.replace(/[&"<]/g, (m) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;" })[m]!);
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
export const agentBranch = (id: string) => `agent/${id}`;

export const subdirs = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
export const diskRepos = (cfg: Config) => subdirs(cfg.workspaceRoot).filter((o) => !o.startsWith(".")).flatMap((o) => subdirs(join(cfg.workspaceRoot, o)).map((n) => `${o}/${n}`));

// Second layer for tender's own git calls: hook files, fsmonitor, auto-gc, bare repos not named with --git-dir and risky transports only, not every config that runs code.
/** `env` with git kept off the network and in the C locale for reads: no lazy fetch in a partial clone (an empty GIT_ALLOW_PROTOCOL also stops it on git < 2.45), and `LC_ALL=C` with no other `LC_*`. */
export const localGit = (env: Record<string, string | undefined>): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith("LC_"))),
  LC_ALL: "C",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
});

export const GIT = ["git", ...["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.alternateRefsCommand=", "maintenance.auto=false", "safe.bareRepository=explicit", "protocol.ext.allow=never", "protocol.file.allow=never", "protocol.git.allow=never"].flatMap((c) => ["-c", c])];

let described: string | undefined;
function describeCheckout() {
  if (described !== undefined) return described;
  try {
    // `--git-dir`, not `-C`, and PATH alone: a repo above an unpacked copy, or one an inherited GIT_* names, would answer with its own tags.
    described = Bun.spawnSync([...GIT, "--git-dir", join(TENDER_DIR, ".git"), "describe", "--tags", "--match", "v[0-9]*"], { env: localGit({ PATH: process.env.PATH }), stderr: "ignore", timeout: 5000 }).stdout.toString();
  } catch {
    described = "";
  }
  return described;
}
const release = (s = "") => /^v?(\d+\.\d+\.\d+[\w.+-]*)$/.exec(s.trim())?.[1];
export const tenderVersion = (env: Record<string, string | undefined> = process.env, describe: () => string = describeCheckout) => release(env.TENDER_VERSION) ?? release(describe());

/** A whole line, so a marker for key `a` never matches one for `abc`. */
export const hasMarker = (body: string, marker: string) => body.split("\n").some((l) => l.trim() === marker);

type Thread<T> = { comments(t: T, since: number): Promise<TicketComment[]>; ownComments?(t: T, since: number): Promise<TicketComment[]> };
/** The comment a write left, so one whose answer was lost counts as landed; without `ownComments` anyone's comment counts, as a second post is worse. */
export const landed = async <T>(thread: Thread<T>, t: T, since: number, marker: string) => (await (thread.ownComments ? thread.ownComments(t, since) : thread.comments(t, since))).find((c) => hasMarker(c.body, marker));

/** Never true without a secret. */
export function signed(secret: string | undefined, body: string | Uint8Array, sig: string | null | undefined) {
  if (!secret || !sig || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), createHmac("sha256", secret).update(body).digest());
}

export const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

// Only the dated forms ending in GMT: `Date.parse` alone reads even `-5` as a date.
const httpDate = (v: string | null | undefined) => (/^[a-z]+, .+ GMT$/i.test(v?.trim() ?? "") ? Date.parse(v!) : NaN);

export function retryAfter(r: Response, now = Date.now()) {
  const after = r.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(after)) return Number(after) * 1000;
  const until = httpDate(after);
  // Counted from the server's own clock, so a wrong one here does not stretch the wait.
  if (!Number.isNaN(until)) return Math.max(0, until - (httpDate(r.headers.get("date")) || now));
  const raw = r.headers.get("x-ratelimit-reset")?.trim() ?? "";
  // A number is a Unix time, in seconds or milliseconds; anything else an HTTP date.
  const reset = /^\d+$/.test(raw) ? Number(raw) * (raw.length > 11 ? 1 : 1000) : Date.parse(raw);
  return Number.isNaN(reset) ? undefined : Math.max(0, reset - now);
}

// Untrusted text: drop ESC sequences and invisible chars, blank controls and bidi; ZWJ/ZWNJ stay (emoji, Persian, Indic).
export const INVISIBLE = "\\u00ad\\u200b\\u2060\\ufeff\\ufff9-\\ufffb\\u{e0000}-\\u{e007f}";
export const BIDI = "\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069";
export const strip = (s: string) =>
  s
    .replace(/\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)?|[@-_])?/g, "")
    .replace(new RegExp(`[${INVISIBLE}]`, "gu"), "")
    .replace(new RegExp(`[\\p{Cc}${BIDI}]`, "gu"), " ");

export const printable = (s: string) => s.split("\n").map(strip).join("\n");

/** `s` with `at` before each of its lines. */
export const stamped = (s: string, at = new Date()) => s.split("\n").map((l) => `${at.toISOString()} ${l}`).join("\n");

/** `v` as JSON that parses to the same value, with the characters `strip` drops written as `\uXXXX`. */
export const json = (v: unknown, indent?: number) =>
  JSON.stringify(v, null, indent).replace(new RegExp(`[\\x7f-\\x9f${BIDI}${INVISIBLE}]`, "gu"), (c) => c.split("").map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));

/** The first `max` UTF-16 units of `s`, less one where the cut would split an emoji. */
export const truncate = (s: string, max: number) => s.slice(0, max).replace(/[\ud800-\udbff]$/, "");

/** The one spelling of a ticket's ID beside its task's, the first given being the one the reader's view goes by. */
export const withId = (id: string, other?: string | null) => (other && other !== id ? `${id} (${other})` : id);
export const clean = (s: string, max = 200) => truncate(strip(s).replace(/\s+/g, " ").trim(), max);

const givenTwice = (key: string) => new Error(`the key ${JSON.stringify(key)} is given twice in one mapping`);
const unclear = () => new Error("its keys could not be checked for repeats: write each as `key: value` and quote a text only as a whole, on one line");

/** `text` as JSON, a leading BOM dropped, refusing an object's key given twice, of which `JSON.parse` keeps the last. */
export function parseJson(text: string): unknown {
  const s = text.replace(/^\uFEFF/, "");
  const v = JSON.parse(s);
  const open: Set<string>[] = [];
  for (const [token, str, colon] of s.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|[{}]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "}") open.pop();
    else if (colon) {
      const key: string = JSON.parse(str!);
      if (open.at(-1)!.has(key)) throw givenTwice(key);
      open.at(-1)!.add(key);
    }
  }
  return v;
}

// A quoted scalar on one line with the colon that makes it a key, a comment, or a plain key's colon.
const TOKEN = /(?=["'])(?<=(?:^|[[{,:?-])[ \t]*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*')([ \t]*:)?|(?<=^|[ \t])#.*|(?<=\S)[ \t]*:(?=\s|$)/gm;
/** `text` as YAML, refusing a mapping key given twice, of which Bun keeps the last, and a text whose keys cannot be told. */
export function yaml(source: string): unknown {
  const text = source.replace(/^\uFEFF/, "");
  const v = Bun.YAML.parse(text);
  let n = 0;
  let unique: unknown;
  try {
    // Every key made unique by a suffix, a merge's `<<` too, so the parse drops none and a key a merge overrides is no repeat.
    unique = Bun.YAML.parse(text.replace(TOKEN, (all, quoted?: string, colon?: string) => (colon ? `${quoted!.slice(0, -1)}__${n++}${quoted!.at(-1)}${colon}` : quoted || all.startsWith("#") ? all : `__${n++}${all}`)));
  } catch {
    throw unclear();
  }
  const seen = new Set<object>();
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    const named = Array.isArray(x) ? [] : Object.keys(x);
    if (named.some((k) => !/__\d+$/.test(k))) throw unclear();
    const keys = named.map((k) => k.replace(/__\d+$/, ""));
    const twice = keys.find((k, i) => keys.indexOf(k) !== i);
    if (twice !== undefined) throw givenTwice(twice);
    for (const y of Object.values(x)) walk(y);
  };
  walk(unique);
  return v;
}

export const dur = (ms: number | null) => {
  if (ms === null) return "-";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
};
/** Untrusted text with `tender-hub`, `tender-intake` and `tender-guardrail` broken, a Markdown-escaped hyphen included, so it cannot plant one of tender's markers. */
export const defang = (s: string) => s.replace(/tender\\*-(hub|intake|guardrail)/gi, "tender_$1");

export function excerpt(text: string | undefined, max = 1500) {
  const cps = [...(text ?? "").split("\n").map((l) => strip(l).trimEnd()).join("\n").replace(/^\s*\n/, "").trimEnd()];
  return cps.length ? (cps.length > max ? "…" : "") + cps.slice(-max).join("") : undefined;
}

export const noSpace = (text: string) => /\bENOSPC\b|\bEDQUOT\b|no space left on device|disk is full|disk quota exceeded/i.test(text);

const FULL_BYTES = 16 << 20;
export function diskFull(dir: string, statfs: (path: string) => { blocks: number; bavail: number; bsize: number } = statfsSync) {
  try {
    const { blocks, bavail, bsize } = statfs(dir);
    // Some FUSE filesystems report no sizes at all.
    return blocks > 0 && bavail * bsize < FULL_BYTES;
  } catch {
    return false;
  }
}

// Clone, the fetch before a start and checkout scale with repo size, the open-PR list with its count; everything else gets the runner's 60s default.
export const SLOW_SECS = 900;

export async function read(io: Io, argv: string[], cwd?: string, secs?: number, opts?: Parameters<Io["run"]>[3]) {
  const r = await io.run(argv, cwd, secs, opts);
  if (r.code !== 0) throw Object.assign(new Error(`${argv.slice(0, 3).join(" ")}: ${r.err.trim().slice(-4096).replace(/^[\udc00-\udfff]/, "") || `exit ${r.code}`}`), { exit: r.code });
  return r.out;
}

export async function write(io: Io, argv: string[], cwd?: string, secs?: number, opts?: Parameters<Io["run"]>[3]) {
  io.log(`${io.dry ? "dry: " : ""}${argv.join(" ")}`);
  return io.dry ? "" : read(io, argv, cwd, secs, opts);
}

// One argument holds at most 128 KiB, so a longer body goes on stdin.
export const ghBody = (body: string): [string[], { input?: string }] => (Buffer.byteLength(body) < 128 * 1024 ? [["--body", body], {}] : [["--body-file", "-"], { input: body }]);

// `faultOf` takes no untaggable error for tender's own.
const tagged = (e: unknown, ours: string | false) => (Object.isExtensible(e) ? Object.assign(e as object, { ours }) : e);

/** Tags a failure as tender's own and local (no network, no provider), for `faultOf`. */
export const ours = <T>(tool: "git" | "rm" | "tmux", p: Promise<T>): Promise<T> => p.catch((e) => Promise.reject(tagged(e, tool)));

/** Tags a step that reads the operator's setup, such as a login, so `faultOf` never takes its failure for tender's own. */
export const notOurs = <T>(p: Promise<T>): Promise<T> => p.catch((e) => Promise.reject(tagged(e, false)));

export const save = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
};

export function put(io: Io, path: string, data: string, mode = 0o644) {
  io.log(`${io.dry ? "dry: " : ""}write ${path}`);
  if (io.dry) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, data);
  chmodSync(`${path}.tmp`, mode);
  renameSync(`${path}.tmp`, path);
}

let libcFlock: ((fd: number, op: number) => number | undefined) | undefined;
/** flock(2) without waiting. The lock is the open file description's: it ends when every process holding a copy of the fd has closed it or died, and excludes the `flock` command's. */
export function flock(fd: number, shared = false) {
  if (!libcFlock) {
    const mac = process.platform === "darwin";
    const errno = mac ? "__error" : "__errno_location";
    const { symbols: s } = dlopen(mac ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 }, [errno]: { args: [], returns: FFIType.ptr } });
    // LOCK_SH 1, LOCK_EX 2 and LOCK_NB 4 are the same on both.
    libcFlock = (fd, op) => (s.flock!(fd, op) === 0 ? undefined : peek.i32(s[errno]!() as Pointer, 0));
  }
  const e = libcFlock(fd, (shared ? 1 : 2) | 4);
  // Any other errno, a lost 0 included, must not read as held or free.
  if (e !== undefined && e !== OS.errno.EWOULDBLOCK) throw new Error(`flock failed: errno ${e}`);
  return e === undefined;
}

/** Tries until `ms` passed, as a waiting flock(2) would block the event loop. */
export async function flockWithin(fd: number, ms: number) {
  for (const end = performance.now() + ms; !flock(fd); await Bun.sleep(20)) if (performance.now() >= end) return false;
  return true;
}

/** So a poll, `open` and `resume` never interleave. */
export async function passLocked<T>(cfg: Config, log: (m: string) => void, fn: () => Promise<T>): Promise<T> {
  const file = join(cfg.workspaceRoot, ".pass.lock");
  mkdirSync(cfg.workspaceRoot, { recursive: true });
  const fd = openSync(file, "a", 0o600);
  try {
    if (!flock(fd)) {
      log(`waiting for the poll holding ${file}`);
      await flockWithin(fd, Infinity);
    }
    return await fn();
  } finally {
    closeSync(fd);
  }
}

/** A path to what open `fd` holds, wherever its name points by now: through `/proc`, or macOS's volfs, which names a file by device and inode. */
export const fdPath = (fd: number, platform = process.platform) => {
  if (platform !== "darwin") return `/proc/self/fd/${fd}`;
  const { dev, ino } = fstatSync(fd);
  return `/.vol/${dev}/${ino}`;
};

const linuxStat = (pid: number) => {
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
export const procStat = existsSync("/proc/self/stat") ? linuxStat : psStat;

// Linux O_PATH, which node:fs does not name: opens a dir its owner cannot read, too.
const PIN = process.platform === "linux" ? 0o10000000 : C.O_RDONLY;

// An agent-writable dir: pin it by fd (no symlink) so a swap can't redirect tender elsewhere.
export function inDir<T>(dir: string, fn: (dir: string) => T): T {
  const d = openSync(dir, PIN | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    return fn(fdPath(d));
  } finally {
    closeSync(d);
  }
}

/** `save` to `rel` under agent-writable `dir`, pinned at each level. */
export function saveIn(dir: string, rel: string, text: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const [head, ...rest] = rel.split("/");
  inDir(dir, (d) => (rest.length ? saveIn(`${d}/${head}`, rest.join("/"), text) : save(`${d}/${head}`, text)));
}

// Both levels pinned: the agent could swap .tender itself for a symlink too.
export const inRun = <T>(wt: string, fn: (dir: string) => T) => inDir(join(wt, ".tender"), (t) => inDir(`${t}/run`, fn));

export const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
};

/** Never through a symlink. */
export function runMtime(wt: string, file: string) {
  try {
    const st = inRun(wt, (d) => lstatSync(`${d}/${file}`));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

export function remove(io: Io, path: string) {
  if (!existsSync(path)) return;
  io.log(`${io.dry ? "dry: " : ""}rm ${path}`);
  if (!io.dry) rmSync(path, { recursive: true, maxRetries: 3 });
}

/** Never follows symlinks or leaves the filesystem; macOS's own rm, as a GNU one earlier on PATH refuses `-x`. */
export const rmTree = (dir: string, platform = process.platform) => (platform === "darwin" ? ["/bin/rm", "-rf", "-x", "--", dir] : ["rm", "-rf", "--one-file-system", "--", dir]);

const UNLOCK_DEPTH = 200;
// rm cannot unlink inside a dir without `w`. Pinned at each level, so a dir swapped for a symlink never leads out of the tree.
async function unlock(dir: string, dev?: number, depth = 0) {
  const d = openSync(dir, PIN | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    const at = fdPath(d);
    const st = statSync(at);
    if ((dev !== undefined && st.dev !== dev) || depth > UNLOCK_DEPTH) return;
    if ((st.mode & 0o700) !== 0o700) chmodSync(at, (st.mode & 0o7777) | 0o700);
    for (const e of await readdir(at, { withFileTypes: true })) if (e.isDirectory()) await unlock(`${at}/${e.name}`, st.dev, depth + 1).catch(() => {});
  } finally {
    closeSync(d);
  }
}

/** `removeTree` within this process, for scratch dirs that go in a dry run and after a stop too. */
export async function removeScratch(path: string) {
  const go = () => rm(path, { recursive: true, force: true });
  await go().catch(async () => {
    await unlock(path).catch(() => {});
    await go();
  });
}

/** Deletes a tree a session filled, read-only directories included. */
export async function removeTree(io: Io, path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const rm = () => ours("rm", write(io, rmTree(path), undefined, SLOW_SECS));
  try {
    await rm();
  } catch (e) {
    if ((e as { exit?: number }).exit !== 1) throw e;
    await unlock(path).catch(() => {});
    await rm();
  }
}

/** Labels compare case-insensitively, as GitHub resolves them. */
export const hasLabel = (labels: string[] | undefined, name: string) => !!labels?.some((x) => x.toLowerCase() === name.toLowerCase());

export const NO_RUN_DIR = ".tender/run must be a directory, not a symlink";

export function readRun(wt: string, file: string, max: number) {
  try {
    return inDir(join(wt, ".tender"), (t) => readIn(`${t}/run`, file, max));
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return;
    if (code === "ENOTDIR") throw new Error(NO_RUN_DIR);
    throw e;
  }
}

export function readIn(dir: string, file: string, max: number): string | undefined {
  try {
    return inDir(dir, (d) => {
      const fd = openSync(`${d}/${file}`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      try {
        const buf = Buffer.alloc(max + 1);
        const n = fstatSync(fd).isFile() ? readSync(fd, buf, 0, buf.length, 0) : buf.length;
        if (n > max) throw new Error(`${file}: must be a regular file under ${max / 1024} KiB`);
        return buf.toString("utf8", 0, n);
      } finally {
        closeSync(fd);
      }
    });
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return;
    // Told on tickets, where an errno says nothing; ENXIO is a socket.
    if (code === "ELOOP" || code === "ENXIO") throw new Error(`${file}: must be a regular file, not a symlink`);
    throw e;
  }
}

// A fresh temp file renamed over the target: a hard link there is replaced, never written through.
export function writeRun(wt: string, file: string, text: string) {
  inRun(wt, (d) => {
    const target = `${d}/${file}`;
    const tmp = `${d}/.${file}.tmp`;
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error(`${file}: must be a regular file`);
    rmSync(tmp, { force: true });
    const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  });
}

export function removeRun(wt: string, file: string) {
  try {
    inRun(wt, (d) => {
      if (!lstatSync(`${d}/${file}`).isFile()) throw new Error(`${file}: must be a regular file`);
      unlinkSync(`${d}/${file}`);
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

const PRIORITIES = ["urgent", "high", "medium", "low"];
export const labelPriority = (labels: string[]) => {
  const ranks = labels.map((x) => PRIORITIES.indexOf(/^priority:(\w+)$/i.exec(x)?.[1]?.toLowerCase() ?? "") + 1).filter((r) => r > 0);
  return ranks.length ? Math.min(...ranks) : undefined;
};

/** Sessions run in systemd scopes only on Linux with a user manager (absent in most containers); elsewhere the tmux window is the only handle. */
// systemctl and systemd-run --user connect to this socket, and logind removes the runtime dir when the manager stops.
export const SYSTEMD = !!process.env.XDG_RUNTIME_DIR && existsSync(join(process.env.XDG_RUNTIME_DIR, "systemd/private"));

const WRAPPER = /\/mise\/(shims|command-wrappers)\//;
const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
export const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
export const writableBy = (paths: string[], writable: string[]) => paths.some((p) => writable.flatMap((w) => [w, real(w)]).some((w) => under(p, w)));

/** realpath of an executable tender runs on the host; throws for a mise wrapper or a path sessions can write. */
export function hostExe(name: string, path: string | null | undefined, writable: string[]) {
  if (!path) throw new Error(`${name}: not found`);
  const r = realpathSync(path);
  if ([path, r].some((p) => WRAPPER.test(p)) || writableBy([path, r], writable) || basename(r) === "mise") throw new Error(`${name}: ${path} resolves to ${r}, a mise wrapper or a path sessions can write`);
  return r;
}

export async function findExe(name: string, run: Run, writable: string[], which: (cmd: string) => string | null = Bun.which) {
  const viaMise = which("mise") ? await run(["mise", "which", name], TENDER_DIR) : undefined;
  return hostExe(name, viaMise?.code === 0 ? viaMise.out.trim() : which(name), writable);
}

// A compiled tender is not bun: it rejects `--no-env-file -e`.
export const findBun = (writable: string[]) => hostExe("bun", COMPILED ? Bun.which("bun") : process.execPath, writable);

/** Linux's pidfd calls; `send` answers 0 or the errno. `grouped` turns false once the kernel lacks PIDFD_SIGNAL_PROCESS_GROUP (6.9+). */
export type Pidfd = { open(pid: number): number; send(fd: number, sig: number): number; close(fd: number): void; grouped: boolean };

let libc: Pidfd | null | undefined;
function linuxPidfd(): Pidfd | null {
  if (libc !== undefined || process.platform !== "linux") return (libc ??= null);
  try {
    const { symbols: s } = dlopen("libc.so.6", { syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.u32], returns: FFIType.i64 }, __errno_location: { args: [], returns: FFIType.ptr } });
    // pidfd_open is 434 and pidfd_send_signal 424 on every architecture; 4 is PIDFD_SIGNAL_PROCESS_GROUP.
    return (libc = { open: (pid) => Number(s.syscall(434, pid, 0, 0, 0)), send: (fd, sig) => (Number(s.syscall(424, fd, sig, 0, 4)) === 0 ? 0 : peek.i32(s.__errno_location()!, 0)), close: closeSync, grouped: true });
  } catch {
    return (libc = null);
  }
}

/** Process group `pid` (its leader's pid): by pidfd where the kernel can, so a reaped leader's id reused by another group is never signaled; else `kill(-pid)`. Open it right after the spawn; `close` once done. */
export function processGroup(pid: number, sys = linuxPidfd()) {
  let fd = sys?.grouped ? sys.open(pid) : -1;
  return {
    signal(sig: number): "pidfd" | "kill" | undefined {
      if (fd >= 0 && sys!.grouped) {
        const e = sys!.send(fd, sig);
        if (!e) return "pidfd";
        if (e === OS.errno.ESRCH) return;
        if (e === OS.errno.EINVAL || e === OS.errno.ENOSYS) sys!.grouped = false;
      }
      try {
        process.kill(-pid, sig);
        return "kill";
      } catch {
        return;
      }
    },
    close() {
      if (fd >= 0) sys!.close(fd);
      fd = -1;
    },
  };
}

let watched = false;
/** Prints a line of streamed output, and exits quietly once its reader is gone, as after `| head`. */
export function piped(line: string) {
  // `console.log` never reports a closed pipe.
  if (!watched)
    process.stdout.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") throw e;
      process.exit(0);
    });
  watched = true;
  process.stdout.write(`${line}\n`);
}
