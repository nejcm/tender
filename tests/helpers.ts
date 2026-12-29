import type { Row } from "../src/ui/status";
import { afterEach, beforeEach, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, type Stats, statSync, symlinkSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeDir } from "../src/agents/claude";
import { CLAUDE_TOKEN, CREDENTIALS } from "../src/agents/claude/auth";
import type { AgentName } from "../src/agents";
import { parseConfig } from "../src/config/config";
import { forgeOf } from "../src/forges";
import { HOST_LOGIN } from "../src/forges/forge";
import { canonCache, labelCache, lookupFailed } from "../src/forges/github";
import { hatchCache } from "../src/review/merge";
import { configCache } from "../src/config/repo-config";
import { type Adapter, register, type SourceBase } from "../src/trackers";
import { INTAKE, PHASES, type AutoMerge, type Config, type FullTracker, type GitHubSource, type HubTracker, type Io, type IntakeRule, type Session, type Source, type LinearSource, type Ticket, type TicketComment, type Tracker } from "../src/types";
import { TENDER_DIR, GIT, hasLabel, procStat, rmTree, warned } from "../src/util";
import { maxFindingsOf, repoDir } from "../src/config/config";
import { hubFile, memoryDb, openHubDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { gate } from "../src/hub/gate";
import { createIdentity, HubError, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { apply, readBlockers } from "../src/hub/intake";
import { drain, enqueue, mirror, notifyOwners, type Route } from "../src/hub/outbox";
import { claim, claimNext, exited, findTask, propose, report } from "../src/hub/tasks";
import { intake, intakeState, reportResult } from "../src/hub/intake-rules";
import { parseJudgeResult, parseResult } from "../src/intake-protocol";
import { type BoardTask, INTAKE_KIND } from "../src/protocol";
import { runTask } from "../src/session/intake";
import { launcher } from "../src/session/launcher";
import { judgeRule } from "../src/judge";
import { guardrails } from "../src/guardrail";
import { triage } from "../src/triage";
import { LOCAL_HUB } from "../src/node/client";
import type { GithubApp } from "../src/forges/github/app";
import { forward, openNodeDb } from "../src/node/client";
import { type Worker, worker } from "../src/node/worker";
import { call } from "../src/node/cli";
import type { Grant } from "../src/node/tender";
import { pass } from "../src/pass";
import { worktreeIds } from "../src/session/windows";
import type { liveStates } from "../src/session/question";

// Inside a nono sandbox, such as a tender session's: no nested nono, tmux socket, pty or /dev/shm.
export const IN_NONO = !!process.env.NONO_CAP_FILE;
// A user namespace that maps no root, as nono's `linux.isolate` makes, shows `/` as nobody's, so the plugin trust walk rightly refuses every path.
export const ROOT_UNMAPPED = ![0, process.getuid!()].includes(statSync("/").uid);

export let root: string;
export const CODEX_FEATURES = readFileSync(join(import.meta.dir, "fixtures/codex-features-0.174.txt"), "utf8");
export const FAKE_API_KEY = "sk-test-host-credential-only";
const agyStep = (step: object) => ({ event: "step_update", step_update: { conversation_id: "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e", ...step } });
const AGY_USAGE = { input_tokens: 1604, output_tokens: 272, thinking_tokens: 206, cache_read_tokens: 0, total_tokens: 1876 };
/** agy 1.6.4's answer to the judge argv, captured, its ids and paths replaced and its `tools` cut (every tool agy has, whatever the agent file lists): `over` changes the `result`, `steps` go in before the answer's. */
export const agyJudge = (answer: unknown, over: object = {}, steps: object[] = []) =>
  [
    { event: "init", conversation_id: "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e", init: { model: "gemini-4-hydrogen-low", cwd: "/d/cwd", agent: "tender-judge", tools: ["finish", "manage_task", "run_command"], permission_mode: "request-review", json_schema: {}, expanded_commands: [{ name: "plan", type: "system" }] } },
    agyStep({ step_index: 0, state: "DONE", step_type: "user_input" }),
    ...steps.map(agyStep),
    ...(answer === undefined ? [] : [agyStep({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: `${JSON.stringify(answer)}\n`, duration_seconds: 3.006061, usage: AGY_USAGE }), agyStep({ step_index: 2, state: "DONE", step_type: "finish", duration_seconds: 0.411213 })]),
    { event: "result", result: { conversation_id: "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e", status: "SUCCESS", response: answer === undefined ? "" : `${JSON.stringify(answer)}\n`, duration_seconds: 3.025901, num_turns: 1, ...(answer !== undefined && { structured_output: answer }), json_schema: {}, usage: AGY_USAGE, ...over } },
  ].map((e) => `${JSON.stringify(e)}\n`).join("");
export const CLI_TIMEOUT = 30_000;
export function fakeApiKey(agent: AgentName) {
  const dir = join(root, `.${agent}-tender`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "api-key");
  writeFileSync(path, FAKE_API_KEY, { mode: 0o600 });
  return path;
}

export function tenderFixture() {
  const dir = join(root, ".fixture-tender");
  if (!existsSync(dir)) cpSync(join(TENDER_DIR, "nono"), join(dir, "nono"), { recursive: true });
  return dir;
}
const PERL_FLOCK = ["perl", "-MFcntl=:flock", "-e", 'open(my $f, -d $ARGV[0] ? "<" : ">>", $ARGV[0]) or die $!; flock($f, eval $ARGV[1]) or exit 1; $| = 1; print "held\\n"; $ARGV[2] ? system $ARGV[2] : <STDIN>'];
/** Another process's flock on `file`, taken by perl, which macOS and Linux both have, so tender's own lock code is never its own witness; held while `sh` runs, else until the release this answers. */
export async function flockHolder(file: string, shared = false, sh = "") {
  const p = Bun.spawn([...PERL_FLOCK, file, shared ? "LOCK_SH" : "LOCK_EX", sh], { stdin: "pipe", stdout: "pipe" });
  expect(new TextDecoder().decode((await p.stdout.getReader().read()).value)).toBe("held\n");
  return async () => {
    p.kill("SIGKILL");
    await p.exited;
  };
}
/** Whether another process could lock `file` now. */
export const flockFree = (file: string, shared = false) => Bun.spawnSync([...PERL_FLOCK, file, `LOCK_NB | ${shared ? "LOCK_SH" : "LOCK_EX"}`, "exit"]).exitCode === 0;
/** For a test's shell scripts: `setsid`, which macOS lacks. */
export const SETSID = "perl -MPOSIX=setsid -e 'setsid; exec @ARGV'";
/** A runnable copy of tender's checkout, so a test can put a tender.json in one; answers its real path, as a child run there reports it. */
export function checkoutCopy() {
  const dir = join(root, "tender");
  for (const f of ["src", "scripts", "tender.ts", "package.json"]) cpSync(join(TENDER_DIR, f), join(dir, f), { recursive: true });
  for (const d of ["node_modules", "nono", "profile", "prompts"]) symlinkSync(join(TENDER_DIR, d), join(dir, d));
  return realpathSync(dir);
}
export const fakePark = (calls: string[] = []) => async (key: string, id: string) => void calls.push(`${key}/${id}`);
export const fakeHeld = async (open: () => Promise<unknown>) => (await open(), true);
export let repoFiles: Record<string, string> = {};
export let baseSha = "a".repeat(40);
export const setBaseSha = (sha: string) => void (baseSha = sha);
// Called per test file: bun shares this module across files, so top-level hooks would only bind to the first.
/** A Claude session record for this test process, as Claude writes it under `<dir>/sessions`. */
export function session(dir: string, o: object) {
  const procStart = procStat(process.pid).start;
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, procStart, kind: "interactive", startedAt: 1, ...o }));
}

export const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof HubError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "accepted";
};
/** What `f` answers, failing if it took a second: work that should take milliseconds. */
export const fast = async <T>(f: () => T | Promise<T>) => {
  const t = performance.now();
  const r = await f();
  expect(performance.now() - t).toBeLessThan(1000);
  return r;
};
export const plan = (db: Database, sql: string) => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n");
export const greenCheck = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
export const FAKE_TOKEN = `ghp_${"A1b2".repeat(9)}`;

// Stores the tests and hub fakes open, closed after each test so their fds never pile up until a GC, and the workers on them.
const closers: (() => void)[] = [];
export const closeStores = () => {
  for (const close of closers.splice(0)) close();
};

export const nodeStore = (file: string) => {
  const d = openNodeDb(file);
  closers.push(() => d.close());
  return d;
};

export const nodeWorker = (...args: Parameters<typeof worker>) => {
  const w = worker(...args);
  closers.unshift(() => w.close());
  return w;
};

