import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { freeAreas, taken } from "../src/hub/areas";
import { answer, hold } from "../src/hub/asks";
import { authenticate, newAgent, ownerToken, join as redeem } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import type { Route } from "../src/hub/outbox";
import { report } from "../src/hub/presence";
import { status } from "../src/hub/status";
import { claim, findTask, propose, release } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { deliverEvent } from "../src/node/deliver";
import { tend } from "../src/node/link";
import { observe as nodeObserve, reportObserved } from "../src/node/observe";
import { hook, pull, register, reportPresence, ticketInbox } from "../src/node/registry";
import { hubLines } from "../src/ui/hub";
import { spawnRun } from "../src/run";
import { BARE, config, fakeIo, fast, root, useTempRoot, nodeStore } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const all = { repos: ["*"], actions: ["*"] };
const id = (db: Database, name: string) => db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE name = ?").get(name)!.id;

// Alice's and Bob's laptops on one hub, each with its own node.db, and a worker host of Bob's.
function hubOf() {
  const db = memoryDb();
  ownerToken(db, T0, "alice");
  ownerToken(db, T0, "bob");
  const tokens = {
    a: redeem(db, T0, newAgent(db, T0, "alice-laptop", "alice", { interactive: true })).token,
    b: redeem(db, T0, newAgent(db, T0, "bob-laptop", "bob", { interactive: true })).token,
    w: redeem(db, T0, newAgent(db, T0, "bob-cloud", "bob")).token,
  };
  const task = (title: string, who = "alice") => propose(db, T0, id(db, who), { repo: "acme/web", title }).task.id;
  let now = T0;
  const api = hub(db, () => now);
  const post = async (who: string, path: string, body: object) => expect((await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${tokens[who as keyof typeof tokens] ?? who}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).status).toBe(200);
  const send = (who: string, sessions: object[]) => post(who, "/v1/scopes/observed", { sessions, partial: true });
  const notices = () => db.query<{ subject_id: number; actor_id: number; data: string }, []>("SELECT subject_id, actor_id, data FROM events WHERE kind = 'task.overlap' ORDER BY id").all().map((e) => ({ subject: e.subject_id, actor: e.actor_id, ...JSON.parse(e.data) }));
  const nodes = new Map<string, Database>();
  const node = (who: keyof typeof tokens) => {
    if (!nodes.has(who)) {
      mkdirSync(join(root, who), { recursive: true });
      nodes.set(who, nodeStore(join(root, who, NODE_DB)));
    }
    return nodes.get(who)!;
  };
  const session = (who: keyof typeof tokens, sid: string, task: number | null, mode = "default") => {
    register(node(who), T0, { cli: "claude", id: sid, address: null, repo: "acme/web", mode });
    node(who).run("UPDATE sessions SET task = ? WHERE id = ?", [task === null ? null : `T-${task}`, sid]);
  };
  // Each node reads the whole feed again into an empty inbox.
  const inboxes = async (who: keyof typeof tokens) => {
    const d = node(who);
    for (const t of ["inbox", "held", "ticket_inbox"]) d.run(`DELETE FROM ${t}`);
    for (const e of feed(db, authenticate(db, T0, tokens[who]), 0).events) await deliverEvent(d, {}, e, () => {});
    const rows = (t: string, k: string) => d.query<{ k: string; text: string }, []>(`SELECT ${k} AS k, text FROM ${t} ORDER BY seq`).all();
    return { inbox: rows("inbox", "session"), held: rows("held", "session"), tickets: rows("ticket_inbox", "ticket") };
  };
  return { db, task, post, send, notices, session, inboxes, node, tokens, later: (ms: number) => (now += ms) };
}

test("a report is matched quickly against any declared glob, near misses and long runs of slashes included", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  await h.post("w", `/v1/tasks/T-${t1}/claim`, { paths: ["src/*a*a*a*b", "src/**/**/**/**/**/**/**/**/**/**/**/**/b", ...Array.from({ length: 98 }, (_, i) => `src${i}/**`)] });
  const report = (paths: string[]) => fast(() => h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths }]));
  await report([`src/${"a".repeat(500)}`]);
  await report([`src/${"a/".repeat(24)}a`]);
  await report(Array.from({ length: 50 }, (_, i) => `x${i}${"/".repeat(1000)}y/`));
  expect(h.notices()).toEqual([]);
  await report([`src/${"a".repeat(500)}b`]);
  expect(h.notices().map((n) => [n.with, n.files, n.dirs])).toContainEqual([`T-${t1}`, "1", ["src/"]]);
});

test("a full report is compared quickly however its paths repeat, nest or meet declared globs, with the overlaps of one entry a path", async () => {
  const report = async (paths: string[], claims: string[] = []) => {
    const h = hubOf();
    const tasks = [h.task("login"), h.task("signup", "bob")];
    for (let k = 0; claims.length && k < 8; k++) await h.post("w", `/v1/tasks/T-${h.task(`held ${k}`)}/claim`, { paths: claims, mode: "shared" });
    await fast(() => h.send("b", Array.from({ length: 100 }, (_, s) => ({ repo: "acme/web", session_ref: `claude:s${s}`, task: `T-${tasks[s % 2]}`, paths }))));
    const by = h.notices().filter((n) => n.session === "claude:s0");
    return { rows: h.db.query<{ paths: string }, []>("SELECT DISTINCT paths FROM areas WHERE source = 'observed'").all().map((r) => JSON.parse(r.paths)), by: by.map((n) => [n.with, n.files, n.dirs, n.tops]) };
  };
  expect(await report([...Array(98).fill("a"), "A", "a"])).toEqual({ rows: [["/a", "/A"]], by: [["T-2", "2", ["./"], ["./"]]] });
  const nested = Array.from({ length: 27 }, (_, i) => "a/".repeat(i + 1));
  expect((await report([...nested, "a/a/x.ts"])).by).toEqual([["T-2", "1", ["a/a/", "a/", "a/a/a/"], ["a/"]]]);
  const dirs = Array.from({ length: 30 }, (_, i) => `src/d${i}/`);
  expect((await report(dirs, [...Array.from({ length: 99 }, (_, i) => `z/${i}/a`), "src/d7/*.ts"])).by).toEqual([["T-2", null, ["src/d0/", "src/d1/", "src/d10/"], ["src/"]], ...Array.from({ length: 8 }, (_, k) => [`T-${k + 3}`, null, ["src/d7/"], ["src/"]])]);
});

