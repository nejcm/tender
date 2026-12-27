// `bun scripts/bench-hub.ts [--workers 10,50,200] [--scenario all] [--minutes 8] [--seed 1]`: compiles dist/tender, runs its `hub serve` under simulated runners on 127.0.0.1, and prints Markdown tables, then one line of JSON with every sample (Linux).
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, release, totalmem } from "node:os";
import { basename, join } from "node:path";
import { parseConfig } from "../src/config/config";
import { NODE_DB, openHubDb, openNodeDb, tx } from "../src/db";
import { propose } from "../src/hub/tasks";
import { call } from "../src/node/cli";
import { follow, forward } from "../src/node/client";
import { deliverEvent, holdQueued, hubHolder } from "../src/node/deliver";
import { tend } from "../src/node/link";
import { OBSERVE_MS, reportObserved } from "../src/node/observe";
import { reportPresence } from "../src/node/registry";
import { RENEW_MS, worker } from "../src/node/worker";
import { idle, pass } from "../src/pass";
import type { FeedEvent } from "../src/protocol";
import type { Io } from "../src/types";
import { hubStatus } from "../src/ui/hub";
import { tenderVersion } from "../src/util";

const ROOT = join(import.meta.dir, "..");
const BIN = join(ROOT, "dist", "tender");
export const SCENARIOS = ["idle", "backlog", "burst", "mixed", "tracker"] as const;
export type Scenario = (typeof SCENARIOS)[number];
const REPOS = ["bench/a", "bench/b", "bench/c"];
const LABEL = "gpu";
const SLOTS = 2;
const POLL_MS = 60_000;
const PULL_WAIT = 25;
const BODY = "Steps to reproduce, expected and actual behaviour, and a pointer to the code. ".repeat(13);
// The load process is the limit past these, so what it measured says nothing about the hub.
const MAX_LOAD_CPU = 85;
const MAX_LOAD_LAG_MS = 50;
const TRACKERS = [{ latencyMs: 50, perMinute: 0 }, { latencyMs: 200, perMinute: 60 }];

type Pace = { poll: number; renew: number; observe: number; sample: number; scaler: number; offset: number; session: [number, number]; history: number };
type Tracker = (typeof TRACKERS)[number];
export type Bench = { workers: number[]; scenarios: Scenario[]; ms: number; seed: number; hub: string[]; tmp: string; workersTmp: string; pace?: Partial<Pace> };
type Who = { name: string; group: string; token: string; repos: string[] };
type Job = { dir: string; ws: string; hub: string; owner: string; who: Who[]; ms: number; seed: number; pace: Pace; trickleMs: number };
type Grant = { task: string; attempt: number; worker: string; group: string; due: number; at: number };
type Failure = { at: number; route: string; status: number; code: string };
type Load = {
  begin: number;
  routes: Record<string, number[]>;
  parked: Record<string, number>;
  grants: Grant[];
  doubles: string[];
  feed: [event: number, seen: number][];
  failures: Failure[];
  refusedRenewals: number[];
  unanswered: { route: string; ms: number }[];
  queue: { at: number; repos: Record<string, { ready: number; oldest_ready_ms: number }> }[];
  cpu: number[];
  lag: number[];
  notes: Record<string, number>;
};
type Sample = { at: number; cpu: number | null; rssMb: number; connections: number; reads: number; outbox: number };

const now = () => performance.timeOrigin + performance.now();
const round = (v: number) => Math.round(v * 10) / 10;
/** Nearest rank, so every figure is a sample that was recorded. */
export function spread(all: number[]) {
  const s = [...all].sort((a, b) => a - b);
  const at = (q: number) => (s.length ? s[Math.max(0, Math.ceil(q * s.length) - 1)]! : null);
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}
const mean = (all: number[]) => (all.length ? round(all.reduce((a, b) => a + b, 0) / all.length) : null);

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

