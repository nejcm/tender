import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join as path } from "node:path";
import { loadConfig } from "../src/config/config";
import { hub } from "../src/hub/api";
import { enroll } from "../src/hub/pools";
import { hubFile, memoryDb, openHubDb } from "../src/db";
import { ALL, authenticate, createIdentity, issue, join, JOIN_TTL, linkExternal, linkHuman, mintJoinCode, newAgent, OWNER_LIFE, ownerToken, revokeToken, revokeTokensOf, SESSION_LIFE, trustOf } from "../src/hub/auth";
import { claim, propose, renew } from "../src/hub/tasks";
import { linkUser } from "../src/trackers";
import { parseArgs } from "../src/args";
import { CLI_TIMEOUT, fakeIo, onPath, raw, root, useTempRoot, refusal } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const ownerOf = (db: ReturnType<typeof memoryDb>, token: string) => authenticate(db, T0, token).identityId;

test("the db file never holds a token or join code in clear", () => {
  const db = openHubDb(path(root, "tender.db"));
  const owner = ownerToken(db, T0, "nejc");
  const code = newAgent(db, T0, "claude");
  const session = join(db, T0, code).token;
  const unused = newAgent(db, T0, "codex");
  const secrets = [owner, code, session, unused];
  const bytes = () => Buffer.concat(readdirSync(root).filter((f) => f.startsWith("tender.db")).map((f) => readFileSync(path(root, f))));
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  for (const read of [bytes, () => (db.close(), bytes())]) {
    const file = read();
    for (const s of secrets) expect(file.includes(s)).toBe(false);
    for (const s of secrets) expect(file.includes(sha(s))).toBe(true);
  }
});

test("the schema refuses an agent without an owner", () => {
  const db = memoryDb();
  expect(() => db.run("INSERT INTO identities (kind, name, created_at) VALUES ('agent', 'claude', 0)")).toThrow(/CHECK constraint failed/);
  expect(() => createIdentity(db, T0, "agent", "claude")).toThrow(/CHECK constraint failed/);
  expect(db.query("SELECT count(*) AS n FROM identities").get()).toEqual({ n: 0 });
  const human = createIdentity(db, T0, "human", "nejc");
  const agent = createIdentity(db, T0, "agent", "claude", human);
  expect(refusal(() => createIdentity(db, T0, "agent", "codex", agent))).toBe("400 bad_owner");
  expect(refusal(() => createIdentity(db, T0, "human", "bad\x1bname"))).toBe("400 bad_name");
});

test("a join code works once, and an expired or used code is refused", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const late = newAgent(db, T0, "claude");
  expect(refusal(() => join(db, T0 + JOIN_TTL, late))).toBe("401 join_code_invalid");
  const code = newAgent(db, T0, "claude");
  expect(refusal(() => join(db, T0 + JOIN_TTL - 1, code))).toBe("accepted");
  expect(refusal(() => join(db, T0 + JOIN_TTL - 1, code))).toBe("401 join_code_invalid");
  expect(refusal(() => join(db, T0, "not-a-code"))).toBe("401 join_code_invalid");
  expect(db.query("SELECT count(*) AS n FROM identities WHERE kind = 'agent'").get()).toEqual({ n: 1 });
});

