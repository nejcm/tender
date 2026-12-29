import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRepoConfig } from "../src/config/repo-config";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, HubError, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import type { Route } from "../src/hub/outbox";
import { cancel, claim, findTask, LEASE, park, propose, release, report, reserve, sweep, unpark } from "../src/hub/tasks";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { bindClaim, linkState, repoShare, tend } from "../src/node/link";
import { observe } from "../src/node/observe";
import { bind, hook, presence, pull, register, reportPresence, senderTag, sessionProcess, setShare } from "../src/node/registry";
import { branchTicket, refRouter } from "../src/trackers";
import { parseArgs } from "../src/args";
import { spawnRun } from "../src/run";
import { TENDER_DIR } from "../src/util";
import { CLI_TIMEOUT, config, fakeIo, liveCheckoutEnv, repoSecret, root, SESSION_SECRETS, src, useTempRoot, withEnv, withOdd, nodeStore } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;
const self = sessionProcess(process.pid)!;
const git = (dir: string, ...a: string[]) => expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a]).exitCode).toBe(0);
// Linear team ENG is the hub's only tracker source.
const eng: Route = (system, id) => (system === "linear" && id.startsWith("ENG-") ? ({ tracker: {}, ticket: {} } as ReturnType<Route>) : undefined);

function setup(branch = "eng-123-foo", route: Route = eng) {
  let clock = T0;
  const hubDb = memoryDb();
  ownerToken(hubDb, T0, "nejc");
  ownerToken(hubDb, T0, "eve");
  const eve = hubDb.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'eve'").get()!.id;
  const laptop = redeem(hubDb, T0, newAgent(hubDb, T0, "laptop", "nejc", { interactive: true })).token;
  const cloud = createIdentity(hubDb, T0, "agent", "cloud", 1);
  const api = hub(hubDb, () => clock, [], () => {}, { route });
  const dir = mkdtempSync(join(root, "s-"));
  writeFileSync(join(dir, "token"), laptop);
  const node = { hub: "http://hub", tokenFile: join(dir, "token") };
  const project = join(dir, "web");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "x.ts"), "a\n");
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "init");
  git(project, "switch", "-qc", branch);
  const d = nodeStore(join(dir, NODE_DB));
  register(d, clock, { cli: "claude", id: "s", address: null, repo: "acme/web", mode: "default", cwd: project }, self);
  const logs: string[] = [];
  const io = { run: spawnRun, fetch: api.fetch as typeof fetch, dry: false, log: (m: string) => void logs.push(m), home: root };
  const row = () => d.query<{ task: string | null; attempt_id: number | null; ticket: string | null }, []>("SELECT task, attempt_id, ticket FROM sessions").get()!;
  const events = (kind: string) => hubDb.query<{ data: string }, [string]>("SELECT data FROM events WHERE kind = ? ORDER BY id").all(kind).map((e) => JSON.parse(e.data));
  return { hubDb, d, node, io, logs, project, eve, cloud, row, events, run: () => tend(io, node, d), step: (ms: number) => (clock += ms), now: () => clock };
}
const ref = { system: "linear", externalId: "ENG-123", kind: "ticket" as const };

test("a branch names its ticket: tender's gh-<n>, GitHub's <n>-<slug>, a Linear or Jira key; others name none", () => {
  expect(["agent/gh-12", "12-fix-login", "eng-123-foo", "nejc/eng-123-foo", "PROJ-7", "main", "feature/login", "v2"].map(branchTicket)).toEqual(["#12", "#12", "ENG-123", "ENG-123", "PROJ-7", undefined, undefined, undefined]);
});

test("a shared session on a new ticket's branch creates its task, reserved for the owner, claims it and keeps the claim past the lease for an hour", async () => {
  const h = setup();
  await h.run();
  const t = findTask(h.hubDb, "linear:ENG-123")!;
  expect(t).toMatchObject({ state: "claimed", reserved_for: 1, claimed_by: 3, title: "eng-123-foo" });
  expect(h.row()).toEqual({ task: "T-1", attempt_id: t.attempt_id, ticket: "ENG-123" });
  for (let i = 0; i < 60; i++) {
    h.step(MIN);
    await h.run();
    sweep(h.hubDb, h.now());
  }
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", attempt_id: t.attempt_id, lease_expires_at: h.now() + LEASE });
  expect(h.logs).toEqual([]);
}, CLI_TIMEOUT);

test("an open, unclaimed task intake made is reserved for the owner, then claimed; one already reserved for them is claimed with no reserve", async () => {
  const h = setup();
  propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref] });
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", reserved_for: 1, claimed_by: 3 });
  expect(h.events("task.reserved")).toEqual([{ reserved_for: 1 }]);

  const g = setup();
  propose(g.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref], reservedFor: 1 });
  await g.run();
  expect(findTask(g.hubDb, "T-1")).toMatchObject({ state: "claimed", claimed_by: 3 });
  expect(g.events("task.reserved")).toEqual([]);
});

test("a task held by another or reserved for another owner is only linked, and its holder hears once", async () => {
  const h = setup();
  const t = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref] }).task.id;
  claim(h.hubDb, T0, h.cloud, t);
  await h.run();
  h.step(MIN);
  await h.run();
  expect(h.row()).toEqual({ task: "T-1", attempt_id: null, ticket: "ENG-123" });
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", claimed_by: h.cloud });
  expect(h.events("task.message").map((m) => m.kind)).toEqual(["status"]);
  expect(h.events("task.message")[0].sender).toBe(senderTag({ cli: "claude", id: "s" }));
  expect(h.events("message.mentioned")).toHaveLength(1);

  const g = setup();
  propose(g.hubDb, T0, 2, { repo: "acme/web", title: "Login loops", refs: [ref], reservedFor: g.eve });
  await g.run();
  expect(g.row()).toEqual({ task: "T-1", attempt_id: null, ticket: "ENG-123" });
  expect(findTask(g.hubDb, "T-1")).toMatchObject({ state: "open", reserved_for: g.eve, claimed_by: null });
  expect(g.events("task.message")).toHaveLength(1);
});