test("a report over 80,000 characters or 3,000 paths is cut in its largest sessions only, and is fast against wide claims", async () => {
  const h = hubOf();
  const t = h.task("login");
  const wide = ["z", ...Array.from({ length: 16 }, (_, i) => `**/*a*${"a".repeat(230)}${i}`)];
  for (let k = 0; k < 8; k++) await h.post("w", `/v1/tasks/T-${h.task(`held ${k}`)}/claim`, { paths: wide, mode: "shared" });
  const entry = (s: number, paths: string[]) => ({ repo: "acme/web", session_ref: `claude:s${s}`, task: `T-${t}`, paths });
  const files = (s: number) => Array.from({ length: 100 }, (_, i) => `${i % 2 ? "src" : "lib"}/${"a".repeat(80)}${s}/${i}`);
  const share = ["docs/a.md", `docs/${"b".repeat(395)}`, `docs/${"c".repeat(386)}`];
  expect(share.join("")).toHaveLength(800);
  const tops = Array.from({ length: 16 }, (_, i) => `${"d".repeat(100)}${i}/x`);
  const big = Array.from({ length: 97 }, (_, s) => entry(s, files(s)));
  const rows = () => h.db.query<{ ref: string; paths: string; truncated: number | null }, []>("SELECT session_ref AS ref, paths, truncated FROM areas WHERE source = 'observed' ORDER BY id").all().map((r) => [r.ref, JSON.parse(r.paths), r.truncated]);
  const stored = [...big.map((b) => [b.session_ref, ["/lib/", "/src/"], 2]), ["claude:s97", share.map((p) => `/${p}`), null], ["claude:s98", ["/**"], 2], ["claude:s99", ["/README.md"], null]];
  const sessions = [...big, entry(97, share), entry(98, tops), entry(99, ["README.md"])];
  await fast(() => h.send("b", sessions));
  expect(rows()).toEqual(stored);
  await fast(() => h.send("b", sessions.toReversed()));
  expect(rows()).toEqual(stored.toReversed());
  const short = (n: number, dir: string) => Array.from({ length: n }, (_, i) => `${dir}${i}`);
  const many = Array.from({ length: 98 }, (_, s) => entry(s, ["a/", ...short(99, `a/${s}/`)]));
  await fast(() => h.send("b", [...many, entry(98, short(30, "b/")), entry(99, short(31, "c"))]));
  expect(rows()).toEqual([...many.map((m) => [m.session_ref, ["/a/"], 2]), ["claude:s98", short(30, "/b/"), null], ["claude:s99", ["/**"], 2]]);
  await h.send("b", [entry(1, files(1)), entry(98, tops)]);
  expect(rows()).toEqual([["claude:s1", files(1).map((p) => `/${p}`), null], ["claude:s98", tops.map((p) => `/${p}`), null]]);
});

test("in a report over the size limit, sessions left exact keep their count, one the hub cut has none, and one its node cut stays 100+", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  const entry = (s: string, task: number, paths: string[], more = {}) => ({ repo: "acme/web", session_ref: `claude:${s}`, task: `T-${task}`, paths, ...more });
  const long = (dir: string) => Array.from({ length: 32 }, (_, i) => `${dir}/${"a".repeat(1000)}${i}`);
  const fill = ["c", "d", "e", "f"].map((s) => entry(s, t1, long(s)));
  const sessions = [entry("one", t1, ["src/a.ts", "x.ts"]), entry("two", t2, ["src/a.ts"]), entry("cut", t1, [...long("web"), "lib/a.ts"]), entry("by-node", t1, long("docs"), { truncated: true }), entry("three", h.task("other"), ["lib/a.ts", "x.ts"]), entry("four", h.task("fourth"), ["docs/a.md"])];
  await h.send("b", [...sessions, ...fill]);
  const told = h.notices().map((n) => [n.session, n.with, n.files, n.dirs]);
  expect(told).toContainEqual(["claude:two", `T-${t1}`, "1", ["src/"]]);
  expect(told).toContainEqual(["claude:one", `T-${t2}`, "1", ["src/"]]);
  expect(told).toContainEqual(["claude:cut", "T-3", null, ["lib/"]]);
  expect(told).toContainEqual(["claude:three", `T-${t1}`, null, ["lib/", "./"]]);
  expect(told).toContainEqual(["claude:four", `T-${t1}`, "100+", ["docs/"]]);
});

