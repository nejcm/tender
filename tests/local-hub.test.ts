import { expect, setSystemTime, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hubFile, openHubDb, tx } from "../src/db";
import { authenticate, join as redeem, newAgent, ownerToken, revokeTokensOf, SESSION_LIFE } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { adapterIdentity } from "../src/hub/intake";
import { enqueue } from "../src/hub/outbox";
import { alert, claim, follow, LEASE, propose, report, sweep } from "../src/hub/tasks";
import { OPEN_CLAIMS } from "../src/hub/api";
import { firstTask } from "../src/first-task";
import { localHub, localHubWarnings } from "../src/local";
import { forward, LOCAL_HUB } from "../src/node/client";
import { NODE_DB } from "../src/node/client";
import { call, say, task } from "../src/node/cli";
import { register, sessionProcess } from "../src/node/registry";
import { pass } from "../src/pass";
import { nativeEnds } from "../src/prs";
import type { Ticket } from "../src/types";
import { config, fakeApp, fakeIo, fakeTracker, noPr, oddTicket, raw, root, src, useTempRoot, windowsOut, withLinearKey, withOdd, nodeStore, nodeWorker, tenderFixture, listsFiles, prBranch, prRows, inode, openFds } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/1";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };

const single = (at = T0) => {
  const clock = { at };
  const now = () => clock.at;
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const repos = [{ name: "acme/web", path: join(root, "src-web"), baseBranch: "main", autoMerge: "all" }];
  const cfg = config({ workspaceRoot: ws, repos, runner: { maxConcurrent: 4 }, hub: { sources: [] } });
  expect(cfg.node).toBeUndefined();
  const live = { wins: [] as string[], opened: new Map<string, string>() };
  const gh = { pr: { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/T-1", mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] } as Record<string, unknown>, merged: false };
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.merged = true)
    : listsFiles(a) ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const local = localHub(cfg, () => {}, hubIo.io, { node: true, now });
  const node = fakeIo((a) => {
    if (a[1] === "pr" && a[2] === "view") return { out: JSON.stringify(gh.pr) };
    if (a[1] === "list-windows") return windowsOut(live.wins);
    if (a[1] === "list-panes") return { out: `%5 0 ${join(ws, "acme/web/T-1")}.sh\n` };
    const branch = prBranch(a);
    if (branch) return live.opened.has(branch) ? prRows(live.opened.get(branch)!) : prRows();
    if (a[3] === "ls-remote" && a.at(-1)?.startsWith("refs/heads/agent/")) return { out: `${"a".repeat(40)}\t${a.at(-1)}\n` };
    if (a[1] === "api" && a[4]?.endsWith("/pulls")) {
      live.opened.set(a.find((x) => x.startsWith("head="))!.slice(5), PR);
      return { out: JSON.stringify({ html_url: PR }) };
    }
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  node.io.fetch = local.route(node.io.fetch);
  const run = { ...cfg, node: local.node };
  let wk = nodeWorker(run, node.io, nodeStore(join(ws, NODE_DB)));
  const once = async () => {
    await wk.tick();
    await pass(run, node.io, wk, tenderFixture(), async () => "idle");
  };
  // A new process: a fresh worker over the same node.db and tender.db.
  const restart = () => (wk = nodeWorker(run, node.io, nodeStore(join(ws, NODE_DB))));
  const owner = { fetch: local.route((() => Promise.reject(new Error("no network"))) as unknown as typeof fetch) };
  const cli = (sub: string, args: string[]) => task(owner, local.owner, sub, args, {});
  const row = () => local.db.query<{ state: string; paused: number }, []>("SELECT state, paused FROM tasks WHERE id = 1").get()!;
  const writePr = () => {
    mkdirSync(join(ws, "acme/web/T-1/.tender/run"), { recursive: true });
    writeFileSync(join(ws, "acme/web/T-1/.tender/run/pr.md"), "Native work\n\nDone.");
  };
  const starts = () => node.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" -n ")[1]!.split(" ")[0]);
  const tick = () => sweep(local.db, now());
  return { owner, clock, cfg, ws, local, live, node, gh, once, restart, tick, hubIo, round: () => gate(local.db, now, cfg, hubIo.io, () => undefined), cli, row, writePr, starts, pulls: () => node.cmds.filter((c) => c.includes("/pulls") && !c.includes("/pulls?head=")) };
};

test("no node, no sources: tender task new, a run pass picks it up, reports it in review and the embedded gate merges it", async () => {
  const h = single();
  expect(hubFile(h.cfg)).toBe(join(h.ws, "tender.db"));
  expect(existsSync(join(h.ws, "owner.token")) && existsSync(join(h.ws, "node.token"))).toBe(true);
  expect(await h.cli("new", ["acme/web", "Native work"])).toContain(`"id": "T-1"`);
  await h.once();
  expect(h.row().state).toBe("working");
  expect(h.starts()).toEqual(["acme/web/T-1"]);
  expect(existsSync(join(h.ws, "acme/web/T-1.hubtoken"))).toBe(false);
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  expect(h.row().state).toBe("in_review");
  expect(h.pulls()).toHaveLength(1);
  expect(await h.round()).toBeGreaterThan(0);
  expect(h.row().state).toBe("done");
});

test("a run's own events drive the first task's lines on a local hub, a restart shows its state once, and with no local hub nothing prints", async () => {
  const h = single();
  h.node.io.event = forward(h.node.io, h.local.node, nodeStore(join(h.ws, NODE_DB)), () => {});
  await h.cli("new", ["acme/web", "Native work"]);
  const printer = (hub: typeof h.local | undefined) => {
    const { io, logs } = fakeIo();
    return { show: firstTask(h.cfg, io, hub, () => h.clock.at), logs };
  };
  const [first, remote] = [printer(h.local), printer(undefined)];
  const passed = async () => {
    await h.once();
    await first.show();
    await remote.show();
  };
  await passed();
  const started = ["First task: T-1 Native work", "  ok  claimed", "  ok  session started     tender runner tail T-1", "  ..  PR opened"];
  expect(first.logs).toEqual(started);
  const again = printer(h.local);
  await again.show();
  await again.show();
  expect(again.logs).toEqual(started);
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await passed();
  await passed();
  expect(first.logs.slice(started.length)).toEqual(["  ok  PR opened", "Setup works. Next: review the PR, or label more issues agent."]);
  const later = printer(h.local);
  await later.show();
  expect([later.logs, remote.logs]).toEqual([[], []]);
});

test("a first task held back by a closed start window or a missing ready label says so, as tender why does", async () => {
  const stuck = async (h: ReturnType<typeof single>, runner: object = {}) => {
    const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : undefined));
    io.fetch = h.owner.fetch;
    const show = firstTask({ ...h.cfg, ...config({ runner }), repos: h.cfg.repos, workspaceRoot: h.ws }, io, h.local, () => h.clock.at);
    await show();
    h.clock.at += 5 * 60_000;
    await show();
    return logs;
  };
  const closed = single();
  await closed.cli("new", ["acme/web", "Waits"]);
  try {
    setSystemTime(T0);
    expect(await stuck(closed, { startWindow: { hours: "22:00-07:00", timezone: "Asia/Tokyo" } })).toContain("    outside_window: new sessions start at 22:00 (Asia/Tokyo)");
  } finally {
    setSystemTime();
  }
  closed.local.db.run("UPDATE tasks SET state = 'done'");
  const tracker = adapterIdentity(closed.local.db, T0, "github");
  const id = propose(closed.local.db, T0, tracker, { repo: "acme/web", title: "Labeled", refs: [{ system: "github", externalId: "acme/web#7", kind: "ticket" }] }).task.id;
  follow(closed.local.db, T0, tracker, id, "open");
  expect((await stuck(closed)).filter((l) => l.startsWith("    stopped: "))).toEqual([expect.stringMatching(/blocked by tracker .*its ticket was seen open; it reopens when its ticket is ready again$/)]);
});

