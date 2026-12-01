#!/usr/bin/env bun
import { existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { hostLogin } from "./src/session/claude-auth";
import { checkProfile, feedbackWarnings, parseConfig, validRepo } from "./src/config/config";
import { dashboard, watch } from "./src/ui/dash";
import { doctor } from "./src/doctor";
import { events, hubFile, openHubDb } from "./src/db";
import { notifying } from "./src/notify";
import { linkHuman, newAgent, ownerToken, type Trust } from "./src/hub/auth";
import { backup, restore } from "./src/hub/backup";
import { gate } from "./src/hub/gate";
import { hubEvents } from "./src/hub/runs";
import { serve } from "./src/hub/serve";
import { OUTCOMES } from "./src/hub/tasks";
import { asks, feed, joinHub, TOKEN_EXIT, task } from "./src/node/cli";
import { follow, forward, NODE_DB, openNodeDb } from "./src/node/client";
import { claudeSocket, codexQueue, deliverEvent, hubHolder } from "./src/node/deliver";
import { OBSERVE_MS, reportObserved } from "./src/node/observe";
import { bind, type Cli, hook, reap, reportPresence } from "./src/node/registry";
import { RENEW_MS, worker } from "./src/node/worker";
import { nodeHooks } from "./src/session/agents";
import { handoff, labelHandoff, shellLine, ticketClone, type Tool, TOOLS } from "./src/session/handoff";
import { intake } from "./src/intake";
import { prs } from "./src/prs";
import { DEFAULT_DAYS, stats, statsTable } from "./src/stats";
import { cloned, cloneAll, resume } from "./src/session/launcher";
import { landlockAbi, landlockProblem } from "./src/session/needs";
import { CRITICAL_PATHS, TEST_PATHS } from "./src/review/merge";
import { makeTracker, pass } from "./src/pass";
import { defaultProfile } from "./src/config/profile";
import { dirEntries, loadSession, parseRepoConfig } from "./src/config/repo-config";
import { hubLines, hubStatus } from "./src/ui/hub";
import { reviewLimit, snapshot, table } from "./src/ui/status";
import { tail } from "./src/ui/tail";
import { refRouter, TRACKERS, watches } from "./src/trackers";
import { githubUserId } from "./src/trackers/github";
import { linearUserId } from "./src/trackers/linear";
import type { Config, Io, Profile, RepoConfig, Run } from "./src/types";
import { COMPILED, passLocked, quote, TENDER_DIR } from "./src/util";

async function status(cfg: Config, io: Io) {
  const full = reviewLimit(cfg);
  const [hub, rows] = await Promise.all([cfg.node && hubStatus(io, cfg.node), snapshot(cfg, io)]);
  return [
    `max ${cfg.maxConcurrent} sessions${cfg.maxInReview === undefined ? "" : `, ${cfg.maxInReview} in review`}`,
    ...(full ? [full] : []),
    ...cfg.sources.map((s) => `source ${s.name}  ${makeTracker(s, cfg.host, io, cfg.defaultHost, Object.keys(cfg.repos)).describe()}`),
    ...Object.values(cfg.repos).map((r) => `${r.key}  ${r.sandbox}  max ${r.maxConcurrent ?? "-"}${r.maxInReview === undefined ? "" : `  review max ${r.maxInReview}`}  merge up to ${r.autoMerge}  ${r.path}`),
    ...(hub ? hubLines(cfg.node!.hub, hub) : []),
    "",
    table(rows),
  ].join("\n");
}

// `git rev-parse --local-env-vars` minus the config ones: inherited, they would point every git call at another repository.
const LOCAL_GIT = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]);

