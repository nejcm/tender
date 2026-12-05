import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import { gate } from "../src/hub/gate";
import { poll, readBlockers, type Watch } from "../src/hub/intake";
import { drain, notifyOwners, type Route } from "../src/hub/outbox";
import { forward, NODE_DB } from "../src/node/client";
import { deliverEvent } from "../src/node/deliver";
import { task } from "../src/node/cli";
import { worker } from "../src/node/worker";
import { runs } from "../src/hub/runs";
import { park, propose, unpark } from "../src/hub/tasks";
import { pass } from "../src/pass";
import type { Ticket } from "../src/types";
import { config, fakeApp, fakeIo, fakeTracker, noPr, root, ticket, useTempRoot, windowsOut, nodeStore } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/1";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const red = { ...ok, conclusion: "FAILURE" };

// One runner pass between hub outbox rounds, as `hub serve` and `node` would interleave them.
const runner = (db: ReturnType<typeof memoryDb>, route: Route, go: () => Promise<unknown>) => async () => {
  await readBlockers(db, () => T0, route, () => {});
  await go();
  notifyOwners(db, T0);
  await drain(db, () => T0, route, () => {});
};

// One hub, one worker node and the gate, over one fake tracker whose lists the test moves the ticket between.
const world = () => {
  const repos = [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }];
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const t1 = { ...ticket(1), externalId: "acme/web#1" };
  const lists = { ready: [t1], inProgress: [] as Ticket[], inReview: [] as Ticket[] };
  const f = fakeTracker(lists);
  const route = (system: string, externalId: string) => (system === "github" && externalId === "acme/web#1" ? { tracker: f.tr, ticket: t1 } : undefined);
  const api = hub(db, () => T0, [], () => {}, undefined, undefined, undefined, route, fakeApp());
  const w: Watch = { adapter: "web", system: "github", tracker: { ...f.tr, changes: async () => ({ cursor: "c1", tickets: [{ ...t1, state: "ready" as const }], comments: [] }) } };

  const ws = join(root, "node");
  mkdirSync(ws, { recursive: true });
  const token = redeem(db, T0, newAgent(db, T0, "box")).token;
  writeFileSync(join(ws, "token"), token);
  const cfg = config({ workspaceRoot: ws, node: { hub: "http://hub", token: `file:${join(ws, "token")}` }, repos });
  const live = { wins: [] as string[], pr: "" };
  const node = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(live.wins) : a[1] === "list-panes" ? { out: `%5 0 ${join(ws, "acme/web/gh-1")}.sh\n` } : a[1] === "pr" && live.pr ? { out: JSON.stringify([{ url: live.pr, state: "OPEN" }]) } : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  node.io.fetch = ((r: Request) => api.fetch(r)) as typeof fetch;
  const ndb = nodeStore(join(ws, NODE_DB));
  const wk = worker({ ...cfg, node: cfg.node! }, node.io, ndb);
  const run = runner(db, route, () => pass(cfg, node.io, wk, "/tender", async () => "idle"));

  const gh = { pr: { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] } as Record<string, unknown>, merged: false };
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const round = () => gate(db, () => T0, config({ repos }), hubIo.io, route);
  const deliver = async () => {
    for (const e of feed(db, authenticate(db, T0, token), 0).events) await deliverEvent(ndb, {}, e, () => {});
  };
  const kinds = () => db.query<{ kind: string }, []>("SELECT kind FROM events WHERE subject_type = 'task' ORDER BY id").all().map((e) => e.kind);
  const state = () => db.query<{ state: string }, []>("SELECT state FROM tasks").all().map((t) => t.state);
  return { db, f, w, lists, live, gh, node, run, round, deliver, kinds, state, ws, poll: () => poll(db, () => T0, w, () => {}) };
};

const delegate = async (h: ReturnType<typeof world>) => {
  expect(await h.poll()).toBe(1);
  expect(await h.poll()).toBe(0);
  expect(h.state()).toEqual(["open"]);
  await h.run();
  expect(h.state()).toEqual(["claimed"]);
  h.lists.ready = [];
  h.lists.inProgress = [{ ...ticket(1), externalId: "acme/web#1" }];
  h.live.wins = ["acme/web/gh-1"];
  h.live.pr = PR;
  await h.run();
  expect(h.state()).toEqual(["in_review"]);
  h.lists.inProgress = [];
  h.lists.inReview = [{ ...ticket(1), externalId: "acme/web#1" }];
};

