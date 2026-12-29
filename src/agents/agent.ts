import { closeSync, constants as C, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, relative } from "node:path";
import type { Spec } from "../intake-protocol";
import type { Deliverer } from "../node/deliver";
import type { Failure } from "./failure";
import type { HubLoginState, LoginBroker } from "../protocol";
import type { Live, ToolCall } from "../session/state";
import type { Io, McpServer, Repo } from "../types";
import { CURATED, DENY } from "../config/network";
import { clean, fdPath, mtime, readRun, save, saveIn } from "../util";

export type ToolEvent =
  | { kind: "open"; id: string; name: string; at: number | null; msgId?: string }
  | { kind: "close"; id?: string }
  | { kind: "clear"; exceptMsgId?: string };

export type Lookup = (wt: string, since: number, now: number) => Live | undefined;

const HOOK_STATES = new Set<unknown>(["working", "waiting", "idle", "ended"]);
const MAX_STATE_FILE = 4096;

function readState(wt: string, file: string, since: number, now: number) {
  let o: any;
  try {
    o = JSON.parse(readRun(wt, file, MAX_STATE_FILE) ?? "");
  } catch {
    return undefined;
  }
  // The hook stamps whole seconds, so a state written in the launch second can predate the launcher's mtime.
  const ok = o && typeof o === "object" && HOOK_STATES.has(o.state) && typeof o.ts === "number" && o.ts >= since - 1000 && o.ts <= now + 60_000;
  return ok ? o : undefined;
}

export function hookState(wt: string, file: string, since: number, now: number): Live | undefined {
  const o = readState(wt, file, since, now);
  return o && { state: o.state, since: o.ts, waitingFor: o.state === "waiting" ? "permission" : null };
}

/** The connection failure a state hook recorded for the turn that ended last. */
export function hookFailure(wt: string, file: string, since: number, now: number): Failure | undefined {
  const o = readState(wt, file, since, now);
  // Exact, unlike the state: a turn fails only after minutes of retries, so an earlier stamp is a previous launch's.
  return o?.state === "idle" && o.ts >= since && o.failed === "network" ? { cause: "network" } : undefined;
}

export type AuthHealth = { status: "ok"; warning?: string } | { status: "expiry"; expiresAt: number; renews?: true; warning?: string } | { status: "broken"; reason: string };
export type CredentialRoute = {
  upstream: string;
  credential_key: string;
  env_var: string;
  inject_header?: string;
  credential_format?: string;
  endpoint_rules?: { method: string; path: string }[];
};
/** A plain host takes any method; an object one only its endpoints, which nono checks by intercepting TLS. */
export type AllowDomain = string | { domain: string; endpoints: { method: string; path: string }[] };
export type AuthResolution = {
  routes?: Record<string, CredentialRoute>;
  domains?: string[];
  shellEnv?: string;
  sandboxSetup?: string;
  files?: (root?: string) => Record<string, string>;
  /** Set with `files`: the agent-writable dir, under which none is written through a link. */
  dir?: string;
  /** The tokens its written files hold now, which a judge's output must not carry. */
  tokens?: () => string[];
};
/** A session sets `listed` when its repo lists this binary in `agentClis`. `cli` finds the agent's binary and env for a source that asks it, on the host, whether the provider still takes the login. */
export type AuthTarget = { dir: string; nono: boolean; purpose: "primary" | "helper" | "judge" | "probe"; listed?: boolean; cli?: () => { exe?: string; env: Record<string, string> } };
export type AuthFlow = { env: Record<string, string | undefined>; tty: boolean; deviceAuth?: boolean; expires?: string; exec(argv: string[], env?: Record<string, string>): Promise<number>; paste(prompt: string): Promise<string>; hubStore?: { file: string; commit(login: string): void } };
export interface AuthSource {
  secretEnv: string[];
  /** A listed CLI uses its session home instead of host grants, with this env when another CLI launches it. */
  helperEnv?(dir: string): Record<string, string>;
  store(io: Io, flow: AuthFlow, now?: number): Promise<string>;
  health(io: Pick<Io, "home">, nono: boolean, now?: number): AuthHealth;
  resolve(io: Io, target: AuthTarget): Promise<AuthResolution>;
  passRefresh?(io: Io, live: () => LiveSession[], windows: () => Promise<{ listed: boolean; get(win: string): string | undefined }>): Promise<void>;
  /** A hub-held login: the host-side file beside worktree `wt` the runner writes the claim's login to, and the hub's broker that refreshes and serves it. */
  claimFile?(wt: string): string;
  broker?: LoginBroker;
  hubState?(state: HubLoginState | undefined): void;
  deviceAuth?: true;
  expires?: true;
  /** The credential file under home, which reads broken in this process once its agent's API has rejected it, until it is stored again. */
  file?: string;
}