test("a possible duplicate is not claimed, and the session is told once which tasks and owners it may duplicate", async () => {
  const h = setup();
  propose(h.hubDb, T0, 2, { repo: "acme/web", title: "eng 123 foo", paths: ["src/**"], reservedFor: h.eve });
  writeFileSync(join(h.project, "src", "x.ts"), "b\n");
  await h.run();
  expect(findTask(h.hubDb, "linear:ENG-123")).toMatchObject({ id: 2, state: "blocked", claimed_by: null });
  expect(h.row().task).toBeNull();
  h.step(MIN);
  await h.run();
  expect(pull(h.d, "claude", "s")).toEqual(["tender: branch eng-123-foo made T-2 for ENG-123, which may duplicate T-1 (eve); it waits blocked and is not claimed. Ask on that task, or reopen T-2 if it is separate work."]);
});

test("a session with more changed paths than one claim may name still proposes them all", async () => {
  const h = setup();
  for (let i = 0; i < 60; i++) writeFileSync(join(h.project, "src", `${i}${"x".repeat(100)}.ts`), "a\n");
  await h.run();
  const t = findTask(h.hubDb, "linear:ENG-123")!;
  expect(t).toMatchObject({ state: "claimed", claimed_by: 3 });
  expect(JSON.parse(t.paths!)).toHaveLength(60);
});

test("the claim is released when the session ends, goes private or its branch leaves the ticket; a fence_stale renew only unbinds", async () => {
  for (const end of ["SessionEnd", "private", "branch"] as const) {
    const h = setup();
    await h.run();
    if (end === "SessionEnd") hook(h.d, h.now(), "claude", { session_id: "s", hook_event_name: "SessionEnd" });
    if (end === "private") expect(setShare(h.d, "private", self)).toBe(true);
    if (end === "branch") git(h.project, "switch", "-q", "main");
    await h.run();
    expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null, reserved_for: 1 });
    expect(h.events("task.released").map((e) => e.reason)).toEqual([{ SessionEnd: "session ended", private: "session went private", branch: "branch main left ENG-123" }[end]]);
    expect(h.row()).toMatchObject({ task: null, attempt_id: null });
  }
  const h = setup();
  await h.run();
  cancel(h.hubDb, h.now(), 1, 1);
  await h.run();
  expect(h.row()).toMatchObject({ task: null, attempt_id: null });
  await h.run();
  expect(h.row().task).toBeNull();
  expect(h.logs).toEqual([expect.stringContaining("T-1 no longer held (hub: fence_stale:")]);
});

test("a private session is left out of presence and observed paths; an explicit repo's session reports but takes no task", async () => {
  const h = setup();
  writeFileSync(join(h.project, "src", "x.ts"), "b\n");
  const cfg = config({ runner: { hub: "http://hub", token: `file:${h.node.tokenFile}` } });
  expect(presence(h.d)).toHaveLength(1);
  expect(await observe(cfg, h.io, h.d)).toEqual([{ repo: "acme/web", paths: ["src/x.ts"] }]);
  setShare(h.d, "private", self);
  expect(presence(h.d)).toEqual([]);
  expect(await observe(cfg, h.io, h.d)).toEqual([]);
  await h.run();
  expect(findTask(h.hubDb, "linear:ENG-123")).toBeUndefined();

  const g = setup();
  mkdirSync(join(g.project, ".tender"));
  writeFileSync(join(g.project, ".tender", "config.yaml"), "share: explicit\n");
  await g.run();
  expect(findTask(g.hubDb, "linear:ENG-123")).toBeUndefined();
  expect(presence(g.d)).toHaveLength(1);
  await tend(g.io, { ...g.node, share: { "acme/web": "ticket-branch" } }, g.d);
  expect(findTask(g.hubDb, "linear:ENG-123")).toMatchObject({ state: "claimed" });
});

test("a session on a hub task's own agent/T-<n> branch links that task, even with a tracker source that takes the key", async () => {
  const h = setup("agent/T-1", (system) => (system === "linear" ? ({ tracker: {}, ticket: {} } as ReturnType<Route>) : undefined));
  propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Native" });
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", reserved_for: 1, claimed_by: 3 });
  expect([h.hubDb.query("SELECT count(*) AS n FROM tasks").get(), h.hubDb.query("SELECT count(*) AS n FROM external_refs").get()]).toEqual([{ n: 1 }, { n: 0 }]);
  expect(h.row()).toMatchObject({ task: "T-1", ticket: "T-1" });
  expect(h.logs).toEqual([]);
});

test("a claim made in a session on a hub task's own agent/T-<n> branch records that task as its ticket", async () => {
  const h = setup("agent/T-1");
  const t = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Native", reservedFor: 1 }).task.id;
  const mine = claim(h.hubDb, h.now(), 3, t, { reservedOnly: true, session: true });
  expect(await bindClaim(h.io, h.node, h.d, "T-1", { attempt_id: mine.attemptId, fence: mine.fence }, self)).toBe(true);
  expect(h.row()).toEqual({ task: "T-1", attempt_id: mine.attemptId, ticket: "T-1" });
});

test("a paused native task on the session's branch is never reserved: the same session claims it after unpark, and one gone private leaves it free", async () => {
  for (const when of ["before", "after propose", "private"]) {
    const h = setup("agent/T-1", (system) => (system === "linear" ? ({ tracker: {}, ticket: {} } as ReturnType<Route>) : undefined));
    propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Native" });
    if (when === "before") park(h.hubDb, T0, 1, 1);
    const fetch = h.io.fetch;
    h.io.fetch = (async (r: Request) => {
      const res = await fetch(r);
      if (when !== "before" && new URL(r.url).pathname.endsWith("/propose") && !h.events("task.parked").length) park(h.hubDb, T0, 1, 1);
      return res;
    }) as typeof fetch;
    await h.run();
    expect([when, findTask(h.hubDb, "T-1")]).toEqual([when, expect.objectContaining({ state: "open", paused: 1, attempt_id: null, reserved_for: null })]);
    expect(h.row()).toMatchObject({ task: null, attempt_id: null });
    if (when === "private") setShare(h.d, "private", self);
    unpark(h.hubDb, T0, 1, 1);
    await h.run();
    expect([when, findTask(h.hubDb, "T-1")]).toEqual([when, when === "private" ? expect.objectContaining({ state: "open", reserved_for: null, attempt_id: null }) : expect.objectContaining({ state: "claimed", claimed_by: 3, reserved_for: 1 })]);
    if (when !== "private") expect(h.row()).toMatchObject({ task: "T-1", ticket: "T-1" });
  }
});

