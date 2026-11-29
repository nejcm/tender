import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import { gate } from "../src/hub/gate";
import { poll, type Watch } from "../src/hub/intake";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { deliverEvent } from "../src/node/deliver";
import { worker } from "../src/node/worker";
import { pass } from "../src/pass";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, noPr, root, ticket, useTempRoot, windowsOut } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/1";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
const red = { ...ok, conclusion: "FAILURE" };

// One hub, one worker node and the gate, over one fake tracker whose lists the test moves the ticket between.
const world = () => {
  const repos = [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }];
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {});
  const t1 = { ...ticket(1), externalId: "acme/web#1" };
  const lists = { ready: [t1], inProgress: [] as Ticket[], inReview: [] as Ticket[] };
  const f = fakeTracker(lists);
  const w: Watch = { adapter: "web", system: "github", tracker: { ...f.tr, changes: async () => ({ cursor: "c1", tickets: [{ ...t1, state: "ready" as const }], comments: [] }) } };

  const ws = join(root, "node");
  mkdirSync(ws, { recursive: true });
  const token = redeem(db, T0, newAgent(db, T0, "box")).token;
  writeFileSync(join(ws, "token"), token);
  const cfg = config({ workspaceRoot: ws, node: { hub: "http://hub", token: `file:${join(ws, "token")}` }, repos });
  const live = { wins: [] as string[], pr: "" };
  const node = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(live.wins) : a[1] === "list-panes" ? { out: `%5 0 ${join(ws, "acme/web/gh-1")}.sh\n` } : a[1] === "pr" && live.pr ? { out: JSON.stringify([{ url: live.pr, state: "OPEN" }]) } : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  node.io.fetch = ((r: Request) => api.fetch(r)) as typeof fetch;
  const ndb = openNodeDb(join(ws, NODE_DB));
  const wk = worker({ ...cfg, node: cfg.node! }, node.io, ndb);
  const run = () => pass(cfg, node.io, () => f.tr, "/tender", async () => "idle", wk);

  const gh = { pr: { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] } as Record<string, unknown>, merged: false };
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const route = (system: string, externalId: string) => (system === "github" && externalId === "acme/web#1" ? { tracker: f.tr, ticket: t1 } : undefined);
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
  expect(h.kinds()).toEqual(["task.created", "task.claimed", "task.in_review", "task.verifying", "task.done"]);
  expect(h.f.calls).toEqual(["claim gh-1", `review gh-1 PR: ${PR}`, `comment gh-1 auto-merged ${PR}: autoMerge all\n\ntender-hub: T-1 gate:1`, "done gh-1"]);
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