export function authProfile<T extends { network?: { allow_domain?: AllowDomain[]; credentials?: string[]; custom_credentials?: Record<string, unknown> } }>(profile: T, auth: AuthResolution[]): T {
  for (const { routes, domains } of auth) {
    if (routes || domains) {
      const net = (profile.network ??= {});
      if (domains) net.allow_domain = [...new Set([...(net.allow_domain ?? []), ...domains])];
      if (routes) {
        net.credentials = [...(net.credentials ?? []), ...Object.keys(routes)];
        net.custom_credentials = { ...net.custom_credentials, ...routes };
      }
    }
  }
  return profile;
}

const hostOf = (d: AllowDomain) => (typeof d === "string" ? d : d.domain);
const readOnly = (domain: string): AllowDomain => ({ domain, endpoints: ["GET", "HEAD"].map((method) => ({ method, path: "/**" })) });
const anyMethod = (domain: string): AllowDomain => ({ domain, endpoints: [{ method: "*", path: "/**" }] });
export const covers = (pattern: string, host: string) => new RegExp(`^${pattern.replace(/\./g, "\\.").replace(/^\*\\\./, "(?:[^.]+\\.)+").replace(/\*/g, "[^.]+")}$`).test(host);
const overlaps = (a: string, b: string) => {
  const [x, y] = [a, b].map((p) => p.split(".").reverse());
  const [ox, oy] = [x, y].map((p) => p.length > 1 && p.at(-1) === "*");
  const [fx, fy] = [ox ? x.slice(0, -1) : x, oy ? y.slice(0, -1) : y];
  const lengthsFit = fx.length === fy.length ? ox === oy : fx.length < fy.length ? ox : oy;
  return lengthsFit && fx.every((l, i) => i >= fy.length || l === fy[i] || l === "*" || fy[i] === "*");
};

export function netProfile<T extends { network?: { allow_domain?: AllowDomain[]; deny_domain?: string[] } }>(profile: T, network: Repo["network"], contentHosts: string[], extraDomains: string[]): T {
  const net = (profile.network ??= {});
  net.deny_domain = DENY;
  if (network === "open") {
    net.allow_domain = ["*"];
    return profile;
  }
  const own = [...new Set([...(net.allow_domain ?? []), ...extraDomains])];
  const writable = own.filter((d) => typeof d === "string");
  const taken = new Set(own.map(hostOf));
  const listed = network === "closed" ? [] : [...new Set([...CURATED, ...contentHosts, ...(network === "curated" ? [] : network)])].filter((h) => !taken.has(h)).map(readOnly);
  const entries = [...own, ...listed].filter((d) => typeof d === "string" || d.domain.includes("*") || !writable.some((w) => covers(w, d.domain)));
  const restricted = entries.filter((d) => typeof d !== "string").map(hostOf);
  // nono 0.81.0 applies only the endpoint entries that match a host and ignores its plain entry, so a writable host a restricted pattern overlaps needs an any-method entry.
  net.allow_domain = entries.map((d) => (typeof d === "string" && restricted.some((r) => overlaps(d, r)) ? anyMethod(d) : d));
  return profile;
}

