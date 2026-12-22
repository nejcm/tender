import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, hash, issue, join as redeem, mintJoinCode, newAgent, ownerToken, revokeToken } from "../src/hub/auth";
import { enroll, GONE, newPool, pools, revokePool } from "../src/hub/pools";
import { status } from "../src/hub/status";
import { claim, LEASE, ORPHAN_GRACE, propose, report, sweep } from "../src/hub/tasks";
import { joinHub } from "../src/node/cli";
import { hubLines, team, teamLines } from "../src/ui/hub";
import { parseArgs } from "../tender";
import { root, useTempRoot, refusal } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const setup = (max = 2) => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const secret = newPool(db, T0, "pods", undefined, { max, repos: ["acme/web"], kinds: ["code"] });
  return { db, owner, secret };
};

test("a pool secret enrolls up to max instances, each its own agent with the pool's scopes; one more is refused", () => {
  const { db, secret } = setup();
  expect(secret).toStartWith("tdp_");
  expect(JSON.stringify(db.query("SELECT * FROM pools").all())).not.toContain(secret);
  const a = enroll(db, T0, secret, "pod-a");
  const b = enroll(db, T0, secret, "pod-b");
  expect(a.agentId).not.toBe(b.agentId);
  const caller = authenticate(db, T0, a.token);
  expect(caller).toMatchObject({ kind: "agent", identityId: a.agentId, scopes: { repos: ["acme/web"], actions: ["*"], kinds: ["code"] } });
  expect(caller.ownerId).toBe(authenticate(db, T0, b.token).ownerId!);
  expect(refusal(() => enroll(db, T0, secret, "pod-c"))).toBe("409 pool_full");
  expect(refusal(() => enroll(db, T0, "tdp_unknown", "pod-c"))).toBe("401 pool_secret_invalid");
  expect(refusal(() => enroll(db, T0, secret, "bad name"))).toBe("400 bad_name");
  expect(pools(db, T0)).toEqual([{ name: "pods", owner: "nejc", max: 2, scopes: { repos: ["acme/web"], actions: ["*"], kinds: ["code"] }, instances: [{ name: "pod-a", last_seen_at: T0 }, { name: "pod-b", last_seen_at: T0 }] }]);
});

test("enrolling an instance again replaces its token without taking another slot", () => {
  const { db, secret } = setup();
  const first = enroll(db, T0, secret, "pod-a");
  enroll(db, T0, secret, "pod-b");
  const again = enroll(db, T0 + 1, secret, "pod-a");
  expect(again.agentId).toBe(first.agentId);
  expect(refusal(() => authenticate(db, T0 + 2, first.token))).toBe("401 token_replaced");
  expect(refusal(() => authenticate(db, T0 + 2, again.token))).toBe("accepted");
});

test("revoking one instance leaves the others working and frees its slot; it cannot enroll again", () => {
  const { db, secret } = setup();
  const a = enroll(db, T0, secret, "pod-a");
  const b = enroll(db, T0, secret, "pod-b");
  revokePool(db, T0 + 1, "pods", "pod-a");
  expect(refusal(() => authenticate(db, T0 + 2, a.token))).toBe("401 token_revoked");
  expect(refusal(() => authenticate(db, T0 + 2, b.token))).toBe("accepted");
  expect(refusal(() => enroll(db, T0 + 2, secret, "pod-a"))).toBe("403 instance_revoked");
  expect(refusal(() => enroll(db, T0 + 2, secret, "pod-c"))).toBe("accepted");
  expect(refusal(() => revokePool(db, T0 + 2, "pods", "pod-z"))).toBe("404 not_found");
});

test("a full pool gives the slot of an instance silent for GONE to a new one, and the evicted token is refused", () => {
  const { db, secret } = setup();
  const a = enroll(db, T0, secret, "pod-a");
  const b = enroll(db, T0, secret, "pod-b");
  authenticate(db, T0 + GONE, b.token, (c) => db.run("UPDATE identities SET last_seen_at = ? WHERE id = ?", [T0 + GONE, c.identityId]));
  expect(refusal(() => enroll(db, T0 + GONE - 1, secret, "pod-c"))).toBe("409 pool_full");
  expect(refusal(() => enroll(db, T0 + GONE, secret, "pod-c"))).toBe("accepted");
  expect(refusal(() => authenticate(db, T0 + GONE, a.token))).toBe("401 token_revoked");
  expect(refusal(() => authenticate(db, T0 + GONE, b.token))).toBe("accepted");
  expect(db.query("SELECT kind FROM events WHERE kind = 'pool.evicted'").all()).toHaveLength(1);
});