test("park and unpark through tender task with the local owner token hold the task back and release it", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.cli("park", ["T-1"]);
  await h.once();
  expect(h.row()).toEqual({ state: "open", paused: 1 });
  expect(await h.cli("ls", [])).toContain("T-1\topen paused");
  await h.cli("unpark", ["T-1"]);
  await h.once();
  expect(h.row()).toEqual({ state: "working", paused: 0 });
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  await h.cli("park", ["T-1"]);
  await h.round();
  expect(h.row()).toEqual({ state: "in_review", paused: 1 });
  await h.cli("unpark", ["T-1"]);
  await h.round();
  expect(h.row().state).toBe("done");
});

test("tender task park while the task runs holds its session as on a node host, and unpark releases it", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  await h.once();
  const parked = join(h.ws, "acme/web/T-1.parked");
  await h.cli("park", ["T-1"]);
  await h.once();
  expect([h.row(), existsSync(parked), h.node.cmds.some((c) => c.includes("kill-window"))]).toEqual([{ state: "working", paused: 1 }, true, false]);
  await h.cli("unpark", ["T-1"]);
  await h.once();
  expect([h.row(), existsSync(parked), h.starts()]).toEqual([{ state: "working", paused: 0 }, false, ["acme/web/T-1"]]);
});

test("a local run's start gates; a gate bounce and a tender msg sent in review wait at the hub and reach the feedback round's session", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  h.gh.pr = { ...h.gh.pr, statusCheckRollup: [{ ...ok, conclusion: "FAILURE" }] };
  await say(h.owner, h.local.owner, "T-1", "status", "rebase on main first");
  const stop = h.local.start();
  try {
    const ndb = nodeStore(join(h.ws, NODE_DB));
    const inbox = () => ndb.query<{ text: string }, []>("SELECT text FROM ticket_inbox").all().map((r) => r.text).join("\n");
    for (let i = 0; !h.local.db.query("SELECT 1 FROM events WHERE kind = 'task.bounced'").get(); i++) {
      if (i > 200) throw new Error("no bounce");
      await Bun.sleep(10);
    }
    await Bun.sleep(50);
    expect(inbox()).toBe("");
  } finally {
    stop();
  }
  // The failed check opens a feedback round; its session gets the hub messages a pass after it opens.
  h.live.wins = [];
  await h.once();
  await h.once();
  expect(readFileSync(join(h.ws, "acme/web/T-1/.tender/run/feedback.md"), "utf8")).toContain("<failed-check");
  h.live.wins = ["acme/web/T-1"];
  await h.once();
  const message = readFileSync(join(h.ws, "acme/web/T-1/.tender/run/message.md"), "utf8");
  expect(message).toContain(`kind="gate">not merged: 1 check(s) failed`);
  expect(message).toContain("rebase on main first");
});

test("a local hub's stop ends its feed, so a later message waits in the hub; one with no node follows no feed", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.local.start()();
  await say(h.owner, h.local.owner, "T-1", "status", "after the stop");
  await Bun.sleep(50);
  expect(nodeStore(join(h.ws, NODE_DB)).query("SELECT text FROM ticket_inbox").all()).toEqual([]);
  const logs: string[] = [];
  const bare = localHub(config({ workspaceRoot: join(root, "bare-ws"), repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [] } }), (m) => logs.push(m), fakeIo().io);
  bare.start()();
  await Bun.sleep(20);
  expect(logs.filter((m) => m.startsWith("feed"))).toEqual([]);
});

test("a local hub refuses a proposal for a configured repo in another case", async () => {
  const h = single();
  await expect(h.cli("new", ["ACME/web", "Native work"])).rejects.toThrow("this hub's config spells repo ACME/web as acme/web");
  expect(h.local.db.query("SELECT 1 FROM repos").all()).toEqual([]);
});

test("a crash mid-session: the lease lapses, the sweeper orphans the task, and the restarted run takes it again", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  expect(h.row().state).toBe("working");
  h.clock.at += LEASE + 1;
  h.tick();
  expect(h.row().state).toBe("orphaned");
  // Down for good: with no heartbeat the sweeper requeues it after two more leases.
  h.clock.at += 2 * LEASE;
  h.tick();
  expect(h.row().state).toBe("requeued");
  h.restart();
  await h.once();
  expect([h.row().state, h.starts()]).toEqual(["working", ["acme/web/T-1", "acme/web/T-1"]]);
});

test("a crash whose tmux session survived the lease: the restarted run renews before the requeue and keeps the session", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.clock.at += LEASE + 1;
  h.tick();
  expect(h.row().state).toBe("orphaned");
  h.restart();
  await h.once();
  expect([h.row().state, h.node.logs.some((l) => l.startsWith("stopped acme/web/T-1")), h.starts()]).toEqual(["working", false, ["acme/web/T-1"]]);
});