export function writeAuthFiles(auth: AuthResolution, root?: string) {
  for (const [path, data] of Object.entries(auth.files?.(root) ?? {})) {
    const rel = relative(auth.dir!, path);
    // A file beside the dir is the host's own, whose parents may be links.
    if (rel.startsWith("../")) save(path, data);
    else saveIn(auth.dir!, rel, data);
  }
}

export function authCommand(auth: AuthResolution[], argv: string[], quote = (s: string) => s, exportEnv = false) {
  const setup = auth.flatMap((a) => {
    const lines = `${(exportEnv && a.shellEnv) || ""}${a.sandboxSetup ?? ""}`;
    return lines ? [lines] : [];
  });
  return setup.length ? ["/bin/bash", "-c", quote(`set +x\n${setup.join("\n")}\nexec "$@"`), "tender-auth", ...argv] : argv;
}

export interface Agent {
  binary: string;
  /** Bare `tender auth --env`, `tender status` and setup's login TODOs skip it unless `runner.auth` names it, or `hub.judge.agent` does on a host with a runner (`optedIn`). */
  optIn?: true;
  /** It listens on loopback, which nono allows only in a network namespace of its own (`linux.isolate`), so its sessions and judge run in one. */
  isolate?: true;
  /** The host directory its login source keeps the login in, under `home`, which no sandbox grant may reach. */
  loginStore?(home: string): string;
  dropLogin?(wt: string): void;
  /** Every argument is already a shell word, except `model` and `effort`, which are quoted here. */
  launch(wt: string, prompt: string, nono: boolean, a?: { model?: string; effort?: string; mcp?: string[]; clone?: string; source?: string; attribution?: boolean }): [env: string, argv: string[]];
  store(wt: string): [home: string, sub: string];
  /** Transcript files that may belong to `wt`; the caller matches them on the recorded cwd. */
  transcripts(wt: string, home: string): string[];
  cwd(entry: any): unknown;
  /** A record of a CLI run the session itself started, such as a headless review, which writes to the same store. */
  nested(entry: any): boolean;
  live(home: string, wts: string[]): Promise<Lookup>;
  noTranscript?: string;
  /** Its hooks' state file in `.tender/run`, whose writes count as activity where no transcript shows any. */
  stateFile?: string;
  efforts: string[];
  home(wt: string): string;
  envPrefixes: string[];
  /** Hosts its CLI calls with any method whatever the login source; every nono session gets them, since any session may run any agent CLI. */
  sessionHosts?: string[];
  seed(io: Io, wt: string, root: string, o: { primary: boolean; nono: boolean; mcp?: Record<string, McpServer> }): void;
  /** Its credential sources; the first is the default. */
  auth: Record<string, AuthSource>;
  events(o: any): [kind: string, detail: string][];
  toolEvents?(o: any): ToolEvent[];
  say(o: any): string;
  /** The provider error one transcript line written at or after `since` (ms) reports, null when it says the session went on after one; `earlier` gives the lines before it in the transcript's tail, newest first. */
  failure?(o: any, since: number, earlier: () => any[]): Failure | null | undefined;
  /** As `failure`, from its hooks' state file, for a CLI whose transcript tender cannot read. */
  hookFailure?(wt: string, since: number, now: number): Failure | undefined;
  /** A transcript path relative to the store's subdir; the capture is the session id `resume` takes. */
  transcriptId: RegExp;
  resume(session: string | undefined, prompt: string): string[];
  /** pgrep -f pattern of an in-session waiter that takes nudges through `.tender/run/inbox`. */
  inboxWaiter?: string;
  /** The tmux key that stops its running turn, sent for an operator comment that starts with `!`. */
  interrupt?: string;
  userHome(env: Record<string, string | undefined>, home: string): string;
  hooks: {
    file: string;
    merge?(text: string, command: string, ours: RegExp): string;
    print(command: string): string;
    address?(env: Record<string, string | undefined>, id: string): string | null;
    reply(event: string, text: string): object;
    /** False when the CLI would discard this event's reply, so the inbox stays for a later pull. */
    pull?(event: string, input: any): boolean;
  };
  /** How the node hands a message to a live session of this CLI; without one its messages wait for the session's hook pull. */
  deliverer?(io: Pick<Io, "run">): Deliverer;
  judge: {
    off?(io: Pick<Io, "run">, exe: string, env: Record<string, string>): Promise<string[]>;
    argv(exe: string, model: string, prompt: string, dir: string, spec: Spec, off: string[], source?: string): string[];
    env(home: string, dir: string, spec: Spec): Record<string, string>;
    reply(out: string): unknown;
  };
  doctor(home: string, primary: boolean, source: string): { deny?: { probe: string; write: string[]; read: string[] }; reach?: { probe: string; domains: string[] }; note?: string; helper?: () => string; login?: (io: Io, exe: string, path: string) => Promise<{ fail?: string; warn?: string; ok?: string }> };
  /** Its manual check lines, [check, applies only with the sandbox]. */
  manual: [string, boolean][];
}