export function useTempRoot() {
  beforeEach(() => {
    // macOS's temp dir is behind a symlink, and tender reports real paths.
    root = realpathSync(mkdtempSync(join(tmpdir(), "tender-test-")));
    mkdirSync(join(root, ".claude-tender"));
    writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, CREDENTIALS), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 7 * 86_400_000, scopes: ["user:inference"] } }));
    canonCache.clear();
    lookupFailed.clear();
    labelCache.clear();
    configCache.clear();
    hatchCache.clear();
    warned.clear();
    repoFiles = {};
    baseSha = "a".repeat(40);
  });
  afterEach(() => {
    closeStores();
    rmSync(root, { recursive: true, force: true });
    process.env.PATH = PATH;
  });
}

const PATH = process.env.PATH;
export const inode = (s: Stats) => `${s.dev}:${s.ino}`;
/** Each open descriptor's file, pipe or socket. */
export const openFds = () => readdirSync("/dev/fd").flatMap((fd) => {
  try {
    return [inode(fstatSync(Number(fd)))];
  } catch {
    return [];
  }
});

/** `args` as `service --print` writes them. */
export const unitArgs = (...args: string[]) => (process.platform === "darwin" ? args.map((a) => `<string>${a}</string>`).join("") : args.map((a) => `"${a}"`).join(" "));

export function onPath(...names: string[]) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const n of names) writeFileSync(join(bin, n), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  return bin;
}

export function cliInLoginStore(name: string) {
  const bin = onPath(name);
  const store = join(root, ".antigravity-tender/login");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "secret"), "private", { mode: 0o700 });
  symlinkSync(join(store, "secret"), join(root, name));
  process.env.PATH = `${bin}:${root}`;
  return store;
}

export const gh = (c: Config = config()) => c.sources[0] as GitHubSource;
export const lin = (c: Config, i = 0) => c.sources[i] as LinearSource;
export const src = (over: object = {}) => ({ name: "web", tracker: "github", ...over });
export const NODE = { hub: "http://hub", token: "file:node.token" };
export const BARE = { hub: undefined, runner: { ...NODE, maxConcurrent: 1 } };
/** `undefined` in `over` drops a section. */
export const raw = (over: Record<string, any> = {}) => {
  const r: Record<string, any> = { host: "box", workspaceRoot: root, reposRoot: join(root, "repos"), defaults: { sandbox: "nono" }, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [src()] }, runner: {} };
  for (const [k, v] of Object.entries(over)) r[k] = (k === "hub" || k === "runner") && v?.constructor === Object ? { ...r[k], ...v } : v;
  return r;
};
export const config = (over: object = {}): Config => parseConfig(raw(over), TENDER_DIR);
export const web = (c: Config) => c.repos["acme/web"]!;
export const ticket = (n: number, repo = "acme/web"): Ticket => ({ id: `gh-${n}`, ref: String(n), title: `Fix thing ${n}`, body: "body; rm -rf ~ $(whoami)", url: `https://x/${n}`, repo });

export function fakeTracker(s: { ready?: Ticket[]; inProgress?: Ticket[]; inReview?: Ticket[]; done?: string[]; canceled?: string[]; deleted?: string[]; readyToMerge?: boolean; markers?: Record<string, string>; markerTickets?: Record<string, { url: string; body: string; own: boolean }[]>; views?: Record<string, { title?: string; body?: string; labels?: string[]; open?: boolean; authorId?: string }>; blocked?: Record<string, string[] | Error>; comments?: Record<string, TicketComment[]>; recent?: Awaited<ReturnType<NonNullable<Tracker["listRecent"]>>> }) {
  const calls: string[] = [];
  const own: TicketComment[] = [];
  const subs: { ref: string; title: string; body?: string }[] = [];
  const asked: string[] = [];
  const tr: FullTracker & HubTracker = {
    describe: () => "fake",
    listInProgress: async () => s.inProgress ?? [],
    listInReview: async () => s.inReview ?? [],
    closed: async (id, repo) => {
      const has = (l?: string[]) => (l ?? []).some((d) => d === id || d === `${repo}#${id}`);
      return has(s.canceled) ? "canceled" : has(s.deleted) ? "deleted" : has(s.done) ? "done" : undefined;
    },
    claim: async (t) => void calls.push(`claim ${t.id}`),
    toReview: async (t, note, go) => {
      await go?.();
      calls.push(`review ${t.id} ${note}`);
      for (const x of s.inReview ?? []) if (x.id === t.id) x.readyToMerge = undefined;
    },
    ...(s.readyToMerge && {
      toReadyToMerge: async (t: Ticket, note: string) => {
        calls.push(`ready ${t.id} ${note}`);
        for (const x of s.inReview ?? []) if (x.id === t.id) x.readyToMerge = true;
      },
    }),
    done: async (t) => void calls.push(`done ${t.id}`),
    park: async (t, go) => {
      await go?.();
      calls.push(`park ${t.id}`);
      for (const x of [...(s.inProgress ?? []), ...(s.inReview ?? [])]) if (x.id === t.id) x.labels = [...(x.labels ?? []), "needs-human"];
    },
    parked: async (t) => [...(s.inProgress ?? []), ...(s.inReview ?? [])].some((x) => x.id === t.id && hasLabel(x.labels, "needs-human")),
    comment: async (t, b) => {
      // A real adapter adds the prefix itself.
      if (b.startsWith("tender: ")) throw new Error(`comment already prefixed: ${b}`);
      calls.push(`comment ${t.id} ${b}`);
      const c = { id: `c-${calls.length}`, body: b, createdAt: new Date().toISOString(), author: "tender" };
      if (s.comments) (s.comments[t.id] ??= []).push(c);
      else own.push(c);
    },
    comments: async (t) => s.comments?.[t.id] ?? [],
    ownComments: async (t, since) => [...own, ...(await tr.comments(t, since))],
    createPhase: async (t, title, body, go) => (go?.(), calls.push(`create ${t.id} ${title}`), subs.push({ ref: `sub-${calls.length}`, title, body }), `sub-${calls.length}`),
    createTicket: async (t, title, body, go) => (go?.(), calls.push(`file ${t.id} ${title} | ${body}`), `https://x/acme/web/issues/${calls.length}`),
    fileTicket: async (target, title, body, labels, go) => (go?.(), calls.push(`intake ${target.repo} ${title} [${labels}] | ${body}`), `https://github.com/${target.repo}/issues/${100 + calls.length}`),
    findMarker: async (_target, m) => s.markers?.[m],
    markerTickets: async (target, m) => {
      const url = s.markerTickets?.[m] ? undefined : await tr.findMarker(target, m);
      return s.markerTickets?.[m] ?? (url ? [{ url, body: m, own: true }] : []);
    },
    reopen: async (t) => void calls.push(`reopen ${t.id}`),
    view: async (t) => ({ title: `Ticket ${t.id}`, body: "body", labels: [], open: true, authorId: t.authorId, ...s.views?.[t.id] }),
    blockers: async (t) => {
      asked.push(t.id);
      const b = s.blocked?.[`${t.repo}#${t.id}`] ?? s.blocked?.[t.id] ?? [];
      if (b instanceof Error) throw b;
      return b;
    },
    addLabels: async (t, labels) => void calls.push(`label ${t.id} [${labels}]`),
    removeLabels: async (t, labels) => void calls.push(`unlabel ${t.id} [${labels}]`),
    ...(s.recent && { listRecent: async (t: Ticket) => (calls.push(`recent ${t.id}`), s.recent!) }),
    listPhases: async () => subs.map((x) => ({ body: "", ...x })),
    setPhase: async (_t, ref, st) => void calls.push(`set ${ref} ${st}`),
  };
  return { tr, calls, subs, asked, ready: () => s.ready ?? [] };
}

const OPTIONAL: string[] = [...PHASES, ...INTAKE, "ownComments", "createTicket", "blockers", "toReadyToMerge", "linkPr", "removeLabels", "listRecent", "markerTickets"];
export const requiredOnly = (tr: Tracker): Tracker => Object.fromEntries(Object.entries(tr).filter(([k]) => !OPTIONAL.includes(k))) as unknown as Tracker;

export type OddSource = SourceBase & { space: string };
const oddRef = (n: string, repo?: string): Ticket => ({ id: `odd-${n}`, ref: `r${n}`, externalId: `ODD-${n}`, title: "", body: "", url: `https://odd.example/t?key=ODD-${n}`, repo });
export const oddTicket = (n: number, repo = "acme/web"): Ticket => ({ ...oddRef(String(n), repo), title: `Odd ${n}`, body: "odd body" });
/** Shaped like none of the built-ins, with no optional capabilities beyond parsing, making and URL recovery. */
export function oddAdapter(tr: Tracker = requiredOnly(fakeTracker({}).tr)): Adapter<OddSource> {
  return {
    apiVersion: 1,
    system: "odd",
    parse: (raw, at, check) => (check(typeof raw.space === "string" && raw.space, `${at}.space: non-empty string`), { space: raw.space as string }),
    parseRepo: (raw, at, check) => (check(typeof (raw as any)?.space === "string", `${at}.space: string`), { spaceKey: String((raw as any)?.space).toUpperCase() }),
    make: () => tr,
    ticket: (_s, externalId) => {
      const n = /^ODD-(\d+)$/.exec(externalId)?.[1];
      return n ? oddRef(n) : undefined;
    },
    ownsId: (id) => /^odd-\d+$/i.test(id),
    fromUrl: (_s, url, repo) => {
      const n = /^https:\/\/odd\.example\/t\?key=ODD-(\d+)$/.exec(url)?.[1];
      return n ? oddRef(n, repo) : undefined;
    },
    label: (t) => t.id.toUpperCase(),
    escape: (text) => text.replaceAll("NEEDLE", "[odd escaped]"),
    secretEnv: ["ODD_TOKEN", "ODDHOOK_KEY"],
  };
}
/** Runs `f` with the odd adapter registered, making `tr`. */
export async function withOdd<T>(f: () => T | Promise<T>, tr?: Tracker): Promise<T> {
  const off = register(oddAdapter(tr));
  try {
    return await f();
  } finally {
    off();
  }
}