test("the repo's share: unset or missing is ticket-branch, an invalid one explicit", () => {
  const dir = join(root, "r");
  expect(repoShare(dir)).toBe("ticket-branch");
  mkdirSync(join(dir, ".tender"), { recursive: true });
  for (const [yaml, want] of [["agent: claude\n", "ticket-branch"], ["share: explicit\n", "explicit"], ["share: always\n", "explicit"], ["share: explicit\nshare: ticket-branch\n", "explicit"], [": [\n", "explicit"]]) {
    writeFileSync(join(dir, ".tender", "config.yaml"), yaml!);
    expect(repoShare(dir)).toBe(want as "explicit");
  }
});

test("a branch whose ticket no tracker source of the hub routes links nothing and is not proposed again", async () => {
  const h = setup("feature-2");
  await h.run();
  await h.run();
  expect(h.hubDb.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  expect(h.logs).toEqual([expect.stringContaining("ticket_unknown")]);
});

test("a branch link refused for version skew, at its proposal or its claim, is made once the versions match", async () => {
  for (const refused of ["/propose", "/claim"]) {
    const h = setup();
    const fetch = h.io.fetch;
    h.io.fetch = (async (r: Request) => (r.url.endsWith(refused) ? Response.json({ error: "version_skew", message: "the hub runs 0.31.0" }, { status: 409 }) : fetch(r))) as unknown as typeof fetch;
    await h.run();
    expect(h.row()).toEqual({ task: null, attempt_id: null, ticket: null });
    expect(h.logs).toEqual(["session claude:s: hub: version_skew: the hub runs 0.31.0"]);
    h.io.fetch = fetch;
    await h.run();
    expect(h.row()).toEqual({ task: "T-1", attempt_id: 1, ticket: "ENG-123" });
    expect(h.hubDb.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 1 });
  }
});

test("reserve: only an open, unclaimed task, by its human or their interactive agent; theirs again is a no-op", () => {
  const db = memoryDb();
  const nejc = createIdentity(db, T0, "human", "nejc");
  const eve = createIdentity(db, T0, "human", "eve");
  const agent = createIdentity(db, T0, "agent", "laptop", nejc);
  const refusal = (f: () => unknown) => {
    try {
      f();
      return "accepted";
    } catch (e) {
      return `${(e as HubError).status} ${(e as HubError).code}`;
    }
  };
  const t = propose(db, T0, nejc, { repo: "acme/web", title: "a" }).task.id;
  expect(refusal(() => reserve(db, T0, agent, t))).toBe("403 forbidden");
  expect(reserve(db, T0, agent, t, true).reserved_for).toBe(nejc);
  expect(refusal(() => reserve(db, T0, nejc, t))).toBe("accepted");
  expect(refusal(() => reserve(db, T0, eve, t))).toBe("409 reserved");
  const held = propose(db, T0, nejc, { repo: "acme/web", title: "b" }).task.id;
  claim(db, T0, agent, held);
  expect(refusal(() => reserve(db, T0, nejc, held))).toBe("409 not_reservable");
  expect(findTask(db, `T-${held}`)!.reserved_for).toBeNull();
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.reserved'").get()).toEqual({ n: 1 });
});

test("share is checked in .tender/config.yaml and in dev.share", () => {
  expect(parseRepoConfig([{ name: "config.yaml", regular: true, size: 20, text: "share: explicit\n" }]).share).toBe("explicit");
  expect(() => parseRepoConfig([{ name: "config.yaml", regular: true, size: 20, text: "share: always\n" }])).toThrow("share: ticket-branch | explicit");
  const node = (share: unknown) => () => config({ runner: { hub: "http://hub", token: "file:t" }, dev: { share } });
  expect(node({ "acme/web": "explicit" })().node!.share).toEqual({ "acme/web": "explicit" });
  for (const bad of [{ "acme/web": "private" }, { web: "explicit" }, ["acme/web"]]) expect(node(bad)).toThrow("dev.share:");
});

test("tender private and share take no arguments, and refuse outside a registered session", () => {
  expect(parseArgs(["private"])).toMatchObject({ cmd: "private" });
  expect(parseArgs(["share", "now"])).toEqual({ error: "unexpected argument now" });
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify({ host: "laptop", workspaceRoot: root, dev: { hub: "http://127.0.0.1:1", token: "file:t" } }));
  openNodeDb(join(root, NODE_DB)).close();
  const r = Bun.spawnSync([process.execPath, join(TENDER_DIR, "tender.ts"), "private", "--config", cfg], { env: { ...process.env, HOME: root }, stderr: "pipe" });
  expect([r.exitCode, r.stderr.toString()]).toEqual([1, expect.stringContaining("no live registered session runs this command")]);
}, CLI_TIMEOUT);

test("tender private while a link is in flight claims nothing; while git reads, the session's paths are not sent", async () => {
  const h = setup();
  const fetch = h.io.fetch;
  h.io.fetch = (async (req: Request) => {
    if (req.url.endsWith("/propose")) setShare(h.d, "private", self);
    return fetch(req);
  }) as typeof fetch;
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null });
  expect(h.row()).toMatchObject({ task: null, attempt_id: null });

  const g = setup();
  writeFileSync(join(g.project, "src", "x.ts"), "b\n");
  const cfg = config({ runner: { hub: "http://hub", token: `file:${g.node.tokenFile}` } });
  const io = { ...g.io, run: (async (cmd: string[], o?: object) => (cmd.includes("status") && setShare(g.d, "private", self), spawnRun(cmd, o as never))) as typeof spawnRun };
  expect(await observe(cfg, io, g.d)).toEqual([]);
});