export function parseBench(argv: string[]) {
  const o = { workers: [10, 50, 200], scenarios: [...SCENARIOS], minutes: 8, seed: 1 };
  const int = (flag: string, v: string | undefined, min: number, max: number) => {
    const n = Number(v);
    if (!/^\d+$/.test(v ?? "") || n < min || n > max) throw new Error(`${flag} must be an integer ${min}-${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, v] = [argv[i]!, argv[i + 1]];
    if (flag === "--workers") o.workers = (v ?? "").split(",").map((n) => int("--workers: each count", n, 1, 1000));
    else if (flag === "--minutes") o.minutes = int(flag, v, 2, 120);
    else if (flag === "--seed") o.seed = int(flag, v, 0, 2 ** 32 - 1);
    else if (flag !== "--scenario") throw new Error(`unknown argument ${flag}`);
    else if (v !== "all") {
      if (!SCENARIOS.includes(v as Scenario)) throw new Error(`--scenario must be all or one of ${SCENARIOS.join(", ")}`);
      o.scenarios = [v as Scenario];
    }
  }
  return o;
}

const procs = new Set<Bun.Subprocess>();
const dirs = new Set<string>();
let leaving = false;
// SIGKILL and a wait first: a process still draining would write its files again after the delete.
async function cleanup() {
  leaving = true;
  for (const p of procs) p.kill("SIGKILL");
  await Promise.all([...procs].map((p) => p.exited));
  procs.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.clear();
}

/** A Plane v1 API, as far as the hub's adapter reads and writes it, with every ticket ready from the start. */
function plane({ latencyMs, perMinute, tickets }: Tracker & { tickets: number }) {
  const states = [["Todo", "unstarted"], ["In Progress", "started"], ["In Review", "started"], ["Done", "completed"]].map(([name, group], i) => ({ id: `st-${i}`, name: name!, group: group! }));
  const readyAt = Date.now();
  const stamp = () => new Date().toISOString().replace("Z", "000Z");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const project = uuid(9e11);
  const items = Array.from({ length: tickets }, (_, i) => ({ seq: i + 1, state: states[0]!, updated: stamp(), assignees: [] as string[], comments: [] as object[] }));
  const bean = (i: (typeof items)[number], full: boolean) => ({
    id: uuid(i.seq),
    sequence_id: i.seq,
    name: `Bench ticket ${i.seq}`,
    description_html: `<p>${BODY}</p><p>repo: ${REPOS[i.seq % REPOS.length]}</p>`,
    priority: "medium",
    updated_at: i.updated,
    state: full ? i.state : i.state.id,
    labels: full ? [{ id: "lb-agent", name: "agent" }] : ["lb-agent"],
    assignees: full ? i.assignees.map((id) => ({ id, display_name: "tender" })) : i.assignees,
    project,
    created_by: uuid(8e11),
  });
  const page = (results: object[]) => Response.json({ next_cursor: "1000:1:0", next_page_results: false, count: results.length, total_count: results.length, results });
  const used = { requests: 0, throttled: 0, minute: 0, inMinute: 0 };
  const server = Bun.serve({
    hostname: "localhost",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/bench") return Response.json({ readyAt, requests: used.requests, throttled: used.throttled });
      used.requests++;
      const minute = Math.floor(Date.now() / 60_000);
      if (used.minute !== minute) [used.minute, used.inMinute] = [minute, 0];
      if (perMinute && ++used.inMinute > perMinute) {
        used.throttled++;
        return Response.json({ error_message: "RATE_LIMIT_EXCEEDED" }, { status: 429, headers: { "retry-after": String(Math.ceil(((minute + 1) * 60_000 - Date.now()) / 1000)) } });
      }
      await Bun.sleep(latencyMs);
      const path = url.pathname.replace("/api/v1/", "").replace("workspaces/bench/", "");
      const body = req.method === "GET" ? undefined : ((await req.json()) as { state?: string; assignees?: string[] });
      if (path === "users/me/") return Response.json({ id: uuid(7e11), display_name: "tender" });
      if (path === "projects/") return page([{ id: project, identifier: "ENG" }]);
      const at = path.replace(`projects/${project}/`, "");
      if (at === "states/") return page(states);
      if (at === "labels/") return page([{ id: "lb-agent", name: "agent" }]);
      if (at === "work-items/") return page([...items].sort((a, b) => (a.updated < b.updated ? 1 : -1)).map((i) => bean(i, true)));
      const [, id, rest] = /^work-items\/(?:ENG-|[\da-f-]{24})(\d+)\/(.*)$/.exec(at) ?? [];
      const item = items[Number(id) - 1];
      if (!item) return Response.json({ error: "The requested resource does not exist." }, { status: 404 });
      if (rest === "relations/") return Response.json({ blocking: [], blocked_by: [] });
      if (rest === "" && !body) return Response.json(bean(item, url.searchParams.has("expand")));
      if (!body) return page(rest === "comments/" ? item.comments : []);
      item.updated = stamp();
      if (rest === "") {
        item.state = states.find((s) => s.id === body.state) ?? item.state;
        item.assignees = body.assignees ?? item.assignees;
        return Response.json(bean(item, false));
      }
      const made = { id: crypto.randomUUID(), ...body, created_at: item.updated, actor: { id: uuid(7e11), display_name: "tender" } };
      if (rest === "comments/") item.comments.unshift(made);
      return Response.json(made, { status: 201 });
    },
  });
  console.log(server.port);
}

async function load(job: Job) {
  const rnd = random(job.seed);
  const out: Load = { begin: now(), routes: {}, parked: {}, grants: [], doubles: [], feed: [], failures: [], refusedRenewals: [], unanswered: [], queue: [], cpu: [], lag: [], notes: {} };
  // A timer's first request counts from when the timer was due, so neither a stalled hub nor this process can hide a late one.
  const due = new AsyncLocalStorage<{ at?: number }>();
  const every = (ms: number, first: number, f: () => unknown) => {
    const run = (at: number) => setTimeout(() => (run(at + ms), void due.run({ at }, f)), Math.max(0, at - now()));
    run(first);
  };
  const flying = new Set<{ route: string; due: number; wait: number }>();
  const holders = new Map<string, { attempt: number; worker: string; running: () => boolean }>();
  const sample = (route: string, ms: number) => (out.routes[route] ??= []).push(round(Math.max(0, ms)));

  const fetcher = (who: { name: string; group: string }, start: number, running: (task: string) => boolean) =>
    (async (req: Request) => {
      const url = new URL(req.url);
      const ctx = due.getStore();
      const from = ctx?.at ?? now();
      if (ctx) ctx.at = undefined;
      const wait = Number(url.searchParams.get("wait") ?? 0) * 1000;
      const route = `${req.method} ${url.pathname.replace(/T-\d+/, ":id")}${url.searchParams.has("queue") ? "?queue=1" : ""}`;
      const renewing = url.pathname === "/v1/renew" ? ((await req.clone().json()) as { holds: { attempt_id: number }[] }).holds : [];
      const flight = { route, due: from, wait };
      flying.add(flight);
      try {
        const res = await fetch(req);
        const text = await res.text();
        const at = now();
        const body = text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : {};
        // Every start asks for a GitHub App token; a hub without the App says so and the runner goes on.
        if (!res.ok && body.error !== "not_configured") out.failures.push({ at, route, status: res.status, code: String(body.error ?? "") });
        renewing.forEach((h, i) => body.leases?.[i]?.error && out.refusedRenewals.push(h.attempt_id));
        const events = (body.events ?? []) as FeedEvent[];
        for (const g of (body.grants ?? []) as { task: { id: string }; attempt_id: number }[]) {
          const held = holders.get(g.task.id);
          if (held && (held.attempt === g.attempt_id ? held.worker !== who.name : held.running())) out.doubles.push(`${g.task.id}: attempt ${g.attempt_id} to ${who.name} while ${held.worker} held attempt ${held.attempt}`);
          // The hub replays a grant whose answer was lost.
          if (held?.attempt === g.attempt_id) continue;
          holders.set(g.task.id, { attempt: g.attempt_id, worker: who.name, running: () => running(g.task.id) });
          out.grants.push({ task: g.task.id, attempt: g.attempt_id, worker: who.name, group: who.group, due: from, at });
        }
        for (const e of events) if (Date.parse(e.at) >= start) out.feed.push([Date.parse(e.at), Math.round(at)]);
        const empty = res.ok && !events.length && !body.grants?.length;
        if (wait) out.parked[route] = round((out.parked[route] ?? 0) + (empty ? Math.min(wait, at - from) : 0));
        // Time parked is not latency: an empty long poll counts what it took past its wait, a feed page from its first event; grants are counted apart, from the store.
        if (wait && empty) sample(`${route} (long poll, past its wait)`, at - from - wait);
        else if (events.length) sample(`${route} (events)`, at - Math.max(from, Date.parse(events[0]!.at)));
        else if (!wait || !body.grants) sample(route, at - from);
        return new Response(res.status === 204 ? null : text, { status: res.status, headers: res.headers });
      } catch (e) {
        out.failures.push({ at: now(), route, status: 0, code: req.signal.aborted ? "timeout" : "connection" });
        throw e;
      } finally {
        flying.delete(flight);
      }
    }) as unknown as typeof fetch;

  // The runner's and the node's own code against a real workspace; only the processes they start (tmux, git, gh, nono) are played. A session ends with its PR open.
  const runner = async (who: Who, start: number) => {
    const ws = join(job.ws, who.name);
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "token"), who.token, { mode: 0o600 });
    const windows = new Map<string, { id: string; done: boolean }>();
    const task = (win: string) => win.slice(win.lastIndexOf("/") + 1);
    let opened = 0;
    const answer = (argv: string[]): string | undefined => {
      const after = (flag: string) => argv[argv.lastIndexOf(flag) + 1]!;
      if (argv.includes("list-windows")) return [...windows].map(([win, w]) => `${w.id} ${Math.floor(Date.now() / 1000)} ${win}`).join("\n");
      if (argv.includes("new-window")) {
        const w = { id: `@${++opened}`, done: false };
        windows.set(after("-n"), w);
        setTimeout(() => (w.done = true), job.pace.session[0] + rnd() * (job.pace.session[1] - job.pace.session[0]));
      } else if (argv.includes("kill-window")) for (const [win, w] of windows) w.id === after("-t") && windows.delete(win);
      if (argv[0] === "gh") {
        if (argv[1] === "repo") return JSON.stringify({ nameWithOwner: argv[3], defaultBranchRef: { name: "main" } });
        const [, repo, branch] = /^repos\/([^/]+\/[^/]+)\/pulls\?head=[^:]+:([^&]+)/.exec(argv[2] ?? "") ?? [];
        const id = branch && basename(decodeURIComponent(branch));
        if (id && windows.get(`${repo}/${id}`)?.done) return JSON.stringify([{ html_url: `https://github.com/${repo}/pull/${id.replace(/\D/g, "")}`, state: "open", merged_at: null, head: { repo: { full_name: repo } }, base: { repo: { full_name: repo } } }]);
        return "[]";
      }
      if (argv.includes("git")) {
        if (argv.includes("clone")) mkdirSync(join(argv.at(-1)!, ".git"), { recursive: true });
        if (argv.includes("--quiet")) return;
        if (argv.includes("--git-common-dir")) return join(after("-C"), ".git");
        if (argv.includes("get-url")) return `https://github.com/${after("-C").split("/").slice(-2).join("/")}.git`;
        if (argv.includes("rev-parse")) return "a".repeat(40);
        if (argv.includes("status")) return ` M src/${basename(after("-C"))}.ts\0`;
      }
      return "";
    };
    const cfg = parseConfig({ host: who.name, workspaceRoot: ws, defaults: { sandbox: "nono" }, repos: who.repos.map((name) => ({ name, path: join(job.dir, "repos", name) })), runner: { hub: job.hub, token: `file:${join(ws, "token")}`, maxConcurrent: SLOTS } }, ROOT);
    const node = cfg.node!;
    const db = openNodeDb(join(ws, NODE_DB));
    const log = (m: string) => {
      if (!/fail|lost|refused|unrenewed|not (claimed|sent|given|reported)|unconfirmed|skipped|WARN/i.test(m)) return;
      const line = m.replace(/\d+/g, "#").slice(0, 160);
      out.notes[line] = (out.notes[line] ?? 0) + 1;
    };
    const io: Io = {
      dry: false,
      home: join(job.dir, "home"),
      log,
      fetch: fetcher(who, start, (t) => [...windows].some(([win, w]) => task(win) === t && !w.done)),
      run: async (argv) => {
        const said = answer(argv);
        return { code: said === undefined ? 1 : 0, out: said ?? "", err: "" };
      },
    };
    io.event = forward(io, node, db, log);

    await Bun.sleep(Math.max(0, start - now()));
    const holder = hubHolder(io, node);
    const look = () =>
      Promise.all([
        holdQueued(db, log, holder).catch((e: Error) => log(`failed: ${e.message}`)),
        reportObserved({ ...cfg, node }, io, db).catch((e: Error) => log(`observed areas not sent: ${e.message}`)),
        tend(io, node, db, cfg).then((verified) => reportPresence(io, node, db, verified)).catch((e: Error) => log(`presence not sent: ${e.message}`)),
      ]).finally(() => {
        const at = now() + job.pace.observe;
        setTimeout(() => due.run({ at }, look), job.pace.observe);
      });
    void look();
    void follow(io, node, db, (e) => deliverEvent(db, {}, e, log, holder)).catch((e: Error) => out.failures.push({ at: now(), route: "feed follower", status: 0, code: e.message }));

    await hubStatus(io, node);
    const w = worker({ ...cfg, node }, io, db);
    const tick = () => w.tick().catch((e: Error) => log(`tick failed: ${e.message}`));
    every(job.pace.renew, now() + job.pace.renew, tick);
    every(job.pace.renew, now() + job.pace.renew, async () => {
      const at = due.getStore()!.at!;
      await w.renew().catch((e: Error) => log(`renew failed: ${e.message}`));
      sample("renew round (timer due to settled)", now() - at);
    });
    for (;;) {
      await tick();
      await pass(cfg, io, w);
      for (const until = now() + job.pace.poll; now() < until; ) await idle(cfg, io, w, Math.min(PULL_WAIT, Math.ceil((until - now()) / 1000))).catch((e: Error) => log(`pull failed: ${e.message}`));
    }
  };

  const owner = { hub: job.hub, tokenFile: "", token: job.owner };
  const ownerIo = { fetch: fetcher({ name: "owner", group: "" }, out.begin, () => false) };
  every(job.pace.scaler, out.begin + job.pace.scaler, async () => {
    const s = await hubStatus(ownerIo, owner, false, true);
    if (!("error" in s) && s.queue) out.queue.push({ at: now(), repos: s.queue.repos });
  });
  let trickled = 0;
  if (job.trickleMs) every(job.trickleMs, out.begin + job.trickleMs, () => call(ownerIo, owner, "POST", "/v1/tasks/propose", { repo: REPOS[trickled % REPOS.length], title: `Trickled ${++trickled}`, body: BODY }).catch(() => {}));

  let cpu = process.cpuUsage();
  let cpuAt = now();
  setInterval(() => {
    const [used, at] = [process.cpuUsage(cpu), now()];
    out.cpu.push(round((used.user + used.system) / 10 / (at - cpuAt)));
    [cpu, cpuAt] = [process.cpuUsage(), at];
  }, 1000);
  let beat = now() + 50;
  setInterval(() => (out.lag.push(round(Math.max(0, now() - beat))), (beat = now() + 50)), 50);

  for (const who of job.who)
    runner(who, out.begin + rnd() * job.pace.offset).catch((e: Error) => out.failures.push({ at: now(), route: "runner loop", status: 0, code: e.message }));
  await Bun.sleep(job.ms);
  for (const f of flying) if (now() - f.due > f.wait + 1000) out.unanswered.push({ route: f.route, ms: round(now() - f.due) });
  await Bun.write(join(job.dir, "load.json"), JSON.stringify(out));
  process.exit(0);
}