const cleanDiff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+ok()\n";
export function fakeIo(respond: (argv: string[], opts?: Parameters<Io["run"]>[3]) => { code?: number; out?: string; err?: string } | undefined = () => undefined, dry = false) {
  const cmds: string[] = [];
  const logs: string[] = [];
  const io: Io = {
    dry,
    home: root,
    sleep: async () => {},
    fetch: (() => Promise.reject(new Error("no network"))) as any,
    log: (m) => logs.push(m),
    run: async (full, _cwd, _secs, opts) => {
      if (full[0] === "git" && full.slice(0, GIT.length).join("\0") !== GIT.join("\0")) throw new Error(`git without the GIT prefix: ${full.join(" ")}`);
      const auth = forgeOf().gitAuth;
      const authed = full[0] === "git" && full.slice(GIT.length, GIT.length + auth.length).join("\0") === auth.join("\0");
      const argv = full[0] === "git" ? ["git", ...full.slice(GIT.length + (authed ? auth.length : 0))] : full;
      if (argv[0] === "git" && authed !== (argv[1] === "-C" && ["fetch", "ls-remote"].includes(argv[3]!))) throw new Error(`git to the remote must carry the forge's auth args, and only it: ${full.join(" ")}`);
      cmds.push(argv.join(" "));
      // This one really runs, below.
      const deletes = argv.join("\0") === rmTree(argv.at(-1)!).join("\0");
      if (deletes && !`${realpathSync(dirname(argv.at(-1)!))}/`.startsWith(`${root}/`)) throw new Error(`a test may delete only inside its temp root: ${full.join(" ")}`);
      const r: { code?: number; out?: string; err?: string } =
        // Nobody types; the other `list-windows` answers a test gives are the windows' names.
        (argv[1] === "list-windows" && argv[2] === "-a" ? { out: "" } : respond(argv, opts)) ??
        (argv[1] === "repo" && argv[2] === "view" ? { out: JSON.stringify({ nameWithOwner: argv[3], defaultBranchRef: { name: "main" } }) } : (argv[0] === "bash" && argv[2]!.includes("head -c") ? { out: cleanDiff } : undefined) ?? gitTree(argv) ?? (argv[5] === "--git-common-dir" ? { out: join(realpathSync(argv[2]!), ".git") + "\n" } : argv[4] === "get-url" ? { out: "https://github.com/acme/web.git\n" } : {}));
      if (argv[1] === "repo" && argv[2] === "clone" && !r.code) mkdirSync(argv[4]!, { recursive: true });
      if (argv[0] === "git" && argv[5] === "clone" && !r.code) mkdirSync(join(argv.at(-1)!, ".git"), { recursive: true });
      if (deletes && !r.code) r.code = Bun.spawnSync(argv).exitCode;
      return { code: r.code ?? 0, out: r.out ?? "", err: r.err ?? (r.code ? "boom" : "") };
    },
  };
  return { io, cmds, logs };
}

const oid = (name: string) => Buffer.from(name).toString("hex").padEnd(40, "0");
function gitTree(argv: string[]): { code?: number; out?: string; err?: string } | undefined {
  if (argv[0] !== "git") return;
  if (argv[3] === "rev-parse" && argv.at(-1)?.endsWith("^{commit}")) return { out: `${baseSha}\n` };
  if (argv[3] === "ls-tree" && argv[4] !== "-r") return { out: Object.keys(repoFiles).length ? `040000 tree ${oid(".tender")}\t.tender\0` : "" };
  if (argv[3] === "ls-tree") return { out: Object.entries(repoFiles).map(([n, t]) => `100644 blob ${oid(n)} ${Buffer.byteLength(t)}\t.tender/${n}\0`).join("") };
  if (argv[3] === "cat-file") return { out: Object.entries(repoFiles).find(([n]) => oid(n) === argv[5])?.[1] };
}

export async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
/** The HOME for a live nono script: nono grants a bun in `$HOME/.bun`, so under a scratch HOME one that links to the real `.bun`. */
export function bunHome() {
  const bun = dirname(dirname(realpathSync(process.execPath)));
  const linked = join(homedir(), ".bun");
  if (basename(bun) !== ".bun" || (existsSync(linked) && realpathSync(linked) === bun)) return homedir();
  const home = join(root, "bun-home");
  mkdirSync(home);
  symlinkSync(bun, join(home, ".bun"));
  return home;
}
export const withLinearKey = <T>(fn: () => Promise<T>) => withEnv({ LINEAR_API_KEY: "k" }, fn);
export const SESSION_SECRETS = { LINEAR_API_KEY: "k", ANTHROPIC_API_KEY: "k", NPM_TOKEN: "k" };
export const repoSecret = { NPM_TOKEN: { file: "/dev/null", url: "https://registry.npmjs.org" } };
export const liveCheckoutEnv = (e?: Record<string, string>) => expect([e?.PATH, e?.GIT_NO_LAZY_FETCH, e?.GIT_ALLOW_PROTOCOL, e?.LINEAR_API_KEY, e?.ANTHROPIC_API_KEY, e?.NPM_TOKEN]).toEqual([process.env.PATH, process.env.GIT_NO_LAZY_FETCH, process.env.GIT_ALLOW_PROTOCOL, undefined, undefined, undefined]);
export const noSessionSecrets = (e?: Record<string, string>) => expect([e?.GIT_NO_LAZY_FETCH, e?.GIT_ALLOW_PROTOCOL, e?.LINEAR_API_KEY, e?.ANTHROPIC_API_KEY, e?.NPM_TOKEN]).toEqual(["1", "", undefined, undefined, undefined]);

export const worktree = (id: string, source = "tender", repo = "acme/web") => {
  mkdirSync(join(root, repo, id), { recursive: true });
  if (!existsSync(join(root, repo, id, ".git"))) mkdirSync(join(root, repo, id, ".git"));
  writeFileSync(join(root, repo, `${id}.source`), source);
  if (!existsSync(join(root, repo, `${id}.agent`))) writeFileSync(join(root, repo, `${id}.agent`), "claude");
  hostLogin(join(root, repo, id));
};
/** The token file a start leaves beside clone `wt` when the hub has no GitHub App. */
export const hostLogin = (wt: string) => {
  mkdirSync(dirname(wt), { recursive: true });
  if (!existsSync(`${wt}.ghtoken`)) writeFileSync(`${wt}.ghtoken`, HOST_LOGIN, { mode: 0o600 });
};
/** `launcher` on the host's gh login, for a clone path that exists only in the script. */
export const hostLauncher = (...[l, wt, ...rest]: Parameters<typeof launcher>) => {
  const at = mkdtempSync(join(root, "launcher-"));
  hostLogin(join(at, wt));
  return launcher(l, join(at, wt), ...rest).replaceAll(at, "");
};
export const claudeFile = (wt: string, name: string, ...lines: string[]) => {
  const cd = claudeDir(wt);
  mkdirSync(cd, { recursive: true });
  writeFileSync(join(cd, name), [JSON.stringify({ type: "user", cwd: wt }), ...lines, ""].join("\n"));
  return join(cd, name);
};
export const writePhases = (id: string, phases: unknown) => {
  worktree(id);
  mkdirSync(join(root, "acme/web", id, ".tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web", id, ".tender/run/phases.json"), typeof phases === "string" ? phases : JSON.stringify(phases));
};
export const mirrors = (id: string) => writeFileSync(join(root, "acme/web", `${id}.type`), JSON.stringify({ name: "planned", instructions: "planned.md", mirrorPhases: true }));
export const phase = (key: string, status: unknown, over: object = {}) => ({ key, title: `Do ${key}`, body: "b", status, ...over });

// Activity defaults to now: a window with recent output, so never idle.
export const windowsOut = (names: string[], at = Math.floor(Date.now() / 1000)) => ({ out: names.map((n, i) => `@${i} ${at} ${n}`).join("\n") });
export const prBranch = (a: string[]) => (a[1] === "api" && a[2]?.includes("/pulls?head=") ? decodeURIComponent(/head=[^:]+:([^&]+)/.exec(a[2])![1]!) : undefined);
export const prRows = (...urls: string[]) => ({ out: JSON.stringify(urls.map((html_url) => ({ html_url, state: "open", merged_at: null, head: { repo: { full_name: "acme/web" } }, base: { repo: { full_name: "acme/web" } } }))) });
export const listsFiles = (a: string[]) => a[1] === "api" && (a[2] === "--paginate" ? !!a[3]?.includes("/files?") : !!a[2]?.includes("/compare/"));
export const noPr = (argv: string[]) => (argv[1] === "pr" || prBranch(argv) ? { out: "[]" } : undefined);