test("a second join for an agent with a live session is refused unless its owner forces it", () => {
  const db = memoryDb();
  const owner = ownerOf(db, ownerToken(db, T0, "nejc"));
  const first = join(db, T0, newAgent(db, T0, "claude"));
  const again = newAgent(db, T0, "claude");
  expect(refusal(() => join(db, T0 + 1, again))).toBe("409 session_live");
  const firstId = authenticate(db, T0 + 1, first.token).tokenId;

  const other = ownerOf(db, ownerToken(db, T0, "mallory"));
  expect(refusal(() => mintJoinCode(db, T0, other, first.agentId, { force: true }))).toBe("403 forbidden");
  const forced = join(db, T0 + 2, mintJoinCode(db, T0, owner, first.agentId, { force: true }));
  expect(refusal(() => authenticate(db, T0 + 2, first.token))).toBe("401 token_replaced");
  expect(authenticate(db, T0 + 2, forced.token)).toMatchObject({ identityId: first.agentId, kind: "agent", ownerId: owner });
  expect(db.query("SELECT json_extract(data, '$.replaced') AS r FROM events WHERE kind = 'agent.joined' ORDER BY id DESC LIMIT 1").get()).toEqual({ r: `[${firstId}]` });

  revokeToken(db, T0 + 3, owner, authenticate(db, T0 + 3, forced.token).tokenId);
  const rejoined = join(db, T0 + 3, again);
  const fresh = (at: number) => () => join(db, at, newAgent(db, at, "claude", "nejc"));
  expect(refusal(fresh(T0 + 3 + SESSION_LIFE.idle - 1))).toBe("409 session_live");
  expect(refusal(fresh(T0 + 3 + SESSION_LIFE.idle))).toBe("accepted");
  expect(refusal(() => authenticate(db, T0 + 3 + SESSION_LIFE.idle, rejoined.token))).toBe("401 token_invalid");
});

test("the bootstrap needs one owner, or --owner to pick one", () => {
  const db = memoryDb();
  expect(() => newAgent(db, T0, "claude")).toThrow("no owner yet");
  ownerToken(db, T0, "nejc");
  ownerToken(db, T0, "ana");
  expect(() => newAgent(db, T0, "claude")).toThrow("more than one owner");
  expect(() => newAgent(db, T0, "claude", "bob")).toThrow("no owner named bob; run `tender hub owner-token <name>` first");
  newAgent(db, T0, "claude", "ana");
  newAgent(db, T0, "codex", "nejc");
  expect(db.query("SELECT i.name, o.name AS owner FROM identities i JOIN identities o ON o.id = i.owner_id ORDER BY i.id").all()).toEqual([
    { name: "claude", owner: "ana" },
    { name: "codex", owner: "nejc" },
  ]);
});

test("idle expiry, absolute expiry and revocation each stop a token", () => {
  const db = memoryDb();
  const token = ownerToken(db, T0, "nejc");
  let at = T0;
  for (; at < T0 + OWNER_LIFE.ttl - 1; at += OWNER_LIFE.idle - 1) expect(refusal(() => authenticate(db, at, token))).toBe("accepted");
  expect(refusal(() => authenticate(db, T0 + OWNER_LIFE.ttl - 1, token))).toBe("accepted");
  expect(refusal(() => authenticate(db, T0 + OWNER_LIFE.ttl, token))).toBe("401 token_invalid");

  const idle = ownerToken(db, T0, "ana");
  expect(refusal(() => authenticate(db, T0 + 10, idle))).toBe("accepted");
  expect(refusal(() => authenticate(db, T0 + 10 + OWNER_LIFE.idle, idle))).toBe("401 token_invalid");

  const session = join(db, T0, newAgent(db, T0, "claude", "nejc"));
  const caller = authenticate(db, T0, session.token);
  expect(caller.sessionKey).toBeString();
  expect(caller.scopes).toEqual({ repos: ["*"], actions: ["*"] });
  const nejc = ownerOf(db, ownerToken(db, T0, "nejc"));
  const ana = ownerOf(db, ownerToken(db, T0, "ana"));
  expect(refusal(() => revokeToken(db, T0, ana, caller.tokenId))).toBe("403 forbidden");
  revokeToken(db, T0 + 1, nejc, caller.tokenId);
  expect(refusal(() => authenticate(db, T0 + 1, session.token))).toBe("401 token_revoked");
  revokeToken(db, T0 + 2, nejc, caller.tokenId);
  expect(db.query("SELECT count(*) AS n FROM events WHERE kind = 'token.revoked'").get()).toEqual({ n: 1 });

  const mine = ownerToken(db, T0, "nejc");
  revokeToken(db, T0, nejc, authenticate(db, T0, mine).tokenId);
  expect(refusal(() => authenticate(db, T0, mine))).toBe("401 token_revoked");

  const disabled = ownerToken(db, T0, "bob");
  db.run("UPDATE identities SET disabled_at = ? WHERE name = 'bob'", [T0]);
  expect(refusal(() => authenticate(db, T0, disabled))).toBe("401 token_revoked");
});