test("a local hub caps its runner's open claims at the host's maxConcurrent, not the hub's default", async () => {
  const ws = join(root, "cap-ws");
  const max = OPEN_CLAIMS + 2;
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], runner: { maxConcurrent: max }, hub: { sources: [] } });
  const local = localHub(cfg, () => {}, fakeIo().io, { node: true });
  for (let i = 0; i <= max; i++) propose(local.db, Date.now(), 1, { repo: "acme/web", title: `t${i}` });
  const token = readFileSync(join(ws, "node.token"), "utf8").trim();
  const claim = async (n: number) => (await local.route(fetch)(`${LOCAL_HUB}/v1/tasks/T-${n}/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `c${n}` }, body: "{}" })).status;
  const got: number[] = [];
  for (let n = 1; n <= max + 1; n++) got.push(await claim(n));
  expect(got).toEqual([...Array(max).fill(200), 429]);
});

test("a local hub's status shows its runner the hub's judge, with no source that lists recent issues only the repos of its enabled rules", async () => {
  const ws = join(root, "judge-ws");
  const repos = ["web", "api"].map((n) => ({ name: `acme/${n}`, path: join(root, `src-${n}`) }));
  const cfg = config({ workspaceRoot: ws, repos, hub: { sources: [], intake: { enabled: ["acme/api:scan"] }, judge: { agent: "codex", model: "gpt" } } });
  const local = localHub(cfg, () => {}, fakeIo().io, { node: true });
  const token = readFileSync(join(ws, "node.token"), "utf8").trim();
  const status = await (await local.route(fetch)(`${LOCAL_HUB}/v1/status`, { headers: { authorization: `Bearer ${token}` } })).json();
  expect(status.judge).toEqual({ agent: "codex", repos: ["acme/api"] });
});

test("a hub-only host's local hub allows the hub's default open claims, as hub serve does", async () => {
  const ws = join(root, "hub-only-cap-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [] }, runner: undefined });
  const local = localHub(cfg, () => {}, fakeIo().io);
  for (let i = 0; i <= OPEN_CLAIMS; i++) propose(local.db, Date.now(), 1, { repo: "acme/web", title: `t${i}` });
  const token = readFileSync(join(ws, "owner.token"), "utf8").trim();
  const claim = async (n: number) => (await local.route(fetch)(`${LOCAL_HUB}/v1/tasks/T-${n}/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `c${n}` }, body: "{}" })).status;
  const got: number[] = [];
  for (let n = 1; n <= OPEN_CLAIMS + 1; n++) got.push(await claim(n));
  expect(got).toEqual([...Array(OPEN_CLAIMS).fill(200), 429]);
});

for (const max of [2, OPEN_CLAIMS + 4])
  test(`on a run host with maxConcurrent ${max} the local hub caps only its runner's node at it, and the owner at the hub's default`, async () => {
    const ws = join(root, `per-identity-cap-${max}-ws`);
    const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], runner: { maxConcurrent: max }, hub: { sources: [] } });
    const local = localHub(cfg, () => {}, fakeIo().io, { node: true });
    for (let i = 0; i < max + OPEN_CLAIMS + 2; i++) propose(local.db, Date.now(), 1, { repo: "acme/web", title: `t${i}` });
    const claims = async (file: string, first: number, n: number) => {
      const token = readFileSync(join(ws, file), "utf8").trim();
      const got: number[] = [];
      for (let id = first; id < first + n; id++) got.push((await local.route(fetch)(`${LOCAL_HUB}/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `c${id}` }, body: "{}" })).status);
      return got;
    };
    expect(await claims("node.token", 1, max + 1)).toEqual([...Array(max).fill(200), 429]);
    expect(await claims("owner.token", max + 2, OPEN_CLAIMS + 1)).toEqual([...Array(OPEN_CLAIMS).fill(200), 429]);
  });

test("a runner on a renamed host keeps its maxConcurrent through the node token it re-mints under the new name", async () => {
  const ws = join(root, "renamed-ws");
  const clock = { at: T0 };
  const now = () => clock.at;
  const cfgOf = (host: string) => config({ host, workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], runner: { maxConcurrent: OPEN_CLAIMS + 4 }, hub: { sources: [] } });
  localHub(cfgOf("old"), () => {}, fakeIo().io, { node: true, now }).db.close();
  const local = localHub(cfgOf("new"), () => {}, fakeIo().io, { node: true, now });
  const old = readFileSync(join(ws, "node.token"), "utf8").trim();
  clock.at += SESSION_LIFE.ttl + 1;
  const max = OPEN_CLAIMS + 4;
  for (let i = 0; i <= max; i++) propose(local.db, clock.at, 1, { repo: "acme/web", title: `t${i}` });
  const got: number[] = [];
  for (let n = 1; n <= max + 1; n++) got.push((await local.route(fetch)(`${LOCAL_HUB}/v1/tasks/T-${n}/claim`, { method: "POST", headers: { authorization: `Bearer ${old}`, "content-type": "application/json", "idempotency-key": `c${n}` }, body: "{}" })).status);
  expect(readFileSync(join(ws, "node.token"), "utf8").trim()).not.toBe(old);
  expect(got).toEqual([...Array(max).fill(200), 429]);
});

test("renew and startup take twice the runner's maxConcurrent in holds from every identity of a local run", async () => {
  const ws = join(root, "holds-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], runner: { maxConcurrent: 80 }, hub: { sources: [] } });
  const local = localHub(cfg, () => {}, fakeIo().io, { node: true });
  let key = 0;
  const send = async (file: string, path: string, n: number) => {
    const token = readFileSync(join(ws, file), "utf8").trim();
    const holds = Array.from({ length: n }, () => ({ task: "T-1", attempt_id: 1, fence: 1 }));
    return (await local.route(fetch)(`${LOCAL_HUB}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `h${++key}` }, body: JSON.stringify({ holds }) })).status;
  };
  const got: string[] = [];
  for (const file of ["node.token", "owner.token"]) for (const path of ["/v1/renew", "/v1/startup"]) got.push(`${file} ${path} ${await send(file, path, 160)} ${await send(file, path, 161)}`);
  expect(got).toEqual(["node.token /v1/renew 200 400", "node.token /v1/startup 200 400", "owner.token /v1/renew 200 400", "owner.token /v1/startup 200 400"]);
});

test("a second start reuses the store and both tokens", async () => {
  const h = single();
  const tokens = () => [readFileSync(join(h.ws, "owner.token"), "utf8"), readFileSync(join(h.ws, "node.token"), "utf8")];
  const before = tokens();
  localHub(h.cfg, () => {}, fakeIo().io, { node: true, now: () => h.clock.at });
  expect(tokens()).toEqual(before);
});

test("a local hub that fails after opening its store closes it", () => {
  const ws = join(root, "fail-ws");
  mkdirSync(join(ws, "owner.token"), { recursive: true });
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [] } });
  expect(() => localHub(cfg, () => {}, fakeIo().io)).toThrow();
  expect(openFds()).not.toContain(inode(statSync(hubFile(cfg))));
});