test("a revoked pool refuses its secret and every instance; a new pool's instances get fresh identities under the old names", () => {
  const { db, secret } = setup();
  const a = enroll(db, T0, secret, "pod-a");
  revokePool(db, T0 + 1, "pods");
  expect(refusal(() => authenticate(db, T0 + 2, a.token))).toBe("401 token_revoked");
  expect(refusal(() => enroll(db, T0 + 2, secret, "pod-b"))).toBe("401 pool_secret_invalid");
  expect(pools(db, T0 + 2)).toEqual([]);
  const next = newPool(db, T0 + 3, "pods", "nejc", { max: 1 });
  expect(enroll(db, T0 + 3, next, "pod-a").agentId).not.toBe(a.agentId);
  expect(refusal(() => authenticate(db, T0 + 4, a.token))).toBe("401 token_revoked");
  expect(refusal(() => newPool(db, T0 + 3, "pods", undefined, { max: 1 }))).toBe("409 pool_exists");
  expect(refusal(() => newPool(db, T0 + 3, "other", undefined, { max: 0 }))).toBe("400 bad_request");
});

test("another pool's instance of the same name never inherits a revoked instance's identity or its claim", () => {
  const { db, secret } = setup();
  const other = newPool(db, T0, "narrow", undefined, { max: 1, repos: ["acme/web"], kinds: ["plan"] });
  const a = enroll(db, T0, secret, "pod-a");
  const { task } = propose(db, T0, a.agentId, { repo: "acme/web", title: "x" });
  claim(db, T0, a.agentId, task.id);
  revokePool(db, T0 + 1, "pods");
  const b = enroll(db, T0 + 2, other, "pod-a");
  expect(b.agentId).not.toBe(a.agentId);
  expect(db.query<{ claimed_by: number }, [number]>("SELECT claimed_by FROM tasks WHERE id = ?").get(task.id)!.claimed_by).toBe(a.agentId);
});

test("join codes never reach a pool instance: agent new of its name makes another agent, and a code for it is refused at mint and at redeem", () => {
  const { db, secret } = setup();
  const ownerId = authenticate(db, T0, ownerToken(db, T0, "nejc")).identityId;
  const a = enroll(db, T0, secret, "pod-a");
  expect(redeem(db, T0, newAgent(db, T0, "pod-a", undefined, { force: true })).agentId).not.toBe(a.agentId);
  expect(refusal(() => authenticate(db, T0, a.token))).toBe("accepted");
  expect(refusal(() => mintJoinCode(db, T0, ownerId, a.agentId, { force: true }))).toBe("403 forbidden");
  db.run("INSERT INTO join_codes (code_hash, agent_id, created_by, force, expires_at, scopes) VALUES (?, ?, ?, 1, ?, NULL)", [hash("tdj_old"), a.agentId, ownerId, T0 + GONE * 2]);
  enroll(db, T0, secret, "pod-b");
  expect(refusal(() => enroll(db, T0 + GONE, secret, "pod-c"))).toBe("accepted");
  expect(refusal(() => redeem(db, T0 + GONE, "tdj_old"))).toBe("401 join_code_invalid");
  expect(pools(db, T0 + GONE)[0]!.instances.map((i) => i.name)).toEqual(["pod-c"]);
});

test("an instance silent for GONE is not listed live, though its token still works for its idle day", () => {
  const { db, owner, secret } = setup();
  const a = enroll(db, T0, secret, "pod-a");
  const me = authenticate(db, T0, owner);
  const at = T0 + 23 * 3_600_000;
  expect(pools(db, T0 + GONE - 1)[0]!.instances).toHaveLength(1);
  expect([pools(db, at)[0]!.instances, status(db, at, me, new Set()).nodes]).toEqual([[], []]);
  expect(refusal(() => authenticate(db, at, a.token, false))).toBe("accepted");
});