export const two = (over: object = {}) =>
  config({ runner: { maxConcurrent: 4 }, repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), ...over }], hub: { sources: [src({ name: "gh" }), src({ name: "lin", tracker: "linear", team: "ENG" })] } });

export const statusRow = (over: Partial<Row> = {}): Row => ({
  id: "PER-1",
  repo: "acme/web",
  agent: "claude",
  type: null,
  session: "running",
  state: "working",
  stateSince: null,
  waitingFor: null,
  tool: null,
  startedAt: null,
  runtimeMs: 3_600_000,
  idleMs: 5_000,
  phases: { done: 1, total: 3, items: [{ key: "a", title: "Do a", status: "done", startedAt: null, endedAt: null }, { key: "b", title: "Do b", status: "in-progress", startedAt: null, endedAt: null }, { key: "c", title: "Do c", status: "todo", startedAt: null, endedAt: null }] },
  pr: "https://github.com/acme/web/pull/4",
  merge: null,
  parked: null,
  kept: null,
  closed: null,
  reason: null,
  failure: null,
  transcript: null,
  window: "@1",
  ...over,
});

/** The tracker secret names, spelled out so tests do not mirror `TRACKER_SECRETS`. */
export const SECRETS = ["LINEAR_API_KEY", "JIRA_EMAIL", "JIRA_API_TOKEN", "GITHUB_WEBHOOK_SECRET", "LINEAR_WEBHOOK_SECRET", "PLANE_API_KEY", "PLANE_WEBHOOK_SECRET", "CLICKUP_API_KEY", "CLICKUP_WEBHOOK_SECRET"];

export async function envOf(match: (argv: string[]) => boolean, fn: (io: Io) => Promise<unknown>, io: Io) {
  const prev = SECRETS.map((k) => [k, process.env[k]] as const);
  for (const k of SECRETS) process.env[k] = "s3cret";
  const seen: Record<string, string>[] = [];
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => (match(argv) && seen.push({ ...(opts?.env ?? (process.env as Record<string, string>)) }), run(argv, cwd, secs, opts));
  try {
    await fn(io);
  } finally {
    for (const [k, v] of prev) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  return seen;
}

/** Linear's marker search over `nodes`, one page of 100, read as the user `lin-bot`. */
export const linearMarkers = (nodes: { url: string; description: string; creator: { id: string } | null }[]) =>
  (async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("viewer")) return Response.json({ data: { viewer: { id: "lin-bot" } } });
    const hit = nodes.filter((n) => n.description.includes(variables.m)).map(({ creator, ...n }) => (query.includes("creator { id }") ? { ...n, creator } : n));
    return Response.json({ data: { issues: { nodes: hit.slice(0, 100), pageInfo: { hasNextPage: hit.length > 100 } } } });
  }) as unknown as typeof fetch;

export const PLANE = "https://plane.acme.test";
export const PLANE_PID = "00000000-0000-4000-8000-0000000000aa";
export const PLANE_BOT = "00000000-0000-4000-8000-0000000000b0";
const planeUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const PLANE_AUTHOR = "00000000-0000-4000-8000-0000000000c1";
export type PlaneItem = { seq: number; creator?: string; name?: string; description_html?: string; labels?: string[]; assignees?: string[]; state?: string; priority?: string; updated_at?: string; project?: string; blockedBy?: number[] };
export type PlaneNote = { id: string; comment_html: string; created_at: string; actor: string; updated_by?: string };
const PLANE_STATES = [["Backlog", "backlog"], ["Todo", "unstarted"], ["In Progress", "started"], ["In Review", "started"], ["Ready to merge", "started"], ["Done", "completed"], ["Cancelled", "cancelled"]].map(([name, group], i) => ({ id: `st-${i}`, name: name!, group: group! }));

export type CommentNode = { id: string; lastEditedAt: string | null; author: object; editor: object | null };
/** `gh api graphql` over comment `nodes` by id; an unknown id fails the whole call, as gh does. */
export function commentNodes(argv: string[], nodes: CommentNode[]) {
  const ids = argv.flatMap((a) => (a.startsWith("ids[]=") ? a.slice(6) : []));
  const lost = ids.find((id) => !nodes.some((n) => n.id === id));
  return lost ? { code: 1, err: `gh: Could not resolve to a node with the global id of '${lost}'` } : { out: JSON.stringify(ids.map((id) => nodes.find((n) => n.id === id))) };
}

/** A Plane v1 API as v1.5.1 answers it, over `items` (labels and states by name), with every request in `reqs`. */
export function planeWorld(items: PlaneItem[], notes: Record<number, PlaneNote[]> = {}, users: Record<string, string> = { [PLANE_BOT]: "tender" }) {
  const reqs: { method: string; path: string; body?: any }[] = [];
  const { io, logs } = fakeIo();
  const state = { down: false };
  const labels = new Map([["agent", "lb-agent"], ["needs-human", "lb-needs-human"]]);
  const links: Record<number, string[]> = {};
  const nameOf = (id: string) => [...labels].find(([, v]) => v === id)?.[0] ?? id;
  const st = (name = "Todo") => PLANE_STATES.find((s) => s.name === name)!;
  const user = (id: string) => ({ id, display_name: users[id] ?? id });
  const bean = (i: PlaneItem, expand: string[]) => ({
    id: planeUuid(i.seq),
    sequence_id: i.seq,
    name: i.name ?? `Fix ${i.seq}`,
    description_html: i.description_html ?? "<p>repo: acme/web</p>",
    priority: i.priority ?? "medium",
    updated_at: i.updated_at ?? "2026-11-28T10:00:00.000000Z",
    state: expand.includes("state") ? st(i.state) : st(i.state).id,
    labels: (i.labels ?? ["agent"]).map((n) => (expand.includes("labels") ? { id: labels.get(n) ?? n, name: n } : (labels.get(n) ?? n))),
    assignees: (i.assignees ?? []).map((a) => (expand.includes("assignees") ? user(a) : a)),
    project: expand.includes("project") ? { id: i.project ?? PLANE_PID, identifier: i.project ? "OPS" : "ENG" } : (i.project ?? PLANE_PID),
    created_by: i.creator ?? PLANE_AUTHOR,
  });
  const page = (all: object[], q: URLSearchParams) => {
    const per = Number(q.get("per_page") ?? 1000);
    const at = Number((q.get("cursor") ?? `${per}:0:0`).split(":")[1]);
    const results = all.slice(at * per, (at + 1) * per);
    return Response.json({ next_cursor: `${per}:${at + 1}:0`, next_page_results: all.length > (at + 1) * per, count: results.length, total_count: all.length, results });
  };
  const notFound = () => Response.json({ error: "The requested resource does not exist." }, { status: 404 });
  io.fetch = (async (url: string, init: any) => {
    const [path = "", query = ""] = url.replace(`${PLANE}/api/v1/`, "").split("?");
    const q = new URLSearchParams(query);
    const expand = (q.get("expand") ?? "").split(",");
    const body = init.body && JSON.parse(init.body);
    reqs.push({ method: init.method, path: query ? `${path}?${query}` : path, ...(body && { body }) });
    if (init.headers["X-API-Key"] !== "pk") return Response.json({ detail: "Given API token is not valid" }, { status: 401 });
    if (state.down) return Response.json({ error: "down" }, { status: 503 });
    if (path === "users/me/") return Response.json(user(PLANE_BOT));
    if (path === "workspaces/acme/projects/") return page([{ id: PLANE_PID, identifier: "ENG" }], q);
    const pp = `workspaces/acme/projects/${PLANE_PID}/`;
    if (path === `${pp}states/`) return page(PLANE_STATES, q);
    if (path === `${pp}labels/` && init.method === "GET") return page([...labels].map(([name, id]) => ({ id, name })), q);
    if (path === `${pp}labels/`) return Response.json({ error: "You don't have the required permissions." }, { status: 403 });
    if (path === `${pp}work-items/` && init.method === "GET") return page([...items].sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "")).map((i) => bean(i, expand)), q);
    if (path === `${pp}work-items/`) {
      const i: PlaneItem = { seq: 100 + items.length, name: body.name, description_html: body.description_html, labels: (body.labels ?? []).map(nameOf), state: "Backlog", creator: PLANE_BOT };
      items.push(i);
      return Response.json(bean(i, []), { status: 201 });
    }
    const byKey = /^workspaces\/acme\/work-items\/ENG-(\d+)\/$/.exec(path)?.[1];
    const [, pid, id, rest = ""] = /^workspaces\/acme\/projects\/([\w-]+)\/work-items\/([\w-]+)\/(.*)$/.exec(path) ?? [];
    const seq = byKey ?? (id && /^00000000-0000-4000-8000-(\d{12})$/.exec(id)?.[1]);
    const i = seq ? items.find((x) => x.seq === Number(seq) && (byKey || (x.project ?? PLANE_PID) === pid)) : undefined;
    if (!byKey && !id) return Response.json({ error: "Page not found." }, { status: 404 });
    if (!i || i.state === "archived") return notFound();
    if (rest === "" && init.method === "GET") return Response.json(bean(i, expand));
    if (rest === "" && init.method === "PATCH") {
      if (body.state) i.state = PLANE_STATES.find((s) => s.id === body.state)!.name;
      if (body.labels) i.labels = body.labels.map(nameOf);
      if (body.assignees) i.assignees = body.assignees;
      return Response.json(bean(i, []));
    }
    if (rest === "comments/" && init.method === "POST") {
      (notes[i.seq] ??= []).unshift({ id: `cm-${reqs.length}`, comment_html: body.comment_html, created_at: "2026-11-28T10:00:00.000000Z", actor: PLANE_BOT });
      return Response.json({ id: notes[i.seq]![0]!.id }, { status: 201 });
    }
    if (rest === "comments/") return page((notes[i.seq] ?? []).map((c) => ({ ...c, actor: expand.includes("actor") ? user(c.actor) : c.actor, created_by: c.actor })), q);
    if (rest === "links/" && init.method === "GET") return page((links[i.seq] ?? []).map((u, n) => ({ id: `ln-${n}`, url: u })), q);
    if (rest === "links/") {
      if (links[i.seq]?.includes(body.url)) return Response.json({ error: "URL already exists for this Issue" }, { status: 400 });
      (links[i.seq] ??= []).push(body.url);
      return Response.json({ id: "ln" }, { status: 201 });
    }
    if (rest === "relations/") return Response.json({ blocking: [], blocked_by: (i.blockedBy ?? []).map((n) => ({ project_id: items.find((x) => x.seq === n)?.project ?? PLANE_PID, issue_id: planeUuid(n) })), duplicate: [], relates_to: [] });
    return Response.json({ error: `unexpected ${init.method} ${path}` }, { status: 400 });
  }) as any;
  return { io, logs, reqs, state, links, uuid: planeUuid, writes: () => reqs.filter((r) => r.method !== "GET").length };
}