test("two laptops changing the same auth file on different tasks each get exactly one notice, only the sessions that overlap", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  h.session("a", "s1", t1);
  h.session("a", "s4", t1);
  h.session("b", "s2", t2);
  const s1 = { repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/login.ts", "README.md"] };
  const s4 = { repo: "acme/web", session_ref: "claude:s4", task: `T-${t1}`, paths: ["docs/guide.md"] };
  const s2 = { repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/auth/login.ts"] };
  await h.send("a", [s1, s4]);
  await h.send("b", [s2]);
  for (let i = 0; i < 2; i++) await h.send("a", [s1, s4]), await h.send("b", [s2]);
  const a = await h.inboxes("a");
  const b = await h.inboxes("b");
  expect(a.inbox.map((m) => m.k)).toEqual(["s1"]);
  expect(a.inbox[0]!.text).toContain(`T-${t2} (bob) overlaps your changes on 1 file: src/auth/`);
  expect(a.inbox[0]!.text).toContain('from="bob-laptop via bob" trust="cloud-agent"');
  expect(b.inbox.map((m) => m.k)).toEqual(["s2"]);
  expect(b.inbox[0]!.text).toContain(`T-${t1} (alice) overlaps your changes on 1 file: src/auth/`);

  // A third session linked to the same task hears of it itself; Bob already heard of that task there.
  h.session("a", "s3", t1);
  await h.send("a", [s1, s4, { ...s1, session_ref: "claude:s3" }]);
  await h.send("b", [s2]);
  expect((await h.inboxes("a")).inbox.map((m) => m.k)).toEqual(["s1", "s3"]);
  expect((await h.inboxes("b")).inbox.map((m) => m.k)).toEqual(["s2"]);
});

test("a session with no task gets its own copy, and binding it later to a task does not notify either side again", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  h.session("a", "s1", null);
  h.session("b", "s2", t2);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", paths: ["src/a.ts"] }]);
  expect((await h.inboxes("a")).inbox.map((m) => m.k)).toEqual(["s1"]);
  expect((await h.inboxes("b")).inbox[0]!.text).toContain("a session with no task (alice) overlaps your changes");
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  expect(h.notices()).toHaveLength(2);
  expect(JSON.stringify(feed(h.db, authenticate(h.db, T0, h.tokens.b), 0).events)).not.toMatch(/claude:s1|alice-laptop\//);
  expect(JSON.stringify(feed(h.db, authenticate(h.db, T0, h.tokens.a), 0).events)).not.toMatch(/claude:s2|bob-laptop\//);
});

test("a new top-level directory re-notifies, dropping one does not", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts", "lib/b.ts"] }]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  expect(h.notices().map((n) => n.tops)).toEqual([["src/"], ["src/"]]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts", "lib/b.ts"] }]);
  expect(h.notices().map((n) => n.tops)).toEqual([["src/"], ["src/"], ["lib/", "src/"], ["lib/", "src/"]]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["lib/b.ts"] }]);
  expect(h.notices()).toHaveLength(4);
});

test("a report cut to directories counts 100+ whichever laptop reports first", async () => {
  for (const order of [["a", "b"], ["b", "a"]] as const) {
    const h = hubOf();
    const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
    const reports = { a: [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/", "docs/"], truncated: true }], b: [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/auth/a.ts"] }] };
    for (const who of [...order, ...order]) await h.send(who, reports[who]);
    expect(h.notices().map((n) => [n.files, n.dirs])).toEqual([
      ["100+", ["src/", "src/auth/"]],
      ["100+", ["src/", "src/auth/"]],
    ]);
  }
});

test("a declared worker area matches by its globs, ** included, and reaches the worker's ticket; a ** fallback report is skipped", async () => {
  const h = hubOf();
  const [mine, md, everything] = [h.task("mine"), h.task("md", "bob"), h.task("all", "bob")];
  const cloud = id(h.db, "bob-cloud");
  claim(h.db, T0, cloud, md, { area: { paths: ["src/*.md"], mode: "shared" } });
  h.session("a", "s1", mine);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${mine}`, paths: ["src/auth/login.ts"] }]);
  expect(h.notices()).toEqual([]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${mine}`, paths: ["src/auth/login.ts", "src/README.md"] }]);
  expect(h.notices().map((n) => [n.task, n.session, n.files, n.dirs])).toEqual([
    [`T-${mine}`, "claude:s1", "1", ["src/"]],
    [`T-${md}`, undefined, "1", ["src/"]],
  ]);

  const held = claim(h.db, T0, cloud, everything, { area: { paths: ["**"], mode: "shared" } }) as { attemptId: number };
  h.node("w").run("INSERT INTO attempts VALUES ('acme/web', 'gh-9', ?, ?, 1, 'held', NULL, NULL)", [`T-${everything}`, held.attemptId]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${mine}`, paths: ["src/auth/login.ts", "src/README.md"] }]);
  expect(h.notices().slice(2).map((n) => [n.task, n.session, n.files])).toEqual([
    [`T-${mine}`, "claude:s1", "2"],
    [`T-${everything}`, undefined, "2"],
  ]);
  // The worker's status shows the laptop's paths but not its task or human.
  const tickets = (await h.inboxes("w")).tickets;
  expect(tickets).toEqual([{ k: "gh-9", text: expect.stringContaining('from="alice-laptop" trust="cloud-agent"') }]);
  expect(tickets[0]!.text).toContain(">a session overlaps your changes on 2 files: src/");
  expect(tickets[0]!.text).not.toMatch(new RegExp(`T-${mine}\\b|\\(alice\\)`));

  const g = hubOf();
  const [x, y] = [g.task("x"), g.task("y", "bob")];
  await g.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${y}`, paths: ["**"] }]);
  await g.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${x}`, paths: ["src/a.ts"] }]);
  await g.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${y}`, paths: ["**"] }]);
  expect(g.notices()).toEqual([]);
});