test("a joined token, worker or interactive, outlasts days unused, and ends after 30 days unused or 365 days in all", () => {
  const DAY = 86_400_000;
  for (const interactive of [false, true]) {
    const db = memoryDb();
    ownerToken(db, T0, "nejc");
    const joined = (name: string) => join(db, T0, newAgent(db, T0, name, "nejc", { interactive })).token;
    const [weekend, daily] = [joined("weekend"), joined("daily")];
    expect(refusal(() => authenticate(db, T0 + 3 * DAY, weekend))).toBe("accepted");
    expect(refusal(() => authenticate(db, T0 + 33 * DAY - 1, weekend, false))).toBe("accepted");
    expect(refusal(() => authenticate(db, T0 + 33 * DAY, weekend))).toBe("401 token_invalid");
    for (let day = 1; day < 365; day++) authenticate(db, T0 + day * DAY, daily);
    expect(refusal(() => authenticate(db, T0 + 365 * DAY - 1, daily))).toBe("accepted");
    expect(refusal(() => authenticate(db, T0 + 365 * DAY, daily))).toBe("401 token_invalid");
  }
});

test("a revoked, replaced or expired token stays refused after more calls, a wider re-join and a hub restart, its scopes unchanged", () => {
  const DAY = 86_400_000;
  const file = path(root, "tender.db");
  let db = openHubDb(file);
  ownerToken(db, T0, "nejc");
  const names = ["revoked", "replaced", "expired"];
  const tokens = names.map((name) => join(db, T0, newAgent(db, T0, name, "nejc", { interactive: true, repos: ["acme/web"] })).token);
  revokeTokensOf(db, T0, "agent", "revoked");
  const at = T0 + 30 * DAY;
  const refused = () => tokens.map((t) => refusal(() => authenticate(db, at, t)));
  const scopes = () => db.query<{ scopes: string }, [number]>("SELECT scopes FROM tokens WHERE created_at = ? AND session_key IS NOT NULL").all(T0).map((r) => JSON.parse(r.scopes));
  join(db, T0 + 1, newAgent(db, T0, "replaced", "nejc", { force: true }));
  const codes = ["401 token_revoked", "401 token_replaced", "401 token_invalid"];
  expect([refused(), refused()]).toEqual([codes, codes]);
  for (const name of names) join(db, at, newAgent(db, at, name, "nejc", { force: true }));
  expect(refused()).toEqual(codes);
  db.close();
  db = openHubDb(file);
  expect(refused()).toEqual(codes);
  expect(scopes()).toEqual(Array(3).fill({ repos: ["acme/web"], actions: ["*"], claim: "reserved" }));
  db.close();
});

test("a tracker user's trust is other until mapped", () => {
  const db = memoryDb();
  const nejc = createIdentity(db, T0, "human", "nejc");
  expect(trustOf(db, "github", "nejcm")).toBe("other");
  linkExternal(db, T0, nejc, nejc, "github", "nejcm", "owner");
  linkExternal(db, T0, nejc, nejc, "github", "ana", "allowlisted");
  linkExternal(db, T0, nejc, nejc, "github", "ana", "other");
  expect(refusal(() => linkExternal(db, T0, nejc, 999, "github", "bob", "owner"))).toBe("404 not_found");
  expect([trustOf(db, "github", "nejcm"), trustOf(db, "linear", "nejcm"), trustOf(db, "github", "ana")]).toEqual(["owner", "other", "other"]);
});