export type LiveSession = { win: string; wid: string; wt: string };

export const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The session's TMPDIR, made fresh on the host at each start; a sidecar, so nothing in it shows in the clone. */
export const tmpHome = (wt: string) => `${wt}.tmpdir`;

// Codex caps a SessionEnd hook at 3 seconds and warns at anything longer.
export const nodeHooks = (command: string) => Object.fromEntries(["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop"].map((e) => [e, [{ hooks: [{ type: "command", command, timeout: e === "SessionEnd" ? 3 : 10 }] }]]));

export const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

// A session can flood its own dirs, and these lookups run on the runner's event loop.
const MAX_ENTRIES = 10_000;
const MAX_HEADS = 100;
const MAX_HEAD_LINES = 1000;

// Hand-walked: Bun's recursive readdir follows symlinked dirs, so a planted link could loop or walk the whole disk.
export function files(roots: string | string[], ext: string, recursive = false): string[] {
  const dirs = [roots].flat();
  const out: string[] = [];
  let seen = 0;
  for (const dir of dirs)
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (++seen > MAX_ENTRIES) return out;
        const p = join(dir, e.name);
        if (recursive && e.isDirectory()) dirs.push(p);
        else if (e.isFile() && e.name.endsWith(ext)) out.push(p);
      }
    } catch {}
  return out;
}

export const jsonl = (roots: string | string[], recursive = false) => files(roots, ".jsonl", recursive);

const prim = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const KEYS = ["command", "cmd", "file_path", "path", "pattern", "url", "query", "skill", "description", "prompt"];

export function argSummary(input: unknown): string {
  if (typeof input === "string") {
    const s = input;
    try {
      input = JSON.parse(s);
    } catch {
      return clean(s, 120);
    }
  }
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const k = KEYS.find((k) => o[k] !== undefined);
    const v = k ? o[k] : o;
    return clean(typeof v === "string" ? v : Array.isArray(v) ? v.map(prim).join(" ") : JSON.stringify(v), 120);
  }
  return clean(String(input ?? ""), 120);
}

export const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === "string" ? b.text : "")).join(" ") : "");

const TAIL_CHUNK = 256 * 1024;
const TAIL_MAX = 16 * TAIL_CHUNK;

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

export function fdCwd(fd: number, cwdOf: Agent["cwd"], nested?: Agent["nested"]) {
  const buf = Buffer.alloc(TAIL_CHUNK);
  for (const l of buf.toString("utf8", 0, readSync(fd, buf, 0, TAIL_CHUNK, 0)).split("\n", MAX_HEAD_LINES))
    try {
      const o = JSON.parse(l);
      if (nested?.(o)) return;
      const c = cwdOf(o);
      if (typeof c === "string") return c;
    } catch {}
}