test("another human's notice is held in a bypass session; a notice about the same human's other session is not", async () => {
  const h = hubOf();
  const [t1, t2, t3] = [h.task("login"), h.task("signup", "bob"), h.task("logout")];
  h.session("a", "s1", t1, "bypassPermissions");
  h.session("a", "s3", t3, "bypassPermissions");
  h.session("b", "s2", t2);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts", "lib/x.ts"] }, { repo: "acme/web", session_ref: "claude:s3", task: `T-${t3}`, paths: ["lib/x.ts"] }]);
  const a = await h.inboxes("a");
  expect(a.held.map((m) => m.k)).toEqual(["s1"]);
  expect(a.held[0]!.text).toContain('from="bob-laptop via bob" trust="cloud-agent"');
  expect(a.inbox.map((m) => m.k).sort()).toEqual(["s1", "s3"]);
  expect(a.inbox.every((m) => m.text.includes('from="alice-laptop via alice" trust="local-agent"'))).toBe(true);
  expect(h.notices().find((n) => n.with === `T-${t2}`)!.actor).toBe(id(h.db, "bob-laptop"));
});

test("an observed task never counts as that task's area, so scope_conflict is unchanged; status lists the caller's overlaps", async () => {
  const h = hubOf();
  const [mine, theirs, next] = [h.task("mine"), h.task("theirs", "bob"), h.task("next")];
  const cloud = id(h.db, "bob-cloud");
  const repoId = findTask(h.db, `T-${mine}`)!.repo_id;
  claim(h.db, T0, cloud, theirs, { area: { paths: ["src/auth/**"], mode: "exclusive" } });
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${mine}`, paths: ["src/auth/x.ts", "docs/a.md"] }]);
  expect(taken(h.db, T0, repoId, next).map((t) => t.task)).toEqual([theirs]);
  expect(() => claim(h.db, T0, cloud, next, { area: { paths: ["docs/**"], mode: "exclusive" } })).toThrow("overlaps changes in a session on alice-laptop");
  tx(h.db, () => freeAreas(h.db, T0, mine));
  expect(h.db.query("SELECT released_at FROM areas WHERE source = 'observed'").get()).toEqual({ released_at: null });

  const s = status(h.db, T0, { identityId: id(h.db, "alice"), scopes: all }, new Set());
  expect(s.overlaps).toEqual([{ session: "claude:s1", repo: "acme/web", task: `T-${mine}`, other: `T-${theirs}`, by: "bob", files: "1", dirs: ["src/auth/"] }]);
  expect(status(h.db, T0, { identityId: id(h.db, "alice"), scopes: { repos: ["acme/api"], actions: ["*"] } }, new Set()).overlaps).toBeUndefined();
  expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps).toBeUndefined();
  expect(hubLines("http://hub", s).at(-1)).toBe(`overlap acme/web  claude:s1  T-${mine} ~ T-${theirs} (bob)  1 files  src/auth/`);
});

test("a task outside the entry's repo is dropped", async () => {
  const h = hubOf();
  h.task("here");
  const other = propose(h.db, T0, id(h.db, "alice"), { repo: "acme/api", title: "elsewhere" }).task.id;
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${other}`, paths: ["lib/x.ts"] }]);
  expect(h.db.query("SELECT observed_task FROM areas WHERE session_ref = 'claude:s1'").get()).toEqual({ observed_task: null });
});

test("the node reports each shared session's ref and task, a held worker clone's task, and nothing of a private session", async () => {
  const d = nodeStore(join(root, NODE_DB));
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), sandbox: "none" }], ...BARE });
  mkdirSync(join(root, "acme/web", "gh-1", ".git"), { recursive: true });
  d.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-7', 1, 1, 'held', NULL, NULL)");
  for (const sid of ["s1", "s2", "big"]) register(d, T0, { cli: "claude", id: sid, address: null, repo: "acme/web", mode: null, cwd: `/w/${sid}` });
  d.run("UPDATE sessions SET task = 'T-3' WHERE id = 's1'");
  d.run("UPDATE sessions SET share = 'private' WHERE id = 's2'");
  const f = fakeIo((argv) => (argv.join(" ").includes("diff --name-only") ? { out: "" } : { out: argv.join(" ").includes("/w/big") ? Array.from({ length: 150 }, (_, i) => ` M d/f${i}.ts\0`).join("") : " M src/x.ts\0" }));
  expect(await nodeObserve(cfg, f.io, d, undefined, true)).toEqual([
    { repo: "acme/web", paths: ["src/x.ts"], session_ref: "claude:s1", task: "T-3" },
    { repo: "acme/web", paths: ["d/"], session_ref: "claude:big", truncated: true },
    { repo: "acme/web", paths: ["src/x.ts"], task: "T-7", attempt: 1 },
  ]);
  expect(await nodeObserve(cfg, f.io, d)).toEqual([
    { repo: "acme/web", paths: ["src/x.ts"] },
    { repo: "acme/web", paths: ["d/"] },
    { repo: "acme/web", paths: ["src/x.ts"] },
  ]);
});

test("a repeated report with commas or astral characters in a directory name tells nobody twice", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  const a = [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["examples,fixtures/input.ts", "📦/input.ts"] }];
  const b = [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["examples,fixtures/input.ts", "📦/input.ts"] }];
  for (let i = 0; i < 3; i++) await h.send("a", a), await h.send("b", b);
  expect(h.notices().map((n) => n.tops)).toEqual([
    ["examples,fixtures/", "📦/"],
    ["examples,fixtures/", "📦/"],
  ]);
});

