#!/usr/bin/env bun
import { createPrivateKey } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { attributionOf, checkTarget, feedbackWarnings, intakeRepos, judgeOf, loadConfig, NO_APP, originRepo, parseConfig, validRepo } from "./src/config/config";
import { dashboard, watch } from "./src/ui/dash";
import { bareKeyWarnings, doctor, preflight } from "./src/doctor";
import { events, hubFile, openHubDb, StoreRefused } from "./src/db";
import { firstTask } from "./src/first-task";
import { localHub, localHubWarnings, probeSources, runsLocal } from "./src/local";
import { notifying, notifyTest } from "./src/notify";
import { MAX_PULL_WAIT } from "./src/hub/api";
import { linkHuman, links, newAgent, ownerToken, revokeTokensOf, type Trust, unlink } from "./src/hub/auth";
import { newPool, pools, revokePool } from "./src/hub/pools";
import { backup, migratesFrom, migrateStore, restore } from "./src/hub/backup";
import { gate } from "./src/hub/gate";
import { hubEvents } from "./src/hub/runs";
import { commitLogin, hubLogins, loginFile } from "./src/hub/logins";
import { serve } from "./src/hub/serve";
import { OUTCOMES } from "./src/hub/tasks";
import { asks, feed, hasOwnerToken, joinHub, refuseOwnerWrite, say, thread, TOKEN_EXIT, task, tokenLock, why } from "./src/node/cli";
import { follow, forward, NODE_DB, openNodeDb } from "./src/node/client";
import { deliverEvent, holdQueued, hubHolder } from "./src/node/deliver";
import { OBSERVE_MS, reportObserved } from "./src/node/observe";
import { bindClaim, tend } from "./src/node/link";
import { type Cli, hook, inLiveSession, installHooks, reap, reportPresence, setShare, taskOf } from "./src/node/registry";
import { RENEW_MS, worker } from "./src/node/worker";
import { AGENT_NAMES, AGENTS, authName, clearPauses, DEVICE_AUTH, EXPIRES, hearHub, optedIn, type AgentName } from "./src/agents";
import { handoff, isNative, nodePark, ticketClone } from "./src/session/handoff";
import { launchTool } from "./src/handoff/launch";
import { toolNamed, toolNames } from "./src/handoff/registry";
import { installService, serviceJob } from "./src/service";
import { nativeEnds, prs } from "./src/prs";
import { DEFAULT_DAYS, stats, statsTable } from "./src/stats";
import { cloned, cloneAll, isolationReason, resume, secretNames, windows } from "./src/session/launcher";
import { landlockAbi, landlockProblem } from "./src/session/needs";
import { CRITICAL_PATHS, TEST_PATHS } from "./src/review/merge";
import { idle, pass } from "./src/pass";
import { NATIVE, NATIVE_DESCRIBE, runsNative } from "./src/node/tender";
import { defaultProfile } from "./src/config/profile";
import { dirEntries, loadSession, parseRepoConfig } from "./src/config/repo-config";
import { hubLines, hubStatus, type HubView, inbox, team, teamLines } from "./src/ui/hub";
import { agentLogins, authLines, type ForgeLogin, forgeLogin, hostWhy, snapshot, startLimits, table } from "./src/ui/status";
import { tail } from "./src/ui/tail";
import { linkUser, makeTracker, refRouter, watches, withoutTrackerSecrets } from "./src/trackers";
import { pluginLines, said } from "./src/trackers/plugins";
import type { Watch } from "./src/hub/intake";
import { intake } from "./src/hub/intake-rules";
import { runOperatorRule } from "./src/session/intake";
import type { Config, Io, Profile, Repo, RepoConfig, Run } from "./src/types";
import type { HubJudge } from "./src/protocol";
import { COMPILED, dur, flock, passLocked, processGroup, quote, SYSTEMD, TENDER_DIR, tenderVersion } from "./src/util";

/** `tender status`'s sources: the hub's tasks first, as the pass lists them; with `unbuilt`, each named by its tracker alone, its setup having failed. */
export const sourceLines = (cfg: Config, io: Io, unbuilt = false) => [
  ...(runsNative(cfg) ? [`source ${NATIVE.name}  ${NATIVE_DESCRIBE}`] : []),
  ...cfg.sources.map((s) => `source ${s.name}  ${unbuilt ? s.tracker : makeTracker(s, io, Object.keys(cfg.repos)).describe()}`),
];

// A local hub that cannot start (a source without a feed, a bad App key) stops the command as `hub serve` would.
const opened = <T>(path: string, f: () => T): T => {
  try {
    return f();
  } catch (e) {
    console.error(`${path}: ${said(e)}`);
    process.exit(1);
  }
};
const refusedStore = (path: string) => (e: unknown): never => {
  if (!(e instanceof StoreRefused)) throw e;
  console.error(`${path}: ${e.message}`);
  process.exit(1);
};

// A runner's agent and forge logins, read here; a `hub` source shows only as the hub's answer says.
const localAuth = async (cfg: Config, io: Io, hub: Promise<HubView | undefined>, forge?: Promise<ForgeLogin>) => {
  if (!cfg.runner) return undefined;
  const [f, h] = await Promise.all([forge ?? forgeLogin(cfg, io), hub]);
  const heard = !!h && !("error" in h);
  if (heard) hearHub(h.logins);
  try {
    return { agents: agentLogins(cfg, io.home, undefined, heard), forge: f };
  } catch (e) {
    console.error(said(e));
    process.exit(1);
  }
};

const localLine = (cfg: Config) => `hub local  ${cfg.runner ? "in-process with tender runner run" : "for tender hub serve"}, store ${hubFile(cfg)}`;

const AREAS_MS = 10_000;

// The App's key is parsed now, so a bad one stops the start instead of failing every mint.
export const hubPolicy = (cfg: Config, io: Io, mints = true) => {
  const gh = mints ? cfg.hub?.githubApp : undefined;
  let app: { id: number; key: string; fetch: typeof fetch } | undefined;
  try {
    app = gh && { id: gh.id, key: readFileSync(gh.keyFile, "utf8"), fetch };
    if (app) createPrivateKey(app.key);
  } catch (e) {
    console.error(`hub.githubApp.keyFile ${gh!.keyFile}: ${(e as Error).message}`);
    process.exit(1);
  }
  // One fetch serves every request that names areas of a repo while it runs and for a while after.
  const areas = new Map<string, { read: Promise<Record<string, string[]> | undefined>; until: number }>();
  return {
    app,
    areasOf: (slug: string) => {
      const r = cfg.repos[slug];
      if (!r) return Promise.resolve(undefined);
      const kept = areas.get(slug);
      if (kept && Date.now() < kept.until) return kept.read;
      const read = (async () => {
        if (!(await cloned(cfg, io, r))) return;
        const ses = await loadSession(io, r);
        return ses && (ses.areas ?? {});
      })();
      const look = { read, until: Infinity };
      areas.set(slug, look);
      const done = () => void (look.until = Date.now() + AREAS_MS);
      read.then(done, done);
      return read;
    },
    pace: (slug: string) => ({ maxInReview: cfg.repos[slug]?.maxInReview, staggerMs: cfg.hub?.staggerMs }),
    attribution: attributionOf(cfg),
  };
};

async function status(cfg: Config, io: Io, node = cfg.node, inProc = false, unbuilt = false, forge?: Promise<ForgeLogin>, all = false) {
  const asked = node ? hubStatus(io, node, inProc) : Promise.resolve(undefined);
  const [hub, crew, rows, auth] = await Promise.all([asked, node && team(io, node), snapshot(cfg, io), localAuth(cfg, io, asked, forge)]);
  return [
    ...(cfg.runner ? [`max ${cfg.maxConcurrent} sessions${cfg.maxInReview === undefined ? "" : `, ${cfg.maxInReview} in review`}`] : []),
    ...startLimits(cfg),
    ...sourceLines(cfg, io, unbuilt),
    ...Object.values(cfg.repos).map((r) => `${r.key}  ${r.sandbox}  max ${r.maxConcurrent ?? "-"}${r.maxInReview === undefined ? "" : `  review max ${r.maxInReview}`}  merge up to ${r.autoMerge}  ${r.path}`),
    ...(hub ? hubLines(node!.hub, hub, Date.now(), crew || undefined) : []),
    ...(runsLocal(cfg) ? [localLine(cfg)] : []),
    ...(auth ? authLines(auth) : []),
    "",
    table(rows, { all }),
  ].join("\n");
}