test("hub link maps a tracker user to a human, created if missing, case-insensitively", () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "github", "NejcM", "owner");
  linkHuman(db, T0, "nejc", "linear", "Nejc@Example.com", "owner");
  linkHuman(db, T0, "ana", "github", "ana", "allowlisted");
  expect(db.query("SELECT kind, name FROM identities ORDER BY id").all()).toEqual([{ kind: "human", name: "nejc" }, { kind: "human", name: "ana" }]);
  expect([trustOf(db, "github", "nejcm"), trustOf(db, "github", "NEJCM"), trustOf(db, "linear", "nejc@example.com"), trustOf(db, "github", "Ana"), trustOf(db, "github", "bob")]).toEqual(["owner", "owner", "owner", "allowlisted", "other"]);
  expect(parseArgs(["hub", "link", "nejc", "github", "nejcm", "owner"])).toMatchObject({ cmd: "hub", id: "link", name: "nejc", args: ["nejc", "github", "nejcm", "owner"] });
  expect(parseArgs(["hub", "link", "nejc", "jira", "557058:f58131cb-b67d-43c7-b30d-6b58d40bd077", "owner"])).toMatchObject({ args: ["nejc", "jira", "557058:f58131cb-b67d-43c7-b30d-6b58d40bd077", "owner"] });
  expect(parseArgs(["hub", "link", "nejc", "github", "nejcm", "admin"])).toEqual({ error: "trust must be one of owner, allowlisted, other" });
  expect(parseArgs(["hub", "link", "nejc", "github", "nejcm"])).toHaveProperty("error");
});

test("hub link checks the tracker and user against the loaded registry once config is read", async () => {
  const { io } = fakeIo();
  await expect(linkUser(io, "gitlab", "nejcm")).rejects.toThrow("tracker must be one of github, linear, jira");
  await expect(linkUser(io, "jira", "nejc@example.com")).rejects.toThrow("a jira user is its accountId, e.g. 5b10ac8d82e05b22cc7d4ef5");
  expect(await linkUser(io, "jira", "557058:F58131cb")).toBe("557058:f58131cb");
});

test("hub link on the CLI: an unknown tracker or a bad user is refused after the config loads, before the hub db is touched", async () => {
  const cli = async (...args: string[]) => {
    const p = Bun.spawn(["bun", path(import.meta.dir, "../tender.ts"), "hub", "link", "nejc", ...args, "owner", "--config", path(root, "tender.json")], { stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    return `${code} ${err.trim()}`;
  };
  expect(await cli("gitlab", "nejcm")).toBe(`1 ${path(root, "tender.json")}: not found; keep it at ~/.config/tender/tender.json or pass --config <path>`);
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw()));
  expect(await cli("gitlab", "nejcm")).toBe("1 tracker must be one of github, linear, jira, plane, clickup");
  expect(await cli("jira", "nejc@example.com")).toBe("1 a jira user is its accountId, e.g. 5b10ac8d82e05b22cc7d4ef5");
  expect(existsSync(hubFile(await loadConfig(path(root, "tender.json"))))).toBe(false);
}, CLI_TIMEOUT);

test("agent new --repos, --kinds and --labels scope the joined token at issuance; the action set stays whole", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const scoped = join(db, T0, newAgent(db, T0, "laptop", "nejc", { interactive: true, repos: ["acme/web", "acme/api"] }));
  expect(authenticate(db, T0, scoped.token).scopes).toEqual({ repos: ["acme/web", "acme/api"], actions: ["*"], claim: "reserved" });
  const plain = join(db, T0, newAgent(db, T0, "vps", "nejc", { repos: ["acme/web"] }));
  expect(authenticate(db, T0, plain.token).scopes).toEqual({ repos: ["acme/web"], actions: ["*"] });
  expect(authenticate(db, T0, join(db, T0, newAgent(db, T0, "box", "nejc", { interactive: true })).token).scopes).toEqual({ repos: ["*"], actions: ["*"], claim: "reserved" });
  const gpu = join(db, T0, newAgent(db, T0, "gpu", "nejc", { kinds: ["task"], labels: ["gpu"] }));
  expect(authenticate(db, T0, gpu.token).scopes).toEqual({ repos: ["*"], actions: ["*"], kinds: ["task"], labels: ["gpu"] });
});