export const recent = (paths: string[], since: number) =>
  paths
    .map((p) => ({ p, m: mtime(p) ?? -1 }))
    .filter((x) => x.m >= since)
    .sort((a, b) => b.m - a.m)
    .slice(0, MAX_HEADS)
    .map((x) => x.p);

// A store's dir name can collide (a-b vs a.b) or hold every cwd, so transcripts are matched on the recorded cwd.
export const ownedTranscript = (a: Agent, wt: string, home: string, since: number) =>
  recent(a.transcripts(wt, home), since).find((p) => withFile(p, (fd) => fdCwd(fd, a.cwd, a.nested)) === wt);

/** The bytes from the start of a line at or after `pos` to `size`: the last TAIL_CHUNK, or up to TAIL_MAX when lines too long for one, as a screenshot's, fill it. */
export function lastLines(fd: number, size: number, pos = 0): { from: number; bytes: Buffer } | undefined {
  for (let span = TAIL_CHUNK; ; span *= 2) {
    const at = Math.max(pos, size - span - 1);
    const buf = Buffer.alloc(size - at);
    const b = buf.subarray(0, readSync(fd, buf, 0, buf.length, at));
    const skip = at > pos ? b.indexOf(10) + 1 : 0;
    let short = 0;
    for (let i = skip, nl; (nl = b.indexOf(10, i)) >= 0; i = nl + 1) if (nl - i < TAIL_CHUNK) short += nl - i;
    if (at > pos && short < TAIL_CHUNK / 4 && span < TAIL_MAX) continue;
    return at > pos && !skip ? undefined : { from: at + skip, bytes: b.subarray(skip) };
  }
}

export function readTail(a: Agent, wt: string, since: number): { records: any[]; mtimeMs: number } | undefined {
  const p = ownedTranscript(a, wt, "", since);
  if (!p) return undefined;
  let own: string;
  try {
    const [storeHome, sub] = a.store(wt);
    own = join(realpathSync(storeHome), sub) + "/";
  } catch {
    return undefined;
  }
  // One open: where the fd really points and what it records, so a dir swapped in after the lookup is refused.
  return withFile(p, (fd, st) => {
    if (!realpathSync(fdPath(fd)).startsWith(own) || fdCwd(fd, a.cwd, a.nested) !== wt) return undefined;
    const last = lastLines(fd, st.size);
    if (!last) return undefined;
    const records = last.bytes
      .toString("utf8")
      .split("\n")
      .reverse()
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
    return { records, mtimeMs: st.mtimeMs };
  });
}

export function openTool(a: Agent, wt: string, since: number): ToolCall | undefined {
  if (!a.toolEvents) return undefined;
  const tail = readTail(a, wt, since);
  if (!tail) return undefined;
  const open = new Map<string, { name: string; since: number | null; msgId?: string }>();
  let seq = 0;
  for (let i = tail.records.length - 1; i >= 0; i--) {
    for (const e of a.toolEvents(tail.records[i])) {
      if (e.kind === "open") {
        open.set(e.id || `#${seq++}`, { name: clean(e.name, 40) || "tool", since: e.at ?? tail.mtimeMs, msgId: e.msgId });
      } else if (e.kind === "close") {
        if (e.id !== undefined) open.delete(e.id);
        else open.clear();
      } else if (e.exceptMsgId) {
        for (const [k, v] of open) if (v.msgId !== e.exceptMsgId) open.delete(k);
      } else {
        open.clear();
      }
    }
  }
  const first = open.values().next().value;
  return first && { name: first.name, since: first.since };
}

export function withOpenTool(a: Agent, live: Live | undefined, wt: string, since: number): Live | undefined {
  if (live && live.state !== "unknown" && live.state !== "working") return live;
  const tool = openTool(a, wt, since);
  if (!tool) return live;
  if (!live || live.state === "unknown") return { state: "working", since: tool.since, waitingFor: null, tool };
  return { ...live, since: live.since ?? tool.since, tool };
}