// `git rev-parse --local-env-vars` minus the config ones: inherited, they would point every git call at another repository.
const LOCAL_GIT = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]);

// Per stream, for a command given no `max`: git in a session's clone runs the session's filters and hooks, which can print without end.
const MAX_OUTPUT = 64 * 1024 * 1024;

// timeout signals its whole group and still fires if tender is killed. The drain bound covers what outlives it holding the pipes.
export const spawnRun: Run = async (argv, cwd, secs = 60, { env, max = MAX_OUTPUT, signal, detached } = {}) => {
  const start = performance.now();
  const cmd = argv.slice(0, 3).join(" ");
  const clean = Object.fromEntries(Object.entries(env ?? process.env).filter(([k]) => !LOCAL_GIT.has(k)));
  signal?.throwIfAborted();
  // uutils `timeout` (Ubuntu 25.10+) does not ignore TTIN/TTOU as GNU's does, so a command reading the terminal would stop it with its group.
  const p = Bun.spawn(["sh", "-c", 'trap "" TTIN TTOU; exec "$@"', "sh", process.platform === "darwin" ? "gtimeout" : "timeout", "-k", "5", String(secs), ...argv], { cwd, env: clean, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached });
  // `timeout` leads its own process group; killing it too covers the moment before its setpgid.
  const group = processGroup(p.pid);
  const stop = () => {
    group.signal(9);
    p.kill("SIGKILL");
  };
  signal?.addEventListener("abort", stop);
  const readers = [p.stdout.getReader(), p.stderr.getReader()];
  let over = false;
  const text = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
    const d = new TextDecoder();
    let s = "";
    let bytes = 0;
    for (let c = await r.read(); !c.done; c = await r.read()) {
      bytes += c.value.length;
      if (bytes > max) {
        over = true;
        p.kill();
        r.cancel().catch(() => {});
        return "";
      }
      s += d.decode(c.value, { stream: true });
    }
    return s + d.decode();
  };
  const output = Promise.all(readers.map(text));
  // A background child that ignored TERM would outlive the command otherwise.
  const code = await p.exited.finally(() => {
    signal?.removeEventListener("abort", stop);
    stop();
    group.close();
  });
  const timedOut = (code === 124 || code === 137) && performance.now() - start >= secs * 1000;
  let timer: number | undefined;
  const drained = await Promise.race([output, new Promise<undefined>((r) => (timer = setTimeout(r, 5000)))]).finally(() => clearTimeout(timer));
  if (!drained) {
    for (const r of readers) r.cancel().catch(() => {});
    return { code: code || 1, out: "", err: timedOut ? `${cmd} timed out after ${secs}s` : `${cmd} exited ${code} but left its output open` };
  }
  const [out, err] = drained;
  if (over) return { code: code || 1, out: "", err: `${cmd} printed over ${max} bytes` };
  return { code, out, err: timedOut ? `${cmd} timed out after ${secs}s ${err.trim()}`.trim() : err };
};

/** Runs a hand-off's `argv` in the clone without tracker secrets, the repos' `secrets` or the pool secret; agent keys stay for the person's own CLI. */
export const execHandoff = (cfg: Config, tool: string, wt: string, argv: string[], env: Record<string, string | undefined> = process.env) => {
  const drop = new Set([...secretNames(cfg), "TENDER_POOL_SECRET"]);
  return launchTool(tool, wt, argv, { exec: true, env: Object.fromEntries(Object.entries(withoutTrackerSecrets(env)).filter(([k]) => !drop.has(k))) });
};

/** The open descriptor holding `file`'s lock, closed to release it; undefined, with nothing left open, when another holds it. */
export function lockFd(file: string, shared = false) {
  mkdirSync(dirname(file), { recursive: true });
  // flock locks the open file description, which this process keeps open (close-on-exec) after the child exits.
  const fd = openSync(file, "a");
  let held = false;
  try {
    held = flock(fd, shared);
    return held ? fd : undefined;
  } finally {
    if (!held) closeSync(fd);
  }
}

/** Where `tender auth` on a hub host stores a login the hub holds, past a refresh the hub may be committing that instant. */
export const hubStore = (file: string) => ({
  file,
  commit(login: string) {
    if (!commitLogin(file, login, lockFd)) throw new Error(`${file}.lock stayed held for a minute: the hub is refreshing this login; run it again`);
  },
});

/** Takes a kernel flock on `file` for the process lifetime; false if another process holds it. Released on any exit, SIGKILL included. */
export const holdLock = (file: string, shared = false) => lockFd(file, shared) !== undefined;

const adminHeld = (store: string) => `a hub owner-token, agent new, pool, hub link or intake, or on a local hub a task, asks, msg, why, prs, status, watch, runner open or runner resume, holds ${store}.admin.lock; let it finish first`;

const adminRefused = (store: string) => `hub restore is replacing ${store}, or a starting hub serve or runner run is migrating it; run this again after it`;

function migrateAtStart(store: string, holdsStore: boolean) {
  const held: number[] = [];
  const take = (lock: string) => {
    const fd = lockFd(lock);
    if (fd !== undefined) held.push(fd);
    return fd !== undefined;
  };
  try {
    if (!existsSync(store)) return;
    // A runner with a hub URL does not hold the store; a hub serve on this host, perhaps of the older version, may be using it.
    if (!holdsStore && !take(`${store}.lock`)) return;
    if (migratesFrom(store) === undefined) return;
    if (!take(`${store}.admin.lock`)) throw new Error(adminHeld(store));
    const done = migrateStore(store);
    if (done) console.error(`${store} migrated from schema ${done.from} to ${done.to}; the store as it was is ${done.backup}`);
  } catch (e) {
    console.error(`store not migrated: ${(e as Error).message}${holdsStore ? "" : "; the run goes on, since it works its hub's tasks without this store"}`);
    if (holdsStore) process.exit(1);
  } finally {
    for (const fd of held) closeSync(fd);
  }
}

// Some trackers cap a label at 50 characters.
const routeHint = (name: string) => `; route tickets here with runner:${name}${`runner:${name}`.length > 50 ? ` (warning: that label is over 50 characters, more than some trackers allow)` : ""}`;

const revoked = (n: number, whose: string) => `${n} live token${n === 1 ? "" : "s"} of ${whose} revoked`;

function isLinked(store: string, tracker: string, user: string) {
  if (!existsSync(store)) return false;
  const db = openHubDb(store);
  try {
    return !!db.query("SELECT 1 FROM external_identities WHERE tracker = ? AND external_user_id = ?").get(tracker, user);
  } finally {
    db.close();
  }
}

function agentCommand(db: ReturnType<typeof openHubDb>, at: number, sub: string, name: string, owner: string | undefined, argv: string[], opts: Record<string, string>) {
  if (sub === "revoke") return revoked(revokeTokensOf(db, at, "agent", name), `agent ${name}`);
  const force = argv.includes("--force");
  const interactive = argv.includes("--interactive");
  const [repos, kinds, labels] = ["--repos", "--kinds", "--labels"].map((f) => opts[f]?.split(","));
  console.log(newAgent(db, at, name, owner, { force, interactive, repos, kinds, labels }));
  const unlimited = force && !interactive && !repos && !kinds && !labels;
  return `join code for agent ${name}; works once, for one hour${interactive ? "" : routeHint(name)}${unlimited ? `\nWARN this code's token has no limits: if agent ${name} was made with --interactive, --repos, --kinds or --labels, do not use it; run this again with those flags` : ""}`;
}