// timeout signals its whole group and still fires if tender is killed. The drain bound covers what outlives it holding the pipes;
// shortcut: a grandchild ignoring TERM keeps running (signalling after the reap could hit a reused group id).
export const spawnRun: Run = async (argv, cwd, secs = 60, { env, max = Infinity } = {}) => {
  const start = performance.now();
  const cmd = argv.slice(0, 3).join(" ");
  const clean = Object.fromEntries(Object.entries(env ?? process.env).filter(([k]) => !LOCAL_GIT.has(k)));
  const p = Bun.spawn([process.platform === "darwin" ? "gtimeout" : "timeout", "-k", "5", String(secs), ...argv], { cwd, env: clean, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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
  const code = await p.exited;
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

/** Takes a kernel flock on `file` for the process lifetime; false if another process holds it. Released on any exit, SIGKILL included. */
export function holdLock(file: string, shared = false) {
  mkdirSync(dirname(file), { recursive: true });
  // flock locks the open file description, which this process keeps open (close-on-exec) after the child exits.
  return Bun.spawnSync(["flock", "-n", ...(shared ? ["-s"] : []), "3"], { stdio: ["ignore", "ignore", "ignore", openSync(file, "a")] }).exitCode === 0;
}

const USAGE = `usage: bun tender.ts <command> [--config tender.json]
  run | once [--dry-run]
  status [--json]
  watch [--interval 2] [--plain]
  tail <ID | owner/repo/ID> [-n 20] [--no-follow]
  open <ID | owner/repo/ID> [--tool claude|codex|t3|editor] [--exec]
  resume <ID | owner/repo/ID>
  intake [owner/repo:rule | rule] [--dry-run]
  prs [--dry-run]
  stats [--days 90] [--by type] [--json]
  check [path] [--config tender.json]
  doctor
  hub serve | owner-token <name> | link <name> <tracker> <user> owner|allowlisted|other | backup | restore <file>
  agent new <name> [--owner <name>] [--force] [--interactive]
  join <code>
  task new <owner/repo> <title> [--body <text>] [--ref <system:id>] [--for me] [--areas <name,…>] [--paths <glob,…>]
  task ls [--state <state>] [--repo <owner/repo>] [--for me]
  task show | cancel | reopen <T-12 | system:id>
  task claim <T-12 | system:id> [--areas <name,…>] [--paths <glob,…>]
  task renew <task> --attempt <n> --fence <n>
  task report <task> working|in_review|failed --attempt <n> --fence <n> [--pr <url>]
  feed [--after <event id>] [--task <T-12 | system:id>] [--no-follow]
  asks [answer <id> <answer> | release <id>]
  node
  hook claude | codex [--print]`;
const VALUED = ["--config", "--interval", "-n", "--tool", "--days", "--by", "--owner", "--body", "--ref", "--state", "--repo", "--attempt", "--fence", "--pr", "--after", "--for", "--task", "--areas", "--paths"];
const CMD_FLAGS: Record<string, string[]> = {
  run: ["--dry-run"],
  once: ["--dry-run"],
  status: ["--json"],
  watch: ["--interval", "--plain"],
  tail: ["-n", "--no-follow"],
  open: ["--tool", "--exec"],
  resume: [],
  intake: ["--dry-run"],
  prs: ["--dry-run"],
  stats: ["--days", "--by", "--json"],
  check: [],
  doctor: [],
  hub: [],
  agent: ["--owner", "--force", "--interactive"],
  join: [],
  task: [],
  "task new": ["--body", "--ref", "--for", "--areas", "--paths"],
  "task claim": ["--areas", "--paths"],
  "task ls": ["--state", "--repo", "--for"],
  "task renew": ["--attempt", "--fence"],
  "task report": ["--attempt", "--fence", "--pr"],
  feed: ["--after", "--task", "--no-follow"],
  asks: [],
  node: [],
  hook: ["--print"],
};
const TASK = ["<task>"];
const SUBCOMMANDS: Record<string, Record<string, string[]>> = {
  hub: { serve: [], "owner-token": ["<name>"], link: ["<name>", "<tracker>", "<user>", "<trust>"], backup: [], restore: ["<file>"] },
  agent: { new: ["<name>"] },
  task: { new: ["<owner/repo>", "<title>"], ls: [], show: TASK, claim: TASK, cancel: TASK, reopen: TASK, renew: TASK, report: [...TASK, "<outcome>"] },
  hook: { claude: [], codex: [] },
  asks: { answer: ["<id>", "<answer>"], release: ["<id>"] },
};
const FLAGS = ["--config", ...Object.values(CMD_FLAGS).flat()];
const TARGETED: Record<string, string> = { tail: "an <ID>", open: "an <ID>", resume: "an <ID>", join: "a <code>" };
const TRUSTS = ["owner", "allowlisted", "other"];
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
export function check(dir: string, print = console.log, fail = console.error, profile: Profile = defaultProfile(), host = { abi: landlockAbi, compose: hasCompose }) {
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
    ...(needs.length ? [landlockProblem(host.abi())] : []),
    ...(files.length && !host.compose() ? ["`docker compose` is not installed, and a compose file is declared"] : []),
    ...files.map((f) => (statSync(join(dir, f), { throwIfNoEntry: false })?.isFile() ? undefined : `${f}: no such compose file in ${dir}`)),
  ].filter(Boolean);
  if (problems.length) fail(`${join(dir, ".tender")}: needs cannot run on this host:\n  ${problems.join("\n  ")}`);
  return !problems.length;
}

/** Command, ticket target and option values, or the reason the arguments are invalid. */
export function parseArgs(argv: string[]) {
  const fail = (error: string) => ({ error });
  const pos: string[] = [];
  const vals = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("-")) pos.push(a);
    else if (!FLAGS.includes(a)) return fail(`unknown flag ${a}`);
    else if (!VALUED.includes(a)) vals.set(a, "");
    else if (!argv[i + 1]) return fail(`${a} needs a value`);
    else vals.set(a, argv[++i]!);
  }
  const [cmd, id, ...extra] = pos;
  if (!cmd) return fail("missing <command>");
  if (!CMD_FLAGS[cmd]) return fail(`unknown command ${cmd}`);
  // A bare `asks` lists them.
  const subs = cmd === "asks" && id === undefined ? undefined : SUBCOMMANDS[cmd];
  const want = subs && id !== undefined && Object.hasOwn(subs, id) ? subs[id]! : undefined;
  const allowed = CMD_FLAGS[`${cmd} ${id}`] ?? CMD_FLAGS[cmd];
  const wrong = [...vals.keys()].find((f) => !allowed.includes(f) && f !== "--config");
  if (wrong) return fail(`${want ? `${cmd} ${id}` : cmd} does not take ${wrong}`);
  if (TARGETED[cmd] && id === undefined) return fail(`${cmd} needs ${TARGETED[cmd]}`);
  if (subs && (!want || extra.length < want.length)) return fail(`usage: ${want ? [cmd, id, ...want].join(" ") : Object.entries(subs).map(([s, a]) => [cmd, s, ...a].join(" ")).join(" | ")}`);
  const stray = want ? extra[want.length] : cmd === "check" || cmd === "intake" || TARGETED[cmd] ? extra[0] : id;
  if (stray !== undefined) return fail(`unexpected argument ${stray}`);
  if (cmd === "task") {
    const [target, outcome] = extra;
    if (id === "new" && (!validRepo(target) || !outcome!.trim())) return fail("usage: task new <owner/repo> <title>");
    if (want![0] === "<task>" && !TASK_REF.test(target!)) return fail(`${target}: a task is T-<n> or <system>:<external id>`);
    if (id === "report" && !Object.hasOwn(OUTCOMES, outcome!)) return fail(`outcome must be one of ${Object.keys(OUTCOMES).join(", ")}`);
    const ref = vals.get("--ref");
    if (ref !== undefined && !/^[a-z][a-z0-9_-]{0,31}:./.test(ref)) return fail("--ref must be <system>:<external id>, e.g. github:acme/web#12");
    if ((id === "renew" || id === "report") && !(vals.has("--attempt") && vals.has("--fence"))) return fail(`task ${id} needs --attempt and --fence`);
    if (!count(vals.get("--attempt"), 1) || !count(vals.get("--fence"), 1)) return fail("--attempt and --fence must be positive integers");
  }
  if (cmd === "asks" && id !== undefined && !/^\d+$/.test(extra[0]!)) return fail(`${extra[0]}: an ask id is a number`);
  if (cmd === "hub" && id === "link") {
    const [, tracker, user, trust] = extra;
    if (!Object.hasOwn(TRACKERS, tracker!)) return fail(`tracker must be one of ${Object.keys(TRACKERS).join(", ")}`);
    if (!TRUSTS.includes(trust!)) return fail(`trust must be one of ${TRUSTS.join(", ")}`);
    if (tracker === "jira" && !/^[\w:-]{1,128}$/.test(user!)) return fail("a jira user is its accountId, e.g. 5b10ac8d82e05b22cc7d4ef5");
  }
  if (!count(vals.get("--after"), 0)) return fail("--after must be an event id, 0 or more");
  if (vals.has("--for") && vals.get("--for") !== "me") return fail("--for takes me");
  if (vals.has("--task") && !TASK_REF.test(vals.get("--task")!)) return fail(`${vals.get("--task")}: a task is T-<n> or <system>:<external id>`);
  const tool = vals.get("--tool");
  if (tool !== undefined && !TOOLS.includes(tool as Tool)) return fail(`--tool must be one of ${TOOLS.join(", ")}`);
  const interval = Number(vals.get("--interval") ?? 2);
  if (!Number.isFinite(interval) || interval < 1) return fail("--interval must be a number of seconds, at least 1");
  const n = Number(vals.get("-n") ?? 20);
  if (!Number.isInteger(n) || n < 1 || n > 10_000) return fail("-n must be an integer from 1 to 10000");
  const days = Number(vals.get("--days") ?? DEFAULT_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 3650) return fail("--days must be an integer from 1 to 3650");
  if (vals.has("--by") && vals.get("--by") !== "type") return fail("--by takes type");
  return { cmd, id, interval, n, days, tool: tool as Tool | undefined, name: subs ? extra[0] : undefined, args: extra, opts: Object.fromEntries(vals), owner: vals.get("--owner"), path: resolve(vals.get("--config") ?? "tender.json"), configured: vals.has("--config") };
}