test("tender task without a run mints only the owner token, so it never revokes a running run's node token", () => {
  const ws = join(root, "task-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [] } });
  localHub(cfg, () => {}, fakeIo().io);
  expect([existsSync(join(ws, "owner.token")), existsSync(join(ws, "node.token"))]).toEqual([true, false]);
});

test("the node token survives past SESSION_LIFE: the route re-mints it, and a caller holding the old one (the feed) gets the new one", async () => {
  const h = single();
  const old = readFileSync(h.local.node.tokenFile, "utf8").trim();
  h.clock.at += SESSION_LIFE.idle + 1;
  expect(() => authenticate(h.local.db, h.clock.at, old)).toThrow("token unknown or expired");
  const io = { fetch: h.local.route((() => Promise.reject(new Error("no network"))) as unknown as typeof fetch) };
  expect(await call(io, h.local.node, "GET", "/v1/feed?wait=0", undefined, { bearer: old })).toHaveProperty("events");
  const fresh = readFileSync(h.local.node.tokenFile, "utf8").trim();
  expect(fresh).not.toBe(old);
  expect(await call(io, h.local.node, "GET", "/v1/feed?wait=0", undefined, { bearer: old })).toHaveProperty("events");
  expect(readFileSync(h.local.node.tokenFile, "utf8").trim()).toBe(fresh);
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  expect(h.row().state).toBe("working");
});

// The real CLI over the harness's workspace, with tmux, systemctl, codex, t3 and gh stubbed; tmux calls are logged.
const cli = (h: ReturnType<typeof single>, extra: Record<string, string> = {}) => {
  const file = join(root, "tender.json");
  writeFileSync(file, JSON.stringify(raw({ workspaceRoot: h.ws, repos: [{ name: "acme/web", path: join(root, "src-web"), baseBranch: "main", autoMerge: "all" }], runner: { maxConcurrent: 4 }, hub: { sources: [] } })));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const tmuxLog = join(root, "tmux.log");
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${tmuxLog}\nexit 0\n`, { mode: 0o755 });
  for (const b of ["systemctl", "codex", "t3"]) writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // tender's git refuses file:// remotes; the test's origin is a local bare repo.
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a; do shift; [ "$a" = protocol.file.allow=never ] && a=protocol.file.allow=always; set -- "$@" "$a"; done\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, ...extra };
  const spawn = (argv: string[]) => Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), ...argv, "--config", file], { env });
  const run = (...argv: string[]) => {
    const p = spawn(argv);
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  const out = (...argv: string[]) => {
    const p = spawn(argv);
    return { code: p.exitCode, out: p.stdout.toString() };
  };
  return { run, out, tmux: () => (existsSync(tmuxLog) ? readFileSync(tmuxLog, "utf8") : "") };
};

const inReview = async (h: ReturnType<typeof single>) => {
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  expect(h.row().state).toBe("in_review");
};

test("the embedded hub posts an alert of a task with no ticket on its PR, with the configured mention", async () => {
  const h = single();
  h.cfg.hub = { hostname: "127.0.0.1", port: 0, db: join(h.ws, "unused.db"), gateMs: 60_000, mention: { github: "@nejc" } };
  await inReview(h);
  tx(h.local.db, () => alert(h.local.db, h.clock.at, 2, 1, "stall", { quiet_minutes: 30 }, "x"));
  const stop = h.local.start();
  try {
    for (let i = 0; !h.hubIo.cmds.some((c) => c.startsWith("gh pr comment")); i++) {
      if (i > 200) throw new Error("no PR comment");
      await Bun.sleep(10);
    }
  } finally {
    stop();
  }
  expect(h.hubIo.cmds.find((c) => c.startsWith("gh pr comment"))).toStartWith("gh pr comment 1 --repo acme/web --body tender: @nejc T-1: its session had no activity for 30 minutes");
});


test("tender runner open on a local hub pauses the task, so the embedded gate holds the handed-off PR", async () => {
  const h = single(Date.now());
  await inReview(h);
  const r = cli(h).run("runner", "open", "T-1", "--tool", "t3");
  expect([r.code, r.err]).toEqual([0, expect.stringContaining("run `tender task unpark T-1` once its PR may merge")]);
  expect(existsSync(join(h.ws, "acme/web/T-1.handoff"))).toBe(true);
  h.clock.at = Date.now();
  await h.round();
  expect(h.row()).toEqual({ state: "in_review", paused: 1 });
}, 20_000);

test("a second tender runner open of a handed-off task is accepted, so a failed tool can be retried", async () => {
  const h = single(Date.now());
  await inReview(h);
  const c = cli(h);
  expect(c.run("runner", "open", "T-1", "--tool", "t3").code).toBe(0);
  expect(c.run("runner", "open", "T-1", "--tool", "t3", "--exec").code).toBe(0);
  expect(existsSync(join(h.ws, "acme/web/T-1.handoff"))).toBe(true);
  expect(h.row()).toEqual({ state: "in_review", paused: 1 });
}, 20_000);

test("tender runner open runs the tool's command only with --exec, exiting with its code", async () => {
  const h = single(Date.now());
  await inReview(h);
  const c = cli(h);
  writeFileSync(join(root, "bin/t3"), '#!/bin/sh\n[ "$1" = thread ] && exit 5\nexit 0\n', { mode: 0o755 });
  expect(c.run("runner", "open", "T-1", "--tool", "t3").code).toBe(0);
  expect(c.run("runner", "open", "T-1", "--tool", "t3", "--exec").code).toBe(5);
}, 20_000);

// The base clone, with one commit on its origin's main.
const pushedRepo = () => {
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a]).exitCode).toBe(0);
  git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git("init", "-q", "-b", "main", join(root, "src-web"));
  git("-C", join(root, "src-web"), "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", join(root, "src-web"), "remote", "add", "origin", join(root, "origin.git"));
  git("-C", join(root, "src-web"), "push", "-q", "origin", "main");
};

test("tender runner resume on a local hub checks the hub's task first: a hand-off canceled meanwhile opens no window and keeps its marker", async () => {
  const h = single(Date.now());
  pushedRepo();
  await inReview(h);
  const c = cli(h);
  expect(c.run("runner", "open", "T-1", "--tool", "t3").code).toBe(0);
  await h.cli("cancel", ["T-1"]);
  const r = c.run("runner", "resume", "T-1");
  expect(c.tmux()).not.toContain("new-window");
  expect(existsSync(join(h.ws, "acme/web/T-1.handoff"))).toBe(true);
  expect(r).toEqual({ code: 1, err: "T-1: its hub claim no longer holds or is unconfirmed, so no session started\n" });
}, 30_000);

test("tender runner resume of a claim the hub canceled exits only once the claim's App token is revoked", async () => {
  const h = single(Date.now());
  await h.cli("new", ["acme/web", "Native work"]);
  pushedRepo();
  await h.once();
  writeFileSync(join(h.ws, "acme/web/T-1.handoff"), "claude\n");
  writeFileSync(join(h.ws, "acme/web/T-1.ghtoken"), "ghs_x");
  await h.cli("cancel", ["T-1"]);
  const [net, sent] = [join(root, "net.ts"), join(root, "sent.log")];
  writeFileSync(net, `globalThis.fetch = async (r) => (await Bun.sleep(300), require("node:fs").appendFileSync(${JSON.stringify(sent)}, r.method + " " + r.url), new Response(null, { status: 204 }));\n`);
  const c = cli(h, { BUN_OPTIONS: `--preload=${net}` });
  writeFileSync(join(root, "app.pem"), fakeApp().key, { mode: 0o600 });
  const file = join(root, "tender.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), hub: { sources: [], githubApp: { id: 1, key: `file:${join(root, "app.pem")}` } } }));
  const r = c.run("runner", "resume", "T-1");
  expect([r.code, r.err]).toEqual([1, expect.stringContaining("its hub claim no longer holds")]);
  expect(readFileSync(sent, "utf8")).toBe("DELETE https://api.github.com/installation/token");
}, 30_000);

test("tender task new --areas on a local hub resolves the repo's named areas from its clone, as hub serve does", () => {
  const h = single(Date.now());
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a]).exitCode).toBe(0);
  const web = join(root, "src-web");
  git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git("init", "-q", "-b", "main", web);
  mkdirSync(join(web, ".tender"));
  writeFileSync(join(web, ".tender/config.yaml"), 'scopes:\n  api: ["src/api/**"]\n');
  git("-C", web, "add", ".tender");
  git("-C", web, "commit", "-q", "-m", "init");
  git("-C", web, "remote", "add", "origin", join(root, "origin.git"));
  git("-C", web, "push", "-q", "origin", "main");
  const c = cli(h);
  expect(c.run("task", "new", "acme/web", "Areas work", "--areas", "api").code).toBe(0);
  expect(c.run("task", "new", "acme/web", "Bad area", "--areas", "nope")).toEqual({ code: 1, err: expect.stringContaining('no area "nope" in the repo\'s .tender/ scopes') });
  expect(h.local.db.query("SELECT title, paths FROM tasks").all()).toEqual([{ title: "Areas work", paths: '["src/api/**"]' }]);
}, 30_000);

// gh for `tender prs`: every repo is itself, `pr list` answers `prs`, and closes and branch deletes are logged.
const prsGh = (bin: string, prs: { number: number; headRefName: string }[]) => {
  const list = JSON.stringify(prs.map((p) => ({ ...p, title: `PR ${p.number}`, url: `https://github.com/acme/web/pull/${p.number}`, isCrossRepository: false, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })));
  writeFileSync(join(root, "prs.json"), list);
  const log = join(root, "gh.log");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in\n"repo view") echo '{"nameWithOwner":"'$3'"}';;\n"pr list") cat ${join(root, "prs.json")};;\n*) echo "$@" >> ${log};;\nesac\n`, { mode: 0o755 });
  return () => (existsSync(log) ? readFileSync(log, "utf8") : "");
};
const head = (id: number) => `agent/T-${id}`;
const recordPr = (h: ReturnType<typeof single>, task: number, n: number) =>
  h.local.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (?1, 'pr', 'pr', ?2, ?2, 'link', 0)", [task, `https://github.com/acme/web/pull/${n}`]);