test("a delegated ticket becomes one task a worker claims and opens a PR for, which the gate merges to done; the tracker hears picked up, PR opened, done", async () => {
  const h = world();
  await delegate(h);
  expect(await h.round()).toBe(2);
  expect(h.state()).toEqual(["done"]);
  expect(h.kinds()).toEqual(["task.created", "task.claimed", "task.tracker_queued", "task.tracker_sent", "task.in_review", "task.tracker_queued", "task.tracker_sent", "task.verifying", "task.done"]);
  expect(h.f.calls.map((c) => c.replace(/\n\ntender-hub: T-1 [\da-f-]{36}$/, ""))).toEqual(["claim gh-1", `review gh-1 PR: ${PR}`, `comment gh-1 auto-merged ${PR}: autoMerge all\n\ntender-hub: T-1 gate:1`, "done gh-1"]);
  expect(await h.round()).toBe(0);
});

test("a gate bounce reaches the worker's session in review as a gate message", async () => {
  const h = world();
  await delegate(h);
  h.gh.pr = { ...h.gh.pr, statusCheckRollup: [red] };
  expect(await h.round()).toBe(1);
  await h.deliver();
  await h.run();
  expect(readFileSync(join(h.ws, "acme/web/gh-1/.tender/run/message.md"), "utf8")).toBe(`<hub-message from="gate" trust="external" task="T-1" kind="gate">not merged: 1 check(s) failed (${PR})</hub-message>\n`);
  expect(h.state()).toEqual(["in_review"]);
});

// A hub task with no ticket, next to a ticketed hub task or alone, on either tracker-write setting.
const nativeWorld = (o: { sources: boolean; hubWrites: boolean }) => {
  const repos = [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }];
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const f = fakeTracker({ ready: [] });
  const route = (system: string, externalId: string) => (system === "github" && externalId === "acme/web#1" ? { tracker: f.tr, ticket: { ...ticket(1), externalId } } : undefined);
  const api = hub(db, () => T0, [], () => {}, undefined, undefined, undefined, route, fakeApp());
  if (o.sources) propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const ws = join(root, "node");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "token"), redeem(db, T0, newAgent(db, T0, "box")).token);
  const cfg = config({ workspaceRoot: ws, maxConcurrent: 4, node: { hub: "http://hub", token: `file:${join(ws, "token")}`, ...(o.hubWrites && { trackerWrites: "hub" }) }, repos, ...(!o.sources && { sources: [] }) });
  const live = { wins: [] as string[], opened: new Map<string, string>() };
  const node = fakeIo((a) => {
    if (a[1] === "list-windows") return windowsOut(live.wins);
    if (a[1] === "pr" && a[2] === "list") return { out: JSON.stringify(live.opened.has(a[6]!) ? [{ url: live.opened.get(a[6]!), state: "OPEN" }] : []) };
    if (a[3] === "ls-remote" && a.at(-1)?.startsWith("refs/heads/agent/")) return { out: `${"a".repeat(40)}\t${a.at(-1)}\n` };
    if (a[1] === "api" && a[4]?.endsWith("/pulls")) {
      live.opened.set(a.find((x) => x.startsWith("head="))!.slice(5), PR);
      return { out: JSON.stringify({ html_url: PR }) };
    }
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  node.io.fetch = ((r: Request) => api.fetch(r)) as typeof fetch;
  const wk = worker({ ...cfg, node: cfg.node! }, node.io, nodeStore(join(ws, NODE_DB)));
  const run = runner(db, route, () => pass(cfg, node.io, wk, "/tender", async () => "idle"));
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const id = o.sources ? "T-2" : "T-1";
  const gh = { pr: { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: `agent/${id}`, mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] }, merged: false };
  const round = () => gate(db, () => T0, config({ repos }), hubIo.io, route);
  const task = () => db.query<{ state: string; paused: number }, [number]>("SELECT state, paused FROM tasks WHERE id = ?").get(Number(id.slice(2)))!;
  const writePr = () => {
    mkdirSync(join(ws, "acme/web", id, ".tender/run"), { recursive: true });
    writeFileSync(join(ws, "acme/web", id, ".tender/run/pr.md"), "Native work\n\nDone.");
  };
  return { db, f, cfg, live, node, run, round, id, task, writePr, gh, pulls: () => node.cmds.filter((c) => c.includes("/pulls")) };
};