test("a lost claim answer is replayed by its key, so the session keeps the live claim; a lost duplicate answer still tells the session", async () => {
  const h = setup();
  const fetch = h.io.fetch;
  let drop = true;
  h.io.fetch = (async (req: Request) => {
    const res = await fetch(req);
    if (req.url.endsWith("/claim") && drop) {
      drop = false;
      throw new Error("socket hang up");
    }
    return res;
  }) as typeof fetch;
  await h.run();
  expect(h.row().task).toBeNull();
  await h.run();
  const t = findTask(h.hubDb, "T-1")!;
  expect(h.row()).toEqual({ task: "T-1", attempt_id: t.attempt_id, ticket: "ENG-123" });
  expect(h.hubDb.query("SELECT count(*) AS n FROM attempts").get()).toEqual({ n: 1 });

  const g = setup();
  propose(g.hubDb, T0, 2, { repo: "acme/web", title: "eng 123 foo", paths: ["src/**"], reservedFor: g.eve });
  writeFileSync(join(g.project, "src", "x.ts"), "b\n");
  const gf = g.io.fetch;
  let lose = true;
  g.io.fetch = (async (req: Request) => {
    const res = await gf(req);
    if (req.url.endsWith("/propose") && lose) {
      lose = false;
      throw new Error("socket hang up");
    }
    return res;
  }) as typeof fetch;
  await g.run();
  writeFileSync(join(g.project, "src", "y.ts"), "c\n");
  await g.run();
  expect(pull(g.d, "claude", "s")).toEqual([expect.stringContaining("may duplicate T-1 (eve)")]);
});

test("a lease that lapsed while the laptop slept reopens the task for its owner, and the session claims it again; a worker's lapse still requeues", async () => {
  const h = setup();
  await h.run();
  const first = findTask(h.hubDb, "T-1")!.attempt_id;
  const worker = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "other" }).task.id;
  claim(h.hubDb, h.now(), h.cloud, worker);
  h.step(LEASE + MIN);
  sweep(h.hubDb, h.now());
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null, reserved_for: 1 });
  expect(findTask(h.hubDb, `T-${worker}`)).toMatchObject({ state: "requeued" });
  await h.run();
  expect(h.row().task).toBeNull();
  await h.run();
  const t = findTask(h.hubDb, "T-1")!;
  expect(t).toMatchObject({ state: "claimed", claimed_by: 3 });
  expect(t.attempt_id).not.toBe(first);
  expect(h.row()).toEqual({ task: "T-1", attempt_id: t.attempt_id, ticket: "ENG-123" });
});

test("leaving the ticket's branch and coming back claims the task again", async () => {
  const h = setup();
  await h.run();
  git(h.project, "switch", "-q", "main");
  await h.run();
  await h.run();
  git(h.project, "switch", "-q", "eng-123-foo");
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", claimed_by: 3 });
  expect(h.row()).toMatchObject({ task: "T-1", ticket: "ENG-123" });
});

test("a requeued task reserved for the owner is claimed with no reserve", async () => {
  const h = setup();
  propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref], reservedFor: 1 });
  h.hubDb.run("UPDATE tasks SET state = 'requeued'");
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "claimed", claimed_by: 3 });
  expect(h.row().attempt_id).not.toBeNull();
});

test("a claim made in a session releases the claim it held; claiming the task it was linked to keeps the ticket", async () => {
  const h = setup();
  await h.run();
  const t2 = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "b", reservedFor: 1 }).task.id;
  const hold = claim(h.hubDb, h.now(), 3, t2, { reservedOnly: true });
  expect(await bindClaim(h.io, h.node, h.d, `T-${t2}`, { attempt_id: hold.attemptId, fence: hold.fence }, self)).toBe(true);
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null });
  expect(h.events("task.released").map((e) => e.reason)).toEqual([`session took T-${t2}`]);
  expect(h.row()).toMatchObject({ task: `T-${t2}`, ticket: null });

  const g = setup();
  const t = propose(g.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref] }).task.id;
  const cloud = claim(g.hubDb, T0, g.cloud, t);
  await g.run();
  release(g.hubDb, g.now(), g.cloud, { taskId: t, attemptId: cloud.attemptId, fence: cloud.fence, reason: "done" });
  reserve(g.hubDb, g.now(), 1, t);
  const mine = claim(g.hubDb, g.now(), 3, t, { reservedOnly: true });
  await bindClaim(g.io, g.node, g.d, "T-1", { attempt_id: mine.attemptId, fence: mine.fence }, self);
  expect(g.row()).toEqual({ task: "T-1", attempt_id: mine.attemptId, ticket: "ENG-123" });
});

test("presence carries the task a session is bound or linked to; a second session here linked to it sends no notice", async () => {
  const h = setup();
  register(h.d, h.now(), { cli: "claude", id: "t", address: null, repo: "acme/web", mode: "default", cwd: h.project }, { pid: 1, start: "x" });
  await h.run();
  expect(presence(h.d)).toEqual([
    { session_ref: "claude:s", state: "idle", task: "T-1" },
    { session_ref: "claude:t", state: "idle", task: "T-1" },
  ]);
  expect(h.events("task.message")).toEqual([]);
  await reportPresence(h.io, h.node, h.d);
  const res = await h.io.fetch(new Request("http://hub/v1/presence", { headers: { authorization: `Bearer ${readFileSync(h.node.tokenFile, "utf8")}` } }));
  expect(((await res.json()) as { sessions: { task: string }[] }).sessions.map((s) => s.task)).toEqual(["T-1", "T-1"]);
});