test("tender prs on a local hub closes the PR of a hub task canceled or failed in that repo, and leaves an unknown id, another repo's task and an open one", async () => {
  const h = single(Date.now());
  const c = cli(h);
  for (const [repo, title] of [["acme/web", "canceled"], ["acme/api", "elsewhere"], ["acme/web", "open"], ["acme/web", "failed"]]) await h.cli("new", [repo!, title!]);
  await h.cli("cancel", ["T-1"]);
  await h.cli("cancel", ["T-2"]);
  h.local.db.run("UPDATE tasks SET state = 'failed' WHERE id = 4");
  for (const n of [1, 2, 3, 4]) recordPr(h, n, n);
  const gh = prsGh(join(root, "bin"), [1, 2, 3, 4, 9].map((n) => ({ number: n, headRefName: n === 9 ? "agent/T-9" : head(n) })));
  const token = readFileSync(join(h.ws, "node.token"), "utf8");
  const r = c.out("prs");
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("state unknown");
  expect(gh().trim().split("\n")).toEqual([
    "pr close 1 --repo acme/web --comment tender: closed, ticket T-1 is canceled",
    `api -X DELETE repos/acme/web/git/refs/heads/${head(1)}`,
    "pr close 4 --repo acme/web --comment tender: closed, ticket T-4 is canceled",
    `api -X DELETE repos/acme/web/git/refs/heads/${head(4)}`,
  ]);
  expect(readFileSync(join(h.ws, "node.token"), "utf8")).toBe(token);
}, 30_000);

test("tender prs leaves open a canceled hub task's PR it never recorded, one of a task with a ticket, and one on a non-canonical branch", async () => {
  const h = single(Date.now());
  const c = cli(h);
  for (const title of ["recorded", "no pr", "ticketed"]) await h.cli("new", ["acme/web", title]);
  for (const id of ["T-1", "T-2", "T-3"]) await h.cli("cancel", [id]);
  for (const n of [1, 3]) recordPr(h, n, n);
  recordPr(h, 1, 5);
  h.local.db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (3, 'github', 'ticket', 'acme/web#40', NULL, 'origin', 0)");
  const gh = prsGh(join(root, "bin"), [{ number: 1, headRefName: "agent/T-1" }, { number: 7, headRefName: "agent/T-1" }, { number: 2, headRefName: "agent/T-2" }, { number: 3, headRefName: "agent/T-3" }, { number: 5, headRefName: "agent/T-01" }]);
  expect(c.run("prs").code).toBe(0);
  expect(gh().trim().split("\n")).toEqual(["pr close 1 --repo acme/web --comment tender: closed, ticket T-1 is canceled", "api -X DELETE repos/acme/web/git/refs/heads/agent/T-1"]);
}, 30_000);

test("tender prs on a local hub whose store cannot open logs it once, checks no hub task and still reports the PRs", () => {
  const h = single(Date.now());
  const c = cli(h);
  h.local.db.run("PRAGMA user_version = 999");
  const gh = prsGh(join(root, "bin"), [{ number: 1, headRefName: "agent/T-1" }, { number: 3, headRefName: "feat/x" }]);
  const r = c.out("prs");
  expect([r.code, r.out.split("\n").filter((l) => l.includes("not checked")).length]).toEqual([0, 1]);
  expect(r.out).toContain("2 open PRs, 0 orphans closed");
  expect(gh()).toBe("");
}, 30_000);