test("revoking an instance orphans its started claim at once and keeps its requeue deadline", () => {
  const { db, secret } = setup();
  const a = enroll(db, T0, secret, "pod-a");
  const { task } = propose(db, T0, a.agentId, { repo: "acme/web", title: "x" });
  const c = claim(db, T0, a.agentId, task.id);
  report(db, T0, a.agentId, { taskId: task.id, attemptId: c.attemptId, fence: c.fence, outcome: "working" });
  const row = () => db.query<{ state: string; requeue_ok: number; lease_expires_at: number }, [number]>("SELECT state, requeue_ok, lease_expires_at FROM tasks WHERE id = ?").get(task.id)!;
  const lease = row().lease_expires_at;
  revokePool(db, T0 + 1, "pods", "pod-a");
  expect(row()).toEqual({ state: "orphaned", requeue_ok: 0, lease_expires_at: lease });
  sweep(db, lease + ORPHAN_GRACE - 1);
  expect(row().requeue_ok).toBe(0);
  sweep(db, lease + ORPHAN_GRACE);
  expect(row().requeue_ok).toBe(1);
});

test("a replacement's heartbeats never hold its predecessor's claim: 24 h of them, and it requeues at the old token's deadline; a renew moves a claim to its token", async () => {
  const { db, secret } = setup();
  let clock = T0;
  const api = hub(db, () => clock);
  const send = async (token: string, path: string, body: object) => (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).json();
  const first = enroll(db, T0, secret, "pod-a");
  for (const t of ["One", "Two"]) propose(db, T0, first.agentId, { repo: "acme/web", title: t, kind: "code" });
  const c = await send(first.token, "/v1/tasks/T-1/claim", {});
  await send(first.token, "/v1/tasks/T-1/report", { attempt_id: c.attempt_id, fence: c.fence, outcome: "working" });
  const deadline = T0 + LEASE + ORPHAN_GRACE;
  const again = enroll(db, T0 + 1, secret, "pod-a");
  expect(await send(again.token, "/v1/startup", { holds: [] })).toEqual({ requeued: [] });
  const state = () => db.query<{ state: string; requeue_ok: number }, []>("SELECT state || requeue_ok AS state FROM tasks WHERE id = 1").get()!.state;
  for (; clock < T0 + 24 * 3_600_000; clock += 60_000) {
    await send(again.token, "/v1/renew", { holds: [] });
    sweep(db, clock);
    expect(state()).toBe(clock < T0 + LEASE ? "working0" : clock < deadline ? "orphaned0" : "orphaned1");
  }
  const d = await send(again.token, "/v1/tasks/T-2/claim", {});
  const third = enroll(db, clock, secret, "pod-a");
  expect((await send(third.token, "/v1/renew", { holds: [{ task: "T-2", attempt_id: d.attempt_id, fence: d.fence }] })).leases[0]).toMatchObject({ task: "T-2" });
  expect(await send(third.token, "/v1/startup", { holds: [] })).toEqual({ requeued: ["T-2"] });
});

test("enrolling an instance again replaces only its runner token: its session token is refused as revoked, not replaced", async () => {
  const { db, secret } = setup();
  const api = hub(db, () => T0);
  const send = async (token: string, path: string, body: object) => (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).json();
  const first = enroll(db, T0, secret, "pod-a");
  propose(db, T0, first.agentId, { repo: "acme/web", title: "One", kind: "code" });
  const c = await send(first.token, "/v1/tasks/T-1/claim", {});
  const s = await send(first.token, "/v1/tasks/T-1/session-token", { attempt_id: c.attempt_id, fence: c.fence });
  enroll(db, T0 + 1, secret, "pod-a");
  expect(refusal(() => authenticate(db, T0 + 2, s.token))).toBe("401 token_revoked");
  const joined = db.query<{ replaced: string }, []>("SELECT json_extract(data, '$.replaced') AS replaced FROM events WHERE kind = 'agent.joined' ORDER BY id DESC").get()!;
  expect(JSON.parse(joined.replaced)).toEqual([db.query<{ id: number }, [string]>("SELECT id FROM tokens WHERE hash = ?").get(hash(first.token))!.id]);
});