function poolCommand(db: ReturnType<typeof openHubDb>, at: number, sub: string, name: string, instance: string | undefined, owner: string | undefined, opts: Record<string, string>) {
  if (sub === "new") {
    console.log(newPool(db, at, name, owner, { max: Number(opts["--max"]), repos: opts["--repos"]?.split(","), kinds: opts["--kinds"]?.split(","), labels: opts["--labels"]?.split(",") }));
    return `pool secret for ${name}; shown once; enrolls up to ${opts["--max"]} live runners${routeHint(name)}`;
  }
  if (sub === "revoke") {
    revokePool(db, at, name, instance);
    return instance === undefined ? `pool ${name} and its instances revoked` : `instance ${instance} of pool ${name} revoked`;
  }
  for (const p of pools(db, at)) {
    console.log([p.name, `${p.instances.length}/${p.max} live`, `owner ${p.owner}`, `repos ${p.scopes.repos.join(",")}`, ...(p.scopes.kinds ? [`kinds ${p.scopes.kinds.join(",")}`] : []), ...(p.scopes.labels ? [`labels ${p.scopes.labels.join(",")}`] : [])].join("\t"));
    for (const i of p.instances) console.log(`  ${i.name}\tseen ${i.last_seen_at === null ? "never" : `${dur(Math.max(0, at - i.last_seen_at))} ago`}`);
  }
  return "";
}

const AUTH_USAGE = `auth ${AGENT_NAMES.join(" | ")} | auth ${DEVICE_AUTH.join(" | ")} --device-auth | auth --env [${AGENT_NAMES.join(" | ")}]`;
const USAGE = `usage: bun tender.ts <command> [--config tender.json] [--no-plugins]
  runner run
  runner tail <ID | owner/repo/ID> [-n 20] [--no-follow]
  runner open <ID | owner/repo/ID> [--tool ${toolNames().join("|")}] [--exec]
  runner resume <ID | owner/repo/ID>
  runner doctor
  runner notify-test
  ${AUTH_USAGE}
  auth ${EXPIRES.join(" | ")} --expires <YYYY-MM-DD>
  status [--all] [--json]
  watch [--interval 2] [--plain]
  intake [owner/repo:rule | host:rule | host:owner/repo:rule | rule] [--dry-run]
  prs [--dry-run]
  stats [--days 90] [--by type|agent] [--json]
  check [path] [--config tender.json]
  hub serve | owner-token <name> | revoke-owner <name> | link <name> <tracker> <user> owner|allowlisted|other | backup | restore <file>
  agent new <name> [--owner <name>] [--force] [--interactive] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  agent revoke <name>
  pool new <name> --max <n> [--owner <name>] [--repos <owner/repo,…>] [--kinds <kind,…>] [--labels <label,…>]
  pool ls
  pool revoke <name> [<instance>]
  join (<code> | --pool) [--hub <url>]
  task new <owner/repo> <title> [--body <text> | --body-file <path>] [--ticket <n|KEY-n|T-n>] [--ref <system:id>] [--for me] [--areas <name,…>] [--paths <glob,…>]
  task ls [--state <state>] [--repo <owner/repo>] [--for me] [--open]
  task show | cancel | reopen | park | unpark <T-12 | system:id>
  task claim <T-12 | system:id> [--areas <name,…>] [--paths <glob,…>]
  task renew <task> --attempt <n> --fence <n>
  task report <task> working|in_review|failed --attempt <n> --fence <n> [--pr <url>]
  task status [<task>] <text>
  msg [<task>] question|finding|handoff|status <body> [--reply-to <message id>] [--mention holder,owner]
  msg ls [<task>]
  feed [--after <event id>] [--task <T-12 | system:id>] [--no-follow]
  asks [answer <id> <answer> | release <id>]
  inbox [--after <n>]
  team [--json]
  why <T-12 | system:id> [--json]
  node
  private | share
  hook ${AGENT_NAMES.join(" | ")} [--print]
  hook install ${AGENT_NAMES.join(" | ")}
  service run | intake | prs | hub | node | backup [--print]`;
const VALUED = ["--config", "--interval", "-n", "--tool", "--days", "--by", "--owner", "--body", "--body-file", "--ticket", "--ref", "--state", "--repo", "--attempt", "--fence", "--pr", "--after", "--for", "--task", "--areas", "--paths", "--hub", "--max", "--repos", "--kinds", "--labels", "--reply-to", "--mention", "--expires"];
export const CMD_FLAGS: Record<string, string[]> = {
  runner: [],
  "runner tail": ["-n", "--no-follow"],
  "runner open": ["--tool", "--exec"],
  auth: ["--env", "--device-auth", "--expires"],
  status: ["--all", "--json"],
  watch: ["--interval", "--plain"],
  intake: ["--dry-run"],
  prs: ["--dry-run"],
  stats: ["--days", "--by", "--json"],
  check: [],
  hub: [],
  agent: ["--owner", "--force", "--interactive", "--repos", "--kinds", "--labels"],
  "agent revoke": [],
  pool: [],
  "pool new": ["--owner", "--max", "--repos", "--kinds", "--labels"],
  join: ["--hub", "--pool"],
  task: [],
  "task new": ["--body", "--body-file", "--ticket", "--ref", "--for", "--areas", "--paths"],
  "task claim": ["--areas", "--paths"],
  "task ls": ["--state", "--repo", "--for", "--open"],
  "task renew": ["--attempt", "--fence"],
  "task report": ["--attempt", "--fence", "--pr"],
  "task status": [],
  feed: ["--after", "--task", "--no-follow"],
  asks: [],
  inbox: ["--after"],
  team: ["--json"],
  why: ["--json"],
  msg: ["--reply-to", "--mention"],
  "msg ls": [],
  node: [],
  private: [],
  share: [],
  hook: ["--print"],
  "hook install": [],
  service: ["--print"],
};
const TASK = ["<task>"];
export const SUBCOMMANDS: Record<string, Record<string, string[]>> = {
  runner: { run: [], tail: ["<ID>"], open: ["<ID>"], resume: ["<ID>"], doctor: [], "notify-test": [] },
  auth: Object.fromEntries(AGENT_NAMES.map((n) => [n, []])),
  hub: { serve: [], "owner-token": ["<name>"], "revoke-owner": ["<name>"], link: ["<name>", "<tracker>", "<user>", "<trust>"], backup: [], restore: ["<file>"] },
  agent: { new: ["<name>"], revoke: ["<name>"] },
  pool: { new: ["<name>"], ls: [], revoke: ["<name>"] },
  task: { new: ["<owner/repo>", "<title>"], ls: [], show: TASK, claim: TASK, cancel: TASK, reopen: TASK, park: TASK, unpark: TASK, renew: TASK, report: [...TASK, "<outcome>"], status: ["<text>"] },
  hook: { ...Object.fromEntries(AGENT_NAMES.map((n) => [n, []])), install: ["<cli>"] },
  asks: { answer: ["<id>", "<answer>"], release: ["<id>"] },
  service: { run: [], intake: [], prs: [], hub: [], node: [], backup: [] },
};
export const flagsFor = (cmd: string, sub?: string) => CMD_FLAGS[`${cmd} ${sub}`] ?? CMD_FLAGS[cmd];
const FLAGS = ["--config", "--no-plugins", ...Object.values(CMD_FLAGS).flat()];
const TARGETED: Record<string, string> = { join: "a <code>", why: "a <task>" };
const TRUSTS = ["owner", "allowlisted", "other"];
const USER_CONFIG = ".config/tender/tender.json";
const REAP_MS = 60_000;
const TASK_REF = /^(T-\d+|[a-z][a-z0-9_-]{0,31}:.+)$/;
const count = (v: string | undefined, min: number) => v === undefined || (/^\d+$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v) >= min);