test("tender prs on a worker host reads a hub task without refreshing its token's heartbeat or idle window; the feed and a fenced read do, flag or not", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "canceled"]);
  await h.cli("cancel", ["T-1"]);
  recordPr(h, 1, 1);
  const seen = () => h.local.db.query("SELECT i.last_seen_at, t.last_used_at, t.idle_expires_at FROM tokens t JOIN identities i ON i.id = t.identity_id WHERE i.kind = 'agent'").all();
  const before = seen();
  h.clock.at += 60_000;
  const io = { fetch: ((input: RequestInfo | URL, init?: RequestInit) => h.local.api.fetch(new Request(input, init))) as typeof fetch, log: () => {} };
  expect([await nativeEnds(io, h.local.node).closed("T-1", "acme/web", { url: PR, head: "agent/T-1-old" }), await nativeEnds(io, h.local.node).closed("T-1", "acme/web", { url: PR, head: head(1) })]).toEqual([undefined, "canceled"]);
  expect(seen()).toEqual(before);
  await call(io, h.local.node, "GET", "/v1/feed?after=0&wait=0&presence=0");
  const fed = seen();
  expect(fed).not.toEqual(before);
  h.clock.at += 60_000;
  await call(io, h.local.node, "GET", "/v1/tasks/T-1?presence=0&attempt_id=1&fence=1");
  expect(seen()).not.toEqual(fed);
});

test("tender prs on a worker host whose hub refuses its token, cannot be reached, answers 502 or stalls mid-body logs it once and leaves hub tasks' PRs open", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "canceled"]);
  await h.cli("cancel", ["T-1"]);
  recordPr(h, 1, 1);
  writeFileSync(join(root, "bad.token"), "nope\n");
  const logs: string[] = [];
  let calls = 0;
  const api = ((input: RequestInfo | URL, init?: RequestInit) => (calls++, h.local.api.fetch(new Request(input, init)))) as typeof fetch;
  const refused = nativeEnds({ fetch: api, log: (m) => logs.push(m) }, { hub: h.local.node.hub, tokenFile: join(root, "bad.token") });
  expect([await refused.closed("T-1", "acme/web", { url: PR, head: head(1) }), await refused.closed("T-1", "acme/web", { url: PR, head: head(1) }), calls]).toEqual([undefined, undefined, 1]);
  const down = nativeEnds({ fetch: (() => (calls++, Promise.reject(new Error("connect refused")))) as unknown as typeof fetch, log: (m) => logs.push(m) }, h.local.node);
  expect([await down.closed("T-1", "acme/web", { url: PR, head: head(1) }), await down.closed("T-1", "acme/web", { url: PR, head: head(1) }), calls]).toEqual([undefined, undefined, 2]);
  const gateway = nativeEnds({ fetch: (() => (calls++, Promise.resolve(new Response("<html>", { status: 502, statusText: "Bad Gateway" })))) as unknown as typeof fetch, log: (m) => logs.push(m) }, h.local.node);
  expect([await gateway.closed("T-1", "acme/web", { url: PR, head: head(1) }), await gateway.closed("T-1", "acme/web", { url: PR, head: head(1) }), calls]).toEqual([undefined, undefined, 3]);
  expect(logs).toEqual(["hub tasks' PRs not checked: hub: token_invalid: token unknown or expired", "hub tasks' PRs not checked: connect refused", "hub tasks' PRs not checked: hub: 502: Bad Gateway"]);
  const stalled = nativeEnds({ fetch: ((r: Request) => (calls++, Promise.resolve(new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("{")), r.signal.addEventListener("abort", () => c.error(r.signal.reason))) }))))) as unknown as typeof fetch, log: (m) => logs.push(m) }, h.local.node, 50);
  expect([await stalled.closed("T-1", "acme/web", { url: PR, head: head(1) }), await stalled.closed("T-1", "acme/web", { url: PR, head: head(1) }), calls, logs.length]).toEqual([undefined, undefined, 4, 4]);
});

test("tender prs on a worker host whose hub token is missing logs it once, leaves hub tasks' PRs open and still sweeps the rest", () => {
  const h = single(Date.now());
  const c = cli(h);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ workspaceRoot: h.ws, defaults: { sandbox: "none" }, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: undefined, runner: { hub: "http://127.0.0.1:9", token: "file:missing.token", maxConcurrent: 1 } })));
  const gh = prsGh(join(root, "bin"), [{ number: 1, headRefName: "agent/T-1" }, { number: 2, headRefName: "agent/T-2" }, { number: 3, headRefName: "feat/x" }]);
  const r = c.out("prs");
  expect([r.code, r.out.split("\n").filter((l) => l.includes("not checked")).map((l) => l.slice(l.indexOf(" ") + 1))]).toEqual([0, [`hub tasks' PRs not checked: no hub token at ${join(root, "missing.token")}; run \`tender join <code>\``]]);
  expect(r.out).toContain("3 open PRs, 0 orphans closed");
  expect(gh()).toBe("");
}, 30_000);

test("a local hub given a GitHub App mints a claim's repo token through the route, as hub serve does", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const github = async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/repos/acme/web/installation") return Response.json({ id: 77 });
    if (path === "/app/installations/77/access_tokens") return Response.json({ token: "ghs_1", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  const ws = join(root, "app-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [] } });
  const local = localHub(cfg, () => {}, fakeIo().io, { app: { id: 123, key: privateKey, fetch: github } });
  const { agentId, token } = redeem(local.db, Date.now(), newAgent(local.db, Date.now(), "box"));
  const { task } = propose(local.db, Date.now(), agentId, { repo: "acme/web", title: "Native work" });
  const c = claim(local.db, Date.now(), agentId, task.id);
  const r = await local.route(fetch)(`http://tender.local/v1/tasks/T-${task.id}/github-token`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ attempt_id: c.attemptId, fence: c.fence }) });
  expect([r.status, ((await r.json()) as { token: string }).token]).toEqual([200, "ghs_1"]);
});

test("with tracker sources the local hub polls them into one task per ready ticket, sends outbox writes through their tracker and gates with it", async () => {
  const f = fakeTracker({});
  const views: string[] = [];
  const seen = [7, 8, 9].map((n) => ({ ...oddTicket(n), externalId: `ODD-${n}`, state: "ready" as const }));
  const tr = { ...f.tr, view: (t: Ticket) => (views.push(t.id), f.tr.view(t)), changes: async () => ({ tickets: seen, comments: [], cursor: "c" }) };
  await withOdd(async () => {
    const ws = join(root, "odd-ws");
    const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "all" }], hub: { sources: [src({ name: "odd", tracker: "odd", space: "x" })] } });
    const hubIo = fakeIo((a) => (a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify({ number: 1, url: PR, state: "OPEN", headRefName: "agent/odd-7", isCrossRepository: false, statusCheckRollup: [ok], labels: [] }) } : undefined));
    const local = localHub(cfg, () => {}, hubIo.io);
    const { agentId } = redeem(local.db, Date.now(), newAgent(local.db, Date.now(), "box"));
    const ref = (n: number) => [{ system: "odd", externalId: `ODD-${n}`, kind: "ticket" as const }];
    propose(local.db, Date.now(), agentId, { repo: "acme/web", title: "Odd 7", refs: ref(7) });
    propose(local.db, Date.now(), agentId, { repo: "acme/web", title: "Odd 8", refs: ref(8) });
    const c = claim(local.db, Date.now(), agentId, 1);
    report(local.db, Date.now(), agentId, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR });
    tx(local.db, () => alert(local.db, Date.now(), agentId, 2, "stall", { quiet_minutes: 30 }, "x"));
    const refs = () => local.db.query<{ external_id: string }, []>("SELECT external_id FROM external_refs WHERE system = 'odd' ORDER BY task_id").all().map((r) => r.external_id);
    const stop = local.start();
    try {
      for (let i = 0; refs().length < 3 || !f.calls.some((x) => x.startsWith("comment odd-8")) || !views.length; i++) {
        if (i > 300) throw new Error(`refs ${refs()}, calls ${f.calls}, views ${views}`);
        await Bun.sleep(10);
      }
    } finally {
      stop();
    }
    expect(refs()).toEqual(["ODD-7", "ODD-8", "ODD-9"]);
    expect(f.calls).toContainEqual(expect.stringMatching(/^comment odd-8 T-2: its session had no activity for 30 minutes/));
    expect(views[0]).toBe("odd-7");
  }, tr);
});

