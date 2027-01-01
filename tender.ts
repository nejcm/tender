#!/usr/bin/env bun
import { SQLiteError } from "bun:sqlite";
import { createPrivateKey } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { allowedRepo, attributionOf, checkTarget, feedbackWarnings, intakeRepos, judgeOf, loadConfig, maxFindingsOf, NO_APP, originRepo, parseConfig } from "./src/config/config";
import { dashboard, watch } from "./src/ui/dash";
import { bareKeyWarnings, doctor, preflight, toolProblem } from "./src/doctor";
import { checkSqlite, events, hubFile, openHubDb, StoreRefused } from "./src/db";
import { firstTask } from "./src/first-task";
import { localHub, localHubWarnings, probeSources, runsLocal } from "./src/local";
import { notifying, notifyTest } from "./src/notify";
import { MAX_PULL_WAIT } from "./src/hub/api";
import { linkHuman, links, newAgent, ownerToken, revokeTokensOf, type Trust, unlink } from "./src/hub/auth";
import { newPool, pools, revokePool } from "./src/hub/pools";
import { backup, emptyStore, migratesFrom, migrateStore, restore } from "./src/hub/backup";
import { gate } from "./src/hub/gate";
import { hubEvents } from "./src/hub/runs";
import { commitLogin, hubLogins, loginFile } from "./src/hub/logins";
import { serve } from "./src/hub/serve";
import { asks, feed, hasOwnerToken, joinHub, refuseOwnerWrite, say, thread, token, TOKEN_EXIT, task, tokenLock, why } from "./src/node/cli";
import { follow, forward, NODE_DB, openNodeDb } from "./src/node/client";
import { deliverEvent, holdQueued, hubHolder } from "./src/node/deliver";
import { OBSERVE_MS, reportObserved } from "./src/node/observe";
import { bindClaim, tend } from "./src/node/link";
import { type Cli, hook, inLiveSession, installHooks, reap, reportPresence, senderOf, setShare, taskOf } from "./src/node/registry";
import { RENEW_MS, worker } from "./src/node/worker";
import { AGENT_NAMES, AGENTS, authName, clearPauses, hearHub, optedIn, type AgentName } from "./src/agents";
import { handoff, isNative, nodePark, ticketClone } from "./src/session/handoff";
import { launchTool } from "./src/handoff/launch";
import { toolNamed } from "./src/handoff/registry";
import { installService, serviceJob } from "./src/service";
import { nativeEnds, prs } from "./src/prs";
import { stats, statsTable } from "./src/stats";
import { resume } from "./src/session/launcher";
import { cloned, cloneAll } from "./src/session/clone";
import { isolationReason, secretNames } from "./src/session/grants";
import { windows } from "./src/session/windows";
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
import { pluginLines, said, survivePlugins } from "./src/trackers/plugins";
import type { Watch } from "./src/hub/intake";
import { intake } from "./src/hub/intake-rules";
import { runOperatorRule } from "./src/session/intake";
import type { Config, Io, Profile, Repo, RepoConfig } from "./src/types";
import type { HubJudge } from "./src/protocol";
import { COMPILED, dur, flock, json, passLocked, piped, printable, quote, stamped, SYSTEMD, TENDER_DIR, tenderVersion } from "./src/util";
import { spawnRun } from "./src/run";
import { commandOf, parseArgs, same, usageOf, USER_CONFIG } from "./src/args";

const logOut = (m: string) => console.log(printable(m));
const logErr = (m: string) => console.error(printable(m));

const cliIo = (fetch = globalThis.fetch): Io => ({ run: spawnRun, fetch, dry: false, log: logErr, home: homedir() });

const nodeWorker = (cfg: Config, io: Io) => worker({ ...cfg, node: cfg.node! }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB)));

export const sourceLines = (cfg: Config, io: Io, unbuilt = false) => [
  ...(runsNative(cfg) ? [`source ${NATIVE.name}  ${NATIVE_DESCRIBE}`] : []),
  ...cfg.sources.map((s) => `source ${s.name}  ${unbuilt ? s.tracker : makeTracker(s, io, Object.keys(cfg.repos)).describe()}`),
];