const paceOf = (ms: number): Pace => ({ poll: POLL_MS, renew: RENEW_MS, observe: OBSERVE_MS, sample: 5000, scaler: 30_000, offset: Math.min(POLL_MS, ms / 8), session: [Math.min(60_000, ms / 8), Math.min(420_000, ms * 0.8)], history: 2000 });

async function until(what: string, ms: number, ok: () => Promise<boolean>) {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(50)) if (await ok().catch(() => false)) return;
  throw new Error(`${what}: not within ${ms / 1000}s`);
}

const status = (pid: number, field: string) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
const ticks = (pid: number) => {
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
  return Number(f[11]) + Number(f[12]);
};
function connections(port: number) {
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return ["tcp", "tcp6"].flatMap((f) => readFileSync(`/proc/net/${f}`, "utf8").split("\n")).filter((l) => {
    const [, from, , state] = l.trim().split(/\s+/);
    return state === "01" && from!.endsWith(local);
  }).length;
}

async function measure(b: Bench, scenario: Scenario, n: number, tracker?: Tracker) {
  const pace = { ...paceOf(b.ms), ...b.pace };
  const rnd = random(b.seed);
  const dir = mkdtempSync(join(b.tmp, "tender-bench-"));
  // Real nodes have a disk each; here one thread would wait on every node store's sync in turn.
  const ws = mkdtempSync(join(b.workersTmp, "tender-bench-"));
  dirs.add(dir).add(ws);
  const mine: Bun.Subprocess[] = [];
  const spawn = (argv: string[], o: { stdout?: "pipe" } = {}) => {
    if (leaving) throw new Error("interrupted");
    // Its own env, so no credential, proxy or home of the host's reaches it. Bun's fetch opens 256 connections at most by default, and each runner parks two.
    const p = Bun.spawn(argv, { cwd: dir, env, stdin: "ignore", stdout: o.stdout ?? "ignore", stderr: Bun.file(join(dir, `${mine.length}.log`)) });
    procs.add(p);
    mine.push(p);
    return p;
  };
  const env: Record<string, string> = {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    PLANE_API_KEY: "bench",
    TENDER_VERSION: tenderVersion() ?? "0.0.0",
    BUN_CONFIG_MAX_HTTP_REQUESTS: "4096",
  };
  try {
    mkdirSync(join(dir, "bin"));
    // The hub's merge gate has no forge here: it runs once as the hub starts, and `gh` fails at once.
    writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(dir, "bin", "gh"), 0o755);
    mkdirSync(join(dir, "home", ".claude-tender"), { recursive: true });
    writeFileSync(join(dir, "home", ".claude-tender", "oauth-token"), `sk-ant-oat01-${"f".repeat(95)}`, { mode: 0o600 });
    for (const r of REPOS) mkdirSync(join(dir, "repos", r, ".git"), { recursive: true });

    const tickets = Math.min(1000, Math.ceil((40 * b.ms) / 60_000));
    let trackerUrl = "";
    if (tracker) {
      const p = spawn([process.execPath, "--no-env-file", import.meta.path, "plane", JSON.stringify({ ...tracker, tickets })], { stdout: "pipe" });
      const { value } = await (p.stdout as ReadableStream<Uint8Array>).getReader().read();
      trackerUrl = `http://localhost:${Number(new TextDecoder().decode(value))}`;
    }
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    const hub = `http://127.0.0.1:${port}`;
    const cfg = join(dir, "tender.json");
    const store = join(dir, "hub.db");
    const sources = trackerUrl ? [{ name: "plane", tracker: "plane", baseUrl: trackerUrl, workspace: "bench", project: "ENG" }] : [];
    writeFileSync(cfg, JSON.stringify({ host: "bench", workspaceRoot: join(dir, "hubws"), defaults: { sandbox: "nono" }, repos: REPOS.map((name) => ({ name, path: join(dir, "repos", name) })), hub: { listen: `127.0.0.1:${port}`, db: store, gateSeconds: 3600, sources } }));
    const tender = (...args: string[]) => {
      const r = Bun.spawnSync([...b.hub, ...args, "--config", cfg], { cwd: dir, env });
      if (r.exitCode !== 0) throw new Error(`tender ${args.join(" ")}: ${r.stderr.toString().trim()}`);
      return r.stdout.toString().trim();
    };

    const ownerToken = tender("hub", "owner-token", "bench");
    const mixed = scenario === "mixed";
    const secrets: Record<string, string> = { all: tender("pool", "new", "all", "--max", String(n)) };
    if (mixed) {
      secrets.repo = tender("pool", "new", "repo", "--max", String(n), "--repos", REPOS[1]!);
      secrets.label = tender("pool", "new", "label", "--max", String(n), "--labels", LABEL);
    }

    const seed = (count: number, title: string, done = false) => {
      const db = openHubDb(store);
      try {
        return tx(db, () => {
          for (let i = 0; i < count; i++) {
            const at = rnd();
            const { task } = propose(db, Date.now(), 1, { repo: at < 0.6 ? REPOS[0]! : at < 0.85 ? REPOS[1]! : REPOS[2]!, title: `${title} ${i}`, body: BODY, ...(rnd() < 0.2 && { labels: [LABEL] }) });
            if (done) db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [task.id]);
          }
          return db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
        });
      } finally {
        db.close();
      }
    };
    let head = seed(pace.history, "History", true);
    const slots = n * SLOTS;
    const waiting = scenario === "backlog" || mixed ? slots * (1 + Math.ceil((2 * b.ms) / (pace.session[0] + pace.session[1]))) : scenario === "burst" ? n : 0;
    if (waiting) head = seed(waiting, "Waiting");

    let crash = "";
    const died = Promise.withResolvers<never>();
    died.promise.catch(() => {});
    let stopping = false;
    const serve = async () => {
      const p = spawn([...b.hub, "hub", "serve", "--config", cfg]);
      stopping = false;
      void p.exited.then((code) => {
        if (stopping) return;
        crash ||= `hub exited with ${code} (signal ${p.signalCode})`;
        died.reject(new Error(crash));
      });
      await until("hub health", 15_000, async () => !!crash || (await fetch(`${hub}/v1/health`)).ok);
      if (crash) throw new Error(crash);
      return p;
    };
    const stop = async (p: Bun.Subprocess) => {
      stopping = true;
      p.kill("SIGTERM");
      const cut = setTimeout(() => p.kill("SIGKILL"), 10_000);
      await p.exited;
      clearTimeout(cut);
    };
    let hubProc = await serve();

    const who: Who[] = [];
    for (let i = 0; i < n; i++) {
      const group = mixed ? ["all", "all", "repo", "label"][i % 4]! : "all";
      const name = `w${i}`;
      const { token } = await call({ fetch }, { hub, tokenFile: "" }, "POST", "/v1/enroll", { secret: secrets[group], name }, { bearer: "" });
      // As a runner that was here before: a new one would read the feed from the first event.
      await call({ fetch }, { hub, tokenFile: "", token }, "POST", "/v1/ack", { event_id: head });
      who.push({ name, group, token, repos: group === "repo" ? [REPOS[1]!] : REPOS });
    }
    const job: Job = { dir, ws, hub, owner: ownerToken, who, ms: b.ms, seed: b.seed, pace: tracker ? { ...pace, session: [5000, 20_000] } : pace, trickleMs: scenario === "idle" ? b.ms / 16 : 0 };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job), { mode: 0o600 });

    const samples: Sample[] = [];
    const loadavgBefore = round(loadavg()[0]!);
    const watch = new Database(store, { readonly: true });
    watch.run("PRAGMA busy_timeout = 1000");
    let last: { pid: number; at: number; ticks: number } | undefined;
    const look = () => {
      if (stopping || hubProc.exitCode !== null || hubProc.signalCode) return;
      const seen = { pid: hubProc.pid, at: now(), ticks: ticks(hubProc.pid) };
      const count = (sql: string) => (tracker ? watch.query<{ n: number }, []>(sql).get()!.n : 0);
      samples.push({
        at: seen.at,
        // The kernel's USER_HZ is 100 on every Linux tender runs on, so a tick is 10 ms.
        cpu: last?.pid === seen.pid ? round(((seen.ticks - last.ticks) * 1000) / (seen.at - last.at)) : null,
        rssMb: round(status(seen.pid, "VmRSS") / 1024),
        connections: connections(port),
        reads: count("SELECT count(*) AS n FROM tasks t WHERE state IN ('open', 'requeued') AND blocked_at IS NULL AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = t.id)"),
        outbox: count("SELECT count(*) AS n FROM outbox WHERE done_at IS NULL"),
      });
      last = seen;
    };
    const loader = spawn([process.execPath, "--no-env-file", import.meta.path, "load", join(dir, "job.json")]);
    const timer = setInterval(look, pace.sample);
    let outage: { down: number; up: number; added: number } | undefined;
    try {
      const drive = async () => {
        if (scenario === "burst") {
          await Bun.sleep(b.ms / 3);
          const down = now();
          await stop(hubProc);
          seed(slots, "Queued in the outage");
          await Bun.sleep(Math.max(0, Math.min(60_000, b.ms / 6) - (now() - down)));
          hubProc = await serve();
          outage = { down, up: now(), added: slots };
        }
        const code = await loader.exited;
        if (code !== 0) throw new Error(`load process exited with ${code}: ${readFileSync(join(dir, `${mine.indexOf(loader)}.log`), "utf8").trim().slice(-500)}`);
      };
      await Promise.race([drive(), died.promise]);
    } finally {
      clearInterval(timer);
      watch.close();
    }
    const plane = trackerUrl ? ((await (await fetch(`${trackerUrl}/bench`)).json()) as { readyAt: number; requests: number; throttled: number }) : undefined;
    await stop(hubProc);
    if (crash) throw new Error(crash);
    const got = (await Bun.file(join(dir, "load.json")).json()) as Load;
    return { ...judge(got, store, { samples, outage, ms: b.ms, tracker, plane, tickets: tracker && tickets }), scenario, workers: n, seeded: { history: pace.history, waiting }, loadavgBefore };
  } catch (e) {
    const logs = readdirSync(dir).filter((f) => f.endsWith(".log")).map((f) => readFileSync(join(dir, f), "utf8").trim().slice(-300)).filter(Boolean).join("\n");
    if (logs) console.error(logs);
    throw e;
  } finally {
    for (const p of mine) p.kill("SIGKILL");
    await Promise.all(mine.map((p) => p.exited));
    for (const p of mine) procs.delete(p);
    for (const d of [dir, ws]) {
      rmSync(d, { recursive: true, force: true });
      dirs.delete(d);
    }
  }
}