export const CU_TEAM = "9012345";
export const CU_SPACE = "90123456";
export const CU_LIST = "901234567";
export const CU_BOT = 81000001;
export const CU_AUTHOR = 81000002;
export type ClickUpTask = { n: number; creator?: number; custom?: string | null; name?: string; markdown?: string; tags?: string[]; assignees?: number[]; status?: string; priority?: number | null; updated?: number; space?: string; list?: string; parent?: number; dependsOn?: number[]; waitedOnBy?: number[] };
export type ClickUpNote = { id: string; text: string; date: number; user: number };
const CU_STATUSES = [["to do", "open"], ["in progress", "custom"], ["in review", "custom"], ["ready to merge", "custom"], ["complete", "closed"], ["canceled", "done"], ["shipped", "done"]].map(([status, type], i) => ({ id: `p-${i}`, status: status!, type: type!, orderindex: i }));
const cuId = (n: number) => `86a${n.toString(36)}`;

/** The ClickUp v2 API as its reference documents it, over `tasks` (status and tags by name), with every request in `reqs`. */
export function clickupWorld(tasks: ClickUpTask[], notes: Record<number, ClickUpNote[]> = {}, users: Record<number, string> = { [CU_BOT]: "tender" }) {
  const reqs: { method: string; path: string; body?: any }[] = [];
  const { io, logs } = fakeIo();
  const state = { down: false as false | number, listStatuses: undefined as string[] | undefined, folders: [] as { id: string; lists: { id: string; statuses: { status: string }[] }[] }[], created: 0 };
  const fields: Record<number, Record<string, string>> = {};
  const user = (id: number) => ({ id, username: users[id] ?? `u${id}` });
  const st = (name = "to do") => CU_STATUSES.find((s) => s.status === name)!;
  const closedType = (t: ClickUpTask) => ["done", "closed"].includes(st(t.status).type);
  const bean = (t: ClickUpTask, md: boolean) => ({
    id: cuId(t.n),
    custom_id: t.custom === undefined ? `ENG-${t.n}` : t.custom,
    name: t.name ?? `Fix ${t.n}`,
    description: (t.markdown ?? "repo: acme/web").replace(/\*\*/g, ""),
    ...(md && { markdown_description: t.markdown ?? "repo: acme/web" }),
    status: { id: st(t.status).id, status: st(t.status).status, type: st(t.status).type, color: "#000" },
    date_created: String(1764324000000 + t.n),
    date_updated: String(t.updated ?? 1764324000000),
    tags: (t.tags ?? ["agent"]).map((name) => ({ name, tag_fg: "#fff", tag_bg: "#000" })),
    assignees: (t.assignees ?? []).map(user),
    creator: { ...user(t.creator ?? CU_AUTHOR), color: "#000", email: "", profilePicture: null },
    priority: t.priority ? { id: String(t.priority), priority: ["", "urgent", "high", "normal", "low"][t.priority], color: "#f00", orderindex: String(t.priority) } : null,
    url: `https://app.clickup.com/t/${cuId(t.n)}`,
    list: { id: t.list ?? CU_LIST },
    space: { id: t.space ?? CU_SPACE },
    parent: t.parent === undefined ? null : cuId(t.parent),
    dependencies: [...(t.dependsOn ?? []).map((d) => ({ task_id: cuId(t.n), depends_on: cuId(d), type: 1 })), ...(t.waitedOnBy ?? []).map((d) => ({ task_id: cuId(d), depends_on: cuId(t.n), type: 1 }))],
  });
  const notFound = () => Response.json({ err: "Task not found", ECODE: "ITEM_013" }, { status: 404 });
  io.fetch = (async (url: string, init: any) => {
    const [path = "", qs = ""] = url.replace("https://api.clickup.com/api/v2/", "").split("?");
    const q = new URLSearchParams(qs);
    const body = init.body && JSON.parse(init.body);
    reqs.push({ method: init.method, path: qs ? `${path}?${qs}` : path, ...(body && { body }) });
    if (init.headers.Authorization !== "pk_tok") return Response.json({ err: "Token invalid", ECODE: "OAUTH_025" }, { status: 401 });
    if (state.down) return Response.json({ err: "down" }, { status: state.down, headers: state.down === 429 ? { "x-ratelimit-reset": "99999999999" } : {} });
    if (path === "user") return Response.json({ user: user(CU_BOT) });
    if (path === `space/${CU_SPACE}`) return Response.json({ id: CU_SPACE, statuses: CU_STATUSES });
    if (path === `space/${CU_SPACE}/folder`) return Response.json({ folders: state.folders });
    if (path === `space/${CU_SPACE}/list`) return Response.json({ lists: [{ id: CU_LIST, override_statuses: !!state.listStatuses }] });
    if (path === `list/${CU_LIST}` && init.method === "GET") return Response.json({ id: CU_LIST, override_statuses: !!state.listStatuses, statuses: state.listStatuses ? state.listStatuses.map((status) => ({ status, type: "custom" })) : CU_STATUSES });
    if (path === `team/${CU_TEAM}/task`) {
      const want = q.getAll("statuses[]").map((s) => s.toLowerCase());
      const lists = q.getAll("list_ids[]");
      const gt = q.get("date_updated_gt");
      const parent = q.get("parent");
      const hit = [...tasks]
        .sort((a, b) => a.n - b.n)
        .filter((t) => q.getAll("space_ids[]").includes(t.space ?? CU_SPACE) && (!lists.length || lists.includes(t.list ?? CU_LIST)))
        .filter((t) => (!want.length || want.includes(st(t.status).status)) && (q.get("include_closed") === "true" || !closedType(t)))
        .filter((t) => (gt === null || (t.updated ?? 1764324000000) > Number(gt)) && (parent ? t.parent !== undefined && cuId(t.parent) === parent : q.get("subtasks") === "true" || t.parent === undefined));
      const page = Number(q.get("page") ?? 0);
      return Response.json({ tasks: hit.slice(page * 100, (page + 1) * 100).map((t) => bean(t, q.get("include_markdown_description") === "true")) });
    }
    const made = /^list\/(\d+)\/task$/.exec(path);
    if (made && init.method === "POST") {
      const t: ClickUpTask = { n: 100 + ++state.created, name: body.name, markdown: body.markdown_content, tags: body.tags ?? [], creator: CU_BOT, list: made[1], ...(body.parent && { parent: tasks.find((x) => cuId(x.n) === body.parent)!.n }) };
      tasks.push(t);
      return Response.json(bean(t, false));
    }
    const [, ref, rest = ""] = /^task\/([^/]+)(\/.*)?$/.exec(path) ?? [];
    if (!ref) return Response.json({ err: `unexpected ${init.method} ${path}` }, { status: 400 });
    const key = decodeURIComponent(ref);
    const custom = q.get("custom_task_ids") === "true" && q.get("team_id") === CU_TEAM;
    const t = tasks.find((x) => (custom ? (x.custom === undefined ? `ENG-${x.n}` : x.custom) === key : cuId(x.n) === key));
    if (t?.status === "deleted") return Response.json({ err: "Task not found, deleted", ECODE: "ITEM_013" }, { status: 404 });
    if (!t) return notFound();
    const bump = () => void (t.updated = (t.updated ?? 1764324000000) + 1000);
    if (rest === "" && init.method === "GET") return Response.json(bean(t, q.get("include_markdown_description") === "true"));
    if (rest === "" && init.method === "PUT") {
      if (body.status) t.status = CU_STATUSES.find((s) => s.status === body.status.toLowerCase())?.status ?? t.status;
      if (body.assignees?.add) t.assignees = [...new Set([...(t.assignees ?? []), ...body.assignees.add])];
      if (body.assignees?.rem) t.assignees = (t.assignees ?? []).filter((a) => !body.assignees.rem.includes(a));
      bump();
      return Response.json(bean(t, false));
    }
    const tag = /^\/tag\/(.+)$/.exec(rest)?.[1];
    if (tag && init.method === "POST") return (t.tags = [...new Set([...(t.tags ?? ["agent"]), decodeURIComponent(tag)])]), bump(), Response.json({});
    if (tag && init.method === "DELETE") return (t.tags = (t.tags ?? ["agent"]).filter((x) => x !== decodeURIComponent(tag))), bump(), Response.json({});
    if (rest === "/comment" && init.method === "POST") {
      (notes[t.n] ??= []).unshift({ id: `9${reqs.length}`, text: body.comment_text, date: 1764324000000, user: CU_BOT });
      bump();
      return Response.json({ id: notes[t.n]![0]!.id, date: 1764324000000 });
    }
    if (rest === "/comment") {
      const all = [...(notes[t.n] ?? [])].sort((a, b) => b.date - a.date);
      const from = q.get("start_id") ? all.findIndex((c) => c.id === q.get("start_id")) + 1 : 0;
      return Response.json({ comments: all.slice(from, from + 25).map((c) => ({ id: c.id, comment: [{ text: c.text }], comment_text: c.text, user: user(c.user), resolved: false, date: String(c.date) })) });
    }
    const field = /^\/field\/([\w-]+)$/.exec(rest)?.[1];
    if (field && init.method === "POST") return ((fields[t.n] ??= {})[field] = body.value), Response.json({});
    return Response.json({ err: `unexpected ${init.method} ${path}` }, { status: 400 });
  }) as any;
  return { io, logs, reqs, state, fields, id: cuId, writes: () => reqs.filter((r) => r.method !== "GET").length };
}