test("an interactive claim's declared area overlaps another task's edits, and its session hears of it", async () => {
  const h = hubOf();
  const t1 = h.task("login");
  const t2 = propose(h.db, T0, id(h.db, "bob"), { repo: "acme/web", title: "signup", reservedFor: id(h.db, "bob") }).task.id;
  const won = claim(h.db, T0, id(h.db, "bob-laptop"), t2, { reservedOnly: true, area: { paths: ["src/**"], mode: "shared" }, session: true }) as { attemptId: number };
  tx(h.db, () => report(h.db, T0, id(h.db, "bob-laptop"), [{ ref: "claude:s2", state: "idle", taskId: t2, attemptId: won.attemptId }]));
  h.session("a", "s1", t1);
  h.session("b", "s2", t2);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  expect(h.notices().map((n) => [n.subject, n.session, n.with])).toEqual([
    [id(h.db, "alice-laptop"), "claude:s1", `T-${t2}`],
    [id(h.db, "bob-laptop"), "claude:s2", `T-${t1}`],
  ]);
  expect((await h.inboxes("b")).inbox.map((m) => m.k)).toEqual(["s2"]);
  // Bob's checkout is clean: only the claim puts his session in the overlap.
  expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps).toEqual([{ session: "claude:s2", repo: "acme/web", task: `T-${t2}`, other: `T-${t1}`, by: "alice", files: "1", dirs: ["src/"] }]);
});

test("a session is never told it overlaps the interactive claim it held, once its presence no longer names that claim", async () => {
  for (const unboundFirst of [true, false]) {
    const h = hubOf();
    const t2 = propose(h.db, T0, id(h.db, "bob"), { repo: "acme/web", title: "signup", reservedFor: id(h.db, "bob") }).task.id;
    const won = claim(h.db, T0, id(h.db, "bob-laptop"), t2, { reservedOnly: true, area: { paths: ["src/**"], mode: "exclusive" }, session: true }) as { attemptId: number };
    await h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle", task: `T-${t2}`, attempt_id: won.attemptId }] });
    h.later(60_000);
    // The claim went to review and the node unbound the session: presence and paths may reach the hub in either order.
    if (unboundFirst) await h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle" }] });
    await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", paths: ["src/a.ts"] }]);
    expect(h.notices()).toEqual([]);
    expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps).toBeUndefined();
  }
});

test("a clean claim's session hears of an overlap whether its presence arrives before or after the edit", async () => {
  for (const presenceFirst of [true, false]) {
    const h = hubOf();
    const t1 = h.task("login");
    const t2 = propose(h.db, T0, id(h.db, "bob"), { repo: "acme/web", title: "signup", reservedFor: id(h.db, "bob") }).task.id;
    const won = claim(h.db, T0, id(h.db, "bob-laptop"), t2, { reservedOnly: true, area: { paths: ["src/**"], mode: "shared" }, session: true }) as { attemptId: number };
    const presence = () => h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle", task: `T-${t2}`, attempt_id: won.attemptId }] });
    if (presenceFirst) await presence();
    await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
    if (!presenceFirst) await presence();
    await h.send("b", []);
    await presence();
    expect(h.notices().map((n) => n.subject).sort()).toEqual([id(h.db, "alice-laptop"), id(h.db, "bob-laptop")].sort());
  }
});

test("a session that went private gets no notice, nor one its owner releases later", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  h.session("a", "s1", t1);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  h.node("a").run("UPDATE sessions SET share = 'private' WHERE id = 's1'");
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  expect(h.notices()).toHaveLength(2);
  expect((await h.inboxes("a")).inbox).toEqual([]);
  const text = `<hub-message from="bob-laptop via bob" trust="cloud-agent" task="T-${t1}" kind="overlap">T-${t2} (bob) overlaps your changes on 1 file: src/</hub-message>`;
  await deliverEvent(h.node("a"), {}, { id: 99, at: "", kind: "hold.released", actor_id: null, subject_type: "identity", subject_id: id(h.db, "alice-laptop"), payload: { ask_id: 1, session: "claude:s1", text } }, () => {});
  expect(pull(h.node("a"), "claude", "s1")).toEqual([]);
});

test("a notice queued while shared is not pulled by the hook once the session went private", async () => {
  const g = hubOf();
  const [x, y] = [g.task("x"), g.task("y", "bob")];
  g.session("a", "s1", x);
  await g.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${x}`, paths: ["src/a.ts"] }]);
  await g.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${y}`, paths: ["src/a.ts"] }]);
  expect((await g.inboxes("a")).inbox.map((m) => m.k)).toEqual(["s1"]);
  g.node("a").run("UPDATE sessions SET share = 'private' WHERE id = 's1'");
  expect(hook(g.node("a"), T0, "claude", { session_id: "s1", hook_event_name: "Stop" })).toBe("");
  expect(g.node("a").query("SELECT count(*) AS n FROM inbox").get()).toEqual({ n: 0 });
});

test("a node re-joined with narrower repos no longer reads overlap events of a repo it lost", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  const overlapsSeen = (token: string) => feed(h.db, authenticate(h.db, T0, token), 0).events.filter((e) => e.kind === "task.overlap").length;
  expect(overlapsSeen(h.tokens.a)).toBe(1);
  propose(h.db, T0, id(h.db, "alice"), { repo: "acme/api", title: "elsewhere" });
  const narrow = redeem(h.db, T0, newAgent(h.db, T0, "alice-laptop", "alice", { force: true, interactive: true, repos: ["acme/api"] })).token;
  expect(overlapsSeen(narrow)).toBe(0);
});