test("a session token is bound to its attempt, and refused once that attempt ends even if never revoked", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const agent = authenticate(db, T0, join(db, T0, newAgent(db, T0, "claude")).token);
  db.run("INSERT INTO attempts (id, task_id, fence, agent_id, token_id, started_at) VALUES (7, 3, 2, ?, ?, ?)", [agent.identityId, agent.tokenId, T0]);
  const s = issue(db, T0, agent.identityId, SESSION_LIFE, null, { repos: ["acme/web"], actions: ["*"] }, 7);
  const orphan = issue(db, T0, agent.identityId, SESSION_LIFE, null, { repos: ["acme/web"], actions: ["*"] }, 8);
  expect(refusal(() => authenticate(db, T0, orphan.token))).toBe("401 token_invalid");
  expect(authenticate(db, T0, s.token)).toMatchObject({ identityId: agent.identityId, sessionKey: null, bound: { taskId: 3, attemptId: 7, fence: 2 } });
  expect(agent.bound).toBeNull();
  db.run("UPDATE attempts SET ended_at = ? WHERE id = 7", [T0]);
  expect(refusal(() => authenticate(db, T0 + 1, s.token))).toBe("401 token_invalid");
});

test("a session token lives while the token that keeps its claim does: revoked or replaced, it is refused until another token keeps the claim", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const id = newAgent(db, T0, "claude");
  const first = join(db, T0, id);
  const runner = authenticate(db, T0, first.token);
  db.run("INSERT INTO attempts (id, task_id, fence, agent_id, token_id, started_at) VALUES (7, 3, 2, ?, ?, ?)", [runner.identityId, runner.tokenId, T0]);
  const s = issue(db, T0, runner.identityId, SESSION_LIFE, null, ALL, 7).token;
  revokeToken(db, T0, runner.identityId, runner.tokenId);
  expect(refusal(() => authenticate(db, T0, s))).toBe("401 token_revoked");
  const second = join(db, T0, mintJoinCode(db, T0, runner.ownerId!, runner.identityId, { force: true }));
  db.run("UPDATE attempts SET token_id = ? WHERE id = 7", [authenticate(db, T0, second.token).tokenId]);
  expect(authenticate(db, T0, s).bound?.attemptId).toBe(7);
  join(db, T0, mintJoinCode(db, T0, runner.ownerId!, runner.identityId, { force: true }));
  expect(refusal(() => authenticate(db, T0, s))).toBe("401 token_revoked");
});

test("a session token dies when the token that keeps its claim expires, rejoined or not", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const runner = join(db, T0, newAgent(db, T0, "claude"));
  const r = authenticate(db, T0, runner.token);
  db.run("INSERT INTO attempts (id, task_id, fence, agent_id, token_id, started_at) VALUES (7, 3, 2, ?, ?, ?)", [r.identityId, r.tokenId, T0]);
  const late = T0 + SESSION_LIFE.ttl - 1000;
  for (let t = T0; t < late; t += SESSION_LIFE.idle / 2) authenticate(db, t, runner.token);
  const s = issue(db, late, r.identityId, { idle: SESSION_LIFE.ttl, ttl: SESSION_LIFE.ttl }, null, ALL, 7).token;
  expect(authenticate(db, late, s).bound?.attemptId).toBe(7);
  join(db, late + 2000, mintJoinCode(db, late + 2000, r.ownerId!, r.identityId));
  expect(refusal(() => authenticate(db, late + 2000, s))).toBe("401 token_invalid");
});

test("issue mints tdo_ tokens for human identities and tdr_ tokens for everything else, including attempt-bound session tokens", () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  expect(owner).toMatch(/^tdo_[A-Za-z0-9_-]{43}$/);
  const human = authenticate(db, T0, owner);
  expect(issue(db, T0, human.identityId, OWNER_LIFE).token).toMatch(/^tdo_[A-Za-z0-9_-]{43}$/);
  db.run("INSERT INTO attempts (id, task_id, fence, agent_id, token_id, started_at) VALUES (7, 3, 2, ?, ?, ?)", [human.identityId, human.tokenId, T0]);
  expect(issue(db, T0, human.identityId, SESSION_LIFE, null, ALL, 7).token).toMatch(/^tdr_[A-Za-z0-9_-]{43}$/);
  const joined = join(db, T0, newAgent(db, T0, "laptop", "nejc")).token;
  expect(joined).toMatch(/^tdr_[A-Za-z0-9_-]{43}$/);
  for (const kind of ["node", "adapter"] as const) {
    const id = createIdentity(db, T0, kind, `k-${kind}`);
    expect(issue(db, T0, id, SESSION_LIFE).token).toMatch(/^tdr_[A-Za-z0-9_-]{43}$/);
  }
});