/** Each listed ticket, and each worktree on disk, is a task held by this host's node; `wire.cut`, when set, takes every node request to the hub. */
export function onHub(f: ReturnType<typeof fakeTracker>, label = "needs-human") {
  const db = memoryDb();
  closers.push(() => db.close());
  ownerToken(db, Date.now(), "nejc");
  const known = new Map<string, Ticket>();
  const extOf = (t: Ticket) => t.externalId ?? `${t.repo ?? "acme/web"}#${t.ref}`;
  const route: Route = (system, ext) => (system === "github" && known.has(ext) ? { tracker: f.tr, ticket: known.get(ext)!, label } : undefined);
  let ran: Config | undefined;
  const api = hub(db, Date.now, [], () => {}, { route, maxFindings: (repo) => (ran ? maxFindingsOf(ran)(repo) : 5) });
  const workers = new Map<string, { w: Worker; event: NonNullable<Io["event"]> }>();
  const wire: { cut?: (r: Request, send: () => Promise<Response>) => Promise<Response> } = {};
  const hubFetch = ((r: Request) => (wire.cut ? wire.cut(r, () => api.fetch(r)) : api.fetch(r))) as typeof fetch;
  const node = (cfg: Config, io: Io) => {
    let n = workers.get(cfg.workspaceRoot);
    if (n) return n;
    mkdirSync(cfg.workspaceRoot, { recursive: true });
    const self = { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "node.token"), local: true as const };
    writeFileSync(self.tokenFile, redeem(db, Date.now(), newAgent(db, Date.now(), cfg.host, "nejc", { force: true })).token);
    const dir = mkdtempSync(join(tmpdir(), "node-"));
    const ndb = nodeStore(join(dir, "node.db"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    n = { w: nodeWorker({ ...cfg, node: self }, { ...io, fetch: hubFetch }, ndb, { waitMs: 1 }), event: forward({ fetch: hubFetch }, self, ndb, io.log) };
    workers.set(cfg.workspaceRoot, n);
    return n;
  };
  const taskOf = (ext: string) => findTask(db, `github:${ext}`);
  const proposed = (t: Ticket) => {
    known.set(extOf(t), t);
    const task = taskOf(extOf(t)) ?? propose(db, Date.now(), 1, { repo: t.repo ?? "acme/web", title: t.title, body: t.body, refs: [{ system: "github", externalId: extOf(t), kind: "ticket", url: t.url }], labels: [], priority: t.priority }).task;
    if (t.authorId) db.run("UPDATE tasks SET author_tracker = 'github', author_id = ? WHERE id = ? AND author_id IS NULL", [t.authorId, task.id]);
    return task;
  };
  // An attempt of another host's before this one, which posted `bodies` on the ticket through the hub, then exited.
  const earlier = async (t: Ticket, bodies: string[] = []) => {
    const task = proposed(t);
    const { agentId } = redeem(db, Date.now(), newAgent(db, Date.now(), "other-host"));
    const h = { taskId: task.id, ...claim(db, Date.now(), agentId, task.id) };
    report(db, Date.now(), agentId, { ...h, outcome: "working" });
    tx(db, () => bodies.forEach((body, i) => enqueue(db, Date.now(), agentId, task.id, { op: "comment", body }, `earlier:${task.id}:${i}`, h)));
    exited(db, Date.now(), agentId, h);
    await drain(db, Date.now, route, () => {});
  };
  const close = async (t: Ticket, ext: string) => {
    const end = await f.tr.closed(t.id, t.repo ?? "acme/web");
    const task = taskOf(ext);
    if (!end || !task) return;
    if (end !== "deleted") return void db.run("UPDATE tasks SET state = ? WHERE id = ?", [end === "done" ? "done" : "canceled", task.id]);
    db.run("PRAGMA foreign_keys = OFF");
    for (const table of ["external_refs", "tasks"]) db.run(`DELETE FROM ${table} WHERE ${table === "tasks" ? "id" : "task_id"} = ?`, [task.id]);
    db.run("PRAGMA foreign_keys = ON");
  };
  // A worktree the tracker no longer lists is held by this node only once its ticket is closed, and closed at once: the hub caps a node's open claims.
  const sync = async (cfg: Config, w: Worker) => {
    const [ready, prog, rev] = [f.ready(), await f.tr.listInProgress(), await f.tr.listInReview()];
    const listed = [...ready, ...prog, ...rev];
    const onDisk = Object.values(cfg.repos).flatMap((r) => worktreeIds(repoDir(cfg, r.key)).flatMap((id) => (/^gh-\d+$/.test(id) && !listed.some((t) => t.id === id && (t.repo ?? "acme/web") === r.key) ? [{ ...ticket(Number(id.slice(3)), r.key), id }] : [])));
    for (const t of [...listed, ...onDisk]) {
      const ext = extOf(t);
      const unlisted = onDisk.includes(t);
      if (unlisted && (taskOf(ext) || !(await f.tr.closed(t.id, t.repo!)))) continue;
      const fresh = !taskOf(ext);
      const task = proposed(t);
      if (fresh) {
        if (unlisted || prog.includes(t) || rev.includes(t)) {
          await claimFor(w, { fetch: hubFetch }, { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "node.token") }, `T-${task.id}`, t.repo ?? "acme/web", t.id);
          w.started(t.repo ?? "acme/web", t.id);
          const held = db.query<{ attempt_id: number; fence: number; agent_id: number }, [number]>("SELECT t.attempt_id, t.fence, a.agent_id FROM tasks t JOIN attempts a ON a.id = t.attempt_id WHERE t.id = ?").get(task.id)!;
          report(db, Date.now(), held.agent_id, { taskId: task.id, attemptId: held.attempt_id, fence: held.fence, outcome: "working" });
        }
        if (rev.includes(t)) {
          await w.report(t.repo ?? "acme/web", t.id, `https://github.com/${t.repo ?? "acme/web"}/pull/${t.ref}`);
          // The tracker already lists it in review: the report's move landed before the test.
          const before = f.calls.length;
          await drain(db, Date.now, route, () => {});
          f.calls.splice(before);
        }
      }
      if (unlisted) await close(t, ext);
    }
    await readBlockers(db, Date.now, route, () => {});
    // The hub's intake reads ticket comments; one the tracker fails to read waits for the next sync.
    // As GitHub's intake, which never reads back tender's own comments, those its login posted, and gives each author's user id.
    const comments = (await Promise.all([...known].map(([ext, t]) => f.tr.comments(t, 0).then((cs) => cs.flatMap((c) => (/^\s*tender: /.test(c.body) && c.author === "tender" ? [] : [{ authorId: c.author && `id:${c.author}`, ...c, externalId: ext }])), () => [])))).flat();
    db.transaction(() => apply(db, Date.now(), { adapter: "fake", system: "github", authors: (repo) => cfg.repos[repo]?.feedbackAuthors ?? [] }, { tickets: listed.map((t) => ({ ...t, externalId: extOf(t), state: "open" as const })), comments }, () => {}))();
    for (const [ext, t] of known) await close(t, ext);
  };

  const run = async (cfg: Config, io: Io, tenderDir = tenderFixture(), state?: ReturnType<typeof liveStates>) => {
    ran = cfg;
    const { w, event } = node(cfg, io);
    await sync(cfg, w);
    await pass(cfg, { ...io, event: io.event ?? event }, w, tenderDir, state);
    notifyOwners(db, Date.now());
    await drain(db, Date.now, route, () => {});
    f.calls.splice(0, f.calls.length, ...f.calls.map((c) => c.replace(/\n\ntender-hub: T-\d+ \S+$/, "")));
  };
  return { ...f, db, api, run, taskOf, wire, earlier, worker: (cfg: Config, io: Io) => node(cfg, io).w };
}

