import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { readBlockers } from "../src/hub/intake";
import { drain, notifyOwners, type Route } from "../src/hub/outbox";
import { claim, type Pace, propose, report, sweep } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { worker } from "../src/node/worker";
import { pass } from "../src/pass";
import type { Ticket, Tracker } from "../src/types";
import { config, fakeApp, fakeIo, fakeTracker, noPr, root, ticket, windowsOut, nodeStore, tenderFixture } from "./helpers";

export const T0 = Date.UTC(2026, 10, 1);
export const PR = "https://github.com/acme/web/pull/7";
export const QUEUE_ERR = "X Cannot use `-d` or `--delete-branch` when merge queue enabled";
export const NEW = "tmux new-window -d -t =tender: -n acme/web/gh-1";
export const t1 = (labels: string[] = []): Ticket => ({ ...ticket(1), externalId: "acme/web#1", labels });
const ok = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
const facts = { number: 7, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 10, deletions: 5, changedFiles: 1, statusCheckRollup: [ok], labels: [] };

export const stateOf = (db: Database, id = 1) => db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
export const kinds = (db: Database) => db.query<{ kind: string }, []>("SELECT kind FROM events WHERE subject_type = 'task' AND subject_id = 1 ORDER BY id").all().map((e) => e.kind);

// Task T-1 in review on PR 7 and a hub gate over it; `onMerge` sees each `gh pr merge` and may answer it.
export function gateSetup(labels: string[] = []) {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const c = claim(db, T0, 1, 1);
  const hold = { taskId: 1, attemptId: c.attemptId, fence: c.fence };
  report(db, T0, 1, { ...hold, outcome: "in_review", pr: PR });
  const gh = { merged: false, onMerge: undefined as ((a: string[]) => { code: number; err: string } | undefined) | undefined };
  const { io, cmds, logs } = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...facts, state: "MERGED", mergedAt: new Date(T0).toISOString() } : facts) }
    : a[1] === "pr" && a[2] === "merge" ? (gh.onMerge?.(a) ?? void (gh.merged = true))
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 5 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }] });
  const ticket = t1(labels);
  const f = fakeTracker({ inReview: [ticket], views: { "gh-1": { labels } } });
  const route = (s: string, id: string) => (s === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket } : undefined);
  const round = () => gate(db, () => T0, cfg, io, route);
  return { db, gh, f, cmds, logs, route, round, state: () => stateOf(db), merges: () => cmds.filter((x) => x.startsWith("gh pr merge")) };
}

// A hub and worker nodes in temp workspaces, as tests/node-worker.test.ts sets them up.
export function nodeSetup(route?: Route, pace?: (repo: string) => Pace) {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const cur = { tr: undefined as Tracker | undefined };
  const marker = /\n\ntender-hub: T-\d+ \S+$/;
  const unmarked = (tr: Tracker) => Object.fromEntries(Object.entries(tr).map(([k, v]) => [k, typeof v === "function" ? (...a: unknown[]) => v(...a.map((x) => (typeof x === "string" ? x.replace(marker, "") : x))) : v])) as Tracker;
  const routed: Route =
    route ??
    ((s, id) => {
      const n = s === "github" && cur.tr && /^acme\/web#(\d+)$/.exec(id)?.[1];
      return n ? { tracker: unmarked(cur.tr!), ticket: { ...ticket(Number(n)), externalId: id }, label: "needs-human" } : undefined;
    });
  const api = hub(db, () => clock, [], () => {}, undefined, undefined, pace, routed, fakeApp());
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const send = async (token: string, path: string, body: object = {}) => {
    const res = await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const node = (name: string) => {
    const ws = join(root, name);
    mkdirSync(ws, { recursive: true });
    const token = redeem(db, T0, newAgent(db, T0, name)).token;
    writeFileSync(join(ws, "token"), token);
    const cfg = config({ workspaceRoot: ws, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
    const live = { wins: [] as string[], pr: "", drop: "", down: false, onClone: undefined as (() => void | Promise<void>) | undefined };
    const f = fakeIo((a) => {
      if (a[1] === "list-windows") return windowsOut(live.wins);
      if (a[1] === "pr" && live.pr) return { out: JSON.stringify([{ url: live.pr, state: "OPEN" }]) };
      return a[5] === "--quiet" ? { code: 1 } : noPr(a);
    });
    const run0 = f.io.run;
    f.io.run = async (argv, ...rest) => {
      if (argv.includes("clone") && argv.includes("--shared")) await live.onClone?.();
      return run0(argv, ...rest);
    };
    // `drop`: the hub handles the call and its answer is lost; `down`: the hub is unreachable.
    const fetched: string[] = [];
    f.io.fetch = (async (r: Request) => {
      if (live.down) throw new Error("connection refused");
      fetched.push(new URL(r.url).pathname);
      const res = await api.fetch(r);
      if (live.drop && new URL(r.url).pathname.endsWith(live.drop)) throw new Error("timeout: answer lost");
      return res;
    }) as typeof fetch;
    const ndb = nodeStore(join(ws, NODE_DB));
    const make = () => worker({ ...cfg, node: cfg.node! }, f.io, ndb);
    const n = { w: make() };
    const run = async (tr: Tracker) => {
      cur.tr = tr;
      await readBlockers(db, () => clock, routed, () => {});
      await pass(cfg, f.io, n.w, tenderFixture());
      notifyOwners(db, clock);
      await drain(db, () => clock, routed, () => {});
    };
    const rows = () => ndb.query<{ attempt_id: number; fence: number; state: string }, []>("SELECT attempt_id, fence, state FROM attempts").all();
    return { ...f, cfg, ws, get w() { return n.w; }, restart: () => void (n.w = make()), ndb, live, run, token, rows, fetched, starts: () => f.cmds.filter((c) => c.startsWith(NEW)).length };
  };
  const count = (kind: string) => db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = ?").get(kind)!.n;
  return { db, api, owner, send, node, count, state: () => stateOf(db), step: (ms: number) => (clock += ms), now: () => clock, sweep: () => sweep(db, clock) };
}