test("agent names outside pools are unique hub-wide in any case: another owner's is name_taken, its own owner re-mints it in any case", () => {
  const db = memoryDb();
  ownerToken(db, T0, "alice");
  ownerToken(db, T0, "bob");
  const first = join(db, T0, newAgent(db, T0, "alice-1", "alice"));
  expect(refusal(() => newAgent(db, T0, "Alice-1", "bob"))).toBe("409 name_taken");
  expect(join(db, T0, newAgent(db, T0, "ALICE-1", "alice", { force: true })).agentId).toBe(first.agentId);
  expect(db.query("SELECT name FROM identities WHERE kind = 'agent'").all()).toEqual([{ name: "alice-1" }]);
  ownerToken(db, T0, "Alice");
  expect(db.query("SELECT name FROM identities WHERE kind = 'human' ORDER BY id").all()).toEqual([{ name: "alice" }, { name: "bob" }, { name: "Alice" }]);
});

test("agent new and pool new print the runner: label that routes to them, warn past 50 characters, and refuse a taken name", async () => {
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw()));
  const cli = async (...args: string[]) => {
    const p = Bun.spawn(["bun", path(import.meta.dir, "../tender.ts"), ...args, "--config", path(root, "tender.json")], { stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    return `${code} ${err.trim()}`;
  };
  const long = "a".repeat(44);
  expect(await cli("hub", "owner-token", "alice")).toBe("0 owner token for alice; shown once");
  expect(await cli("agent", "new", "alice-1")).toBe("0 join code for agent alice-1; works once, for one hour; route tickets here with runner:alice-1");
  expect(await cli("agent", "new", "laptop", "--interactive")).toBe("0 join code for agent laptop; works once, for one hour");
  expect(await cli("agent", "new", "a".repeat(43))).toBe(`0 join code for agent ${"a".repeat(43)}; works once, for one hour; route tickets here with runner:${"a".repeat(43)}`);
  expect(await cli("pool", "new", long, "--max", "1")).toBe(`0 pool secret for ${long}; shown once; enrolls up to 1 live runners; route tickets here with runner:${long} (warning: that label is over 50 characters, more than some trackers allow)`);
  expect(await cli("pool", "new", "Alice-1", "--max", "1")).toBe("1 runner name Alice-1 is taken by another agent or pool on this hub; runner names are unique in any case");
}, CLI_TIMEOUT);

const tenderCli = async (...args: string[]) => {
  const p = Bun.spawn(["bun", path(import.meta.dir, "../tender.ts"), ...args, "--config", path(root, "tender.json")], { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, out: out.trim(), err: err.trim() };
};

test("agent new --force that names no limit warns that the token has none; one that names a limit, or a first agent new, does not", async () => {
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw()));
  await tenderCli("hub", "owner-token", "alice");
  const warned = async (...args: string[]) => (await tenderCli("agent", "new", "laptop", ...args)).err.split("\n").slice(1);
  expect(await warned()).toEqual([]);
  expect(await warned("--force")).toEqual(["WARN this code's token has no limits: if agent laptop was made with --interactive, --repos, --kinds or --labels, do not use it; run this again with those flags"]);
  for (const limit of [["--interactive"], ["--repos", "acme/web"], ["--kinds", "work"], ["--labels", "gpu"]]) expect(await warned("--force", ...limit)).toEqual([]);
}, CLI_TIMEOUT);