/** The hub's refusal is thrown. */
export async function claimFor(w: Worker, io: Pick<Io, "fetch">, node: { hub: string; tokenFile: string }, task: string, repo: string, id: string) {
  const g = { ...(await call(io, node, "POST", `/v1/tasks/${task}/claim`)), at: Date.now() } as Grant;
  await w.hold(repo, id, g);
  return g;
}

const hubs = new WeakMap<Tracker, ReturnType<typeof onHub>>();
export const hubTracker = (s: Parameters<typeof fakeTracker>[0]) => {
  const h = onHub(fakeTracker(s));
  hubs.set(h.tr, h);
  return h;
};
export const hubPass = (cfg: Config, io: Io, mk: () => Tracker, dir?: string, state?: ReturnType<typeof liveStates>) => hubs.get(mk())!.run(cfg, io, dir, state);

let appKey: string | undefined;
export const fakeApp = (): GithubApp => ({
  id: 1,
  key: (appKey ??= generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey),
  fetch: async (r) => {
    const path = new URL(r.url).pathname;
    if (path.endsWith("/installation")) return Response.json({ id: 1 });
    if (path.endsWith("/access_tokens")) return Response.json({ token: "ghs_test", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});

/** A poster of phases artifacts for `t` of a real adapter's `tr`, each mirrored through one hub's outbox as a runner's reports are. */
export function hubMirror(tr: Tracker, t: Ticket, system: string, externalId: string) {
  const db = memoryDb();
  ownerToken(db, 0, "nejc");
  const { agentId } = redeem(db, 0, newAgent(db, 0, "claude"));
  const { task } = propose(db, 0, agentId, { repo: t.repo!, title: t.title, refs: [{ system, externalId, kind: "ticket" }] });
  const c = claim(db, 0, agentId, task.id);
  const route: Route = (s, id) => (s === system && id === externalId ? { tracker: tr, ticket: t } : undefined);
  return async (body: Record<string, unknown>) => {
    tx(db, () => mirror(db, 0, agentId, { taskId: task.id, attemptId: c.attemptId, fence: c.fence, kind: "phases", body }));
    await drain(db, () => 0, route, () => {});
  };
}

export async function runIntakeTasks(cfg: Config, io: Io, at: number) {
  if (io.dry || !existsSync(hubFile(cfg))) return;
  const db = openHubDb(hubFile(cfg));
  try {
    await runAsks(cfg, io, db, at);
  } finally {
    db.close();
  }
}

export async function runAsks(cfg: Config, io: Io, db: Database, at: number, call?: Parameters<typeof runTask>[5]) {
  const node = db.query<{ id: number }, []>("SELECT id FROM identities WHERE kind = 'node' AND name = 'intake-runner'").get()?.id ?? createIdentity(db, at, "node", "intake-runner");
  for (let c; (c = claimNext(db, at, node, { repos: ["*"], kinds: [INTAKE_KIND], intake: true })); ) {
    const repo = db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(c.task.repo_id)!.slug;
    const out = await runTask(cfg, io, TENDER_DIR, { id: `T-${c.task.id}`, body: c.task.body, repo }, intakeState(db, c.task.id), call);
    const h = { taskId: c.task.id, attemptId: c.attemptId, fence: c.fence };
    reportResult(db, at, node, "verdict" in out ? { ...h, verdict: parseJudgeResult(out.verdict) } : { ...h, result: parseResult(out.result) });
  }
}

export async function intakeCycle(cfg: Config, io: Io, o: Parameters<typeof intake>[2] & { now: number }) {
  await intake(cfg, io, o);
  await runIntakeTasks(cfg, io, o.now);
  await intake(cfg, io, { ...o, only: undefined });
}

export async function judgeCycle(cfg: Config, io: Io, db: Database, a: [string, Session, IntakeRule, Source, Tracker, { left: number }], call: Parameters<typeof runTask>[5], now = Date.now()) {
  const [id, r, rule, s, tr, budget] = a;
  await judgeRule(cfg, io, db, id, r, rule, s, tr, budget, now);
  await runAsks(cfg, io, db, now, call);
  await judgeRule(cfg, io, db, id, r, rule, s, tr, { left: 0 }, now + 1);
}

let clock = Date.now();
export async function guardrailCycle(cfg: Config, io: Io, db: Database, budget: { left: number }, tracker: (s: Source) => Tracker, call: Parameters<typeof runTask>[5]) {
  await guardrails(cfg, io, db, budget, tracker, (clock += 60_000));
  await runAsks(cfg, io, db, clock, call);
  await guardrails(cfg, io, db, { left: 0 }, tracker, (clock += 1));
}

export async function triageCycle(cfg: Config, io: Io, db: Database, budget: { left: number }, route: Route, call: Parameters<typeof runTask>[5], now: number) {
  await triage(cfg, io, db, budget, route, now);
  await runAsks(cfg, io, db, now, call);
  await triage(cfg, io, db, { left: 0 }, route, now + 1);
}

export function ticketComment(db: Database, at: number, id: string, body: string, author = "op", createdAt = at - 600_000) {
  tx(db, () => apply(db, at, { adapter: "web", system: "github", authors: () => ["op"] }, { tickets: [], comments: [{ id, externalId: "acme/web#1", body, createdAt: new Date(createdAt).toISOString(), author }] }, () => {}));
  return db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
}

const GATE_PR = "https://github.com/acme/web/pull/7";
export const prView = (over: object = {}) => ({
  number: 7, url: GATE_PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a", headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 1, deletions: 0, changedFiles: 1,
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }], labels: [], reviewDecision: "", mergeStateStatus: "CLEAN", reviews: [], comments: [], ...over,
});
/** The owner alert comments queued so far, unsent. */
export function alertComments(db: Database, at: number) {
  notifyOwners(db, at);
  return db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE idempotency_key LIKE 'alert:%' ORDER BY id").all().map((r) => r.body);
}

/** `round()` runs one gate round at `clock.now` and delivers its ticket writes into `calls`. */
export function gateRig(o: { readyToMerge?: boolean; maxRounds?: number; noTicket?: boolean; autoMerge?: AutoMerge } = {}) {
  const db = memoryDb();
  closers.push(() => db.close());
  const clock = { now: Date.now() };
  ownerToken(db, clock.now, "nejc");
  const runner = redeem(db, clock.now, newAgent(db, clock.now, "host-a")).agentId;
  propose(db, clock.now, 1, { repo: "acme/web", title: "Fix thing 1", refs: o.noTicket ? [] : [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, clock.now, runner, 1);
  report(db, clock.now, runner, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: GATE_PR });
  const gh = { pr: prView(), lines: [] as object[], nodes: [] as CommentNode[], base: [] as object[] | undefined, log: "", fetchFails: false };
  const t = { ...ticket(1), externalId: "acme/web#1" };
  const views: Record<string, { open?: boolean }> = {};
  const f = fakeTracker({ inReview: [t], readyToMerge: o.readyToMerge, views });
  const { io, cmds, logs } = fakeIo((a) =>
    a[0] === "git" && a.includes("fetch") && gh.fetchFails ? { code: 1, err: "network down" }
    : a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.pr = prView({ ...gh.pr, state: "MERGED", mergedAt: new Date(clock.now).toISOString() }))
    : a[1] === "api" && a[2]?.includes("/comments") ? { out: JSON.stringify(gh.lines) }
    : a[2] === "graphql" && a.includes("b=refs/heads/main") ? (gh.base ? { out: JSON.stringify(gh.base) } : { code: 1, err: "HTTP 503" })
    : a[2] === "graphql" ? commentNodes(a, gh.nodes)
    : a[0] === "sh" ? { out: gh.log }
    : listsFiles(a) ? { out: JSON.stringify({ filename: "src/a.ts", previous_filename: null, status: "modified", additions: 1, deletions: 0 }) }
    : a[1] === "api" ? { out: "[]" } : undefined);
  const events: string[] = [];
  const rounds: unknown[] = [];
  const abouts: Record<string, unknown> = {};
  io.event = (kind, repo, ticket, data, _once, about) => void (events.push(`${kind} ${repo} ${ticket}`), kind === "feedback-round" && rounds.push(data), about && (abouts[kind] = about));
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: o.autoMerge ?? "off", feedbackAuthors: ["op"], ...(o.maxRounds && { feedback: { maxRounds: o.maxRounds } }) }] });
  const route: Route = (system, ext) => (system === "github" && ext === "acme/web#1" ? { tracker: f.tr, ticket: t } : undefined);
  const round = async (send = true) => {
    const steps = await gate(db, () => clock.now, cfg, io, route);
    if (send) await drain(db, () => clock.now, route, () => {});
    f.calls.splice(0, f.calls.length, ...f.calls.map((x) => x.replace(/\n\ntender-hub: T-\d+ \S+$/, "")));
    return steps;
  };
  const task = () => db.query<{ state: string; feedback: string | null; attempt_id: number; fence: number; claimed_by: number | null }, []>("SELECT state, feedback, attempt_id, fence, claimed_by FROM tasks WHERE id = 1").get()!;
  return { db, gh, f, t, views, io, cmds, logs, events, rounds, abouts, clock, runner, route, round, task, url: GATE_PR };
}