test("the same resumed session ref on two nodes: each node delivers only its own notice", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  h.session("a", "same", t1);
  h.session("b", "same", t2);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:same", task: `T-${t1}`, paths: ["src/a.ts"] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:same", task: `T-${t2}`, paths: ["src/a.ts"] }]);
  const a = (await h.inboxes("a")).inbox;
  expect(a).toHaveLength(1);
  expect(a[0]!.text).toContain(`T-${t2} (bob) overlaps`);
  const b = (await h.inboxes("b")).inbox;
  expect(b).toHaveLength(1);
  expect(b[0]!.text).toContain(`T-${t1} (alice) overlaps`);
});

test("a directory entry is not counted as a file", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("signup", "bob")];
  h.session("a", "s1", t1);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/new/"] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/new/a.ts"] }]);
  expect(h.notices().map((n) => n.files)).toEqual(["1", "1"]);
  const g = hubOf();
  const [x, y] = [g.task("x"), g.task("y", "bob")];
  g.session("a", "s1", x);
  await g.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${x}`, paths: ["src/new/"] }]);
  await g.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${y}`, paths: ["src/new/"] }]);
  expect(g.notices().map((n) => n.files)).toEqual([null, null]);
  expect((await g.inboxes("a")).inbox[0]!.text).toContain(`T-${y} (bob) overlaps your changes in src/new/<`);
});

test("an owner's release of a held overlap is scoped to the repo too", async () => {
  const h = hubOf();
  const t1 = h.task("login");
  const { ask_id } = hold(h.db, T0, id(h.db, "alice-laptop"), t1, "claude:s1", `<hub-message from="bob-laptop via bob" trust="cloud-agent" task="T-${t1}" kind="overlap">x</hub-message>`);
  propose(h.db, T0, id(h.db, "alice"), { repo: "acme/api", title: "elsewhere" });
  const narrow = redeem(h.db, T0, newAgent(h.db, T0, "alice-laptop", "alice", { force: true, interactive: true, repos: ["acme/api"] })).token;
  answer(h.db, T0, id(h.db, "alice"), ask_id);
  expect(h.db.query("SELECT repo FROM events WHERE kind = 'hold.released'").get()).toEqual({ repo: "acme/web" });
  expect(feed(h.db, authenticate(h.db, T0, narrow), 0).events.filter((e) => e.kind === "hold.released")).toEqual([]);
});

test("a session that switches to a claimed task overlaps under the claim's task, not its older report's", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("billing", "bob")];
  const t3 = propose(h.db, T0, id(h.db, "bob"), { repo: "acme/web", title: "auth", reservedFor: id(h.db, "bob") }).task.id;
  h.session("a", "s1", t1);
  h.session("b", "s2", t3);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/billing/x.ts"] }]);
  expect(h.notices()).toEqual([]);
  const won = claim(h.db, T0, id(h.db, "bob-laptop"), t3, { reservedOnly: true, area: { paths: ["src/auth/**"], mode: "shared" }, session: true }) as { attemptId: number };
  await h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle", task: `T-${t3}`, attempt_id: won.attemptId }] });
  const named = () => h.notices().map((n) => [n.subject, n.task, n.with]);
  expect(named()).toEqual([
    [id(h.db, "alice-laptop"), `T-${t1}`, `T-${t3}`],
    [id(h.db, "bob-laptop"), `T-${t3}`, `T-${t1}`],
  ]);
  expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps?.map((o) => [o.task, o.other])).toEqual([[`T-${t3}`, `T-${t1}`]]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t3}`, paths: ["src/billing/x.ts"] }]);
  expect(h.notices()).toHaveLength(2);
});

test("a claim without an area still moves its session's overlaps to the claimed task", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("old", "bob")];
  const t3 = propose(h.db, T0, id(h.db, "bob"), { repo: "acme/web", title: "auth", reservedFor: id(h.db, "bob") }).task.id;
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t2}`, paths: ["src/auth/a.ts"] }]);
  const won = claim(h.db, T0, id(h.db, "bob-laptop"), t3, { reservedOnly: true, session: true }) as { attemptId: number };
  await h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle", task: `T-${t3}`, attempt_id: won.attemptId }] });
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
  expect(h.notices()).toEqual([]);
  expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps).toBeUndefined();
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t3}`, paths: ["src/auth/a.ts"] }]);
  expect(h.notices().map((n) => [n.task, n.with])).toEqual([
    [`T-${t1}`, `T-${t3}`],
    [`T-${t3}`, `T-${t1}`],
  ]);
  expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps?.map((o) => [o.task, o.other])).toEqual([[`T-${t3}`, `T-${t1}`]]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${t3}`, paths: ["src/auth/a.ts"] }]);
  expect(h.notices()).toHaveLength(2);
});