test("agent new and pool new save a --repos name in the config's spelling, merge the duplicates that makes, and keep an unconfigured one as typed", async () => {
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw({ repos: ["Acme/Web", "acme/Kit"] })));
  await tenderCli("hub", "owner-token", "alice");
  const typed = "acme/web,ACME/WEB,ACME/kit,Other/Repo,other/repo";
  const code = await tenderCli("agent", "new", "laptop", "--repos", typed);
  const secret = await tenderCli("pool", "new", "pods", "--max", "1", "--repos", typed);
  for (const r of [code, secret]) expect(r.err.split("\n").filter((l) => l.startsWith("WARN --repos"))).toEqual(["Other/Repo", "other/repo"].map((x) => `WARN --repos ${x} is not in this config's repos, so it is saved as typed and the hub compares it exactly`));
  const db = openHubDb(hubFile(await loadConfig(path(root, "tender.json"))));
  const tokens = [join(db, Date.now(), code.out), enroll(db, Date.now(), secret.out, "pod-a")];
  for (const { token } of tokens) expect(authenticate(db, Date.now(), token).scopes.repos).toEqual(["Acme/Web", "acme/Kit", "Other/Repo", "other/repo"]);
  db.close();
  // U+212A lowercases to an ASCII k.
  expect(await tenderCli("agent", "new", "kelvin", "--repos", "acme/\u212Ait")).toMatchObject({ code: 2, err: expect.stringContaining("--repos must be owner/repo") });
}, CLI_TIMEOUT);

test("agent revoke ends an agent's token, its claims' session tokens and its unused join code, and nobody else's; agent new lets it back in", () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const laptop = join(db, T0, newAgent(db, T0, "laptop"));
  const other = join(db, T0, newAgent(db, T0, "other")).token;
  const { tokenId } = authenticate(db, T0, laptop.token);
  db.run("INSERT INTO attempts (id, task_id, fence, agent_id, token_id, started_at) VALUES (7, 3, 2, ?, ?, ?)", [laptop.agentId, tokenId, T0]);
  const session = issue(db, T0, laptop.agentId, SESSION_LIFE, null, ALL, 7).token;
  expect(authenticate(db, T0, session).bound?.attemptId).toBe(7);
  const unused = newAgent(db, T0, "laptop", undefined, { force: true });

  expect(revokeTokensOf(db, T0, "agent", "Laptop")).toBe(1);
  for (const token of [laptop.token, session]) expect(refusal(() => authenticate(db, T0, token))).toBe("401 token_revoked");
  expect(refusal(() => join(db, T0, unused))).toBe("401 join_code_invalid");
  expect([authenticate(db, T0, other).kind, authenticate(db, T0, owner).kind]).toEqual(["agent", "human"]);
  expect(revokeTokensOf(db, T0, "agent", "laptop")).toBe(0);
  expect(join(db, T0, newAgent(db, T0, "laptop")).agentId).toBe(laptop.agentId);
});

test("a join that read its clock before an agent revoke cannot redeem the revoked code after it", () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  for (const revokedAt of [T0 + 5, T0 + JOIN_TTL]) {
    const code = newAgent(db, T0, "laptop");
    revokeTokensOf(db, revokedAt, "agent", "laptop");
    expect(refusal(() => join(db, T0 + 1, code))).toBe("401 join_code_invalid");
  }
});

test("a session token from before a revoke stays dead after its agent or owner gets a new token and renews the claim", () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const rejoin = { agent: () => join(db, T0, newAgent(db, T0, "worker")).token, human: () => ownerToken(db, T0, "nejc") };
  for (const [kind, name, first] of [["agent", "worker", rejoin.agent()], ["human", "nejc", owner]] as const) {
    const before = authenticate(db, T0, first);
    const { task } = propose(db, T0, 1, { repo: "acme/web", title: `for the ${kind}` });
    const held = claim(db, T0, before.identityId, task.id);
    const hold = { taskId: task.id, attemptId: held.attemptId, fence: held.fence };
    renew(db, T0, before.identityId, hold, before.tokenId);
    const session = issue(db, T0, before.identityId, SESSION_LIFE, null, ALL, held.attemptId).token;
    expect(authenticate(db, T0, session).bound).toEqual(hold);

    expect(revokeTokensOf(db, T0, kind, name)).toBe(1);
    const after = authenticate(db, T0, rejoin[kind]());
    renew(db, T0, after.identityId, hold, after.tokenId);
    expect(refusal(() => authenticate(db, T0, session))).toBe("401 token_revoked");
  }
});