// A local hub that cannot start (a source without a feed, a bad App key) stops the command as `hub serve` would.
const opened = <T>(path: string, f: () => T): T => {
  try {
    return f();
  } catch (e) {
    logErr(`${path}: ${said(e)}`);
    process.exit(1);
  }
};
const refusedStore = (path: string) => (e: unknown): never => {
  // A wrong statement or a broken constraint is a bug whose stack is wanted; any other code is the disk's or the file's trouble.
  if (!(e instanceof StoreRefused) && !(e instanceof SQLiteError && !/^SQLITE_(ERROR|CONSTRAINT)/.test(e.code ?? ""))) throw e;
  logErr(`${path}: ${e.message}`);
  process.exit(1);
};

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

const NO_HUB_URL = "needs a hub URL: runner.hub and runner.token, or dev.hub and dev.token";

export const startLine = (what: string, cfg: Config, path: string, version = tenderVersion()) =>
  `${what} as ${cfg.host}, hub ${cfg.node && !cfg.node.local ? cfg.node.hub : `local, store ${hubFile(cfg)}`}, config ${path}, workspace ${cfg.workspaceRoot}${version ? `, tender ${version}` : ""}`;

const AREAS_MS = 10_000;

// The App's key is parsed now, so a bad one stops the start instead of failing every mint.
export const hubPolicy = (cfg: Config, io: Io, mints = true) => {
  const gh = mints ? cfg.hub?.githubApp : undefined;
  let app: { id: number; key: string; fetch: typeof fetch } | undefined;
  try {
    app = gh && { id: gh.id, key: readFileSync(gh.keyFile, "utf8"), fetch };
    if (app) createPrivateKey(app.key);
  } catch (e) {
    console.error(`hub.githubApp.key ${gh!.keyFile}: ${(e as Error).message}`);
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
  const asked = node ? hubStatus(io, node, inProc, true) : Promise.resolve(undefined);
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

/** Agent keys stay for the person's own CLI. */
export const execHandoff = (cfg: Config, tool: string, wt: string, argv: string[], env: Record<string, string | undefined> = process.env) => {
  const drop = new Set([...secretNames(cfg), "TENDER_POOL_SECRET"]);
  return launchTool(tool, wt, argv, { exec: true, env: Object.fromEntries(Object.entries(withoutTrackerSecrets(env)).filter(([k]) => !drop.has(k))) });
};

/** Closing the returned descriptor releases the lock. */
export function lockFd(file: string, shared = false) {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "a", 0o600);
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

/** Held for the process lifetime; released on any exit, SIGKILL included. */
export const holdLock = (file: string, shared = false) => lockFd(file, shared) !== undefined;

function lockOrExit(file: string, why: string, shared = false) {
  try {
    if (holdLock(file, shared)) return;
    console.error(why);
  } catch (e) {
    console.error(`${file} could not be locked: ${(e as Error).message}`);
  }
  process.exit(1);
}

const adminHeld = (store: string) => `a hub owner-token, agent new, pool, hub link or intake, or on a local hub a task, asks, msg, why, prs, status, watch, runner open or runner resume, holds ${store}.admin.lock; let it finish first`;

const adminRefused = (store: string) => `hub restore is replacing ${store}, or a starting hub serve or runner run is migrating it; run this again after it`;

function migrateAtStart(store: string, holdsStore: boolean, say: (m: string) => void = console.error) {
  const held: number[] = [];
  const take = (lock: string) => {
    const fd = lockFd(lock);
    if (fd !== undefined) held.push(fd);
    return fd !== undefined;
  };
  try {
    if (emptyStore(store)) {
      if (holdsStore && existsSync(`${store}.bak`)) say(`WARN ${store} is missing or empty, so this starts a new, empty store; to have the backup back, stop this and run tender hub restore ${store}.bak`);
      return;
    }
    // A runner with a hub URL does not hold the store; a hub serve on this host, perhaps of the older version, may be using it.
    if (!holdsStore && !take(`${store}.lock`)) return;
    if (migratesFrom(store) === undefined) return;
    if (!take(`${store}.admin.lock`)) throw new Error(adminHeld(store));
    const done = migrateStore(store);
    if (done) say(`${store} migrated from schema ${done.from} to ${done.to}; the store as it was is ${done.backup}`);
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
  if (sub === "revoke") return `${revoked(revokeTokensOf(db, at, "agent", name), `agent ${name}`)}, and any unused join code`;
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

const REAP_MS = 60_000;

const hasCompose = () => {
  try {
    return Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};

export function check(dir: string, print = console.log, fail = console.error, target?: { profile: Profile; repo?: Repo }, host = { abi: landlockAbi, compose: hasCompose }) {
  let c: RepoConfig;
  let profile: Profile;
  const repo = target?.repo;
  try {
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir}: not a directory`);
    profile = target?.profile ?? defaultProfile();
    c = parseRepoConfig(dirEntries(dir), profile);
  } catch (e) {
    fail(`${join(dir, ".tender")}: invalid:\n  ${(e as Error).message}`);
    return false;
  }
  const { areas, ...rest } = c;
  print(json({ ...rest, scopes: areas ?? {}, tracker: c.tracker ?? null, autoMerge: c.autoMerge ? `${c.autoMerge} (capped by the host's autoMerge)` : "unset (the host's autoMerge)", criticalPaths: [...CRITICAL_PATHS, ...c.criticalPaths], testPaths: [...TEST_PATHS, ...c.testPaths], profile: profile.dir }, 2));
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

// On stderr beside a passing check: what it checked may not be what the caller meant.
function checkNotes(dir: string, cfg?: Config) {
  const at = join(dir, ".tender");
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return [
    ...(existsSync(join(at, "config.yaml")) ? [] : [existsSync(join(at, "config.yml")) ? `WARN ${at}/config.yml is not read; name it config.yaml` : `no ${at}/config.yaml: these are the defaults`]),
    ...(cfg && Object.keys(cfg.repos).length && !checkTarget(cfg, dir).repo ? [`WARN the origin of ${dir} matches no repo in this config's repos: checked with the config's default profile, not as the runner would for a repo`] : []),
  ];
}

async function authCommand(cfg: Config, id: string | undefined, opts: Record<string, string>) {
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
      console.error(`${agent} ${source}: stored ${await AGENTS[agent].auth[source]!.store(cliIo(), flow)}`);
      try {
        clearPauses(cfg, { home: homedir() }, agent);
      } catch (e) {
        logErr(`${agent} ${source}: stored, but its pause was not cleared: ${(e as Error).message}`);
      }
    } catch (e) {
      logErr(`auth ${agent} ${source}: ${(e as Error).message}`);
      failed = true;
    }
  }
  return failed ? process.exit(1) : undefined;
}

async function hookCommand(cfg: Config, id: string, rest: string[], argv: string[], path: string, plugins: boolean) {
  const cli = (id === "install" ? rest[0] : id) as Cli;
  // From `/`, so bun reads no bunfig.toml or .env from the session's project.
  const command = `cd / && exec ${quote(process.execPath)}${COMPILED ? "" : ` --no-env-file ${quote(join(TENDER_DIR, "tender.ts"))}`} hook ${cli} --config ${quote(path)}${plugins ? "" : " --no-plugins"}`;
  if (argv.includes("--print")) return console.log(AGENTS[cli].hooks.print(command));
  if (id === "install") {
    const file = join(AGENTS[cli].userHome(process.env, homedir()), AGENTS[cli].hooks.file);
    try {
      return console.error(`${installHooks(file, command, AGENTS[cli].hooks.merge) ? "write" : "ok   "} ${file} (tender node hooks)`);
    } catch (e) {
      logErr(`skip ${(e as Error).message}`);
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
    logErr(`tender hook: ${(e as Error).message}`);
    process.exit(1);
  }
}

async function hubServe(cfg: Config, hubDb: string, path: string) {
  const log = (m: string) => logErr(stamped(m));
  survivePlugins(log);
  lockOrExit(`${hubDb}.lock`, `another hub serve, restore or local tender runner run holds ${hubDb}.lock; stop it first`);
  // Its warning comes once, so this must run before anything opens the store.
  opened(path, () => checkSqlite(log));
  migrateAtStart(hubDb, true, log);
  const db = opened(path, () => openHubDb(hubDb));
  const io: Io = { ...cliIo(), log, event: hubEvents(db, cfg.host, log) };
  let ws: Watch[];
  try {
    ws = watches(cfg, io);
  } catch (e) {
    logErr(`${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  const route = refRouter(cfg, io);
  const { areasOf, pace, app, attribution } = hubPolicy(cfg, io);
  const brokers = Object.fromEntries(AGENT_NAMES.flatMap((n) => Object.values(AGENTS[n].auth).flatMap((a) => (a.broker ? [[n, a.broker]] : []))));
  const logins = hubLogins(hubDb, brokers, io, lockFd);
  const version = tenderVersion();
  const served = opened(path, () => serve(db, cfg.hub!.hostname, cfg.hub!.port, io.log, { route, watches: ws, gate: (stopped) => gate(db, Date.now, cfg, io, route, stopped), gateMs: cfg.hub!.gateMs, areasOf, hopLimit: cfg.hub!.hopLimit, mention: cfg.hub!.mention, pace, spelled: (r) => allowedRepo(cfg, r), app, io, logins, judge: judgeOf(cfg), maxFindings: maxFindingsOf(cfg), attribution, version, heartbeat: cfg.hub!.heartbeat }));
  let asked = false;
  // A second signal does not wait for the loops' running work.
  const shutdown = () => (asked ? (db.close(), process.exit(1)) : ((asked = true), void served.stop().finally(() => (db.close(), process.exit(0)))));
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, shutdown);
  log(`hub on ${served.url}, store ${hubDb}${version ? `, tender ${version}` : ""}`);
  if (!version) log(`WARN tender version unknown (no release tag in ${TENDER_DIR}, no TENDER_VERSION): machines on another version are not refused`);
  if (!app) log(NO_APP);
  return;
}

async function nodeDaemon(cfg: Config, path: string, node: NonNullable<Config["node"]>, fetch: typeof globalThis.fetch) {
  const held = join(cfg.workspaceRoot, ".node.lock");
  if (!holdLock(held)) throw new Error(`another tender node holds ${held}`);
  logErr(startLine("node", cfg, path));
  const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
  reap(db, Date.now());
  setInterval(() => {
    try {
      reap(db, Date.now());
    } catch (e) {
      logErr(`reap failed: ${(e as Error).message}`);
    }
  }, REAP_MS);
  const holder = hubHolder({ fetch }, node);
  const look = () =>
    Promise.all([
      holdQueued(db, logErr, holder).catch((e) => logErr(`queued messages not held: ${(e as Error).message}`)),
      reportObserved({ ...cfg, node }, cliIo(fetch), db).catch((e) => logErr(`observed areas not sent: ${(e as Error).message}`)),
      // Presence after tend, so it carries the branch and claim this tick read.
      tend(cliIo(fetch), node, db, cfg)
        .catch((e) => void logErr(`sessions not tended: ${(e as Error).message}`))
        .then((verified) => reportPresence({ fetch }, node, db, verified).catch((e) => logErr(`presence not sent: ${(e as Error).message}`))),
    ]).finally(() => setTimeout(look, OBSERVE_MS));
  void look();
  const native = Object.fromEntries(Object.entries(AGENTS).flatMap(([n, a]) => (a.deliverer ? [[n, a.deliverer({ run: spawnRun })]] : [])));
  return await follow({ fetch, log: logErr }, node, db, (e) => (console.log(json(e)), deliverEvent(db, native, e, logErr, holder)));
}

async function runLoop(cfg: Config, io: Io, hub: ReturnType<typeof localHub> | undefined) {
  survivePlugins(io.log);
  // Every claim would be given back until its task blocks.
  const problem = await toolProblem(cfg, io);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  await cloneAll(cfg, io);
  const remote = !cfg.judge && cfg.node ? await hubStatus(io, cfg.node) : undefined;
  for (const w of await bareKeyWarnings(cfg, { ...io, dry: true, event: undefined, log: () => {} }, remote && !("error" in remote) ? remote.judge : undefined)) io.log(w);
  if (process.platform === "linux" && !SYSTEMD) io.log("sessions run without systemd scopes: no user manager ($XDG_RUNTIME_DIR/systemd/private missing), so a stop kills only the tmux window");
  // After the clones, so a hub poll's project lookup never clones a repo beside cloneAll.
  hub?.start();
  mkdirSync(cfg.workspaceRoot, { recursive: true });
  const node = nodeWorker(cfg, io);
  // Renewing first finds a claim lost while tender was down before reconcile writes anything for it.
  // A refused token ends the run, its held sessions stopped, so a supervisor's restart can join again.
  let ending: Promise<never> | undefined;
  const ended = () => {
    const code = node.refusedToken();
    // Exits only once every session is stopped, holding up passes and pulls meanwhile: a revoked instance cannot rejoin to retry.
    return code
      ? (ending ??= node.stopAll().then(() => {
          console.error(`the hub refused this node's token (${code}); sessions stopped`);
          // A local hub writes its runner a new token at each start, so there a restart is the fix.
          return process.exit(cfg.node!.local ? 1 : TOKEN_EXIT[code]);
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
    await poll().catch((e) => io.log(`pass failed: ${e.message}`));
    void showFirst();
    for (const until = Date.now() + cfg.pollIntervalMs; Date.now() < until; void showFirst())
      await idle(cfg, io, node, Math.min(MAX_PULL_WAIT, Math.ceil((until - Date.now()) / 1000)), TENDER_DIR, (f) => passLocked(cfg, io.log, f)).catch((e) => io.log(`pull failed: ${e.message}`)).then(ended);
  }
}

async function main(argv: string[]) {
  if (argv.length === 1 && argv[0] === "--version") return console.log(`tender ${tenderVersion() ?? "of an unknown version: no release tag in its checkout, no TENDER_VERSION"}`);
  const args = parseArgs(argv);
  if ("help" in args) return console.log(usageOf(args.cmd));
  if ("error" in args) {
    console.error(`${args.error}\n${usageOf(commandOf(argv))}`);
    process.exit(2);
  }
  const { interval, n, days, tool, name, owner, args: rest, opts, path, configured, found, plugins, ignored } = args;
  const [cmd, id] = args.cmd === "runner" ? [args.id!, name] : [args.cmd, args.id];
  if (cmd === "check" && !configured) {
    const dir = resolve(id ?? ".");
    if (!check(dir, console.log, logErr)) process.exit(1);
    for (const w of checkNotes(dir)) logErr(w);
    process.exit(0);
  }
  if (ignored) {
    const line = "./tender.json: ignored, since only tender's own checkout uses a tender.json by itself; pass --config to use this one";
    console.error(cmd === "hub" && id === "serve" ? stamped(line) : line);
  }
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
      logErr(`${path}: ${(e as Error).message}`);
      process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
    }
  }
  let cfg: Config;
  try {
    cfg = await loadConfig(path, plugins);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    logErr(missing ? `${path}: not found; keep it at ~/${USER_CONFIG} or pass --config <path>${cmd === "join" ? ", or pass --hub <url> to write a developer one" : ""}` : `${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  const job = cmd === "service" ? id! : cmd;
  if (!Object.keys(cfg.repos).length && ["intake", "prs", "stats"].includes(job)) {
    logErr(`${path}: ${job} needs repos; this config only joins a hub (a "dev" section and no repos)`);
    process.exit(1);
  }
  if (!cfg.runner && ["run", "open", "resume"].includes(job)) {
    logErr(`${path}: runner ${job} needs a "runner" section`);
    process.exit(1);
  }
  if (!cfg.hub && ["hub", "agent", "pool", "backup", "intake"].includes(job)) {
    logErr(`${path}: ${cmd === "service" ? `service ${job}` : [cmd, id].join(" ")} needs a "hub" section`);
    process.exit(1);
  }
  if (job === "node" && !cfg.node) {
    logErr(`${path}: ${cmd === "service" ? "service node" : job} ${NO_HUB_URL}`);
    process.exit(1);
  }
  if (found && cmd === "intake" && cfg.intake?.rules?.length) {
    logErr(`${path}: found in tender's checkout, so its hub.intake.rules never run host scripts; pass --config ${path}`);
    process.exit(1);
  }
  if (cmd === "notify-test") process.exit(await notifyTest(cfg) ? 0 : 1);
  if (cmd === "check") {
    const dir = resolve(id ?? ".");
    for (const w of [...pluginLines(), ...(runsLocal(cfg) ? [localLine(cfg)] : []), ...feedbackWarnings(cfg)]) logErr(w);
    if (!check(dir, console.log, logErr, checkTarget(cfg, dir))) process.exit(1);
    for (const w of checkNotes(dir, cfg)) logErr(w);
    process.exit(0);
  }
  if (cmd === "auth") return await authCommand(cfg, id, opts);
  if (cmd === "hook") return await hookCommand(cfg, id!, rest, argv, path, plugins);
  if (cmd === "service") {
    // The compiled binary runs itself; a checkout runs bun from the checkout, where bun reads its bunfig.toml and `.env`.
    const tender: [string, ...string[]] = COMPILED ? [process.execPath] : [process.execPath, join(TENDER_DIR, "tender.ts")];
    try {
      for (const line of installService(serviceJob(id!, tender, path, COMPILED ? dirname(path) : TENDER_DIR, plugins), argv.includes("--print"))) console.log(line);
    } catch (e) {
      logErr(`service ${id}: ${(e as Error).message}`);
      process.exit(1);
    }
    return;
  }
  const hubDb = hubFile(cfg);
  if (cmd === "hub" && id === "serve") return await hubServe(cfg, hubDb, path);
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
      return console.error(`${hubDb} restored from ${resolve(name!)}; event ${restore(resolve(name!), hubDb, Date.now(), logErr)} marks the restore, so node cursors past the backup are refused`);
    } catch (e) {
      logErr((e as Error).message);
      process.exit(1);
    }
  }
  if (cmd === "hub" || cmd === "agent" || cmd === "pool") {
    // A scope is compared exactly, so it takes the config's spelling.
    if (opts["--repos"]) opts["--repos"] = [...new Set(opts["--repos"].split(",").map((r) => allowedRepo(cfg, r) ?? r))].join(",");
    if (opts["--repos"]) for (const r of opts["--repos"].split(",")) if (!cfg.repos[r]) logErr(`WARN --repos ${r} is not in this config's repos, so it is saved as typed and the hub compares it exactly`);
    let user = rest[2];
    let note = "";
    try {
      const io = cliIo();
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
      logErr((e as Error).message);
      process.exit(1);
    }
    if (cmd !== "hub" || id === "revoke-owner") return note && console.error(note);
    return console.error(id === "link" ? `${rest[1]} user ${rest[2]}${user === rest[2] ? "" : ` (id ${user})`} is ${name}, trust ${rest[3]}` : `owner token for ${name}; shown once`);
  }
  if (cmd === "join" || cmd === "task" || cmd === "feed" || cmd === "node" || cmd === "asks" || cmd === "inbox" || cmd === "team" || cmd === "msg" || cmd === "why" || cmd === "private" || cmd === "share") {
    const local = runsLocal(cfg) && (cmd === "task" || cmd === "asks" || cmd === "msg" || cmd === "why");
    if (local) lockOrExit(`${hubDb}.admin.lock`, adminRefused(hubDb), true);
    const hio = cliIo();
    // No node: the local hub with its owner token only, so this never revokes a running run's node token.
    const hub = local ? opened(path, () => localHub(cfg, logErr, hio, hubPolicy(cfg, hio, false))) : undefined;
    const fetch = hub ? hub.route(globalThis.fetch) : globalThis.fetch;
    const node = cfg.node ?? hub?.owner;
    if (!node) {
      logErr(`${path}: ${cmd} ${NO_HUB_URL}`);
      process.exit(1);
    }
    try {
      if (cmd === "join" && opts["--hub"] !== undefined && opts["--hub"].replace(/\/$/, "") !== node.hub) throw new Error(`${path} already names hub ${node.hub}; edit it or pass another --config`);
      if (cmd === "join") return console.error(`joined as agent ${await joinHub({ fetch }, node, await credential(), undefined, cfg.host)}; token saved to ${node.tokenFile}`);
      if (cmd === "node") return await nodeDaemon(cfg, path, node, fetch);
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
        if ("error" in t) throw Object.assign(new Error(teamLines(t)[0]), { code: t.code });
        const out = argv.includes("--json") ? json(t, 2) : teamLines(t).join("\n");
        return out && console.log(out);
      }
      if (cmd === "feed") return void (await feed({ fetch, log: logErr }, node, opts["--after"] === undefined ? undefined : Number(opts["--after"]), !argv.includes("--no-follow"), piped, opts["--task"]));
      if (cmd === "msg" || (cmd === "task" && id === "status")) {
        const all = cmd === "msg" && id !== "ls" ? [id!, ...rest] : rest;
        const given = all.length === (cmd === "task" ? 2 : id === "ls" ? 1 : 3) ? all.shift() : undefined;
        if (id !== "ls") refuseOwnerWrite(target());
        const [t, sender] = withNodeDb((db) => [taskOf(db, given), senderOf(db)] as const);
        if (id === "ls") return void (await thread({ fetch }, node, t));
        return console.log(await say({ fetch }, node, t, cmd === "task" ? "status" : all[0]!, all.at(-1)!, opts, undefined, sender));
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
          await bindClaim({ fetch, log: logErr, run: spawnRun }, taskNode, db, t, hold).finally(() => db.close());
        } catch (e) {
          logErr(`claimed, but not bound to this session: ${(e as Error).message}`);
        }
      };
      const out = await task({ fetch }, taskNode, id!, rest, opts, claimed);
      return out && console.log(out);
    } catch (e) {
      logErr((e as Error).message);
      process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
    }
  }
  const dry = argv.includes("--dry-run");
  const log = (m: string) => logOut(`${new Date().toISOString()} ${m}`);
  const lock = join(cfg.workspaceRoot, ".lock");
  if (cmd === "run") lockOrExit(lock, `another tender runner run holds ${lock}; stop it first`);
  // A run reads its token per call: a join swapping it underneath would read as that token refused and end the run.
  if (cmd === "run" && cfg.node) lockOrExit(tokenLock(cfg.node.tokenFile), `a tender join or another tender runner run holds ${tokenLock(cfg.node.tokenFile)}; stop it first`);
  // open and resume work the local hub as a node host's do; their node token is minted only when dead, which a live run never lets it be.
  const solo = runsLocal(cfg);
  const shown = solo && (cmd === "status" || cmd === "watch");
  const local = solo && (cmd === "run" || cmd === "open" || cmd === "resume" || shown);
  if (local && cmd === "run") lockOrExit(`${hubDb}.lock`, `a hub serve or restore holds ${hubDb}.lock; stop it first, or set runner.hub to its URL and runner.token, then tender join, to work its tasks`);
  if (cmd === "run") migrateAtStart(hubDb, local);
  if (local && cmd !== "run" && !shown) lockOrExit(`${hubDb}.admin.lock`, adminRefused(hubDb), true);
  const hio: Io = { run: spawnRun, fetch, dry, log, home: homedir() };
  const start = () => localHub(cfg, log, hio, { node: !shown, ...hubPolicy(cfg, hio, !shown) });
  // status and watch still show the worktrees when the local hub cannot open.
  const hub = !local ? undefined : !shown ? opened(path, start) : (() => {
    let admin: number | undefined;
    try {
      admin = lockFd(`${hubDb}.admin.lock`, true);
      if (admin === undefined) {
        console.error(adminRefused(hubDb));
        process.exit(1);
      }
      return start();
    } catch (e) {
      if (admin !== undefined) closeSync(admin);
      logErr(`${path}: local hub not shown: ${said(e)}`);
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
    return preflight(cfg, io, probeSources, logOut, heard)
      .then(async (ready) => {
        for (const l of pluginLines()) console.log(l);
        return (await doctor(cfg, io, TENDER_DIR, logOut, process.platform, heard.judge, heard.badClones)) && ready;
      })
      .then(
        (ok) => process.exit(ok ? 0 : 1),
        (e) => {
          logErr(`doctor: ${e.message}`);
          process.exit(1);
        },
      );
  }
  if (cmd === "stats") {
    const r = await stats(cfg, { ...io, log: logErr }, { days, by: opts["--by"] as "type" | "agent" | undefined }).catch(refusedStore(path));
    return console.log(argv.includes("--json") ? json(r, 2) : statsTable(r));
  }
  if (cmd === "status") {
    if (!argv.includes("--json")) return console.log(await status(cfg, io, viewer, inProc, unbuilt, undefined, argv.includes("--all")));
    const asked = viewer ? hubStatus(io, viewer, inProc, true) : Promise.resolve(undefined);
    const [worktrees, hub, crew, auth] = await Promise.all([snapshot(cfg, io), asked, viewer && team(io, viewer), localAuth(cfg, io, asked)]);
    return console.log(json(hub || auth ? { worktrees, ...(hub && { hub, team: crew }), ...(auth && { auth }) } : worktrees, 2));
  }
  if (cmd === "watch")
    return watch({
      plain: argv.includes("--plain"),
      tty: !!process.stdout.isTTY && !!process.stdin.isTTY,
      dash: () => dashboard(cfg, io, interval, viewer, inProc),
      fallback: async (why) => {
        // The forge login is checked once per watch, not every redraw: each check is a network call.
        const forge = cfg.runner ? forgeLogin(cfg, io) : undefined;
        for (;;) {
          piped(`\x1b[H\x1b[2J${new Date().toLocaleTimeString()}  every ${interval}s, Ctrl-C to stop\n${why ? `${why}\n` : ""}\n${await status(cfg, io, viewer, inProc, unbuilt, forge)}`);
          await Bun.sleep(interval * 1000);
        }
      },
    });
  if (cmd === "tail")
    return tail(cfg, id!, n, !argv.includes("--no-follow"), undefined, piped).catch((e) => {
      logErr(e.message);
      process.exit(1);
    });
  if (cmd === "open") {
    const env = process.env;
    const stores = Object.fromEntries(AGENT_NAMES.map((n) => [n, AGENTS[n].userHome(env, io.home)])) as Record<AgentName, string>;
    const eio = { ...io, log: logErr, event: record(logErr) };
    const node = nodeWorker(cfg, io);
    const h = await handoff(cfg, eio, id!, tool === undefined ? undefined : toolNamed(tool), stores, env.VISUAL || env.EDITOR, nodePark(node), env.PATH).catch((e) => {
      logErr(e.message);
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
      const node = nodeWorker(cfg, io);
      await resume(cfg, io, c, TENDER_DIR, (open) => node.resumed(c.key, c.id, open), () => node.seated(c.key, c.id), () => node.reviewing(c.key, c.id)).catch(async (e) => {
        await node.settled();
        throw e;
      });
    })().catch((e) => {
      logErr(e.message);
      process.exit(1);
    });
  if (cmd === "intake") {
    // Keyed to the store, so two workspaces on one hub.db never file the same result twice.
    if (!io.dry) lockOrExit(`${hubDb}.intake.lock`, `another tender intake holds ${hubDb}.intake.lock`);
    if (!io.dry) lockOrExit(`${hubDb}.admin.lock`, adminRefused(hubDb), true);
    for (const key of intakeRepos(cfg))
      await cloned(cfg, io, cfg.repos[key]!).catch((e) => io.log(`clone ${key} failed: ${e.message}`));
    const ok = await intake(cfg, { ...io, event: events(cfg, dry, log) }, { only: id, runOperator: (op, ruleId, rechecks, state, warnings) => runOperatorRule(cfg, io, TENDER_DIR, op, ruleId, rechecks, state, warnings) }).catch(refusedStore(path));
    if (!ok) process.exitCode = 1;
    return;
  }
  if (cmd === "prs") {
    const held = join(cfg.workspaceRoot, ".prs.lock");
    if (!io.dry) lockOrExit(held, `another tender prs holds ${held}`);
    const own = !io.dry && runsLocal(cfg);
    if (own) lockOrExit(`${hubDb}.admin.lock`, adminRefused(hubDb), true);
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
  if (cmd !== "run") throw new Error(`${cmd}: no such command`);
  if (cfg.node) opened(path, () => token(cfg.node!));
  log(startLine("runner", cfg, path));
  return await runLoop(cfg, io, hub);
}

if (import.meta.main)
  await main(Bun.argv.slice(2)).catch((e) => {
    // Any other class (TypeError, SQLiteError) is a bug whose stack is wanted, as is whatever ends a service.
    if (!(e instanceof Error) || e.name !== "Error" || Bun.argv.slice(2).some((a) => a === "run" || a === "serve")) throw e;
    logErr(e.message);
    process.exit(1);
  });