test("a worker handoff tells the task's current worker, not the one that released it", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("auth", "bob")];
  const worker = (name: string) => redeem(h.db, T0, newAgent(h.db, T0, name, "bob")).token;
  const [oldCloud, newCloud] = [worker("old-cloud"), worker("new-cloud")];
  const first = claim(h.db, T0, id(h.db, "old-cloud"), t2) as { attemptId: number; fence: number };
  await h.send(oldCloud, [{ repo: "acme/web", task: `T-${t2}`, attempt: first.attemptId, paths: ["src/auth/a.ts"] }]);
  release(h.db, T0, id(h.db, "old-cloud"), { taskId: t2, attemptId: first.attemptId, fence: first.fence, reason: "handoff" });
  const second = claim(h.db, T0, id(h.db, "new-cloud"), t2) as { attemptId: number };
  await h.send(newCloud, [{ repo: "acme/web", task: `T-${t2}`, attempt: second.attemptId, paths: ["src/auth/a.ts"] }]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
  expect(h.notices().map((n) => [n.subject, n.from ?? null])).toEqual([
    [id(h.db, "alice-laptop"), "new-cloud via bob"],
    [id(h.db, "new-cloud"), "alice-laptop"],
  ]);
  const seen = (token: string) => feed(h.db, authenticate(h.db, T0, token), 0).events.filter((e) => e.kind === "task.overlap").length;
  expect([seen(oldCloud), seen(newCloud)]).toEqual([0, 1]);
});

test("a link-only task switch overlaps under the newer report's task, in either report order", async () => {
  for (const presenceNewer of [true, false]) {
    const h = hubOf();
    const [t1, t2, t3] = [h.task("login"), h.task("old", "bob"), h.task("new")];
    const paths = (task: number) => h.send("b", [{ repo: "acme/web", session_ref: "claude:s2", task: `T-${task}`, paths: ["src/auth/a.ts"] }]);
    const presence = (task: number) => h.post("b", "/v1/presence", { sessions: [{ session_ref: "claude:s2", state: "idle", task: `T-${task}` }] });
    if (presenceNewer) await paths(t2), h.later(60_000), await presence(t3);
    else await presence(t2), h.later(60_000), await paths(t3);
    await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
    const named = () => h.notices().map((n) => [n.task, n.with]);
    if (presenceNewer) {
      expect(named()).toEqual([]);
      expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps).toBeUndefined();
      h.later(60_000);
      await paths(t3);
    }
    expect(named()).toEqual([
      [`T-${t1}`, `T-${t3}`],
      [`T-${t3}`, `T-${t1}`],
    ]);
    expect(status(h.db, T0, { identityId: id(h.db, "bob"), scopes: all }, new Set()).overlaps?.map((o) => [o.task, o.other])).toEqual([[`T-${t3}`, `T-${t1}`]]);
    h.later(60_000);
    await presence(t3);
    await paths(t3);
    expect(h.notices()).toHaveLength(2);
  }
});

test("a same-host reclaim neither overlaps on its previous attempt's paths nor delivers that attempt's notices", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("auth", "bob")];
  const cloud = id(h.db, "bob-cloud");
  const first = claim(h.db, T0, cloud, t2) as { attemptId: number; fence: number };
  const report = (attempt: number, path: string) => h.send("w", [{ repo: "acme/web", task: `T-${t2}`, attempt, paths: [path] }]);
  const alice = () => h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
  h.node("w").run("INSERT INTO attempts VALUES ('acme/web', 'gh-9', ?, ?, 1, 'held', NULL, NULL)", [`T-${t2}`, first.attemptId]);
  await report(first.attemptId, "src/auth/a.ts");
  await alice();
  expect(h.notices().map((n) => [n.subject, n.attempt])).toEqual([
    [id(h.db, "alice-laptop"), undefined],
    [cloud, first.attemptId],
  ]);

  release(h.db, T0, cloud, { taskId: t2, attemptId: first.attemptId, fence: first.fence, reason: "retry" });
  const second = claim(h.db, T0, cloud, t2) as { attemptId: number };
  h.node("w").run("INSERT OR REPLACE INTO attempts VALUES ('acme/web', 'gh-9', ?, ?, 2, 'held', NULL, NULL)", [`T-${t2}`, second.attemptId]);
  // The node's claim row moved on before it read the feed: attempt 1's notice is not attempt 2's.
  expect((await h.inboxes("w")).tickets).toEqual([]);
  await alice();
  expect(h.notices()).toHaveLength(2);
  await report(second.attemptId, "src/billing/b.ts");
  await alice();
  expect(h.notices()).toHaveLength(2);
  await report(second.attemptId, "src/auth/a.ts");
  expect(h.notices().slice(2).map((n) => [n.subject, n.attempt])).toEqual([[cloud, second.attemptId]]);
  expect((await h.inboxes("w")).tickets).toEqual([{ k: "gh-9", text: expect.stringContaining('kind="overlap">a session overlaps your changes on 1 file: src/auth/') }]);
});