test("agent revoke and hub revoke-owner work from the CLI, each on its own kind of name", async () => {
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw()));
  const said = async (...args: string[]) => {
    const { code, out, err } = await tenderCli(...args);
    return `${code} ${out}${err}`;
  };
  const tokens = [await tenderCli("hub", "owner-token", "alice"), await tenderCli("hub", "owner-token", "alice")].map((r) => r.out);
  await tenderCli("agent", "new", "laptop");
  await tenderCli("pool", "new", "cloud", "--max", "1");
  expect(await said("agent", "revoke", "laptop")).toBe("0 0 live tokens of agent laptop revoked, and any unused join code");
  expect(await said("agent", "revoke", "alice")).toBe("1 no agent alice");
  expect(await said("agent", "revoke", "cloud")).toBe("1 no agent cloud");
  expect(await said("hub", "revoke-owner", "laptop")).toBe("1 no owner laptop");
  expect(await said("hub", "revoke-owner", "alice")).toBe("0 2 live tokens of owner alice revoked");
  const db = openHubDb(path(root, "tender.db"));
  for (const token of tokens) expect(refusal(() => authenticate(db, Date.now(), token))).toBe("401 token_revoked");
  db.close();
}, CLI_TIMEOUT);

test("hub revoke-owner names the tracker users still linked to the owner, each with a command that ends the link", async () => {
  writeFileSync(path(onPath("gh"), "gh"), "#!/bin/sh\necho 99\n", { mode: 0o755 });
  writeFileSync(path(root, "tender.json"), JSON.stringify(raw()));
  let db = openHubDb(path(root, "tender.db"));
  for (const [name, user, trust] of [["alice", "583231", "owner"], ["alice", "42", "allowlisted"], ["alice", "43", "other"], ["bob", "44", "owner"]] as const) linkHuman(db, T0, name, "github", user, trust);
  db.close();
  const { code, err } = await tenderCli("hub", "revoke-owner", "alice");
  expect([code, err]).toEqual([0, ["0 live tokens of owner alice revoked", "github user 583231 is still linked to alice, trust owner; to end it: tender hub link alice github 583231 other", "github user 42 is still linked to alice, trust allowlisted; to end it: tender hub link alice github 42 other"].join("\n")]);
  for (const _ of ["first", "again"]) expect(await tenderCli("hub", "link", "alice", "github", "583231", "other")).toMatchObject({ code: 0, err: "github user 583231 is alice, trust other" });
  // Any other trust looks the user up, also one spelled like a linked id.
  expect(await tenderCli("hub", "link", "alice", "github", "42", "owner")).toMatchObject({ code: 0, err: "github user 42 (id 99) is alice, trust owner" });
  db = openHubDb(path(root, "tender.db"));
  expect(["583231", "42", "44"].map((u) => trustOf(db, "github", u))).toEqual(["other", "allowlisted", "owner"]);
  db.close();
}, CLI_TIMEOUT);

test("a join from a machine on another minor is refused before its code is used", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  const code = newAgent(db, T0, "claude");
  const api = hub(db, () => T0, [], undefined, { version: "0.30.2" });
  const joinAs = async (version?: string) => {
    const res = await api.fetch(new Request("http://hub/v1/join", { method: "POST", headers: version ? { "tender-version": version } : {}, body: JSON.stringify({ code }) }));
    return { status: res.status, body: await res.json() };
  };
  expect(await joinAs("0.29.9")).toMatchObject({ status: 409, body: { error: "version_skew", hub: "0.30.2" } });
  expect(await joinAs()).toMatchObject({ status: 409, body: { error: "version_skew" } });
  expect(await joinAs("0.30.7")).toMatchObject({ status: 200, body: { token: expect.any(String) } });
});