async function main(argv: string[]) {
  if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const args = parseArgs(argv);
  if ("error" in args) {
    console.error(`${args.error}\n${USAGE}`);
    process.exit(2);
  }
  const { cmd, id, interval, n, days, tool, name, owner, args: rest, opts, path, configured } = args;
  if (cmd === "check" && !configured) process.exit(check(resolve(id ?? ".")) ? 0 : 1);
  let cfg: Config;
  try {
    cfg = parseConfig(JSON.parse(readFileSync(path, "utf8")), dirname(path));
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    console.error(missing ? `${path}: not found; run from the directory with tender.json or pass --config <path>` : `${path}: ${(e as Error).message}`);
    process.exit(1);
  }
  if (cmd === "check") {
    for (const w of feedbackWarnings(cfg)) console.error(w);
    process.exit(check(resolve(id ?? "."), console.log, console.error, checkProfile(cfg, resolve(id ?? "."))) ? 0 : 1);
  }
  if (cmd === "hook") {
    const cli = id as Cli;
    if (argv.includes("--print")) {
      // From `/`, so bun reads no bunfig.toml or .env from the session's project.
      const command = `cd / && exec ${quote(process.execPath)}${COMPILED ? "" : ` --no-env-file ${quote(join(TENDER_DIR, "tender.ts"))}`} hook ${cli} --config ${quote(path)}`;
      return console.log(cli === "claude" ? JSON.stringify({ hooks: nodeHooks(command) }, null, 2) : command);
    }
    try {
      mkdirSync(cfg.workspaceRoot, { recursive: true });
      const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
      try {
        return void process.stdout.write(hook(db, Date.now(), cli, JSON.parse(await Bun.stdin.text())));
      } finally {
        db.close();
      }
    } catch (e) {
      console.error(`tender hook: ${(e as Error).message}`);
      process.exit(1);
    }
  }
  const hubDb = hubFile(cfg);
  if (cmd === "hub" && id === "serve") {
    if (!cfg.hub) {
      console.error(`${path}: hub serve needs a "hub" section`);
      process.exit(1);
    }
    mkdirSync(dirname(hubDb), { recursive: true });
    if (!holdLock(`${hubDb}.lock`)) {
      console.error(`another hub serve or restore holds ${hubDb}.lock; stop it first`);
      process.exit(1);
    }
    const db = openHubDb(hubDb);
    const io: Io = { run: spawnRun, fetch, dry: false, log: console.error, home: homedir(), event: hubEvents(db, cfg.host, console.error) };
    const route = refRouter(cfg, io);
    const areasOf = async (slug: string) => {
      const r = cfg.repos[slug];
      if (!r || !(await cloned(cfg, io, r))) return;
      const ses = await loadSession(io, r);
      return ses && (ses.areas ?? {});
    };
    return console.error(`hub on ${serve(db, cfg.hub.hostname, cfg.hub.port, io.log, route, watches(cfg, io), () => gate(db, Date.now, cfg, io, route), cfg.pollIntervalMs, areasOf, cfg.hub.hopLimit, cfg.hub.mention, (slug) => ({ maxInReview: cfg.repos[slug]?.maxInReview, staggerMs: cfg.hub!.staggerMs })).url}, store ${hubDb}`);
  }
  if (cmd === "hub" && (id === "backup" || id === "restore")) {
    try {
      if (id === "backup") return console.error(`${hubDb} backed up to ${backup(hubDb)}`);
      mkdirSync(dirname(hubDb), { recursive: true });
      if (!holdLock(`${hubDb}.lock`)) throw new Error(`hub serve holds ${hubDb}.lock; stop it first`);
      if (!holdLock(`${hubDb}.admin.lock`)) throw new Error(`a hub owner-token, agent new or hub link holds ${hubDb}.admin.lock; let it finish first`);
      for (const [what, lock] of [["run or once", ".lock"], ["intake", ".intake.lock"], ["prs", ".prs.lock"], ["open or resume", ".pass.lock"]]) {
        const held = join(cfg.workspaceRoot, lock!);
        if (!holdLock(held)) throw new Error(`a tender ${what} holds ${held}; stop it first`);
      }
      return console.error(`${hubDb} restored from ${resolve(name!)}; event ${restore(resolve(name!), hubDb)} marks the restore, so node cursors past the backup are refused`);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
  if (cmd === "hub" || cmd === "agent") {
    let user = rest[2];
    try {
      const io: Io = { run: spawnRun, fetch, dry: false, log: console.error, home: homedir() };
      if (id === "link" && rest[1] === "github") user = await githubUserId(io, user!);
      if (id === "link" && rest[1] === "linear") user = await linearUserId(io, user!);
      mkdirSync(dirname(hubDb), { recursive: true });
      if (!holdLock(`${hubDb}.admin.lock`, true)) throw new Error(`hub restore is replacing ${hubDb}; run this again after it`);
      const db = openHubDb(hubDb);
      try {
        if (id === "link") linkHuman(db, Date.now(), name!, rest[1]!, user!, rest[3] as Trust);
        else console.log(cmd === "hub" ? ownerToken(db, Date.now(), name!) : newAgent(db, Date.now(), name!, owner, argv.includes("--force"), argv.includes("--interactive")));
      } finally {
        db.close();
      }
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
    return console.error(id === "link" ? `${rest[1]} user ${rest[2]}${user === rest[2] ? "" : ` (id ${user})`} is ${name}, trust ${rest[3]}` : cmd === "hub" ? `owner token for ${name}; shown once` : `join code for agent ${name}; works once, for one hour`);
  }
  if (cmd === "join" || cmd === "task" || cmd === "feed" || cmd === "node" || cmd === "asks") {
    const node = cfg.node;
    if (!node) {
      console.error(`${path}: ${cmd} needs a "node" section with the hub's URL and token file`);
      process.exit(1);
    }
    try {
      if (cmd === "join") return console.error(`joined as agent ${await joinHub({ fetch }, node, id!)}; token saved to ${node.tokenFile}`);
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
        const look = () =>
          Promise.all([
            reportObserved({ ...cfg, node }, { run: spawnRun, fetch, dry: false, log: console.error, home: homedir() }, db).catch((e) => console.error(`observed areas not sent: ${(e as Error).message}`)),
            reportPresence({ fetch }, node, db).catch((e) => console.error(`presence not sent: ${(e as Error).message}`)),
          ]).finally(() => setTimeout(look, OBSERVE_MS));
        void look();
        const native = { claude: claudeSocket, codex: codexQueue({ run: spawnRun }) };
        return await follow({ fetch, log: console.error }, node, db, (e) => (console.log(JSON.stringify(e)), deliverEvent(db, native, e, console.error, hubHolder({ fetch }, node))));
      }
      if (cmd === "asks") {
        const out = await asks({ fetch }, node, id, rest);
        return out && console.log(out);
      }
      if (cmd === "feed") return void (await feed({ fetch }, node, opts["--after"] === undefined ? undefined : Number(opts["--after"]), !argv.includes("--no-follow"), console.log, opts["--task"]));
      const nodeDb = join(cfg.workspaceRoot, NODE_DB);
      const claimed = (t: string) => {
        if (!existsSync(nodeDb)) return;
        try {
          const db = openNodeDb(nodeDb);
          try {
            bind(db, t);
          } finally {
            db.close();
          }
        } catch (e) {
          console.error(`claimed, but not bound to this session: ${(e as Error).message}`);
        }
      };
      const out = await task({ fetch }, node, id!, rest, opts, claimed);
      return out && console.log(out);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
    }
  }
  const dry = argv.includes("--dry-run");
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
  const record = (m: (m: string) => void) => notifying(cfg.node && !dry ? forward({ fetch }, cfg.node, join(cfg.workspaceRoot, NODE_DB), m) : events(cfg, dry, m), cfg, m);
  const io: Io = { run: spawnRun, fetch, dry, log, home: homedir(), event: record(log) };
  if (cmd === "doctor")
    return doctor(cfg, io, TENDER_DIR).then(
      (ok) => process.exit(ok ? 0 : 1),
      (e) => {
        console.error(`doctor: ${e.message}`);
        process.exit(1);
      },
    );
  if (cmd === "stats") {
    const r = await stats(cfg, { ...io, log: (m) => console.error(m) }, { days, byType: opts["--by"] === "type" });
    return console.log(argv.includes("--json") ? JSON.stringify(r, null, 2) : statsTable(r));
  }
  if (cmd === "status") {
    if (!argv.includes("--json")) return console.log(await status(cfg, io));
    const node = cfg.node;
    const [worktrees, hub] = await Promise.all([snapshot(cfg, io), node && hubStatus(io, node)]);
    return console.log(JSON.stringify(hub ? { worktrees, hub } : worktrees, null, 2));
  }
  if (cmd === "watch")
    return watch({
      plain: argv.includes("--plain"),
      tty: !!process.stdout.isTTY && !!process.stdin.isTTY,
      dash: () => dashboard(cfg, io, interval),
      fallback: async () => {
        for (;;) {
          process.stdout.write(`\x1b[H\x1b[2J${new Date().toLocaleTimeString()}  every ${interval}s, Ctrl-C to stop\n\n${await status(cfg, io)}\n`);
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
    const stores = { claude: env.CLAUDE_CONFIG_DIR || join(io.home, ".claude"), codex: env.CODEX_HOME || join(io.home, ".codex") };
    const err = (m: string) => console.error(m);
    const hio = { ...io, log: err, event: record(err) };
    const node = cfg.node ? worker({ ...cfg, node: cfg.node }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB))) : undefined;
    const h = await handoff(cfg, hio, id!, tool, stores, env.VISUAL || env.EDITOR, node && labelHandoff(cfg, hio, node.parkTarget)).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
    console.error(`${h.key}/${h.id} is handed off; \`bun tender.ts resume ${h.key}/${h.id}\` gives it back${cfg.node ? "; remove the needs-human label once its PR may merge" : ""}`);
    if (!h.argv.length) return console.log(h.wt);
    if (!argv.includes("--exec")) return console.log(shellLine(h.wt, h.argv));
    const { LINEAR_API_KEY: _, ...rest } = env;
    process.exit(await Bun.spawn(h.argv, { cwd: h.wt, env: rest, stdio: ["inherit", "inherit", "inherit"] }).exited);
  }
  if (cmd === "resume")
    return (async () => {
      const c = ticketClone(cfg, id!);
      const node = cfg.node && !io.dry ? worker({ ...cfg, node: cfg.node }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB))) : undefined;
      await resume(cfg, io, c, TENDER_DIR, node && ((open) => node.resumed(c.key, c.id, open)));
    })().catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  if (cmd === "intake") {
    const held = join(cfg.workspaceRoot, ".intake.lock");
    if (!io.dry && !holdLock(held)) {
      console.error(`another tender intake holds ${held}`);
      process.exit(1);
    }
    for (const key of new Set(cfg.intake?.host === cfg.host ? cfg.intake.enabled.map((e) => e.slice(0, e.lastIndexOf(":"))) : []))
      await cloned(cfg, io, cfg.repos[key]!).catch((e) => io.log(`clone ${key} failed: ${e.message}`));
    // Intake runs beside the hub and reads its own events back from the hub's store (judge verdicts, guardrails).
    return intake(cfg, { ...io, event: events(cfg, dry, log) }, TENDER_DIR, { only: id });
  }
  if (cmd === "prs") {
    const held = join(cfg.workspaceRoot, ".prs.lock");
    if (!io.dry && !holdLock(held)) {
      console.error(`another tender prs holds ${held}`);
      process.exit(1);
    }
    return console.log(await prs(cfg, io));
  }
  if (cmd === "once" && cfg.node && !io.dry) {
    console.error("once on a node host would start sessions that nothing renews once it exits; use run");
    process.exit(1);
  }
  if (io.dry) for (const w of feedbackWarnings(cfg)) io.log(w);
  // Dry runs change nothing, so the preflight in scripts/run.sh still works while the service runs.
  const lock = join(cfg.workspaceRoot, ".lock");
  if (!io.dry && !holdLock(lock)) {
    console.error(`another tender run or once holds ${lock}; stop it first`);
    process.exit(1);
  }
  const refresh = Object.values(cfg.repos).some((r) => r.sandbox === "nono")
    ? await hostLogin(io, [cfg.workspaceRoot]).catch((e) => {
        console.error(`claude login: ${e.message}`);
        process.exit(1);
      })
    : undefined;
  await cloneAll(cfg, io);
  if (cfg.node && !io.dry) mkdirSync(cfg.workspaceRoot, { recursive: true });
  const node = cfg.node && !io.dry ? worker({ ...cfg, node: cfg.node }, io, openNodeDb(join(cfg.workspaceRoot, NODE_DB))) : undefined;
  // Renewing first finds a claim lost while tender was down before reconcile writes anything for it.
  const tick = () => node?.tick().catch((e) => io.log(`renew failed: ${e.message}`));
  const poll = async () => (io.dry ? pass(cfg, io) : (await tick(), passLocked(cfg, io.log, () => pass(cfg, io, makeTracker, TENDER_DIR, undefined, node))));
  if (cmd === "once") return poll();
  // Its own timer: a pass can block for minutes, longer than Claude's 5-minute refresh window.
  if (refresh) setInterval(refresh, 60_000);
  // Off the pass for the same reason: a lease is 5 minutes.
  if (node) setInterval(tick, RENEW_MS);
  for (;;) {
    await poll();
    await Bun.sleep(cfg.pollIntervalMs);
  }
}

if (import.meta.main) await main(Bun.argv.slice(2));