test("a local hub routes a ready Linear ticket by the project a repo's .tender/ claims, as the pass did", async () => {
  const ws = join(root, "lin-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }], hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } });
  const yaml: Record<string, string> = { [join(root, "src-web")]: "tracker:\n  linear:\n    project: Web app\n", [join(root, "src-api")]: "tracker:\n  linear:\n    project: API\n" };
  const hubIo = fakeIo((a) => {
    const y = a[0] === "git" ? yaml[a[2]!] : undefined;
    if (y !== undefined && a[3] === "ls-tree") return { out: a[4] === "-r" ? `100644 blob ${"1".repeat(40)} ${y.length}\t.tender/config.yaml\0` : `040000 tree ${"2".repeat(40)}\t.tender\0` };
    if (y !== undefined && a[3] === "cat-file") return { out: y };
  });
  const eng17 = { id: "i-17", identifier: "ENG-17", title: "Fix the form", description: null, url: "https://linear.app/acme/issue/ENG-17", priority: 0, updatedAt: "2026-11-01T00:00:00.000Z", trashed: false, state: { name: "Todo", type: "unstarted" }, team: { key: "ENG" }, labels: { nodes: [{ name: "agent" }] }, project: { id: "p-web", name: "Web app" }, assignee: null };
  hubIo.io.fetch = (async (_url: string, init: any) => {
    const { query } = JSON.parse(init.body);
    if (query.includes("issues(")) return Response.json({ data: { issues: { nodes: [eng17], pageInfo: { hasNextPage: false } } } });
    if (query.includes("comments(")) return Response.json({ data: { comments: { nodes: [], pageInfo: { hasNextPage: false } } } });
    if (query.includes("inverseRelations")) return Response.json({ data: { issue: { inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } } } } });
    return Response.json({ data: { viewer: { id: "me" } } });
  }) as any;
  await withLinearKey(async () => {
    const local = localHub(cfg, () => {}, hubIo.io);
    const tasks = () => local.db.query<{ slug: string; title: string }, []>("SELECT r.slug, t.title FROM tasks t JOIN repos r ON r.id = t.repo_id").all();
    const stop = local.start();
    try {
      for (let i = 0; !tasks().length; i++) {
        if (i > 300) throw new Error(`no task; logs ${hubIo.logs}`);
        await Bun.sleep(10);
      }
    } finally {
      stop();
    }
    expect(tasks()).toEqual([{ slug: "acme/web", title: "Fix the form" }]);
  });
});

test("a local hub refuses a source whose tracker has neither changes nor webhook before creating its store or tokens", async () => {
  await withOdd(() => {
    const ws = join(root, "bad-src-ws");
    const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], hub: { sources: [src({ name: "odd", tracker: "odd", space: "x" })] } });
    expect(() => localHub(cfg, () => {}, fakeIo().io, { node: true })).toThrow("has neither changes nor webhook");
    expect([existsSync(hubFile(cfg)), existsSync(join(ws, "owner.token")), existsSync(join(ws, "node.token"))]).toEqual([false, false, false]);
  });
});

test("tender runner run on a local hub reads hub.githubApp's key and refuses a bad one before opening the store", () => {
  const file = join(root, "tender.json");
  const ws = join(root, "bad-ws");
  writeFileSync(join(root, "app.pem"), "not a key\n");
  writeFileSync(file, JSON.stringify(raw({ workspaceRoot: ws, hub: { githubApp: { id: 1, key: `file:${join(root, "app.pem")}` }, sources: [] }, repos: [{ name: "acme/web", path: join(root, "src-web") }] })));
  const p = Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), "runner", "run", "--config", file], { env: { ...process.env, HOME: root }, timeout: 10_000 });
  expect(p.exitCode).toBe(1);
  expect(existsSync(join(ws, "tender.db"))).toBe(false);
}, 15_000);

test("hub serve with a bad hub.githubApp key exits with one line naming the key file, no stack trace", () => {
  const file = join(root, "tender.json");
  const key = join(root, "app.pem");
  writeFileSync(key, "not a key\n");
  writeFileSync(file, JSON.stringify(raw({ workspaceRoot: join(root, "serve-ws"), hub: { githubApp: { id: 1, key: `file:${key}` }, sources: [] }, repos: [{ name: "acme/web", path: join(root, "src-web") }] })));
  const p = Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), "hub", "serve", "--config", file], { env: { ...process.env, HOME: root }, timeout: 10_000 });
  expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toMatch(new RegExp(`^hub\\.githubApp\\.key ${key}: [^\\n]+\\n$`));
}, 15_000);

const seeded = (name: string, humans: string[], over: object = {}) => {
  const cfg = config({ workspaceRoot: join(root, name), hub: { sources: [] }, ...over });
  mkdirSync(cfg.workspaceRoot, { recursive: true });
  const db = openHubDb(hubFile(cfg));
  for (const h of humans) ownerToken(db, Date.now(), h);
  const named = () => db.query<{ name: string }, []>("SELECT name FROM identities WHERE kind = 'human' ORDER BY id").all().map((h) => h.name);
  const holder = (file: string) => authenticate(db, Date.now, readFileSync(join(cfg.workspaceRoot, file), "utf8").trim(), false);
  return { cfg, db, named, holder };
};

test("a store that has a human gets no second one from its local hub, whose tokens stay that human's when an `owner` is added later", () => {
  const { cfg, db, named, holder } = seeded("one-human", ["alice"]);
  const open = () => localHub(cfg, () => {}, fakeIo().io, { node: true });
  open();
  expect([named(), holder("owner.token").identityId, holder("node.token").ownerId]).toEqual([["alice"], 1, 1]);
  ownerToken(db, Date.now(), "owner");
  for (const f of ["owner.token", "node.token"]) writeFileSync(join(cfg.workspaceRoot, f), "dead");
  open();
  expect([named(), holder("owner.token").identityId, holder("node.token").ownerId]).toEqual([["alice", "owner"], 1, 1]);
});