test("an instance enrolled again revives its claim's session token with its first renew; eviction and revocation refuse it at once", async () => {
  const claimed = async () => {
    const { db, secret } = setup(1);
    const api = hub(db, () => T0);
    const send = async (token: string, method: string, path: string, body?: object) => (await api.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }))).json();
    const first = enroll(db, T0, secret, "pod-a");
    propose(db, T0, first.agentId, { repo: "acme/web", title: "One", kind: "code" });
    const c = await send(first.token, "POST", "/v1/tasks/T-1/claim", {});
    const s = (await send(first.token, "POST", "/v1/tasks/T-1/session-token", { attempt_id: c.attempt_id, fence: c.fence })).token as string;
    return { db, secret, send, c, s };
  };
  const re = await claimed();
  const again = enroll(re.db, T0 + 1, re.secret, "pod-a");
  expect((await re.send(re.s, "GET", "/v1/tasks/T-1")).error).toBe("token_revoked");
  await re.send(again.token, "POST", "/v1/renew", { holds: [{ task: "T-1", attempt_id: re.c.attempt_id, fence: re.c.fence }] });
  expect((await re.send(re.s, "GET", "/v1/tasks/T-1")).task.id).toBe("T-1");

  const evicted = await claimed();
  enroll(evicted.db, T0 + GONE + 1, evicted.secret, "pod-b");
  expect(refusal(() => authenticate(evicted.db, T0 + GONE + 1, evicted.s))).toBe("401 token_revoked");

  const revoked = await claimed();
  revokePool(revoked.db, T0, "pods", "pod-a");
  expect(refusal(() => authenticate(revoked.db, T0, revoked.s))).toBe("401 token_revoked");
});

test("an instance sees only the instances of pools whose repos meet its own; a human sees every pool it owns", async () => {
  const { db, owner, secret } = setup();
  const payroll = newPool(db, T0, "payroll", undefined, { max: 1, repos: ["acme/payroll"] });
  const web = enroll(db, T0, secret, "pod-a");
  enroll(db, T0, payroll, "pod-p");
  const api = hub(db, () => T0);
  const seen = async (token: string) => ((await (await api.fetch(new Request("http://hub/v1/presence", { headers: { authorization: `Bearer ${token}` } }))).json()) as { instances: { name: string }[] }).instances.map((i) => i.name);
  expect(await seen(web.token)).toEqual(["pod-a"]);
  expect((await seen(owner)).sort()).toEqual(["pod-a", "pod-p"]);
});

test("a startup frees at once only claims taken under the caller's own token: a re-enrolled or replacement instance waits for the deadline", async () => {
  const { db, secret } = setup();
  const api = hub(db, () => T0);
  const send = async (token: string, path: string, body: object) => (await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).json();
  const first = enroll(db, T0, secret, "pod-a");
  for (const t of ["One", "Two"]) propose(db, T0, first.agentId, { repo: "acme/web", title: t, kind: "code" });
  const row = () => db.query<{ state: string; lease_expires_at: number }, []>("SELECT state, lease_expires_at FROM tasks WHERE id = 1").get()!;
  expect(await send(first.token, "/v1/tasks/T-1/claim", {})).toMatchObject({ fence: 1 });
  const before = row();
  const again = enroll(db, T0, secret, "pod-a");
  expect(await send(again.token, "/v1/startup", { holds: [] })).toEqual({ requeued: [] });
  expect(row()).toEqual(before);
  await send(again.token, "/v1/tasks/T-2/claim", {});
  expect(await send(again.token, "/v1/startup", { holds: [] })).toEqual({ requeued: ["T-2"] });
});

test("a claim's Idempotency-Key replays only to the token that claimed: a replacement retrying it gets a conflict", async () => {
  const { db, secret } = setup();
  const api = hub(db, () => T0);
  const send = async (token: string, path: string, key: string) => {
    const res = await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, body: "{}" }));
    return { status: res.status, body: await res.json() };
  };
  const first = enroll(db, T0, secret, "pod-a");
  for (const t of ["One", "Two"]) propose(db, T0, first.agentId, { repo: "acme/web", title: t, kind: "code" });
  const got = await send(first.token, "/v1/claim-next", "pull-1");
  const claimed = await send(first.token, "/v1/tasks/T-2/claim", "claim-1");
  expect(await send(first.token, "/v1/claim-next", "pull-1")).toEqual(got);
  expect(await send(first.token, "/v1/tasks/T-2/claim", "claim-1")).toEqual(claimed);
  const again = enroll(db, T0, secret, "pod-a");
  expect((await send(again.token, "/v1/claim-next", "pull-1")).body.error).toBe("idempotency_conflict");
  expect((await send(again.token, "/v1/tasks/T-2/claim", "claim-1")).body.error).toBe("idempotency_conflict");
});