for (const sources of [true, false])
  for (const hubWrites of [false, true])
    test(`a hub task with no ticket is listed, leased, run, reported and merged with zero tracker calls (${sources ? "next to a GitHub source" : "no sources"}, ${hubWrites ? "hub" : "direct"} writes); a ticketed hub task in the same pass still runs`, async () => {
      const h = nativeWorld({ sources, hubWrites });
      expect(await task(h.node.io, h.cfg.node!, "new", ["acme/web", "Native work"], {})).toContain(`"id": "${h.id}"`);
      await h.run();
      expect(h.task().state).toBe("claimed");
      expect(h.node.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" -n ")[1]!.split(" ")[0])).toEqual(sources ? ["acme/web/gh-1", `acme/web/${h.id}`] : [`acme/web/${h.id}`]);
      if (sources) expect(h.db.query("SELECT state FROM tasks WHERE id = 1").get()).toEqual({ state: "claimed" });
      h.live.wins = [`acme/web/${h.id}`, ...(sources ? ["acme/web/gh-1"] : [])];
      h.writePr();
      await h.run();
      expect(h.task().state).toBe("in_review");
      expect(h.pulls()).toHaveLength(1);
      expect(h.pulls()[0]).not.toContain("Ticket:");
      expect(await h.round()).toBeGreaterThan(0);
      expect(h.task().state).toBe("done");
      expect(h.f.calls.filter((c) => c.includes(h.id))).toEqual([]);
      expect(h.db.query("SELECT count(*) AS n FROM outbox WHERE task_id = ?").get(Number(h.id.slice(2)))).toEqual({ n: 0 });
      expect(h.node.logs.filter((l) => l.includes("source tender: no"))).toEqual([]);
    });

test("a paused hub task is not started; paused while running it opens no PR and once in review is not merged, each until a human unparks it", async () => {
  const h = nativeWorld({ sources: false, hubWrites: false });
  await task(h.node.io, h.cfg.node!, "new", ["acme/web", "Native work"], {});
  park(h.db, T0, 1, 1);
  await h.run();
  expect(h.task()).toEqual({ state: "open", paused: 1 });
  unpark(h.db, T0, 1, 1);
  await h.run();
  expect(h.task()).toEqual({ state: "claimed", paused: 0 });
  park(h.db, T0, 1, 1);
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.run();
  expect([h.task().state, h.pulls()]).toEqual(["claimed", []]);
  unpark(h.db, T0, 1, 1);
  await h.run();
  expect([h.task().state, h.pulls().length]).toEqual(["in_review", 1]);
  park(h.db, T0, 1, 1);
  await h.round();
  expect(h.task()).toEqual({ state: "in_review", paused: 1 });
  unpark(h.db, T0, 1, 1);
  await h.round();
  expect(h.task().state).toBe("done");
});

test("a requeued hub task is restarted; reserved, plan and other-repo tasks are never started", async () => {
  const h = nativeWorld({ sources: false, hubWrites: false });
  await task(h.node.io, h.cfg.node!, "new", ["acme/web", "Native work"], {});
  propose(h.db, T0, 1, { repo: "acme/web", title: "Reserved for a human", reservedFor: 1 });
  propose(h.db, T0, 1, { repo: "acme/web", title: "A plan", kind: "plan" });
  propose(h.db, T0, 1, { repo: "acme/api", title: "Another repo" });
  const starts = () => h.node.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" -n ")[1]!.split(" ")[0]);
  await h.run();
  expect(starts()).toEqual(["acme/web/T-1"]);
  // The window is gone: the session died, so the worker reports its exit and the hub requeues the task.
  await h.run();
  expect(h.task().state).toBe("orphaned");
  await h.run();
  expect([h.task().state, starts()]).toEqual(["claimed", ["acme/web/T-1", "acme/web/T-1"]]);
  expect(h.db.query("SELECT state FROM tasks WHERE id > 1 ORDER BY id").all()).toEqual([{ state: "open" }, { state: "open" }, { state: "open" }]);
});

test("a hub task the pass parks is paused through its holder and counts as parked in its run log", async () => {
  const h = nativeWorld({ sources: false, hubWrites: false });
  const sent: Promise<unknown>[] = [];
  const send = forward(h.node.io, h.cfg.node!, join(h.cfg.workspaceRoot, NODE_DB), () => {});
  h.node.io.event = (...a) => void sent.push(send(...a));
  await task(h.node.io, h.cfg.node!, "new", ["acme/web", "Native work"], {});
  await h.run();
  h.live.wins = ["acme/web/T-1"];
  mkdirSync(join(h.cfg.workspaceRoot, "acme/web/T-1/.tender/run"), { recursive: true });
  writeFileSync(join(h.cfg.workspaceRoot, "acme/web/T-1/.tender/run/question.md"), "why\x07?");
  await h.run();
  await Promise.all(sent);
  expect(h.task()).toEqual({ state: "claimed", paused: 1 });
  unpark(h.db, T0, 1, 1);
  h.writePr();
  await h.run();
  await h.round();
  expect(runs(h.db, 0, ["*"])).toMatchObject([{ task: "T-1", parked: true, merged: true }]);
});