test("a session that goes private while another checkout is read sends no paths", async () => {
  const h = setup();
  const other = join(h.project, "..", "api");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  writeFileSync(join(h.project, "src", "x.ts"), "b\n");
  writeFileSync(join(other, "later.ts"), "c\n");
  register(h.d, h.now(), { cli: "codex", id: "o", address: null, repo: "acme/api", mode: "default", cwd: other }, { pid: 1, start: "x" });
  const cfg = config({ runner: { hub: "http://hub", token: `file:${h.node.tokenFile}` } });
  const io = { ...h.io, run: (async (cmd: string[], o?: object) => (cmd.includes(other) && cmd.includes("status") && setShare(h.d, "private", self), spawnRun(cmd, o as never))) as typeof spawnRun };
  expect(await observe(cfg, io, h.d)).toEqual([{ repo: "acme/api", paths: ["later.ts"] }]);
});

test("a worker's lapsed claim on a reserved task is orphaned as before; a session's lapsed claim, even on an unreserved task, reopens reserved for its owner", () => {
  const db = memoryDb();
  const nejc = createIdentity(db, T0, "human", "nejc");
  const laptop = createIdentity(db, T0, "agent", "laptop", nejc);
  const reserved = propose(db, T0, nejc, { repo: "acme/web", title: "a", reservedFor: nejc }).task.id;
  const open = propose(db, T0, nejc, { repo: "acme/web", title: "b" }).task.id;
  const w = claim(db, T0, laptop, reserved, { reservedOnly: true });
  report(db, T0, laptop, { taskId: reserved, attemptId: w.attemptId, fence: w.fence, outcome: "working" });
  claim(db, T0, nejc, open, { session: true });
  expect(sweep(db, T0 + LEASE)).toEqual({ orphaned: [reserved], requeued: [open], blocked: [] });
  expect(findTask(db, `T-${reserved}`)).toMatchObject({ state: "orphaned", reserved_for: nejc });
  expect(findTask(db, `T-${open}`)).toMatchObject({ state: "open", claimed_by: null, reserved_for: nejc });
});

test("a claim made in a session on its ticket's branch is released when the branch leaves the ticket", async () => {
  const h = setup();
  const t = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref], reservedFor: 1 }).task.id;
  const mine = claim(h.hubDb, h.now(), 3, t, { reservedOnly: true, session: true });
  expect(await bindClaim(h.io, h.node, h.d, "T-1", { attempt_id: mine.attemptId, fence: mine.fence }, self)).toBe(true);
  expect(h.row()).toEqual({ task: "T-1", attempt_id: mine.attemptId, ticket: "ENG-123" });
  git(h.project, "switch", "-q", "main");
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null });
  expect(h.events("task.released").map((e) => e.reason)).toEqual(["branch main left ENG-123"]);
});

test("a presence read shows a session's task only within the reader's repos", async () => {
  const h = setup();
  propose(h.hubDb, T0, 1, { repo: "acme/other", title: "elsewhere" });
  const post = (token: string, method: string, body?: object) => h.io.fetch(new Request("http://hub/v1/presence", { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": "k" }, body: body && JSON.stringify(body) }));
  await post(readFileSync(h.node.tokenFile, "utf8"), "POST", { sessions: [{ session_ref: "claude:s", state: "idle", task: "T-1" }] });
  const scoped = redeem(h.hubDb, h.now(), newAgent(h.hubDb, h.now(), "laptop", "nejc", { force: true, interactive: true, repos: ["acme/web"] })).token;
  expect(((await (await post(scoped, "GET")).json()) as { sessions: { task: string | null }[] }).sessions).toEqual([expect.objectContaining({ session_ref: "claude:s", task: null })]);
});

test("a session whose own claim ended in review relinks to it with no notice", async () => {
  const h = setup();
  await h.run();
  const t = findTask(h.hubDb, "T-1")!;
  h.hubDb.run("UPDATE tasks SET state = 'in_review', lease_expires_at = NULL WHERE id = 1");
  await h.run();
  await h.run();
  expect(h.row()).toEqual({ task: "T-1", attempt_id: null, ticket: "ENG-123" });
  expect(findTask(h.hubDb, "T-1")!.attempt_id).toBe(t.attempt_id);
  expect(h.events("task.message")).toEqual([]);
});

test("tender task claim run inside a session on its ticket's branch records the ticket, so leaving the branch releases it", async () => {
  const h = setup();
  propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref], reservedFor: 1 });
  const server = Bun.serve({ port: 0, fetch: (req) => h.io.fetch(new Request(`http://hub${new URL(req.url).pathname}${new URL(req.url).search}`, req)) });
  try {
    const dir = join(h.node.tokenFile, "..");
    const cfg = join(dir, "tender.json");
    writeFileSync(cfg, JSON.stringify({ host: "laptop", workspaceRoot: dir, dev: { hub: `http://127.0.0.1:${server.port}`, token: `file:${h.node.tokenFile}` } }));
    const p = Bun.spawn([process.execPath, join(TENDER_DIR, "tender.ts"), "task", "claim", "T-1", "--config", cfg], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
    expect(await p.exited).toBe(0);
  } finally {
    server.stop(true);
  }
  expect(h.row()).toMatchObject({ task: "T-1", ticket: "ENG-123" });
  git(h.project, "switch", "-q", "main");
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", claimed_by: null });
}, CLI_TIMEOUT);

test("tender private after the proposal and before the reserve reserves nothing", async () => {
  const h = setup();
  propose(h.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref] });
  const fetch = h.io.fetch;
  h.io.fetch = (async (req: Request) => {
    const res = await fetch(req);
    if (req.url.endsWith("/propose")) setShare(h.d, "private", self);
    return res;
  }) as typeof fetch;
  await h.run();
  expect(findTask(h.hubDb, "T-1")).toMatchObject({ state: "open", reserved_for: null, claimed_by: null });
  expect(h.events("task.reserved")).toEqual([]);
});