function judge(got: Load, file: string, x: { samples: Sample[]; outage?: { down: number; up: number; added: number }; ms: number; tracker?: Tracker; plane?: { readyAt: number; requests: number; throttled: number }; tickets?: number }) {
  const db = new Database(file, { readonly: true });
  try {
    const id = (task: string) => Number(task.slice(2));
    const claimable = new Map<number, number[]>();
    for (const e of db.query<{ task: number; at: string }, []>("SELECT subject_id AS task, at FROM events WHERE subject_type = 'task' AND kind IN ('task.created', 'task.requeued', 'task.released') ORDER BY id").all()) claimable.set(e.task, [...(claimable.get(e.task) ?? []), Date.parse(e.at)]);
    const since = (g: Grant) => {
      const free = Math.max(...claimable.get(id(g.task))!.filter((at) => at <= g.at), x.plane?.readyAt ?? 0, got.begin);
      return x.outage && g.at > x.outage.up ? Math.max(free, x.outage.up) : free;
    };
    // The hub admits a ticket on its own schedule, so a tracker run has no moment from which a parked claim-next was late.
    const latency = x.tracker ? [] : got.grants.map((g) => round(Math.max(0, g.at - Math.max(g.due, since(g)))));
    const waits = got.grants.map((g) => round(Math.max(0, g.at - since(g))));
    const afterOutage = x.outage ? got.grants.flatMap((g, i) => (g.at > x.outage!.up ? [waits[i]!] : [])) : undefined;
    const feedLag = got.feed.map(([event, seen]) => Math.max(0, seen - (x.outage && seen > x.outage.up ? Math.max(event, Math.round(x.outage.up)) : event)));
    const count = (sql: string) => db.query<{ n: number }, []>(sql).get()!.n;
    const refused = got.refusedRenewals.filter((a) => !db.query("SELECT 1 FROM attempts WHERE id = ? AND end_reason = 'completed'").get(a));
    const lapsed = db.query<{ attempt: number }, []>("SELECT json_extract(data, '$.attempt_id') AS attempt FROM events WHERE kind = 'task.orphaned'").all().map((r) => r.attempt);
    const overlapping = db.query<{ task: number; a: number; b: number }, []>("SELECT a.task_id AS task, a.id AS a, b.id AS b FROM attempts a JOIN attempts b ON b.task_id = a.task_id AND b.id > a.id WHERE a.ended_at IS NULL OR a.ended_at > b.started_at").all();
    const inOutage = (f: Failure) => !!x.outage && f.status === 0 && f.at >= x.outage.down && f.at <= x.outage.up + 1000;
    const failures = (f: (f: Failure) => boolean) => got.failures.filter(f).length;
    const perWorker = (group: string) => {
      const all = Object.fromEntries(got.grants.filter((g) => g.group === group).map((g) => [g.worker, 0]));
      for (const g of got.grants) if (g.group === group) all[g.worker]!++;
      return all;
    };
    const oldest: Record<string, number> = {};
    for (const q of got.queue) for (const [repo, r] of Object.entries(q.repos)) oldest[repo] = Math.max(oldest[repo] ?? 0, r.oldest_ready_ms);
    const writes = Object.entries(got.routes).flatMap(([r, all]) => (r.startsWith("POST ") && !r.includes("(") ? all : []));
    const doubles = [...got.doubles, ...overlapping.map((o) => `T-${o.task}: attempts ${o.a} and ${o.b} overlap in the store`)];
    const [cpu, lag] = [spread(got.cpu).p95 ?? 0, spread(got.lag).p95 ?? 0];
    const invalid = cpu > MAX_LOAD_CPU || lag > MAX_LOAD_LAG_MS ? `the load process was the limit (CPU p95 ${cpu}% of a core, event-loop lag p95 ${lag} ms)` : undefined;
    const unexpected = got.failures.filter((f) => !inOutage(f));
    return {
      ok: !doubles.length && !invalid,
      ...(invalid && { invalid }),
      grants: got.grants.length,
      grantsPerMinute: round((got.grants.length * 60_000) / x.ms),
      grantLatencyMs: spread(latency),
      taskWaitMs: spread(waits),
      ...(afterOutage && { afterOutageMs: spread(afterOutage) }),
      doubles,
      missedRenewals: new Set([...refused, ...lapsed]).size,
      renewals: got.routes["POST /v1/renew"]?.length ?? 0,
      reports: count("SELECT count(*) AS n FROM events WHERE kind = 'task.in_review'"),
      feedLagMs: spread(feedLag),
      http429: failures((f) => f.status === 429),
      busy: failures((f) => f.code === "busy"),
      timeouts: failures((f) => f.code === "timeout"),
      refusedInOutage: failures(inOutage),
      unexpected,
      unanswered: got.unanswered,
      writeServiceMs: spread(writes),
      hubCpuPercent: { mean: mean(x.samples.flatMap((s) => s.cpu ?? [])), max: spread(x.samples.flatMap((s) => s.cpu ?? [])).max },
      hubRssMb: spread(x.samples.map((s) => s.rssMb)).max,
      connections: spread(x.samples.map((s) => s.connections)).max,
      load: { cpuPercent: cpu, lagMs: spread(got.lag) },
      store: { attempts: count("SELECT count(*) AS n FROM attempts"), ready: count("SELECT count(*) AS n FROM tasks WHERE state IN ('open', 'requeued') AND blocked IS NULL"), events: count("SELECT count(*) AS n FROM events") },
      groups: Object.fromEntries([...new Set(got.grants.map((g) => g.group))].sort().map((g) => [g, perWorker(g)])),
      oldestReadyMs: oldest,
      routes: Object.fromEntries(Object.entries({ ...got.routes, ...(latency.length && { "POST /v1/claim-next (granted)": latency }) }).sort().map(([r, all]) => [r, spread(all)])),
      ...(x.tracker && { tracker: { ...x.tracker, tickets: x.tickets!, ...x.plane!, listed: count("SELECT count(*) AS n FROM external_refs WHERE system = 'plane'"), admitted: count("SELECT count(*) AS n FROM tasks t WHERE (blocked_at IS NOT NULL OR attempt_id IS NOT NULL) AND EXISTS (SELECT 1 FROM external_refs WHERE task_id = t.id)"), sent: count("SELECT count(*) AS n FROM outbox WHERE done_at IS NOT NULL"), reads: spread(x.samples.map((s) => s.reads)), outbox: spread(x.samples.map((s) => s.outbox)), outboxAtEnd: x.samples.at(-1)?.outbox ?? null } }),
      raw: { ...got, grantLatency: latency, taskWait: waits, hub: x.samples, outage: x.outage },
    };
  } finally {
    db.close();
  }
}