test("a session that moves to another task while its paths are read reports them with no task, so no notice names the old one", async () => {
  let clock = T0;
  const db = memoryDb();
  ownerToken(db, T0, "bob");
  ownerToken(db, T0, "eve");
  const eve = id(db, "eve");
  const laptop = redeem(db, T0, newAgent(db, T0, "bob-laptop", "bob", { interactive: true })).token;
  const other = redeem(db, T0, newAgent(db, T0, "eve-laptop", "eve", { interactive: true })).token;
  const eng: Route = (system, ref) => (system === "linear" && ref.startsWith("ENG-") ? ({ tracker: {}, ticket: {} } as ReturnType<Route>) : undefined);
  const api = hub(db, () => clock, [], () => {}, { route: eng });
  const t1 = propose(db, T0, eve, { repo: "acme/web", title: "login" }).task.id;
  for (const n of [1, 2]) propose(db, T0, eve, { repo: "acme/web", title: `ticket ${n}`, refs: [{ system: "linear", externalId: `ENG-${n}`, kind: "ticket" }], reservedFor: eve });
  const project = join(root, "web");
  mkdirSync(join(project, "src", "auth"), { recursive: true });
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-C", project, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a]).exitCode).toBe(0);
  writeFileSync(join(project, "src", "auth", "a.ts"), "a\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  git("switch", "-qc", "eng-1-old");
  writeFileSync(join(project, "src", "auth", "a.ts"), "b\n");
  writeFileSync(join(root, "token"), laptop);
  const node = { hub: "http://hub", tokenFile: join(root, "token") };
  const d = nodeStore(join(root, NODE_DB));
  register(d, T0, { cli: "claude", id: "s", address: null, repo: "acme/web", mode: "default", cwd: project });
  // The next `git status` waits until the test lets it finish.
  let pause: { reached: () => void; go: Promise<void> } | undefined;
  const io = {
    run: async (...a: Parameters<typeof spawnRun>) => {
      const p = pause;
      if (p && a[0].includes("status")) (pause = undefined), p.reached(), await p.go;
      return spawnRun(...a);
    },
    fetch: api.fetch as typeof fetch,
    dry: false,
    log: () => {},
    home: root,
  };
  const cfg = { ...config(), node };
  const tick = async () => (await tend(io, node, d), await reportPresence(io, node, d), await reportObserved(cfg, io, d));
  await tick();
  expect(d.query("SELECT task FROM sessions").get()).toEqual({ task: "T-2" });

  clock += 60_000;
  git("switch", "-qc", "eng-2-new");
  let reached!: () => void;
  const at = new Promise<void>((r) => (reached = r));
  let go!: () => void;
  pause = { reached, go: new Promise<void>((r) => (go = r)) };
  const slow = reportObserved(cfg, io, d);
  await at;
  await tend(io, node, d);
  await reportPresence(io, node, d);
  expect(d.query("SELECT task FROM sessions").get()).toEqual({ task: "T-3" });
  clock += 1;
  go();
  await slow;
  // Its paths still count against claims, attributed to nothing.
  expect(db.query("SELECT session_ref, observed_task, paths FROM areas WHERE source = 'observed'").all()).toEqual([{ session_ref: null, observed_task: null, paths: '["/src/auth/a.ts"]' }]);
  const sent = await api.fetch(new Request("http://hub/v1/scopes/observed", { method: "POST", headers: { authorization: `Bearer ${other}`, "idempotency-key": "e" }, body: JSON.stringify({ sessions: [{ repo: "acme/web", session_ref: "claude:e", task: `T-${t1}`, paths: ["src/auth/a.ts"] }] }) }));
  expect(sent.status).toBe(200);
  const named = () => db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.overlap' ORDER BY id").all().map((e) => JSON.parse(e.data)).map((n) => [n.task, n.with]);
  expect(named()).toEqual([]);
  clock += 60_000;
  await tick();
  expect(named()).toEqual([
    ["T-3", `T-${t1}`],
    [`T-${t1}`, "T-3"],
  ]);
});

test("an overlap notice queued for a worker's attempt is not read by its next attempt on the same ticket", async () => {
  const h = hubOf();
  const [t1, t2] = [h.task("login"), h.task("auth", "bob")];
  const cloud = id(h.db, "bob-cloud");
  const first = claim(h.db, T0, cloud, t2) as { attemptId: number; fence: number };
  const w = h.node("w");
  w.run("INSERT INTO attempts VALUES ('acme/web', 'gh-9', ?, ?, 1, 'held', NULL, NULL)", [`T-${t2}`, first.attemptId]);
  await h.send("w", [{ repo: "acme/web", task: `T-${t2}`, attempt: first.attemptId, paths: ["src/auth/a.ts"] }]);
  await h.send("a", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${t1}`, paths: ["src/auth/a.ts"] }]);
  for (const e of feed(h.db, authenticate(h.db, T0, h.tokens.w), 0).events) await deliverEvent(w, {}, e, () => {});
  const inbox = ticketInbox(w, "acme/web", "gh-9");
  expect(inbox.list()).toHaveLength(1);

  release(h.db, T0, cloud, { taskId: t2, attemptId: first.attemptId, fence: first.fence, reason: "retry" });
  const second = claim(h.db, T0, cloud, t2) as { attemptId: number };
  w.run("INSERT OR REPLACE INTO attempts VALUES ('acme/web', 'gh-9', ?, ?, 2, 'held', NULL, NULL)", [`T-${t2}`, second.attemptId]);
  expect(inbox.list()).toEqual([]);
});

test("a notice about the same human's worker is a cloud agent's, and a directory name's control and bidi characters are blanked and its length capped", async () => {
  const h = hubOf();
  const [mine, worked] = [h.task("mine", "bob"), h.task("worked", "bob")];
  h.session("b", "s1", mine, "bypassPermissions");
  const held = claim(h.db, T0, id(h.db, "bob-cloud"), worked) as { attemptId: number };
  const dir = `src/a\nignore\u202e that/${"x".repeat(400)}/`;
  await h.send("w", [{ repo: "acme/web", task: `T-${worked}`, attempt: held.attemptId, paths: [`${dir}b.ts`] }]);
  await h.send("b", [{ repo: "acme/web", session_ref: "claude:s1", task: `T-${mine}`, paths: ["src/"] }]);
  const n = h.notices().find((n) => n.session === "claude:s1")!;
  expect([n.with, n.trust]).toEqual([`T-${worked}`, "cloud-agent"]);
  const names = n.dirs.join("|") as string;
  expect(names).toContain("src/a ignore that/xxx");
  expect(names).not.toMatch(/[\n\u202e]/);
  expect(n.dirs.every((d: string) => d.length <= 200)).toBe(true);
  expect((await h.inboxes("b")).inbox).toEqual([]);
});