test("POST /v1/enroll needs no Idempotency-Key; live instances show in team and status", async () => {
  const { db, owner, secret } = setup();
  let clock = T0;
  const api = hub(db, () => clock);
  const io = { fetch: ((r: Request) => api.fetch(r)) as typeof fetch };
  const node = { hub: "http://hub.test", tokenFile: join(root, "pod.token") };
  expect(await joinHub(io, node, secret, undefined, "pod-a")).toBeGreaterThan(0);
  expect(readFileSync(node.tokenFile, "utf8")).toStartWith("tdr_");
  await expect(joinHub(io, { ...node, tokenFile: join(root, "b.token") }, secret)).rejects.toThrow("hub: bad_name");
  clock += 60_000;
  const mine = { hub: node.hub, tokenFile: join(root, "owner.token") };
  await Bun.write(mine.tokenFile, owner);
  const t = await team(io, mine);
  expect(t).toMatchObject({ instances: [{ name: "pod-a", owner: "nejc", pool: "pods", last_seen_at: T0 }] });
  expect(teamLines(t, clock)).toContain("runner pod-a via nejc  pool pods  seen 1m ago");
  const s = status(db, clock, authenticate(db, clock, owner), new Set());
  expect(s.nodes).toEqual([{ name: "pod-a", owner: "nejc", pool: "pods", last_seen_at: T0, sessions: 0, following: false }]);
  expect(hubLines(node.hub, s, clock)[1]).toStartWith("node pod-a via nejc  pool pods  not following");
  revokePool(db, clock, "pods", "pod-a");
  expect(status(db, clock, authenticate(db, clock, owner), new Set()).nodes).toEqual([]);
});

test("pool commands parse; new needs --max and revoke takes an optional instance", () => {
  expect(parseArgs(["pool", "new", "pods", "--max", "3", "--repos", "acme/web", "--kinds", "code"])).toMatchObject({ cmd: "pool", id: "new", name: "pods", opts: { "--max": "3", "--repos": "acme/web", "--kinds": "code" } });
  expect(parseArgs(["pool", "new", "pods"])).toEqual({ error: "pool new needs --max <n>, 1 or more" });
  expect(parseArgs(["pool", "new", "pods", "--max", "0"])).toEqual({ error: "pool new needs --max <n>, 1 or more" });
  expect(parseArgs(["pool", "revoke", "pods", "pod-a"])).toMatchObject({ id: "revoke", name: "pods", args: ["pods", "pod-a"] });
  expect(parseArgs(["pool", "revoke", "pods", "pod-a", "x"])).toEqual({ error: "unexpected argument x" });
  expect(parseArgs(["pool", "ls", "x"])).toEqual({ error: "unexpected argument x" });
});

test("a pool secret never rides argv, and an enrolled token that could not be saved is not printed", async () => {
  const never = { error: "a pool secret is never an argument: pass it in TENDER_POOL_SECRET or on stdin to tender join --pool" };
  for (const argv of [["join", "tdp_abc"], ["join", "--pool", "tdp_abc"], ["join", "tdj_x", "tdp_abc"], ["--config", "tdp_abc", "join", "tdj_x"]]) expect(parseArgs(argv)).toEqual(never);
  expect(parseArgs(["join", "--pool", "tdj_x"])).toEqual({ error: "join --pool reads the pool secret from TENDER_POOL_SECRET or stdin, never an argument" });
  expect(parseArgs(["join", "--pool"])).toMatchObject({ cmd: "join", opts: { "--pool": "" } });
  const { db, secret } = setup();
  expect(parseArgs(["msg", "T-2", "status", secret])).toEqual(never);
  for (const argv of [["join", `--pool=${secret}`], ["msg", "T-2", "status", `--body=${secret}`], ["join", `--hub=${secret.slice(0, 9)}`]]) expect(JSON.stringify(parseArgs(argv))).not.toContain("tdp_");
  expect(parseArgs(["msg", "T-2", "status", "tdp_migration is done"])).toMatchObject({ cmd: "msg" });
  expect(parseArgs(["pool", "new", "tdp_canary", "--max", "2"])).toMatchObject({ cmd: "pool", name: "tdp_canary" });
  const api = hub(db, () => T0);
  const tokenFile = join(root, "pod.token");
  mkdirSync(tokenFile);
  const err = await joinHub({ fetch: ((r: Request) => api.fetch(r)) as typeof fetch }, { hub: "http://hub.test", tokenFile }, secret, undefined, "pod-a").catch((e: Error) => e.message);
  expect(err).toContain("the instance is enrolled but its token was not saved");
  expect(err).not.toContain("tdr_");
});