const hasCompose = () => {
  try {
    return Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};

/** Validates `<dir>/.tender/` from the working tree against `profile` and prints the repo's settings with defaults filled in; false if invalid or its `needs` cannot run on this host. */
export function check(dir: string, print = console.log, fail = console.error, { profile, repo }: { profile: Profile; repo?: Repo } = { profile: defaultProfile() }, host = { abi: landlockAbi, compose: hasCompose }) {
  let c: RepoConfig;
  try {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir}: not a directory`);
    c = parseRepoConfig(dirEntries(dir), profile);
  } catch (e) {
    fail(`${join(dir, ".tender")}: invalid:\n  ${(e as Error).message}`);
    return false;
  }
  const { areas, ...rest } = c;
  print(JSON.stringify({ ...rest, scopes: areas ?? {}, tracker: c.tracker ?? null, autoMerge: c.autoMerge ? `${c.autoMerge} (capped by the host's autoMerge)` : "unset (the host's autoMerge)", criticalPaths: [...CRITICAL_PATHS, ...c.criticalPaths], testPaths: [...TEST_PATHS, ...c.testPaths], profile: profile.dir }, null, 2));
  const needs = c.types.flatMap((x) => x.needs ?? []);
  const files = [...new Set(needs.flatMap((n) => n.compose ?? []))];
  const problems = [
    ...c.types.map((t) => {
      if (!t.needs || repo?.sandbox !== "nono") return;
      const reason = isolationReason(t.agent?.name ?? c.agent, repo.agentClis);
      if (reason) return `${t.name}: ${reason} runs in a network namespace of its own, so nono cannot grant needs.ports`;
    }),
    ...(needs.length ? [landlockProblem(host.abi())] : []),
    ...(files.length && !host.compose() ? ["`docker compose` is not installed, and a compose file is declared"] : []),
    ...files.map((f) => (statSync(join(dir, f), { throwIfNoEntry: false })?.isFile() ? undefined : `${f}: no such compose file in ${dir}`)),
  ].filter(Boolean);
  if (problems.length) fail(`${join(dir, ".tender")}: needs cannot run on this host:\n  ${problems.join("\n  ")}`);
  return !problems.length;
}

const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

// A config names commands to run and where tokens go, so ./tender.json counts only in tender's own checkout; the tender.ts check rules out the directory above a copied binary.
// Plugins load, and operator intake rules run, only for a config named with --config or the user config, never for a found one; --no-plugins carries the plugin rule into generated commands, whose --config selects the config for intake.
export const configPath = (vals: Map<string, string>, cwd = ".", tenderDir = TENDER_DIR) => {
  const configured = vals.has("--config");
  const user = join(homedir(), USER_CONFIG);
  const here = join(cwd, "tender.json");
  const present = !configured && existsSync(here);
  const found = present && existsSync(join(tenderDir, "tender.ts")) && same(cwd, tenderDir);
  return { path: resolve(vals.get("--config") ?? (found ? here : user)), configured, found, plugins: !found && !vals.has("--no-plugins"), ignored: present && !found && !same(here, user) };
};

/** Command, ticket target and option values, or the reason the arguments are invalid. */
export function parseArgs(argv: string[]) {
  const fail = (error: string) => ({ error });
  const pos: string[] = [];
  const vals = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("-")) pos.push(a);
    // Its name only: an inline value may be a secret.
    else if (!FLAGS.includes(a)) {
      const name = a.replace(/=.*/s, "");
      if (!FLAGS.includes(name)) return fail(`unknown flag ${name}`);
      return fail(`use \`${name}${VALUED.includes(name) ? " <value>" : ""}\`; \`=\` values are not supported`);
    }
    else if (!VALUED.includes(a)) vals.set(a, "");
    else if (!argv[i + 1] || FLAGS.includes(argv[i + 1]!.replace(/=.*/s, ""))) return fail(`${a} needs a value`);
    else vals.set(a, argv[++i]!);
  }
  const [cmd, id, ...extra] = pos;
  // Before any diagnostic that echoes an argument: on join anything like a pool secret, elsewhere an issued one.
  if (argv.some((a) => (cmd === "join" ? /(^|=)tdp_/ : /(^|=)tdp_[\w-]{32}$/).test(a))) return fail("a pool secret is never an argument: pass it in TENDER_POOL_SECRET or on stdin to tender join --pool");
  if (!cmd) return fail("missing <command>");
  if (!CMD_FLAGS[cmd]) return fail(`unknown command ${cmd}`);
  // Never echoes an operand: one may be a secret.
  if (cmd === "auth" && (pos.length > 2 || (id === undefined ? !vals.has("--env") : !Object.hasOwn(SUBCOMMANDS.auth!, id)))) return fail(`usage: ${AUTH_USAGE}`);
  if (cmd === "auth" && vals.has("--device-auth") && (!DEVICE_AUTH.includes(id as AgentName) || vals.has("--env"))) return fail(`--device-auth takes only \`auth ${DEVICE_AUTH.join(" | ")}\`, without --env`);
  if (cmd === "auth" && vals.has("--expires") && (!EXPIRES.includes(id as AgentName) || vals.has("--env"))) return fail(`--expires takes only \`auth ${EXPIRES.join(" | ")}\`, without --env, which reads the end date from env`);
  // A bare `asks` lists them.
  const subs = (cmd === "asks" && id === undefined) || cmd === "auth" ? undefined : SUBCOMMANDS[cmd];
  const want = subs && id !== undefined && Object.hasOwn(subs, id) ? subs[id]! : undefined;
  const allowed = flagsFor(cmd, id)!;
  const wrong = [...vals.keys()].find((f) => !allowed.includes(f) && f !== "--config" && f !== "--no-plugins");
  if (wrong) return fail(`${want || CMD_FLAGS[`${cmd} ${id}`] ? `${cmd} ${id}` : cmd} does not take ${wrong}`);
  if (cmd === "join" && vals.has("--pool") && id !== undefined) return fail("join --pool reads the pool secret from TENDER_POOL_SECRET or stdin, never an argument");
  if (TARGETED[cmd] && id === undefined && !(cmd === "join" && vals.has("--pool"))) return fail(`${cmd} needs ${TARGETED[cmd]}`);
  if (subs && (!want || extra.length < want.length)) return fail(`usage: ${want ? [cmd, id, ...want].join(" ") : Object.entries(subs).map(([s, a]) => [cmd, s, ...a].join(" ")).join(" | ")}`);
  const stray = want ? extra[want.length + ((cmd === "task" && id === "status") || (cmd === "pool" && id === "revoke") ? 1 : 0)] : cmd === "msg" || cmd === "auth" ? undefined : cmd === "check" || cmd === "intake" || TARGETED[cmd] ? extra[0] : id;
  if (stray !== undefined) return fail(`unexpected argument ${stray}`);
  if (cmd === "task") {
    const [target, outcome] = extra;
    if (id === "new" && (!validRepo(target) || !outcome!.trim())) return fail("usage: task new <owner/repo> <title>");
    if (want![0] === "<task>" && !TASK_REF.test(target!)) return fail(`${target}: a task is T-<n> or <system>:<external id>`);
    if (id === "report" && !Object.hasOwn(OUTCOMES, outcome!)) return fail(`outcome must be one of ${Object.keys(OUTCOMES).join(", ")}`);
    if (id === "status" && extra.length === 2 && !TASK_REF.test(target!)) return fail(`${target}: a task is T-<n> or <system>:<external id>`);
    if (id === "status" && !extra.at(-1)!.trim()) return fail("usage: task status [<task>] <text>");
    const ref = vals.get("--ref");
    if (ref !== undefined && !/^[a-z][a-z0-9_-]{0,31}:./.test(ref)) return fail("--ref must be <system>:<external id>, e.g. github:acme/web#12");
    if ((id === "renew" || id === "report") && !(vals.has("--attempt") && vals.has("--fence"))) return fail(`task ${id} needs --attempt and --fence`);
    if (!count(vals.get("--attempt"), 1) || !count(vals.get("--fence"), 1)) return fail("--attempt and --fence must be positive integers");
  }
  if (cmd === "asks" && id !== undefined && !/^\d+$/.test(extra[0]!)) return fail(`${extra[0]}: an ask id is a number`);
  if (cmd === "why" && !TASK_REF.test(id!)) return fail(`${id}: a task is T-<n> or <system>:<external id>`);
  if (cmd === "msg") {
    const all = pos.slice(id === "ls" ? 2 : 1);
    const max = id === "ls" ? 1 : 3;
    if (all.length < max - 1 || all.length > max) return fail("usage: msg [<task>] <kind> <body> | msg ls [<task>]");
    if (all.length === max && !TASK_REF.test(all[0]!)) return fail(`${all[0]}: a task is T-<n> or <system>:<external id>`);
  }
  if (cmd === "pool" && id === "new" && !(vals.has("--max") && count(vals.get("--max"), 1))) return fail("pool new needs --max <n>, 1 or more");
  if (!count(vals.get("--reply-to"), 1)) return fail("--reply-to must be a message id");
  const repos = vals.get("--repos")?.split(",");
  if (repos && !repos.every(validRepo)) return fail("--repos must be owner/repo,… with no spaces");
  for (const f of ["--kinds", "--labels"]) {
    const xs = vals.get(f)?.split(",").map((x) => x.trim());
    if (xs?.some((x) => !x)) return fail(`${f} must be a comma-separated list with no empty entries`);
    if (xs) vals.set(f, xs.join(","));
  }
  if (cmd === "hook" && id === "install" && !(AGENT_NAMES as readonly string[]).includes(extra[0]!)) return fail(`usage: hook install ${AGENT_NAMES.join(" | ")}`);
  if (cmd === "hub" && id === "link") {
    const trust = extra[3];
    if (!TRUSTS.includes(trust!)) return fail(`trust must be one of ${TRUSTS.join(", ")}`);
  }
  if (!count(vals.get("--after"), 0)) return fail(`--after must be ${cmd === "inbox" ? "a page offset" : "an event id"}, 0 or more`);
  if (vals.has("--for") && vals.get("--for") !== "me") return fail("--for takes me");
  if (vals.has("--task") && !TASK_REF.test(vals.get("--task")!)) return fail(`${vals.get("--task")}: a task is T-<n> or <system>:<external id>`);
  const tool = vals.get("--tool");
  if (tool !== undefined && !toolNames().includes(tool)) return fail(`--tool must be one of ${toolNames().join(", ")}`);
  const interval = Number(vals.get("--interval") ?? 2);
  if (!Number.isFinite(interval) || interval < 1) return fail("--interval must be a number of seconds, at least 1");
  const n = Number(vals.get("-n") ?? 20);
  if (!Number.isInteger(n) || n < 1 || n > 10_000) return fail("-n must be an integer from 1 to 10000");
  const days = Number(vals.get("--days") ?? DEFAULT_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 3650) return fail("--days must be an integer from 1 to 3650");
  if (vals.has("--by") && !["type", "agent"].includes(vals.get("--by")!)) return fail("--by takes type or agent");
  return { cmd, id, interval, n, days, tool, name: subs ? extra[0] : undefined, args: extra, opts: Object.fromEntries(vals), owner: vals.get("--owner"), ...configPath(vals) };
}