const codexDone = (timestamp: string, message: string, codex_error_info: unknown) => ({ timestamp, type: "event_msg", payload: { type: "task_complete", last_agent_message: null, error: { message, codex_error_info } } });
export const claudeNotice = (timestamp: string, content: string) => ({ type: "system", subtype: "informational", content, isMeta: false, timestamp, level: "notice" });
const claudeError = (timestamp: string, error: string, text: string, apiErrorStatus?: number) => ({ type: "assistant", timestamp, message: { model: "<synthetic>", role: "assistant", type: "message", content: [{ type: "text", text }] }, error, isApiErrorMessage: true, ...(apiErrorStatus && { apiErrorStatus }) });
const agyStop = (error: string) => ({ artifactDirectoryPath: "/h/.gemini/antigravity-cli/brain/root", continuationActive: false, conversationId: "root", cwd: "/w/web", error, executionNum: 0, fullyIdle: true, hookEventName: "Stop", lastUserInput: "Reply with the word yes only.", modelName: "claude-sonnet-5-5-low", rootConversationId: "root", terminationReason: "ERROR", transcriptPath: "/h/.gemini/antigravity-cli/brain/root/.system_generated/logs/transcript_full.jsonl", workspacePaths: ["/w/web"] });
/** Runs the state hook tender seeded for `wt` as agy does, on `input`; answers what it printed. */
export function agyHook(wt: string, input: { hookEventName: string }) {
  const hooks = JSON.parse(readFileSync(join(`${wt}.antigravity`, ".gemini/config/hooks.json"), "utf8"))["tender-state"];
  const r = Bun.spawnSync(["sh", "-c", hooks[input.hookEventName][0].command], { cwd: `${wt}.antigravity`, stdin: Buffer.from(JSON.stringify(input)) });
  return [r.exitCode, r.stdout.toString(), r.stderr.toString()];
}
/** Provider error lines as each CLI writes them: `live` from the owner's own runs (ids and usage dropped), the rest shaped from the CLI's source or this host's transcripts. */
export const PROVIDER_ERRORS = {
  live: {
    codexNetwork: { timestamp: "2026-12-15T06:04:00.671Z", ordinal: 15, type: "event_msg", payload: { type: "task_complete", last_agent_message: null, error: { message: "Connection failed: error sending request", codex_error_info: { http_connection_failed: { http_status_code: null } } }, started_at: 1797314609, completed_at: 1797314640, duration_ms: 31103 } },
    codexModel: { timestamp: "2026-12-15T06:04:11.413Z", ordinal: 10, type: "event_msg", payload: { type: "task_complete", last_agent_message: null, error: { message: "The 'gpt-bogus-0' model is not supported when using Codex with a ChatGPT account.", codex_error_info: "model_not_found" }, started_at: 1797314650, completed_at: 1797314651, duration_ms: 1366 } },
    claudeNetwork: { type: "assistant", timestamp: "2026-12-20T12:41:08.831Z", message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", type: "message", content: [{ type: "text", text: "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)" }] }, apiError: "connection_failed", apiErrorParams: { connection: "network", connection_code: "ECONNREFUSED" }, error: "server_error", isApiErrorMessage: true },
    claudeRetry: { type: "system", subtype: "api_error", level: "error", error: { message: "Connection error.", formatted: "Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)", connection: { code: "ECONNREFUSED", message: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?", isSSLError: false }, isNetworkDown: true, rateLimits: null, noResponse: null }, retryInMs: 594, retryAttempt: 1, maxRetries: 10, source: "request_retry", timestamp: "2026-12-20T12:38:12.177Z" },
    // agy 1.6.4's Stop hook input, paths shortened: behind a proxy that answers as nono's does with its network gone, then with no proxy listening, then on an API key behind nono's own 502.
    agyNetwork: agyStop('generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Upstream connect failed: Network is unreachable (os error 101)'),
    agyRefused: agyStop('generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": proxyconnect tcp: dial tcp 127.0.0.1:18944: connect: connection refused'),
    agyGateway: agyStop('generating and executing: Error 502, Message: {"error":"Bad Gateway"}, Status: 502 Bad Gateway, Details: []'),
    claudeModel: { type: "assistant", timestamp: "2026-12-15T06:06:04.953Z", message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", type: "message", content: [{ type: "text", text: "There's an issue with the selected model (claude-bogus-0). It may not exist or you may not have access to it. Run /model to pick a different model." }] }, error: "model_not_found", isApiErrorMessage: true, apiErrorStatus: 404, apiErrorType: "not_found_error" },
  },
  codexQuota: codexDone("2026-12-15T06:10:00.000Z", "You’ve hit your usage limit. Upgrade to Pro, or try again at 3:04 PM.", "usage_limit_exceeded"),
  codexRateLimit: codexDone("2026-12-15T06:10:00.000Z", "rate limit exceeded: slow down", "rate_limit_exceeded"),
  codexContext: codexDone("2026-12-15T06:10:00.000Z", "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", "context_window_exceeded"),
  codexStream: codexDone("2026-12-15T06:10:00.000Z", "stream disconnected before completion: error decoding response body", "other"),
  codexRetries: codexDone("2026-12-15T06:10:00.000Z", "exceeded retry limit, last status: 429 Too Many Requests", { response_too_many_failed_attempts: { http_status_code: 429 } }),
  codexTokens: (resetsAt: number, used = 100) => ({ timestamp: "2026-12-15T06:09:59.000Z", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: resetsAt }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: resetsAt + 86_400 } } } }),
  claudeAuth: claudeError("2026-12-15T06:10:00.000Z", "authentication_failed", "Please run /login · API Error: 401 OAuth access token is invalid.", 401),
  claudeQuota: claudeError("2026-12-15T06:10:00.000Z", "rate_limit", "You've hit your session limit · resets 2am (Asia/Singapore)"),
  claudeWeekly: claudeError("2026-12-15T06:10:00.000Z", "rate_limit", "You've hit your weekly limit · resets Oct 12, 11pm (Asia/Singapore)"),
  claudeCredits: claudeError("2026-12-15T06:10:00.000Z", "rate_limit", "Opus requires usage credits"),
  claudeRateLimit: claudeError("2026-12-15T06:10:00.000Z", "rate_limit", "API Error: Request rejected (429) · rate limited", 429),
  claudeRefused: claudeError("2026-12-15T06:10:00.000Z", "invalid_request", "API Error: Opus's safeguards flagged this message"),
  claudeWait: claudeNotice("2026-12-15T06:10:00.000Z", "Usage limit reached · set to continue automatically at 2:20am"),
  claudeReset: claudeNotice("2026-12-15T06:10:00.000Z", "Usage limit reset · Continuing automatically"),
  claudeUnknown: claudeError("2026-12-15T06:10:00.000Z", "unknown", "API Error: 400 bad request"),
};

export const boardTask = (over: Partial<BoardTask> = {}): BoardTask => ({
  task: "T-1",
  id: "gh-1",
  repo: "acme/web",
  title: "Fix the retry delay",
  state: "open",
  paused: false,
  url: null,
  pr: null,
  pr_state: null,
  cli: null,
  model: null,
  attempts: 0,
  created_at: 0,
  started_at: null,
  finished_at: null,
  ...over,
});