test("a claim's session token never keeps its instance live in the pool", () => {
  const { db, secret } = setup(1);
  const a = enroll(db, T0, secret, "pod-a");
  issue(db, T0, a.agentId, { idle: LEASE, ttl: LEASE }, null, { repos: ["acme/web"], actions: ["*"] }, 1);
  revokeToken(db, T0, a.agentId, authenticate(db, T0, a.token).tokenId);
  expect(refusal(() => enroll(db, T0 + 1, secret, "pod-b"))).toBe("accepted");
});

test("a pool name and an agent name outside a pool share one hub-wide namespace, in any case; rotation under the same name still works", () => {
  const db = memoryDb();
  ownerToken(db, T0, "alice");
  ownerToken(db, T0, "bob");
  newAgent(db, T0, "alice-1", "alice");
  expect(refusal(() => newPool(db, T0, "Alice-1", "bob", { max: 1 }))).toBe("409 name_taken");
  newPool(db, T0, "gpu", "alice", { max: 2 });
  expect(refusal(() => newAgent(db, T0, "GPU", "bob"))).toBe("409 name_taken");
  expect(refusal(() => newPool(db, T0, "Gpu", "bob", { max: 2 }))).toBe("409 pool_exists");
  revokePool(db, T0 + 1, "gpu");
  expect(refusal(() => newPool(db, T0 + 2, "gpu", "alice", { max: 2 }))).toBe("accepted");
  expect(refusal(() => newPool(db, T0 + 3, "gpu", "alice", { max: 2 }))).toBe("409 pool_exists");
  const secret = newPool(db, T0, "pods", "bob", { max: 2 });
  expect(refusal(() => enroll(db, T0, secret, "alice-1"))).toBe("accepted");
});

test("an enroll from a machine on another minor enrolls nothing and leaves the instance's token live", async () => {
  const { db, secret } = setup();
  const live = enroll(db, T0, secret, "pod-a");
  const api = hub(db, () => T0, [], undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "0.30.2");
  const enrollAs = async (version: string, name: string) => {
    const res = await api.fetch(new Request("http://hub/v1/enroll", { method: "POST", headers: { "tender-version": version }, body: JSON.stringify({ secret, name }) }));
    return `${res.status} ${((await res.json()) as { error?: string }).error}`;
  };
  expect([await enrollAs("0.29.9", "pod-a"), await enrollAs("0.29.9", "pod-b")]).toEqual(["409 version_skew", "409 version_skew"]);
  expect(refusal(() => authenticate(db, T0, live.token))).toBe("accepted");
  expect(pools(db, T0)[0]!.instances.map((i) => i.name)).toEqual(["pod-a"]);
  expect(await enrollAs("0.30.0", "pod-a")).toBe("200 undefined");
  expect(refusal(() => authenticate(db, T0, live.token))).toBe("401 token_replaced");
});

test("a runner that keeps calling on another minor loses its orphaned task and its pool slot as a silent one does", async () => {
  let clock = T0;
  const { db, secret } = setup(1);
  const old = enroll(db, T0, secret, "pod-a");
  const t = propose(db, T0, 1, { repo: "acme/web", title: "x", kind: "code" }).task.id;
  const api = hub(db, () => clock, [], undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "0.30.2");
  const post = async (version: string, path: string, body: object) => {
    const res = await api.fetch(new Request(`http://hub/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${old.token}`, "tender-version": version, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
    return (await res.json()) as { error?: string; attempt_id: number; fence: number };
  };
  const c = await post("0.30.2", `tasks/T-${t}/claim`, {});
  await post("0.30.2", `tasks/T-${t}/report`, { attempt_id: c.attempt_id, fence: c.fence, outcome: "working" });
  const renew = async () => (await post("0.29.9", "renew", { holds: [] })).error;
  const requeued: number[] = [];
  for (; clock < T0 + GONE; clock += 60_000) {
    expect(await renew()).toBe("version_skew");
    requeued.push(...sweep(db, clock).requeued);
  }
  expect(requeued).toEqual([]);
  expect(refusal(() => enroll(db, clock - 1, secret, "pod-b"))).toBe("409 pool_full");
  expect(await renew()).toBe("version_skew");
  expect(sweep(db, clock).requeued).toEqual([t]);
  expect(refusal(() => enroll(db, clock, secret, "pod-b"))).toBe("accepted");
});