test("the hub takes session: true only from a human's or an interactive agent's token; a worker token's lapse still requeues", async () => {
  const h = setup();
  const worker = redeem(h.hubDb, T0, newAgent(h.hubDb, T0, "box", "nejc")).token;
  const laptop = readFileSync(h.node.tokenFile, "utf8");
  const a = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "a" }).task.id;
  const b = propose(h.hubDb, T0, 1, { repo: "acme/web", title: "b", reservedFor: 1 }).task.id;
  const claimAs = (token: string, id: number) => h.io.fetch(new Request(`http://hub/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": `c${id}` }, body: JSON.stringify({ session: true }) }));
  expect((await claimAs(worker, a)).status).toBe(200);
  expect((await claimAs(laptop, b)).status).toBe(200);
  sweep(h.hubDb, h.now() + LEASE);
  expect(findTask(h.hubDb, `T-${a}`)).toMatchObject({ state: "requeued", reserved_for: null });
  expect(findTask(h.hubDb, `T-${b}`)).toMatchObject({ state: "open", reserved_for: 1, claimed_by: null });
});

test("a branch naming a registered tracker's key links through that tracker's ref, and only while it is registered", async () => {
  const odd: Route = (system, id) => (system === "odd" && id === "ODD-7" ? ({ tracker: {}, ticket: {} } as ReturnType<Route>) : undefined);
  const before = setup("odd-7-fix", odd);
  await before.run();
  expect(before.logs).toEqual([expect.stringContaining("ticket_unknown")]);
  await withOdd(async () => {
    const h = setup("odd-7-fix", odd);
    await h.run();
    expect(findTask(h.hubDb, "odd:ODD-7")).toMatchObject({ state: "claimed", title: "odd-7-fix" });
    expect(h.row()).toMatchObject({ task: "T-1", ticket: "ODD-7" });
    expect(h.logs).toEqual([]);
  });
});

test("a bare key both a Linear and a Jira source take is proposed as the ref of the first source in the hub's config that takes it", async () => {
  const sources = [src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" }), src({ name: "lin", tracker: "linear", team: "ENG" })];
  const ops = src({ name: "ops", tracker: "jira", site: "https://acme.atlassian.net", project: "OPS" });
  for (const [order, system] of [[sources, "jira"], [[...sources].reverse(), "linear"], [[ops, ...[...sources].reverse()], "linear"]] as const) {
    const h = setup("eng-7-fix", refRouter(config({ hub: { sources: order } }), fakeIo().io));
    await h.run();
    expect(h.hubDb.query("SELECT system, external_id FROM external_refs").all()).toEqual([{ system, external_id: "ENG-7" }]);
  }
});

test("a session that moves checkout while its branch is read never reports the old branch under its new repo", async () => {
  const h = setup();
  const other = join(h.project, "..", "api");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  const io = { ...h.io, run: (async (cmd: string[], o?: object) => (cmd.includes(h.project) && cmd.includes("rev-parse") && register(h.d, h.now(), { cli: "claude", id: "s", address: null, repo: "acme/api", mode: "default", cwd: other }, self), spawnRun(cmd, o as never))) as typeof spawnRun };
  await tend(io, h.node, h.d);
  expect(presence(h.d, true)).toEqual([expect.not.objectContaining({ branch: expect.anything() })]);
  expect(presence(h.d, true)[0]).toMatchObject({ repo: "acme/api" });
});

test("tend verifies a session's repo against its origin as it reads the branch, following an origin moved to another repo", async () => {
  const h = setup();
  const sample = async (url: string, cfg = {}) => (git(h.project, "remote", "set-url", "origin", url), presence(h.d, true, await tend(h.io, h.node, h.d, cfg))[0]);
  expect(presence(h.d, true, await tend(h.io, h.node, h.d))[0]).not.toHaveProperty("verified");
  git(h.project, "remote", "add", "origin", "git@github.com:acme/web.git");
  expect(await sample("git@github.com:acme/web.git")).toMatchObject({ repo: "acme/web", branch: "eng-123-foo", verified: true });
  expect(await sample("https://github.com/acme/api")).toMatchObject({ repo: "acme/api", branch: "eng-123-foo", verified: true });
  expect(await sample("github.com/acme/web.git")).toEqual(expect.not.objectContaining({ verified: true }));
  expect(await sample("git@github-work:acme/web.git")).toEqual(expect.not.objectContaining({ verified: true }));
  expect(await sample("git@github-work:acme/web.git", { sshAliases: ["github-work"] })).toMatchObject({ repo: "acme/web", branch: "eng-123-foo", verified: true });
});

test("a branch refused in one repo is proposed again once its origin moves to another", async () => {
  const h = setup();
  propose(h.hubDb, T0, h.cloud, { repo: "acme/api", title: "theirs", refs: [ref] });
  writeFileSync(h.node.tokenFile, redeem(h.hubDb, T0, newAgent(h.hubDb, T0, "narrow", "nejc", { interactive: true, repos: ["acme/api"] })).token);
  await h.run();
  expect(h.row()).toMatchObject({ task: null });
  git(h.project, "remote", "add", "origin", "git@github.com:acme/api.git");
  await h.run();
  expect(h.row().task).not.toBeNull();
});

test("a proposal whose answer was lost is not replayed under its key once the origin moves to another repo", async () => {
  const h = setup();
  let lose = true;
  const io = { ...h.io, fetch: (async (r: Request) => {
    const res = await h.io.fetch(r);
    if (lose && new URL(r.url).pathname === "/v1/tasks/propose") {
      lose = false;
      throw new Error("connection reset");
    }
    return res;
  }) as typeof fetch };
  await tend(io, h.node, h.d);
  expect(h.row()).toMatchObject({ task: null });
  git(h.project, "remote", "add", "origin", "git@github.com:acme/api.git");
  await tend(io, h.node, h.d);
  expect(h.row().task).not.toBeNull();
  expect(h.logs.filter((l) => l.includes("links no task"))).toEqual([]);
});

test("a hook that re-registers the session under its new origin's repo between ticks drops the old repo's refusal", async () => {
  const h = setup();
  propose(h.hubDb, T0, h.cloud, { repo: "acme/api", title: "theirs", refs: [ref] });
  writeFileSync(h.node.tokenFile, redeem(h.hubDb, T0, newAgent(h.hubDb, T0, "narrow", "nejc", { interactive: true, repos: ["acme/api"] })).token);
  await h.run();
  expect(h.row()).toMatchObject({ task: null });
  git(h.project, "remote", "add", "origin", "git@github.com:acme/api.git");
  register(h.d, h.now(), { cli: "claude", id: "s", address: null, repo: "acme/api", mode: "default", cwd: h.project }, self);
  await h.run();
  expect(h.row().task).not.toBeNull();
});

test("a hook that cannot read the origin keeps the pending link, so a lost claim answer is replayed once the origin is back", async () => {
  const h = setup();
  const fetch = h.io.fetch;
  let drop = true;
  h.io.fetch = (async (req: Request) => {
    const res = await fetch(req);
    if (req.url.endsWith("/claim") && drop) {
      drop = false;
      throw new Error("socket hang up");
    }
    return res;
  }) as typeof fetch;
  await h.run();
  register(h.d, h.now(), { cli: "claude", id: "s", address: null, repo: null, mode: "default", cwd: h.project }, self);
  await h.run();
  expect(h.row().task).toBeNull();
  git(h.project, "remote", "add", "origin", "git@github.com:acme/web.git");
  await h.run();
  expect(h.row()).toEqual({ task: "T-1", attempt_id: findTask(h.hubDb, "T-1")!.attempt_id, ticket: "ENG-123" });
  expect(h.hubDb.query("SELECT count(*) AS n FROM attempts").get()).toEqual({ n: 1 });
});

test("a session whose hook finds no origin proposes nothing and reports no paths until an origin names its repo again", async () => {
  const h = setup();
  writeFileSync(join(h.project, "src", "x.ts"), "b\n");
  register(h.d, h.now(), { cli: "claude", id: "s", address: null, repo: null, mode: "default", cwd: h.project }, self);
  await h.run();
  expect(h.row().task).toBeNull();
  expect(await observe(config(), h.io, h.d)).toEqual([]);
  git(h.project, "remote", "add", "origin", "git@github.com:acme/web.git");
  await h.run();
  expect(h.row().task).toBe("T-1");
});

test("a lost claim answer is still replayed when a hook sees the origin return before the node does", async () => {
  const h = setup();
  const fetch = h.io.fetch;
  let drop = true;
  h.io.fetch = (async (req: Request) => {
    const res = await fetch(req);
    if (req.url.endsWith("/claim") && drop) {
      drop = false;
      throw new Error("socket hang up");
    }
    return res;
  }) as typeof fetch;
  await h.run();
  const hookSees = (repo: string | null) => register(h.d, h.now(), { cli: "claude", id: "s", address: null, repo, mode: "default", cwd: h.project }, self);
  hookSees(null);
  hookSees("acme/web");
  git(h.project, "remote", "add", "origin", "git@github.com:acme/web.git");
  await h.run();
  expect(h.row()).toEqual({ task: "T-1", attempt_id: findTask(h.hubDb, "T-1")!.attempt_id, ticket: "ENG-123" });
  expect(h.hubDb.query("SELECT count(*) AS n FROM attempts").get()).toEqual({ n: 1 });
});

test("tend renews every session's claim in one request: a refused claim unbinds only its session, a failed request unbinds none", async () => {
  const h = setup();
  await h.run();
  propose(h.hubDb, h.now(), 1, { repo: "acme/web", title: "Other" });
  const post = (path: string, body: object) => h.io.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${readFileSync(h.node.tokenFile, "utf8")}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) })).then((r) => r.json());
  const two = await post("/v1/tasks/T-2/claim", { session: true, reserve: true });
  register(h.d, h.now(), { cli: "claude", id: "s2", address: null, repo: "acme/web", mode: "default" });
  h.d.run("UPDATE sessions SET task = 'T-2', attempt_id = ?, fence = ? WHERE id = 's2'", [two.attempt_id, two.fence]);
  const real = h.io.fetch;
  const sent: string[][] = [];
  let down = true;
  h.io.fetch = (async (r: Request) => {
    if (new URL(r.url).pathname.endsWith("/renew")) {
      sent.push((JSON.parse(await r.clone().text()).holds as { task: string }[]).map((x) => x.task));
      if (down) return Response.json({ error: "busy", message: "retry" }, { status: 503 });
    }
    return real(r);
  }) as typeof fetch;
  const bound = () => h.d.query<{ id: string; task: string | null }, []>("SELECT id, task FROM sessions ORDER BY id").all().map((s) => `${s.id} ${s.task}`);
  h.step(MIN);
  await h.run();
  expect(bound()).toEqual(["s T-1", "s2 T-2"]);
  expect(h.logs).toEqual([expect.stringContaining("session claude:s: hub: busy"), expect.stringContaining("session claude:s2: hub: busy")]);
  down = false;
  cancel(h.hubDb, h.now(), 1, 1);
  h.step(MIN);
  await h.run();
  expect(sent).toEqual([["T-1", "T-2"], ["T-1", "T-2"]]);
  expect(bound()).toEqual(["s null", "s2 T-2"]);
  expect(findTask(h.hubDb, "T-2")!.lease_expires_at).toBe(h.now() + LEASE);
});

test("tend reads a live checkout with no tracker, agent or repo secret, and leaves its lazy fetch alone", async () => {
  const h = setup();
  writeFileSync(join(h.project, "src", "x.ts"), "b\n");
  const envs: (Record<string, string> | undefined)[] = [];
  const io = { ...h.io, run: ((argv, cwd, secs, o) => (argv.includes(h.project) && envs.push(o?.env && { ...o.env }), spawnRun(argv, cwd, secs, o))) as typeof spawnRun };
  const cfg = config({ repos: [{ name: "acme/web", path: h.project }, { name: "acme/api", path: join(root, "src-api") }] });
  cfg.repos["acme/api"]!.secrets = repoSecret;
  await withEnv(SESSION_SECRETS, () => tend(io, h.node, h.d, cfg));
  expect(envs.length).toBeGreaterThan(3);
  for (const e of envs) liveCheckoutEnv(e);
});

const HEAD = "eng-123-foo";
const PENDING = { branch: HEAD, repo: "acme/web", key: "k", paths: [] };

test("one pass over every combination of a session's life, task, claim, ticket, branch and link columns", async () => {
  const d = nodeStore(join(root, NODE_DB));
  writeFileSync(join(root, "token"), "t");
  const { io, cmds, logs } = fakeIo((argv) => (argv.includes("rev-parse") ? { out: `${root}\nrefs/heads/${HEAD}\n` } : undefined));
  let sent: string[] = [];
  // T-1 is claimed by attempt 5, so a pass links it, and tells its holder unless that attempt was this session's.
  io.fetch = (async (r: Request) => {
    const what = new URL(r.url).pathname.split("/").at(-1)!;
    sent.push(what === "propose" && r.headers.get("idempotency-key") === "k:propose" ? "replay" : what);
    return Response.json(what === "propose" ? { result: "existing", task: { id: "T-1", state: "claimed", attempt_id: 5, claimed_by: 9 } } : what === "renew" ? { leases: [{}] } : {});
  }) as unknown as typeof fetch;
  const columns = "task, attempt_id, ticket, branch, link, head";
  const unbound = { task: null, attempt_id: null, ticket: null, branch: null, link: null };
  const links = [null, {}, { mine: 5 }, PENDING, { ...PENDING, mine: 5 }, { ...PENDING, branch: "eng-9", mine: 5 }, { ...PENDING, repo: "acme/api" }];
  const holds = [[null, null, null], ...[null, 7].flatMap((attempt) => [null, "ENG-123", "ENG-9"].map((ticket) => ["T-7", attempt, ticket] as const))] as const;
  for (const life of ["live", "dead", "private"])
    for (const [task, attempt_id, ticket] of holds)
      for (const branch of [null, HEAD, "eng-9"])
        for (const link of links) {
          const row = { task, attempt_id, ticket, branch, link: link && JSON.stringify(link) };
          d.run("DELETE FROM sessions");
          register(d, T0, { cli: "claude", id: "s", address: null, repo: "acme/web", mode: "default", cwd: root }, self);
          d.run("UPDATE sessions SET dead_at = ?, share = ?, task = ?, attempt_id = ?, fence = ?, ticket = ?, branch = ?, link = ?", [life === "dead" ? T0 : null, life === "private" ? life : null, task, attempt_id, attempt_id && 1, ticket, branch, row.link]);
          sent = [];
          cmds.length = 0;
          await tend(io, { hub: "http://hub", tokenFile: join(root, "token") }, d);
          const left = ticket === "ENG-9";
          const release = attempt_id !== null ? ["release"] : [];
          const linked = { task: "T-1", attempt_id: null, ticket: "ENG-123", branch: HEAD, link: null };
          const notice = (mine?: number) => (mine === 5 ? [] : ["messages"]);
          const [calls, after] =
            life !== "live" ? (task ? [release, unbound] : [[], row])
            : left ? [[...release, "propose", "messages"], linked]
            : task ? [attempt_id !== null ? ["renew"] : [], row]
            : branch === HEAD ? [[], row]
            : [[link && "key" in link && link.branch === HEAD && link.repo === "acme/web" ? "replay" : "propose", ...notice(link && "mine" in link ? link.mine : undefined)], linked];
          // A dead or private session's checkout is not read, and its changed paths are only for a new proposal.
          const git = life !== "live" ? [] : ["rev-parse", "remote", ...(calls.includes("propose") ? ["status", "diff"] : [])];
          expect({ life, row, calls: sent, git: cmds.map((c) => c.split(` -C ${root} `)[1]!.split(" ")[0]!), after: d.query(`SELECT ${columns} FROM sessions`).get() }).toEqual({ life, row, calls, git, after: { ...after, head: life === "live" ? HEAD : null } });
        }
  expect(logs).toEqual([]);
});

test("linkState names what each write of the link columns leaves", async () => {
  type Row = Parameters<typeof linkState>[0];
  const state = (h: ReturnType<typeof setup>) => linkState(h.d.query<Row, []>("SELECT * FROM sessions").get()!);
  const answer = (h: ReturnType<typeof setup>, path: string, status: number, error: string) => {
    const real = h.io.fetch;
    h.io.fetch = (async (r: Request) => (r.url.endsWith(path) ? Response.json({ error, message: "no" }, { status }) : real(r))) as unknown as typeof fetch;
    return () => void (h.io.fetch = real);
  };
  const h = setup();
  expect(state(h)).toEqual({ state: "unlinked" });
  const back = answer(h, "/propose", 503, "busy");
  await h.run();
  expect(state(h)).toEqual({ state: "pending", sent: { branch: HEAD, repo: "acme/web", key: expect.any(String), paths: [] } });
  back();
  const unpark = answer(h, "/claim", 409, "paused");
  await h.run();
  expect(state(h)).toEqual({ state: "unlinked" });
  unpark();
  await h.run();
  expect(state(h)).toEqual({ state: "claimed" });
  const attempt = h.row().attempt_id!;
  cancel(h.hubDb, h.now(), 1, 1);
  await h.run();
  expect(state(h)).toEqual({ state: "lost", mine: attempt });
  await h.run();
  expect(state(h)).toEqual({ state: "skipped" });

  const g = setup();
  claim(g.hubDb, T0, g.cloud, propose(g.hubDb, T0, 1, { repo: "acme/web", title: "Login loops", refs: [ref] }).task.id);
  await g.run();
  expect(state(g)).toEqual({ state: "linked" });
  bind(g.d, "T-2", self, { attempt_id: 7, fence: 1 });
  expect(state(g)).toEqual({ state: "claimed" });
  bind(g.d, "T-2", self);
  expect(state(g)).toEqual({ state: "linked" });
  setShare(g.d, "private", self);
  expect(state(g)).toEqual({ state: "releasing" });
  await g.run();
  expect(state(g)).toEqual({ state: "inactive" });
  setShare(g.d, "ticket-branch", self);
  expect(state(g)).toEqual({ state: "unlinked" });

  const left = setup();
  await left.run();
  git(left.project, "switch", "-q", "main");
  await left.run();
  expect(state(left)).toEqual({ state: "unlinked" });
});