async function main(argv: string[]) {
  const first = argv.find((a, i) => !a.startsWith("-") && !VALUED.includes(argv[i - 1]!));
  if (first && first !== "help" && !CMD_FLAGS[first]) {
    console.error(`unknown command ${first}\n${USAGE}`);
    process.exit(2);
  }
  if (first === "help" || argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(`${args.error}\n${USAGE}`);
    process.exit(2);
  }
  const { interval, n, days, tool, name, owner, args: rest, opts, path, configured, found, plugins, ignored } = args;
  const [cmd, id] = args.cmd === "runner" ? [args.id!, name] : [args.cmd, args.id];
  if (cmd === "check" && !configured) process.exit(check(resolve(id ?? ".")) ? 0 : 1);
  if (ignored) console.error("./tender.json: ignored, since only tender's own checkout uses a tender.json by itself; pass --config to use this one");
  // `bun run build` turns bun's own loading off, since it reads the `.env` of any directory.
  if (COMPILED && same(".", dirname(path)) && existsSync(".env")) process.loadEnvFile(".env");
  // Off argv, where any process on the host could read it.
  const credential = async () => {
    if (opts["--pool"] === undefined) return id!;
    const secret = (process.env.TENDER_POOL_SECRET ?? (process.stdin.isTTY ? "" : await Bun.stdin.text())).trim();
    if (!secret.startsWith("tdp_")) throw new Error("join --pool needs the pool secret (tdp_…) in TENDER_POOL_SECRET or on stdin");
    return secret;
  };
  if (cmd === "join" && opts["--hub"] !== undefined && !existsSync(path)) {
    const raw = { host: hostname().split(".")[0]!.replace(/[^A-Za-z0-9_-]/g, "-") || "node", dev: { hub: opts["--hub"], token: "file:node.token" } };
    try {
      const node = parseConfig(raw, dirname(path)).node!;
      const agent = await joinHub({ fetch }, node, await credential(), { path, text: `${JSON.stringify(raw, null, 2)}\n` }, raw.host);
      return console.error(`joined as agent ${agent}; token saved to ${node.tokenFile}; wrote ${path}`);
    } catch (e) {
      console.error(`${path}: ${(e as Error).message}`);
      process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
    }
  }
  let cfg: Config;
  try {
    cfg = await loadConfig(path, plugins);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    console.error(missing ? `${path}: not found; keep it at ~/${USER_CONFIG} or pass --config <path>${cmd === "join" ? ", or pass --hub <url> to write a developer one" : ""}` : `${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  const job = cmd === "service" ? id! : cmd;
  if (!Object.keys(cfg.repos).length && ["intake", "prs"].includes(job)) {
    console.error(`${path}: ${job} needs repos; this config only joins a hub (a "dev" section and no repos)`);
    process.exit(1);
  }
  if (!cfg.runner && ["run", "open", "resume"].includes(job)) {
    console.error(`${path}: runner ${job} needs a "runner" section`);
    process.exit(1);
  }
  if (!cfg.hub && ["hub", "agent", "pool", "backup", "intake"].includes(job)) {
    console.error(`${path}: ${cmd === "service" ? `service ${job}` : [cmd, id].join(" ")} needs a "hub" section`);
    process.exit(1);
  }
  if (found && cmd === "intake" && cfg.intake?.rules?.length) {
    console.error(`${path}: found in tender's checkout, so its hub.intake.rules never run host scripts; pass --config ${path}`);
    process.exit(1);
  }
  if (cmd === "notify-test") process.exit(await notifyTest(cfg) ? 0 : 1);
  if (cmd === "check") {
    for (const w of [...pluginLines(), ...(runsLocal(cfg) ? [localLine(cfg)] : []), ...feedbackWarnings(cfg)]) console.error(w);
    process.exit(check(resolve(id ?? "."), console.log, console.error, checkTarget(cfg, resolve(id ?? "."))) ? 0 : 1);
  }
  if (cmd === "auth") {
    const fromEnv = opts["--env"] !== undefined;
    const refuse = async (): Promise<never> => {
      throw new Error("nothing in env");
    };
    let failed = false;
    for (const agent of fromEnv && id === undefined ? AGENT_NAMES.filter((n) => optedIn(cfg, n)) : [id as AgentName]) {
      const source = cfg.hub && !cfg.runner && AGENTS[agent].auth.hub ? "hub" : authName(cfg, agent);
      if (fromEnv && source === "hub" && cfg.runner) {
        console.error(`${agent} hub: the hub holds this login, nothing to import`);
        continue;
      }
      const flow = {
        ...(cfg.hub && { hubStore: hubStore(loginFile(hubFile(cfg), agent)) }),
        env: process.env,
        tty: !fromEnv && !!process.stdin.isTTY,
        deviceAuth: opts["--device-auth"] !== undefined,
        expires: opts["--expires"],
        exec: fromEnv ? refuse : (argv: string[], env?: Record<string, string>) => Bun.spawn(argv, { env: { ...process.env, ...env }, stdio: ["inherit", "inherit", "inherit"] }).exited,
        paste: fromEnv ? refuse : async (ask: string) => {
          if (!flow.tty) return await Bun.stdin.text();
          Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" });
          try {
            return prompt(ask) ?? "";
          } finally {
            Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
            console.log();
          }
        },
      };
      try {
        if (flow.deviceAuth && !AGENTS[agent].auth[source]!.deviceAuth) throw new Error("this source has no device login: --device-auth needs a login source");
        if (flow.expires !== undefined && !AGENTS[agent].auth[source]!.expires) throw new Error("this source takes no end date: --expires needs a token source");
        console.error(`${agent} ${source}: stored ${await AGENTS[agent].auth[source]!.store({ run: spawnRun, fetch, dry: false, log: console.error, home: homedir() }, flow)}`);
        try {
          clearPauses(cfg, { home: homedir() }, agent);
        } catch (e) {
          console.error(`${agent} ${source}: stored, but its pause was not cleared: ${(e as Error).message}`);
        }
      } catch (e) {
        console.error(`auth ${agent} ${source}: ${(e as Error).message}`);
        failed = true;
      }
    }
    return failed ? process.exit(1) : undefined;
  }
  if (cmd === "hook") {
    const cli = (id === "install" ? rest[0] : id) as Cli;
    // From `/`, so bun reads no bunfig.toml or .env from the session's project.
    const command = `cd / && exec ${quote(process.execPath)}${COMPILED ? "" : ` --no-env-file ${quote(join(TENDER_DIR, "tender.ts"))}`} hook ${cli} --config ${quote(path)}${plugins ? "" : " --no-plugins"}`;
    if (argv.includes("--print")) return console.log(AGENTS[cli].hooks.print(command));
    if (id === "install") {
      const file = join(AGENTS[cli].userHome(process.env, homedir()), AGENTS[cli].hooks.file);
      try {
        return console.error(`${installHooks(file, command, AGENTS[cli].hooks.merge) ? "write" : "ok   "} ${file} (tender node hooks)`);
      } catch (e) {
        console.error(`skip ${(e as Error).message}`);
        process.exit(1);
      }
    }
    try {
      mkdirSync(cfg.workspaceRoot, { recursive: true });
      const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
      try {
        return void process.stdout.write(hook(db, Date.now(), cli, JSON.parse(await Bun.stdin.text()), undefined, undefined, (dir) => originRepo(dir, cfg)));
      } finally {
        db.close();
      }
    } catch (e) {
      console.error(`tender hook: ${(e as Error).message}`);
      process.exit(1);
    }
  }
  if (cmd === "service") {
    // The compiled binary runs itself; a checkout runs bun from the checkout, where bun reads its bunfig.toml.
    const tender: [string, ...string[]] = COMPILED ? [process.execPath] : [process.execPath, "--no-env-file", join(TENDER_DIR, "tender.ts")];
    for (const line of installService(serviceJob(id!, tender, path, COMPILED ? dirname(path) : TENDER_DIR, plugins), argv.includes("--print"))) console.log(line);
    return;
  }
  const hubDb = hubFile(cfg);
  if (cmd === "hub" && id === "serve") {
    mkdirSync(dirname(hubDb), { recursive: true });
    if (!holdLock(`${hubDb}.lock`)) {
      console.error(`another hub serve, restore or local tender runner run holds ${hubDb}.lock; stop it first`);
      process.exit(1);
    }
    migrateAtStart(hubDb, true);
    const db = opened(path, () => openHubDb(hubDb));
    const io: Io = { run: spawnRun, fetch, dry: false, log: console.error, home: homedir(), event: hubEvents(db, cfg.host, console.error) };
    let ws: Watch[];
    try {
      ws = watches(cfg, io);
    } catch (e) {
      console.error(`${path}: ${(e as Error).message}`);
      process.exit(1);
    }
    const route = refRouter(cfg, io);
    const { areasOf, pace, app, attribution } = hubPolicy(cfg, io);
    const brokers = Object.fromEntries(AGENT_NAMES.flatMap((n) => Object.values(AGENTS[n].auth).flatMap((a) => (a.broker ? [[n, a.broker]] : []))));
    const logins = hubLogins(hubDb, brokers, io, lockFd);
    const version = tenderVersion();
    const served = serve(db, cfg.hub!.hostname, cfg.hub!.port, io.log, route, ws, (stopped) => gate(db, Date.now, cfg, io, route, stopped), cfg.hub!.gateMs, areasOf, cfg.hub!.hopLimit, cfg.hub!.mention, pace, app, io, logins, judgeOf(cfg), attribution, version);
    let asked = false;
    // A second signal does not wait for the loops' running work.
    const shutdown = () => (asked ? (db.close(), process.exit(1)) : ((asked = true), void served.stop().finally(() => (db.close(), process.exit(0)))));
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, shutdown);
    console.error(`hub on ${served.url}, store ${hubDb}${version ? `, tender ${version}` : ""}`);
    if (!version) console.error(`WARN tender version unknown (no release tag in ${TENDER_DIR}, no TENDER_VERSION): machines on another version are not refused`);
    if (!app) console.error(NO_APP);
    return;
  }
  if (cmd === "hub" && (id === "backup" || id === "restore")) {
    try {
      if (id === "backup") return console.error(`${hubDb} backed up to ${backup(hubDb)}`);
      mkdirSync(dirname(hubDb), { recursive: true });
      if (!holdLock(`${hubDb}.lock`)) throw new Error(`hub serve or a local tender runner run holds ${hubDb}.lock; stop it first`);
      if (!holdLock(`${hubDb}.admin.lock`)) throw new Error(adminHeld(hubDb));
      for (const [what, lock] of [["runner run", ".lock"], ["prs", ".prs.lock"], ["runner open or runner resume", ".pass.lock"]]) {
        const held = join(cfg.workspaceRoot, lock!);
        if (!holdLock(held)) throw new Error(`a tender ${what} holds ${held}; stop it first`);
      }
      return console.error(`${hubDb} restored from ${resolve(name!)}; event ${restore(resolve(name!), hubDb, Date.now(), console.error)} marks the restore, so node cursors past the backup are refused`);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
  if (cmd === "hub" || cmd === "agent" || cmd === "pool") {
    let user = rest[2];
    let note = "";
    try {
      const io: Io = { run: spawnRun, fetch, dry: false, log: console.error, home: homedir() };
      mkdirSync(dirname(hubDb), { recursive: true });
      if (!holdLock(`${hubDb}.admin.lock`, true)) throw new Error(adminRefused(hubDb));
      // A linked user's stored id ends its link as it is: a lookup takes only a login or email.
      if (id === "link" && !(rest[3] === "other" && isLinked(hubDb, rest[1]!, user!))) user = await linkUser(io, rest[1]!, user!);
      const db = openHubDb(hubDb);
      try {
        if (id === "link") linkHuman(db, Date.now(), name!, rest[1]!, user!, rest[3] as Trust);
        else if (cmd === "pool") note = poolCommand(db, Date.now(), id!, name!, rest[1], owner, opts);
        else if (cmd === "agent") note = agentCommand(db, Date.now(), id!, name!, owner, argv, opts);
        else if (id === "revoke-owner") note = [revoked(revokeTokensOf(db, Date.now(), "human", name!), `owner ${name}`), ...links(db).filter((l) => l.name === name).map((l) => `${l.tracker} user ${l.user} is still linked to ${name}, trust ${l.trust}; ${unlink(l)}`)].join("\n");
        else console.log(ownerToken(db, Date.now(), name!));
      } finally {
        db.close();
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
    if (cmd !== "hub" || id === "revoke-owner") return note && console.error(note);
    return console.error(id === "link" ? `${rest[1]} user ${rest[2]}${user === rest[2] ? "" : ` (id ${user})`} is ${name}, trust ${rest[3]}` : `owner token for ${name}; shown once`);
  }
  if (cmd === "join" || cmd === "task" || cmd === "feed" || cmd === "node" || cmd === "asks" || cmd === "inbox" || cmd === "team" || cmd === "msg" || cmd === "why" || cmd === "private" || cmd === "share") {
    const local = runsLocal(cfg) && (cmd === "task" || cmd === "asks" || cmd === "msg" || cmd === "why");
    if (local && !holdLock(`${hubDb}.admin.lock`, true)) {
      console.error(adminRefused(hubDb));
      process.exit(1);
    }
    const hio: Io = { run: spawnRun, fetch: globalThis.fetch, dry: false, log: console.error, home: homedir() };
    // No node: the local hub with its owner token only, so this never revokes a running run's node token.
    const hub = local ? opened(path, () => localHub(cfg, console.error, hio, hubPolicy(cfg, hio, false))) : undefined;
    const fetch = hub ? hub.route(globalThis.fetch) : globalThis.fetch;
    const node = cfg.node ?? hub?.owner;
    if (!node) {
      console.error(`${path}: ${cmd} needs a hub URL: runner.hub and runner.token, or dev.hub and dev.token`);
      process.exit(1);
    }
    try {
      if (cmd === "join" && opts["--hub"] !== undefined && opts["--hub"].replace(/\/$/, "") !== node.hub) throw new Error(`${path} already names hub ${node.hub}; edit it or pass another --config`);
      if (cmd === "join") return console.error(`joined as agent ${await joinHub({ fetch }, node, await credential(), undefined, cfg.host)}; token saved to ${node.tokenFile}`);
      if (cmd === "node") {
        const held = join(cfg.workspaceRoot, ".node.lock");
        if (!holdLock(held)) throw new Error(`another tender node holds ${held}`);
        const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
        reap(db, Date.now());
        setInterval(() => {
          try {
            reap(db, Date.now());
          } catch (e) {
            console.error(`reap failed: ${(e as Error).message}`);
          }
        }, REAP_MS);
        const holder = hubHolder({ fetch }, node);
        const look = () =>
          Promise.all([
            holdQueued(db, console.error, holder).catch((e) => console.error(`queued messages not held: ${(e as Error).message}`)),
            reportObserved({ ...cfg, node }, { run: spawnRun, fetch, dry: false, log: console.error, home: homedir() }, db).catch((e) => console.error(`observed areas not sent: ${(e as Error).message}`)),
            // Presence after tend, so it carries the branch and claim this tick read.
            tend({ run: spawnRun, fetch, dry: false, log: console.error, home: homedir() }, node, db, cfg)
              .catch((e) => void console.error(`sessions not tended: ${(e as Error).message}`))
              .then((verified) => reportPresence({ fetch }, node, db, verified).catch((e) => console.error(`presence not sent: ${(e as Error).message}`))),
          ]).finally(() => setTimeout(look, OBSERVE_MS));
        void look();
        const native = Object.fromEntries(Object.entries(AGENTS).flatMap(([n, a]) => (a.deliverer ? [[n, a.deliverer({ run: spawnRun })]] : [])));
        return await follow({ fetch, log: console.error }, node, db, (e) => (console.log(JSON.stringify(e)), deliverEvent(db, native, e, console.error, holder)));
      }
      const nodeDb = join(cfg.workspaceRoot, NODE_DB);
      const withNodeDb = <T>(fn: (db?: ReturnType<typeof openNodeDb>) => T) => {
        if (!existsSync(nodeDb)) return fn();
        const db = openNodeDb(nodeDb);
        try {
          return fn(db);
        } finally {
          db.close();
        }
      };
      const target = () => (!node.local && hasOwnerToken(node) && withNodeDb((db) => inLiveSession(db)) ? { ...node, session: true } : node);
      if (cmd === "asks") {
        const out = await asks({ fetch }, id === undefined ? node : target(), id, rest);
        return out && console.log(out);
      }
      if (cmd === "why") {
        const wins = cfg.runner ? await windows(cfg, hio) : undefined;
        return console.log(await why({ fetch }, node, id!, argv.includes("--json"), wins && ((repo, task) => hostWhy(cfg, wins, repo, task))));
      }
      if (cmd === "inbox") {
        const out = await inbox({ fetch }, node, Number(opts["--after"] ?? 0));
        return out && console.log(out);
      }
      if (cmd === "team") {
        const t = await team({ fetch }, node);
        if ("error" in t) throw new Error(teamLines(t)[0]);
        const out = argv.includes("--json") ? JSON.stringify(t, null, 2) : teamLines(t).join("\n");
        return out && console.log(out);
      }
      if (cmd === "feed") return void (await feed({ fetch }, node, opts["--after"] === undefined ? undefined : Number(opts["--after"]), !argv.includes("--no-follow"), console.log, opts["--task"]));
      if (cmd === "msg" || (cmd === "task" && id === "status")) {
        const all = cmd === "msg" && id !== "ls" ? [id!, ...rest] : rest;
        const given = all.length === (cmd === "task" ? 2 : id === "ls" ? 1 : 3) ? all.shift() : undefined;
        if (id !== "ls") refuseOwnerWrite(target());
        const t = withNodeDb((db) => taskOf(db, given));
        if (id === "ls") return void (await thread({ fetch }, node, t));
        return console.log(await say({ fetch }, node, t, cmd === "task" ? "status" : all[0]!, all.at(-1)!, opts));
      }
      if (cmd === "private" || cmd === "share") {
        if (!withNodeDb((db) => !!db && setShare(db, cmd === "private" ? "private" : "ticket-branch"))) throw new Error(`no live registered session runs this command; run it from inside an agent session that has tender's hooks (\`tender hook install ${AGENT_NAMES.join("|")}\`)`);
        return console.error(cmd === "private" ? "this session is private: it reports nothing and holds no task from the next minute" : "this session shares: its ticket-named branch links that ticket's task");
      }
      const taskNode = id === "ls" || id === "show" ? node : target();
      const claimed = async (t: string, hold: { attempt_id: number; fence: number }) => {
        if (!existsSync(nodeDb)) return;
        try {
          const db = openNodeDb(nodeDb);
          await bindClaim({ fetch, log: console.error, run: spawnRun }, taskNode, db, t, hold).finally(() => db.close());
        } catch (e) {
          console.error(`claimed, but not bound to this session: ${(e as Error).message}`);
        }
      };
      const out = await task({ fetch }, taskNode, id!, rest, opts, claimed);
      return out && console.log(out);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
    }
  }
  const dry = argv.includes("--dry-run");
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
  const lock = join(cfg.workspaceRoot, ".lock");
  if (cmd === "run" && !holdLock(lock)) {
    console.error(`another tender runner run holds ${lock}; stop it first`);
    process.exit(1);
  }
  // A run reads its token per call: a join swapping it underneath would read as that token refused and end the run.
  if (cmd === "run" && cfg.node && !holdLock(tokenLock(cfg.node.tokenFile))) {
    console.error(`a tender join or another tender runner run holds ${tokenLock(cfg.node.tokenFile)}; stop it first`);
    process.exit(1);
  }
  // open and resume work the local hub as a node host's do; their node token is minted only when dead, which a live run never lets it be.
  const solo = runsLocal(cfg);
  const shown = solo && (cmd === "status" || cmd === "watch");
  const local = solo && (cmd === "run" || cmd === "open" || cmd === "resume" || shown);
  if (local && cmd === "run" && !holdLock(`${hubDb}.lock`)) {
    console.error(`a hub serve or restore holds ${hubDb}.lock; stop it first, or set runner.hub to its URL and runner.token, then tender join, to work its tasks`);
    process.exit(1);
  }
  if (cmd === "run") migrateAtStart(hubDb, local);
  const restoring = () => {
    console.error(adminRefused(hubDb));
    process.exit(1);
  };
  if (local && cmd !== "run" && !shown && !holdLock(`${hubDb}.admin.lock`, true)) restoring();
  const hio: Io = { run: spawnRun, fetch, dry, log, home: homedir() };
  const start = () => localHub(cfg, log, hio, { node: !shown, ...hubPolicy(cfg, hio, !shown) });
  // status and watch still show the worktrees when the local hub cannot open.
  const hub = !local ? undefined : !shown ? opened(path, start) : (() => {
    let admin: number | undefined;
    try {
      admin = lockFd(`${hubDb}.admin.lock`, true);
      if (admin === undefined) return restoring();
      return start();
    } catch (e) {
      if (admin !== undefined) closeSync(admin);
      console.error(`${path}: local hub not shown: ${said(e)}`);
    }
  })();
  if (cmd === "run") for (const w of localHubWarnings(cfg)) log(w);
  if (hub && !shown) cfg = { ...cfg, node: hub.node };
  const viewer = cfg.node ?? hub?.owner;
  const inProc = shown && !!hub;
  const unbuilt = local && shown && !hub;
  const routed = hub ? hub.route(fetch) : fetch;
  const record = (m: (m: string) => void) => notifying(cfg.node && !dry ? forward({ fetch: routed }, cfg.node, join(cfg.workspaceRoot, NODE_DB), m) : events(cfg, dry, m), cfg, m);
  const io: Io = { run: spawnRun, fetch: routed, dry, log, home: homedir(), event: record(log) };
  if (cmd === "doctor") {
    const heard: { judge?: HubJudge; badClones?: string[] } = {};
    for (const w of localHubWarnings(cfg)) console.log(w);
    return preflight(cfg, io, probeSources, console.log, heard)
      .then(async (ready) => {
        for (const l of pluginLines()) console.log(l);
        return (await doctor(cfg, io, TENDER_DIR, console.log, process.platform, heard.judge, heard.badClones)) && ready;
      })
      .then(
        (ok) => process.exit(ok ? 0 : 1),
        (e) => {
          console.error(`doctor: ${e.message}`);
          process.exit(1);
        },
      );
  }
  if (cmd === "stats") {
    const r = await stats(cfg, { ...io, log: (m) => console.error(m) }, { days, by: opts["--by"] as "type" | "agent" | undefined }).catch(refusedStore(path));
    return console.log(argv.includes("--json") ? JSON.stringify(r, null, 2) : statsTable(r));
  }
  if (cmd === "status") {
    if (!argv.includes("--json")) return console.log(await status(cfg, io, viewer, inProc, unbuilt, undefined, argv.includes("--all")));
    const asked = viewer ? hubStatus(io, viewer, inProc) : Promise.resolve(undefined);
    const [worktrees, hub, crew, auth] = await Promise.all([snapshot(cfg, io), asked, viewer && team(io, viewer), localAuth(cfg, io, asked)]);
    return console.log(JSON.stringify(hub || auth ? { worktrees, ...(hub && { hub, team: crew }), ...(auth && { auth }) } : worktrees, null, 2));
  }
  if (cmd === "watch")
    return watch({
      plain: argv.includes("--plain"),
      tty: !!process.stdout.isTTY && !!process.stdin.isTTY,
      dash: () => dashboard(cfg, io, interval, viewer, inProc),
      fallback: async () => {
        // The forge login is checked once per watch, not every redraw: each check is a network call.
        const forge = cfg.runner ? forgeLogin(cfg, io) : undefined;
        for (;;) {
          process.stdout.write(`\x1b[H\x1b[2J${new Date().toLocaleTimeString()}  every ${interval}s, Ctrl-C to stop\n\n${await status(cfg, io, viewer, inProc, unbuilt, forge, true)}\n`);
          await Bun.sleep(interval * 1000);
        }
      },
    });
  if (cmd === "tail")
    return tail(cfg, id!, n, !argv.includes("--no-follow")).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  if (cmd === "open") {
    const env = process.env;
    const stores = Object.fromEntries(AGENT_NAMES.map((n) => [n, AGENTS[n].userHome(env, io.home)])) as Record<AgentName, string>;
    const err = (m: string) => console.error(m);
    const eio = { ...io, log: err, event: record(err) };
    const node = worker({ ...cfg, node: cfg.node! }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB)));
    const h = await handoff(cfg, eio, id!, tool === undefined ? undefined : toolNamed(tool), stores, env.VISUAL || env.EDITOR, nodePark(node), env.PATH).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
    const unpark = isNative(h.id) ? `; run \`tender task unpark ${h.id}\` once its PR may merge` : "; remove the needs-human label once its PR may merge";
    console.error(`${h.key}/${h.id} is handed off; \`bun tender.ts runner resume ${h.key}/${h.id}\` gives it back${unpark}`);
    const code = argv.includes("--exec") ? await execHandoff(cfg, h.tool, h.wt, h.argv, env) : await launchTool(h.tool, h.wt, h.argv, { exec: false, env });
    if (code === undefined) return;
    process.exit(code);
  }
  if (cmd === "resume")
    return (async () => {
      const c = ticketClone(cfg, id!);
      const node = worker({ ...cfg, node: cfg.node! }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB)));
      await resume(cfg, io, c, TENDER_DIR, (open) => node.resumed(c.key, c.id, open), () => node.seated(c.key, c.id), () => node.reviewing(c.key, c.id)).catch(async (e) => {
        await node.settled();
        throw e;
      });
    })().catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  if (cmd === "intake") {
    // Keyed to the store, so two workspaces on one hub.db never file the same result twice.
    if (!io.dry && !holdLock(`${hubDb}.intake.lock`)) {
      console.error(`another tender intake holds ${hubDb}.intake.lock`);
      process.exit(1);
    }
    if (!io.dry && !holdLock(`${hubDb}.admin.lock`, true)) {
      console.error(adminRefused(hubDb));
      process.exit(1);
    }
    for (const key of intakeRepos(cfg))
      await cloned(cfg, io, cfg.repos[key]!).catch((e) => io.log(`clone ${key} failed: ${e.message}`));
    return intake(cfg, { ...io, event: events(cfg, dry, log) }, { only: id, runOperator: (op, ruleId, rechecks, state, warnings) => runOperatorRule(cfg, io, TENDER_DIR, op, ruleId, rechecks, state, warnings) }).catch(refusedStore(path));
  }
  if (cmd === "prs") {
    const held = join(cfg.workspaceRoot, ".prs.lock");
    if (!io.dry && !holdLock(held)) {
      console.error(`another tender prs holds ${held}`);
      process.exit(1);
    }
    const own = !io.dry && runsLocal(cfg);
    if (own && !holdLock(`${hubDb}.admin.lock`, true)) {
      console.error(adminRefused(hubDb));
      process.exit(1);
    }
    // The owner token on a local hub, so prs never re-mints the node token a run holds.
    let hub: ReturnType<typeof localHub> | undefined;
    try {
      hub = own ? localHub(cfg, log, io) : undefined;
    } catch (e) {
      log(`hub tasks' PRs not checked: ${(e as Error).message}`);
    }
    const node = own ? hub?.owner : cfg.node;
    return console.log(await prs(cfg, io, { native: node && runsNative(cfg) ? nativeEnds({ ...io, fetch: hub ? hub.route(io.fetch) : io.fetch }, node) : undefined }));
  }
  await cloneAll(cfg, io);
  const remote = !cfg.judge && cfg.node ? await hubStatus(io, cfg.node) : undefined;
  for (const w of await bareKeyWarnings(cfg, { ...io, dry: true, event: undefined, log: () => {} }, remote && !("error" in remote) ? remote.judge : undefined)) io.log(w);
  if (process.platform === "linux" && !SYSTEMD) io.log("sessions run without systemd scopes: no user manager ($XDG_RUNTIME_DIR/systemd/private missing), so a stop kills only the tmux window");
  // After the clones, so a hub poll's project lookup never clones a repo beside cloneAll.
  hub?.start();
  mkdirSync(cfg.workspaceRoot, { recursive: true });
  const node = worker({ ...cfg, node: cfg.node! }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB)));
  // Renewing first finds a claim lost while tender was down before reconcile writes anything for it.
  // A refused token ends the run, its held sessions stopped, so a supervisor's restart can join again.
  let ending: Promise<never> | undefined;
  const ended = () => {
    const code = node.refusedToken();
    // Exits only once every session is stopped, holding up passes and pulls meanwhile: a revoked instance cannot rejoin to retry.
    return code
      ? (ending ??= node.stopAll().then(() => {
          console.error(`the hub refused this node's token (${code}); sessions stopped`);
          return process.exit(TOKEN_EXIT[code]);
        }))
      : undefined;
  };
  const tick = () => ending ?? node.tick().catch((e) => io.log(`tick failed: ${e.message}`)).then(ended);
  const renew = () => ending ?? node.renew().catch((e) => io.log(`renew failed: ${e.message}`)).then(ended);
  // Checked again under the lock: a token refused while this waited for it starts no pass.
  const poll = async () => (await tick(), await passLocked(cfg, io.log, async () => (node.refusedToken() ? undefined : pass(cfg, io, node))), ended());
  // Its own timer: a pass can block for minutes, longer than a 5-minute lease.
  setInterval(tick, RENEW_MS);
  // Apart from the tick, so its slow upkeep never holds a renew up.
  setInterval(renew, RENEW_MS);
  const showFirst = firstTask(cfg, io, hub);
  void showFirst();
  for (;;) {
    await poll();
    void showFirst();
    for (const until = Date.now() + cfg.pollIntervalMs; Date.now() < until; void showFirst())
      await idle(cfg, io, node, Math.min(MAX_PULL_WAIT, Math.ceil((until - Date.now()) / 1000)), TENDER_DIR, (f) => passLocked(cfg, io.log, f)).catch((e) => io.log(`pull failed: ${e.message}`)).then(ended);
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