export type Run = Awaited<ReturnType<typeof measure>> | { ok: false; scenario: Scenario; workers: number; failed: string };

export async function bench(b: Bench): Promise<Run[]> {
  const runs: Run[] = [];
  const plan = b.scenarios.flatMap((s): [Scenario, number, Tracker?][] => (s === "tracker" ? TRACKERS.map((t) => [s, Math.max(...b.workers), t]) : b.workers.map((n) => [s, n])));
  for (const [scenario, workers, tracker] of plan) {
    if (leaving) break;
    console.error(`bench: ${scenario}, ${workers} workers${tracker ? `, tracker ${tracker.latencyMs} ms, ${tracker.perMinute || "no"} requests a minute limit` : ""}, load average ${round(loadavg()[0]!)}`);
    runs.push(await measure(b, scenario, workers, tracker).catch((e: Error) => ({ ok: false as const, scenario, workers, failed: e.message })));
  }
  return runs;
}

function machine(tmp: string) {
  const mounts = readFileSync("/proc/mounts", "utf8").split("\n").map((l) => l.split(" "));
  const disk = mounts.filter(([, at]) => at && `${tmp}/`.startsWith(at === "/" ? at : `${at}/`)).sort((a, b) => a[1]!.length - b[1]!.length).at(-1);
  return { cpu: `${cpus()[0]!.model} (${cpus().length} threads)`, ramGb: Math.round(totalmem() / 2 ** 30), os: `Linux ${release()}`, bun: Bun.version, fdLimit: Number(/Max open files\s+(\d+)/.exec(readFileSync("/proc/self/limits", "utf8"))?.[1]), proxy: "none", store: `${disk?.[2]} at ${tmp}` };
}