test("a local hub's tokens are its host agent's owner's, not the first human's", () => {
  const { cfg, db, holder } = seeded("second-human", ["alice", "bob"]);
  newAgent(db, Date.now(), cfg.host.toUpperCase(), "bob");
  localHub(cfg, () => {}, fakeIo().io, { node: true });
  expect([holder("owner.token").identityId, holder("node.token").ownerId]).toEqual([2, 2]);
});

test("a hub-only host with several owners mints no token and refuses, while a live owner.token still serves", () => {
  const { cfg, db } = seeded("several", ["alice", "bob"], { runner: undefined });
  const open = () => localHub(cfg, () => {}, fakeIo().io);
  const tokens = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM tokens").get()!.n;
  expect(open).toThrow("several owners (alice, bob)");
  expect([tokens(), readdirSync(cfg.workspaceRoot).filter((f) => f.endsWith(".token"))]).toEqual([2, []]);
  writeFileSync(join(cfg.workspaceRoot, "owner.token"), ownerToken(db, Date.now(), "bob"));
  open();
  revokeTokensOf(db, Date.now(), "human", "bob");
  expect(open).toThrow("several owners");
  expect(tokens()).toBe(3);
});

test("the local-hub warning names every source, and is silent with no sources, on a hub-only host and beside a served hub", () => {
  const sources = [src(), src({ name: "eng", tracker: "linear", team: "ENG" })];
  expect(localHubWarnings(config({ hub: { sources } }))).toEqual([expect.stringContaining("the only hub for web (github), eng (linear);")]);
  expect(localHubWarnings(config({ hub: { sources: [] } }))).toEqual([]);
  expect(localHubWarnings(config({ hub: { sources }, runner: undefined }))).toEqual([]);
  expect(localHubWarnings(config({ hub: { sources }, runner: { hub: "http://hub", token: "file:/t" } }))).toEqual([]);
});

test("localHub defaults attribution from cfg ignoring case and forwards an explicit Policy.attribution to outbox filing", async () => {
  const run = async (repos: { name: string; path: string; attribution?: boolean }[], tasks: { repo: string; n: number }[], attribution?: (repo: string) => boolean) => {
    const f = fakeTracker({});
    const tr = { ...f.tr, changes: async () => ({ tickets: [], comments: [], cursor: "c" }) };
    return withOdd(async () => {
      const ws = join(root, `attr-${crypto.randomUUID()}`);
      const cfg = config({ workspaceRoot: ws, repos, hub: { sources: [src({ name: "odd", tracker: "odd", space: "x" })] } });
      const local = localHub(cfg, () => {}, fakeIo().io, attribution ? { attribution } : undefined);
      const { agentId } = redeem(local.db, Date.now(), newAgent(local.db, Date.now(), "box"));
      for (const { repo, n } of tasks) {
        const { task } = propose(local.db, Date.now(), agentId, { repo, title: `Odd ${n}`, refs: [{ system: "odd", externalId: `ODD-${n}`, kind: "ticket" }] });
        const c = claim(local.db, Date.now(), agentId, task.id);
        tx(local.db, () => enqueue(local.db, Date.now(), agentId, task.id, { op: "file", title: `Bug ${n}`, body: "details" }, `finding:${n}`, { taskId: task.id, attemptId: c.attemptId, fence: c.fence }));
      }
      const stop = local.start();
      try {
        for (let i = 0; local.db.query("SELECT 1 FROM outbox WHERE op = 'file' AND done_at IS NULL").get(); i++) {
          if (i > 300) throw new Error(`findings not filed: ${f.calls}`);
          await Bun.sleep(10);
        }
      } finally {
        await stop();
        local.db.close();
      }
      return f.calls.filter((c) => c.startsWith("file "));
    }, tr);
  };
  const repos = [{ name: "acme/web", path: join(root, "src-web"), attribution: true }, { name: "acme/api", path: join(root, "src-api") }];
  const fallback = await run(repos, [{ repo: "ACME/Web", n: 7 }, { repo: "acme/api", n: 8 }, { repo: "other/repo", n: 9 }]);
  expect(fallback).toEqual([
    expect.stringContaining("---\nFiled by tender from the agent session on odd-7 (https://odd.example/t?key=ODD-7): agent-written, not reviewed by a human.\n\n"),
    expect.stringContaining("---\nFrom odd-8 (https://odd.example/t?key=ODD-8)\n\n"),
    expect.stringContaining("---\nFrom odd-9 (https://odd.example/t?key=ODD-9)\n\n"),
  ]);
  const explicit = await run([{ name: "acme/web", path: join(root, "src-web") }], [{ repo: "acme/web", n: 10 }], (repo) => repo === "acme/web");
  expect(explicit).toEqual([
    expect.stringContaining("---\nFiled by tender from the agent session on odd-10 (https://odd.example/t?key=ODD-10): agent-written, not reviewed by a human.\n\n"),
  ]);
});

test("localHub takes fileFindings from cfg: a repo with it off answers filing false", async () => {
  await withOdd(async () => {
    const ws = join(root, `files-${crypto.randomUUID()}`);
    const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web"), fileFindings: false }, { name: "acme/api", path: join(root, "src-api") }], hub: { sources: [src({ name: "odd", tracker: "odd", space: "x" })] } });
    const local = localHub(cfg, () => {}, fakeIo().io);
    try {
      const filing = async (repo: string, n: number) => {
        const { task } = propose(local.db, Date.now(), 1, { repo, title: `Odd ${n}`, refs: [{ system: "odd", externalId: `ODD-${n}`, kind: "ticket" }] });
        const token = readFileSync(join(ws, "owner.token"), "utf8").trim();
        const res = await local.route(fetch)(`${LOCAL_HUB}/v1/tasks/T-${task.id}`, { headers: { authorization: `Bearer ${token}` } });
        return ((await res.json()) as any).task.ticket.filing;
      };
      expect([await filing("acme/web", 1), await filing("acme/api", 2)]).toEqual([false, true]);
    } finally {
      local.db.close();
    }
  }, { ...fakeTracker({}).tr, changes: async () => ({ tickets: [], comments: [], cursor: "c" }) });
});

test("local hub is exempt from the owner-token session refusal: tender msg inside a live session goes through", async () => {
  const h = single(Date.now());
  await h.cli("new", ["acme/web", "Local task"]);
  expect(readFileSync(h.local.owner.tokenFile, "utf8")).toStartWith("tdo_");
  const ndb = nodeStore(join(h.ws, NODE_DB));
  register(ndb, Date.now(), { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "default" }, sessionProcess(process.pid));
  ndb.close();
  const c = cli(h);
  expect(c.run("msg", "T-1", "status", "local session ok")).toEqual({ code: 0, err: "" });
}, 30_000);