const table = (head: string[], rows: (string | number | null | undefined)[][]) => [head, head.map(() => "---"), ...rows.map((r) => r.map((c) => c ?? "-"))].map((r) => `| ${r.join(" | ")} |`).join("\n");
type Spread = ReturnType<typeof spread>;
const three = (s: Spread | undefined, by = 1) => (s?.n ? [s.p50, s.p95, s.max].map((v) => round(v! / by)).join(" / ") : "-");

export function report(about: ReturnType<typeof machine>, o: { minutes: number; seed: number }, runs: Run[]) {
  const done = runs.filter((r) => "raw" in r);
  const state = (r: Run) => ("failed" in r ? `failed: ${r.failed.split("\n")[0]}` : r.doubles.length ? `${r.doubles.length} double grants` : (r.invalid ?? "ok"));
  const plain = done.filter((r) => r.scenario !== "tracker");
  const between = (all: Record<string, number>, workers: number) => {
    const s = [...Object.values(all), ...Array(Math.max(0, workers - Object.keys(all).length)).fill(0)].sort((a, b) => a - b);
    return `${s[0]} / ${spread(s).p50} / ${s.at(-1)}`;
  };
  const size = (r: (typeof done)[number], group: string) => (r.scenario === "mixed" ? Array.from({ length: r.workers }, (_, i) => ["all", "all", "repo", "label"][i % 4]).filter((g) => g === group).length : r.workers);
  const out = [
    `${about.cpu}, ${about.ramGb} GB RAM, ${about.os}, Bun ${about.bun}, fd limit ${about.fdLimit}, proxy ${about.proxy}, store on ${about.store}, worker files in memory. ${o.minutes} min a run, seed ${o.seed}, ${SLOTS} slots a worker, a fresh store with ${done[0]?.seeded.history ?? 0} finished tasks each run. Three figures are p50 / p95 / max, in ms unless named.`,
    "### Dispatch",
    table(
      ["scenario", "workers", "result", "grants", "a minute", "grant latency", "task wait, s", "after outage, s", "feed lag", "missed renewals", "429", "busy", "timeouts", "other errors", "grants a worker, min / p50 / max"],
      runs.filter((r) => r.scenario !== "tracker").map((r) => ("raw" in r ? [r.scenario, r.workers, state(r), r.grants, r.grantsPerMinute, three(r.grantLatencyMs), three(r.taskWaitMs, 1000), three(r.afterOutageMs, 1000), three(r.feedLagMs), r.missedRenewals, r.http429, r.busy, r.timeouts, r.unexpected.filter((f) => f.status !== 429 && !["busy", "timeout"].includes(f.code)).length + r.unanswered.length, between(Object.assign({}, ...Object.values(r.groups)), r.workers)] : [r.scenario, r.workers, state(r), ...Array(12).fill("-")])),
    ),
    "Grant latency starts when both the request was due and the task was claimable, so time parked in a long poll is left out; task wait starts when the task was claimable (or the hub was back) and includes the wait for a free slot. Both cover granted tasks only.",
    "### Hub process",
    table(["scenario", "workers", "CPU mean, % of a core", "CPU max", "RSS max, MB", "connections max", "write service time", "`status?queue=1`", "load process CPU p95, %", "load process lag p95"], done.map((r) => [r.scenario, r.workers, r.hubCpuPercent.mean, r.hubCpuPercent.max, r.hubRssMb, r.connections, three(r.writeServiceMs), three(r.routes["GET /v1/status?queue=1"]), r.load.cpuPercent, r.load.lagMs.p95])),
    "Write service time is a POST's time from due to answered, seen from outside: the hub does not expose its transaction time, which is part of it.",
    "### Routes",
    table(["scenario", "workers", "request", "count", "p50 / p95 / max"], plain.flatMap((r) => Object.entries(r.routes).map(([route, s]) => [r.scenario, r.workers, route, s.n, three(s)]))),
  ];
  const mixed = plain.filter((r) => r.scenario === "mixed");
  if (mixed.length)
    out.push(
      "### Mixed scopes",
      table(["workers", "scope", "workers in it", "grants a worker, min / p50 / max"], mixed.flatMap((r) => ["all", "repo", "label"].flatMap((g) => (size(r, g) ? [[r.workers, { all: "any task", repo: `only ${REPOS[1]}`, label: `only label ${LABEL}` }[g]!, size(r, g), between(r.groups[g] ?? {}, size(r, g))]] : [])))),
      table(["workers", "repo", "oldest ready task, s"], mixed.flatMap((r) => Object.entries(r.oldestReadyMs).sort().map(([repo, ms]) => [r.workers, repo, round(ms / 1000)]))),
    );
  const tracked = runs.filter((r) => r.scenario === "tracker");
  if (tracked.length)
    out.push(
      "### Tracker throughput",
      table(
        ["workers", "tracker latency", "tracker limit a minute", "result", "tickets ready", "listed", "blockers read", "granted", "granted a minute", "ready to grant, s", "waiting for a blocker read, p50 / p95 / max", "outbox queued, p50 / p95 / max", "outbox at end", "tracker requests", "answered 429"],
        tracked.map((r) => ("raw" in r ? [r.workers, r.tracker!.latencyMs, r.tracker!.perMinute || "none", state(r), r.tracker!.tickets, r.tracker!.listed, r.tracker!.admitted, r.grants, r.grantsPerMinute, three(r.taskWaitMs, 1000), three(r.tracker!.reads), three(r.tracker!.outbox), r.tracker!.outboxAtEnd, r.tracker!.requests, r.tracker!.throttled] : [r.workers, "-", "-", state(r), ...Array(11).fill("-")])),
      ),
    );
  return out.join("\n\n");
}

async function main() {
  const o = parseBench(Bun.argv.slice(2));
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void cleanup().then(() => process.exit(130)));
  const build = Bun.spawn(["bun", "run", "build"], { cwd: ROOT, stdout: "ignore", stderr: "inherit" });
  procs.add(build);
  if ((await build.exited) !== 0 || !existsSync(BIN)) throw new Error("compile failed");
  procs.delete(build);
  // /tmp is often a tmpfs, where a commit costs the hub no disk write.
  const tmp = process.env.TMPDIR ?? "/var/tmp";
  const about = machine(tmp);
  const runs = await bench({ ...o, ms: o.minutes * 60_000, hub: [BIN], tmp, workersTmp: "/dev/shm" });
  console.log(report(about, o, runs));
  console.log(`\n${JSON.stringify({ machine: about, options: o, runs })}`);
  process.exitCode = runs.every((r) => r.ok) ? 0 : 1;
}

if (import.meta.main) {
  if (Bun.argv[2] === "plane") plane(JSON.parse(Bun.argv[3]!));
  else if (Bun.argv[2] === "load") await load(JSON.parse(readFileSync(Bun.argv[3]!, "utf8")));
  else await main();
}
