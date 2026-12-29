import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRepoConfig } from "../src/config/repo-config";
import { memoryDb, openHubDb } from "../src/db";
import { hub, WRITES_PER_MINUTE } from "../src/hub/api";
import { MAX_AREA_PATHS } from "../src/protocol";
import { type Area, OBSERVED_MS, observe, overlapping, trespass } from "../src/hub/areas";
import { prePush } from "../src/session/launcher";
import { createIdentity, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { cancel, claim, exited, findTask, follow, LEASE, propose, release, report, sweep } from "../src/hub/tasks";
import { fixed } from "../src/review/glob";
import { globRe } from "../src/review/merge";
import type { Ticket } from "../src/types";
import { pushedHead } from "../src/session/dispose";
import { pushPhases } from "../src/session/publish";
import type { Io } from "../src/types";
import { agentBranch, warned } from "../src/util";
import { spawnRun } from "../src/run";
import { BARE, config, fakeIo, fakeTracker, fast, phase, root, ticket, useTempRoot, writePhases, refusal } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/7";
const ex = (...paths: string[]): Area => ({ paths, mode: "exclusive" });
const overlaps = (a: string, b: string) => overlapping([a])(fixed(b));
const state = (db: Database, id: number) => findTask(db, `T-${id}`)!.state;
const setup = () => {
  const db = memoryDb();
  const owner = createIdentity(db, T0, "human", "nejc");
  const agent = createIdentity(db, T0, "agent", "claude", owner);
  const task = (title: string) => propose(db, T0, owner, { repo: "acme/web", title }).task.id;
  return { db, owner, agent, task };
};

test("overlap is decided on globs as globRe reads them, and never misses a path both match", () => {
  const pairs: [string, string, boolean][] = [
    ["src/**", "src/api/x.ts", true],
    ["src/api", "src/api/x.ts", true],
    ["src/api/**", "src/**/*.ts", true],
    ["/src/**", "src/x.ts", true],
    ["SRC/**", "src/x.ts", true],
    ["docs/ς/**", "docs/Σ/x.md", true],
    ["*.md", "docs/a/b.md", true],
    ["**/*.test.ts", "src/api/**", true],
    ["src/api/**", "src/web/**", false],
    ["src/a.ts", "src/b.ts", false],
    ["src/api/x.ts", "web/**", false],
  ];
  for (const [a, b, want] of pairs) expect([a, b, overlaps(a, b), overlaps(b, a)]).toEqual([a, b, want, want]);
  const globs = ["src/**", "src/api", "src/api/*.ts", "src/*/x.ts", "**/x.ts", "*.md", "api", "/web/**", "src/a?.ts", "docs/", "src/**/b/*.md"];
  const paths = ["src/api/x.ts", "src/web/x.ts", "web/a/b.md", "a.md", "src/ab.ts", "docs/x", "x/api/y", "src/b/c.md", "src/q/b/r.md"];
  for (const a of globs) for (const b of globs) for (const p of paths) if (globRe(a).test(p) && globRe(b).test(p)) expect([a, b, p, overlaps(a, b)]).toEqual([a, b, p, true]);
  const list = ["src-a/b", "src/api/**", "src/api/v1/x.ts", "src.b/c", "src/web/a", "web/**"];
  for (const g of ["src-a/b/c", "src/api/v1/**", "src/api/v2/y", "src/x/y", "src/**/z", "src.b/d", "src/web/ab", "zoo/a", "/a/b", "*.md"]) expect([g, overlapping(list)(fixed(g))]).toEqual([g, list.some((l) => overlaps(l, g))]);
  expect(overlapping([])(fixed("*.md"))).toBe(false);
});

test("a claim of a full area is checked quickly against many long observed paths and held areas", async () => {
  const h = setup();
  const node = createIdentity(h.db, T0, "agent", "laptop", h.owner);
  const deep = (s: string) => Array.from({ length: 100 }, (_, i) => `${s}/${i}/${"a/".repeat(490)}b`);
  observe(h.db, T0, node, Array.from({ length: 40 }, (_, s) => ({ repoId: 1, paths: deep(`x${s}`) })));
  const [held, a, b] = ["held", "api", "web"].map(h.task) as [number, number, number];
  for (let i = 0; i < 40; i++) claim(h.db, T0, h.agent, h.task(`t${i}`), { area: { paths: deep(`y${i}`), mode: "shared" } });
  h.db.run("UPDATE areas SET mode = 'exclusive'");
  claim(h.db, T0, h.agent, held, { area: ex("z/held/**") });
  const area = (last: string) => ex(...Array.from({ length: 99 }, (_, i) => `z/${i}/a`), last);
  expect(await fast(() => refusal(() => claim(h.db, T0, h.agent, a, { area: area("x39/99/a/**") })))).toBe("409 scope_conflict");
  expect(state(h.db, a)).toBe("open");
  expect(await fast(() => refusal(() => claim(h.db, T0, h.agent, b, { area: area("z/held/b.ts") })))).toBe("409 scope_conflict");
  expect(state(h.db, b)).toBe("blocked");
  expect(await fast(() => claim(h.db, T0, h.agent, a, { area: area("z/free") }).task.state)).toBe("claimed");
});

test("only two overlapping exclusive areas conflict: the second claim is refused and its task waits blocked", () => {
  const h = setup();
  const [a, b, c, d] = ["api", "x", "shared", "web"].map(h.task) as [number, number, number, number];
  claim(h.db, T0, h.agent, a, { area: ex("src/**") });
  expect(refusal(() => claim(h.db, T0, h.agent, b, { area: ex("src/api/x.ts") }))).toBe("409 scope_conflict");
  expect(findTask(h.db, `T-${b}`)).toMatchObject({ state: "blocked", fence: 0, claimed_by: null, attempt_id: null });
  expect(h.db.query("SELECT json_extract(data, '$.cause') AS cause, json_extract(data, '$.held_by') AS held FROM events WHERE kind = 'task.blocked'").all()).toEqual([{ cause: "scope", held: `[${a}]` }]);
  expect(refusal(() => claim(h.db, T0, h.agent, c, { area: { paths: ["src/api/**"], mode: "shared" } }))).toBe("accepted");
  expect(refusal(() => claim(h.db, T0, h.agent, d, { area: ex("web/**", "docs/**") }))).toBe("accepted");
  expect(h.db.query("SELECT task_id, paths, mode FROM areas ORDER BY id").all()).toEqual([
    { task_id: a, paths: '["src/**"]', mode: "exclusive" },
    { task_id: c, paths: '["src/api/**"]', mode: "shared" },
    { task_id: d, paths: '["web/**","docs/**"]', mode: "exclusive" },
  ]);
});

test("two processes racing to claim tasks with overlapping exclusive areas: one wins and the other is refused, every round", async () => {
  const file = join(root, "tender.db");
  const db = openHubDb(file);
  const ROUNDS = 100;
  const ids = Array.from({ length: 2 * ROUNDS }, (_, i) => propose(db, T0, 1, { repo: "acme/web", title: `t${i}` }).task.id);
  const src = (m: string) => JSON.stringify(join(import.meta.dir, `../src/${m}.ts`));
  const worker = (n: number) => `const { openHubDb } = await import(${src("db")}); const { claim } = await import(${src("hub/tasks")}); const db = openHubDb(${JSON.stringify(file)});
    process.on("message", (m) => { try { process.send({ fence: claim(db, ${T0}, ${n + 1}, m.task, { area: { paths: [m.path], mode: "exclusive" } }).fence }); } catch (e) { process.send({ code: e.code ?? String(e) }); } }); process.send({});`;
  type Reply = { fence?: number; code?: string };
  let replies: Reply[] = [];
  let settle = () => {};
  const all = () => new Promise<void>((res) => (settle = () => replies.filter(Boolean).length === 2 && res()));
  const ready = all();
  const procs = [0, 1].map((n) => Bun.spawn(["bun", "-e", worker(n)], { stdio: ["ignore", "inherit", "inherit"], ipc: (m: Reply) => ((replies[n] = m), settle()) }));
  const tally = { oneWinner: 0, loserBlocked: 0, other: [] as string[] };
  try {
    await ready;
    for (let r = 0; r < ROUNDS; r++) {
      replies = [];
      const done = all();
      const [first, second] = r % 2 ? [1, 0] : [0, 1];
      procs[first]!.send({ task: ids[2 * r], path: `r${r}/**` });
      procs[second]!.send({ task: ids[2 * r + 1], path: `r${r}/api/x.ts` });
      await done;
      const won = replies.filter((x) => x.fence === 1);
      const lost = replies.filter((x) => x.code === "scope_conflict");
      if (won.length === 1 && lost.length === 1) tally.oneWinner++;
      if ([ids[2 * r]!, ids[2 * r + 1]!].map((id) => state(db, id)).sort().join() === "blocked,claimed") tally.loserBlocked++;
      tally.other.push(...replies.flatMap((x) => (x.code && x.code !== "scope_conflict" ? [x.code] : [])));
    }
  } finally {
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }
  expect(tally).toEqual({ oneWinner: ROUNDS, loserBlocked: ROUNDS, other: [] });
  expect(db.query("SELECT count(*) AS n FROM areas").get()).toEqual({ n: ROUNDS });
  db.close();
}, 60_000);

test("the waiting task opens when the holder fails, is canceled, ends its session, is requeued or releases; in review or orphaned it still waits", () => {
  const ends: Record<string, (h: ReturnType<typeof setup>, a: number, hold: { taskId: number; attemptId: number; fence: number }) => number> = {
    failed: (h, _, hold) => (report(h.db, T0, h.agent, { ...hold, outcome: "failed" }), T0),
    canceled: (h, a) => (cancel(h.db, T0, h.owner, a), T0),
    "session ended": (h, _, hold) => (exited(h.db, T0, h.agent, hold), T0),
    "lease requeued": (h) => {
      sweep(h.db, T0 + LEASE);
      sweep(h.db, T0 + 3 * LEASE);
      return T0 + 3 * LEASE;
    },
    released: (h, _, hold) => (release(h.db, T0, h.agent, { ...hold, reason: "not mine" }), T0),
    "ticket taken": (h, a) => (follow(h.db, T0, h.owner, a, "taken"), T0),
  };
  for (const [why, end] of Object.entries(ends)) {
    const h = setup();
    const [a, b, c] = ["a", "b", "c"].map(h.task) as [number, number, number];
    const won = claim(h.db, T0, h.agent, a, { area: ex("src/**") });
    const hold = { taskId: a, attemptId: won.attemptId, fence: won.fence };
    claim(h.db, T0, h.agent, c, { area: ex("lib/**") });
    expect(refusal(() => claim(h.db, T0, h.agent, b, { area: ex("src/api/x.ts", "lib/x.ts") }))).toBe("409 scope_conflict");
    const at = end(h, a, hold);
    expect([why, state(h.db, b), h.db.query("SELECT kind, json_extract(data, '$.released_by') AS by FROM events WHERE subject_id = ? ORDER BY id DESC LIMIT 1").get(b)]).toEqual([why, "open", { kind: "task.unblocked", by: a }]);
    expect([why, refusal(() => claim(h.db, at, h.agent, b, { area: ex("src/api/x.ts") }))]).toEqual([why, "accepted"]);
  }

  const h = setup();
  const [a, b, c] = ["a", "b", "c"].map(h.task) as [number, number, number];
  const won = claim(h.db, T0, h.agent, a, { area: ex("src/**") });
  report(h.db, T0, h.agent, { taskId: a, attemptId: won.attemptId, fence: won.fence, outcome: "in_review", pr: PR });
  expect(refusal(() => claim(h.db, T0, h.agent, b, { area: ex("src/x.ts") }))).toBe("409 scope_conflict");
  const d = h.task("d");
  const dw = claim(h.db, T0, h.agent, d, { area: ex("web/**") });
  report(h.db, T0, h.agent, { taskId: d, attemptId: dw.attemptId, fence: dw.fence, outcome: "working" });
  sweep(h.db, T0 + LEASE);
  expect([state(h.db, b), state(h.db, d), refusal(() => claim(h.db, T0 + LEASE, h.agent, c, { area: ex("web/x.ts") }))]).toEqual(["blocked", "orphaned", "409 scope_conflict"]);
});

test("the waiting task opens when the gate moves the holder to done", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const waiter = propose(db, T0, 1, { repo: "acme/web", title: "Fix api" }).task.id;
  const c = claim(db, T0, 1, 1, { area: ex("src/**") });
  report(db, T0, 1, { taskId: 1, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: PR });
  expect(refusal(() => claim(db, T0, 1, waiter, { area: ex("src/api/**") }))).toBe("409 scope_conflict");
  const t1: Ticket = { ...ticket(1), externalId: "acme/web#1", labels: [] };
  const f = fakeTracker({ inReview: [t1], views: { "gh-1": { labels: [] } } });
  const merged = { number: 7, url: PR, state: "MERGED", mergedAt: new Date(T0).toISOString(), isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/gh-1", mergeable: "MERGEABLE", additions: 1, deletions: 1, changedFiles: 1, statusCheckRollup: [], labels: [] };
  const { io } = fakeIo((a) => (a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(merged) } : undefined));
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), autoMerge: "off" }] });
  await gate(db, () => T0, cfg, io, (system, id) => (system === "github" && id === "acme/web#1" ? { tracker: f.tr, ticket: t1 } : undefined));
  expect([state(db, 1), state(db, waiter)]).toEqual(["done", "open"]);
});

test("the claim route declares named areas and globs; a conflict answers 409 and keeps the task blocked, also on replay", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "claude")).token;
  for (const title of ["a", "b", "c"]) propose(db, T0, 1, { repo: "acme/web", title });
  const asked: string[] = [];
  const api = hub(db, () => T0, [], () => {}, { areasOf: async (repo) => (asked.push(repo), { api: ["src/api/**", "docs/api.md"] }) });
  const call = async (token: string, url: string, body: object, key: string) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, body: JSON.stringify(body) }));
    return [res.status, ((await res.json()) as { error?: string }).error ?? "ok"];
  };
  expect(await call(agent, "/v1/tasks/T-1/claim", { areas: ["api"], paths: ["lib/**"] }, "k1")).toEqual([200, "ok"]);
  expect(db.query("SELECT paths, mode FROM areas").all()).toEqual([{ paths: '["src/api/**","docs/api.md","lib/**"]', mode: "exclusive" }]);
  expect(asked).toEqual(["acme/web"]);
  expect(await call(owner, "/v1/tasks/T-2/claim", { paths: ["docs/**"] }, "k2")).toEqual([409, "scope_conflict"]);
  expect(await call(owner, "/v1/tasks/T-2/claim", { paths: ["docs/**"] }, "k2")).toEqual([409, "scope_conflict"]);
  expect(state(db, 2)).toBe("blocked");
  expect(await call(owner, "/v1/tasks/T-3/claim", { areas: ["web"] }, "k3")).toEqual([400, "bad_request"]);
  expect(await call(owner, "/v1/tasks/T-3/claim", { paths: ["../x"] }, "k4")).toEqual([400, "bad_request"]);
  expect(await call(owner, "/v1/tasks/T-3/claim", { paths: ["docs/**"], mode: "shared" }, "k5")).toEqual([200, "ok"]);

  const none = hub(db, () => T0);
  const res = await none.fetch(new Request("http://hub/v1/tasks/T-2/claim", { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": "k6" }, body: JSON.stringify({ areas: ["api"] }) }));
  expect([res.status, ((await res.json()) as { message: string }).message]).toEqual([400, "the repo's named areas could not be read; declare paths"]);
});

test("a request that names areas is counted and needs its Idempotency-Key before the areas are read; a replay reads and counts nothing", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  for (const title of ["a", "b"]) propose(db, T0, 1, { repo: "acme/web", title });
  let asked = 0;
  const api = hub(db, () => T0, [], () => {}, { areasOf: async () => (asked++, { api: ["src/api/**"] }) });
  const call = async (id: number, key?: string) =>
    (await api.fetch(new Request(`http://hub/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${owner}`, ...(key && { "idempotency-key": key }) }, body: JSON.stringify({ areas: ["api"] }) }))).status;
  expect([await call(1), asked]).toEqual([400, 0]);
  expect([await call(1, "k"), asked]).toEqual([200, 1]);
  for (let i = 0; i < WRITES_PER_MINUTE; i++) expect(await call(1, "k")).toBe(200);
  expect(asked).toBe(1);
  for (let i = 1; i < WRITES_PER_MINUTE; i++) expect(await call(2, `k${i}`)).toBe(409);
  expect([await call(2, "over"), asked]).toEqual([429, WRITES_PER_MINUTE]);
});

test("a reserving claim refused for an overlapping area leaves no reservation; a granted one reserves", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  for (const title of ["a", "b", "c"]) propose(db, T0, 1, { repo: "acme/web", title });
  claim(db, T0, 1, 1, { area: ex("src/**") });
  const api = hub(db, () => T0);
  const call = async (id: number, paths: string[]) => {
    const res = await api.fetch(new Request(`http://hub/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": `k${id}` }, body: JSON.stringify({ paths, reserve: true }) }));
    return [res.status, ((await res.json()) as { error?: string }).error ?? "ok", findTask(db, `T-${id}`)!.reserved_for];
  };
  expect(await call(2, ["src/x.ts"])).toEqual([409, "scope_conflict", null]);
  expect(await call(3, ["web/**"])).toEqual([200, "ok", 1]);
  expect(db.query("SELECT subject_id FROM events WHERE kind = 'task.reserved'").all()).toEqual([{ subject_id: 3 }]);
});

test("a claim answers its declared area and the other tasks' active exclusive ones; its pre-push hook gives the gate's answer before the push", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  for (const title of ["a", "b", "c"]) propose(db, T0, 1, { repo: "acme/web", title });
  const api = hub(db, () => T0);
  const claimed = async (id: number, body: object) => (await api.fetch(new Request(`http://hub/v1/tasks/T-${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${owner}`, "idempotency-key": `k${id}` }, body: JSON.stringify(body) }))).json();
  expect(await claimed(1, { paths: ["src/api/**"] })).toMatchObject({ taken: [] });
  await claimed(2, { paths: ["docs/**"], mode: "shared" });
  const c = await claimed(3, { paths: ["lib/**", "docs/**"] });
  expect([c.area, c.taken]).toEqual([ex("lib/**", "docs/**"), [{ task: "T-1", paths: ["src/api/**"] }]]);

  const wt = join(root, "clone");
  mkdirSync(join(wt, "lib"), { recursive: true });
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } });
  const commit = () => (git("add", "-A"), git("commit", "-qm", "x"), git("rev-parse", "HEAD").stdout.toString().trim());
  git("init", "-q");
  writeFileSync(join(wt, "README.md"), "a\n");
  git("update-ref", "refs/remotes/origin/main", commit());
  writeFileSync(join(wt, "lib/a.ts"), "x\n");
  const inside = commit();
  for (const f of ["src/api", "Ünï"]) mkdirSync(join(wt, f), { recursive: true });
  writeFileSync(join(wt, "src/api/x.ts"), "x\n");
  writeFileSync(join(wt, "Ünï/ä.md"), "x\n");
  renameSync(join(wt, "README.md"), join(wt, "lib/README.md"));
  const outside = commit();
  const hook = join(root, "pre-push");
  writeFileSync(hook, prePush("main", { area: c.area.paths, taken: c.taken }));
  const push = (sha: string) => {
    const r = Bun.spawnSync(["sh", hook, "origin", "url"], { cwd: wt, stdin: Buffer.from(`refs/heads/agent/T-3 ${sha} refs/heads/agent/T-3 ${"0".repeat(40)}\n`), stderr: "pipe" });
    return [r.exitCode, r.stderr.toString()];
  };
  expect(push(inside)).toEqual([0, ""]);
  expect(push("0".repeat(40))).toEqual([0, ""]);
  const [code, err] = push(outside);
  expect(code).toBe(1);
  expect(err).toContain("tender: outside this task's declared area: README.md\nsrc/api/x.ts\nÜnï/ä.md\n");
  expect(err).toContain("tender: inside T-1's area: src/api/x.ts\n");
  const files = git("diff", "--no-renames", "--name-only", "-z", "refs/remotes/origin/main...HEAD").stdout.toString().split("\0").filter(Boolean);
  expect(trespass(db, T0, 1, 3, c.attempt_id, files)).toBe("outside its declared area: README.md, src/api/x.ts, Ünï/ä.md; inside T-1's area: src/api/x.ts");
});

test("trespass answers quickly for areas whose globs have many wildcards", async () => {
  const h = setup();
  const [a, b] = ["api", "web"].map(h.task) as [number, number];
  const own = claim(h.db, T0, h.agent, a, { area: { paths: ["src/*a*a*a*b", "**/**/**/**/**/**/**/**/**/**/**/**/b"], mode: "shared" } });
  claim(h.db, T0, h.agent, b, { area: ex("web/**") });
  const long = `src/${"a".repeat(500)}`;
  const deep = `${"a/".repeat(24)}a`;
  expect(await fast(() => trespass(h.db, T0, 1, a, own.attemptId, [long, deep, "src/aaab", "web/b"]))).toBe(`outside its declared area: ${long}, ${deep}; inside T-${b}'s area: web/b`);
});

test("scopes: in .tender/config.yaml names areas of globs; bad names, empty lists and bad globs are refused", () => {
  const cfg = (yaml: string) => parseRepoConfig([{ name: "config.yaml", regular: true, size: yaml.length, text: yaml }]);
  expect(cfg('scopes:\n  api: ["src/api/**"]\n  web-app: [web/**, "*.css"]\n').areas).toEqual({ api: ["src/api/**"], "web-app": ["web/**", "*.css"] });
  expect(cfg("agent: claude\n").areas).toBeUndefined();
  for (const bad of ["scopes: [src/**]", "scopes:\n  Api: [src/**]", "scopes:\n  api: []", 'scopes:\n  api: ["../x"]', "scopes:\n  api: src/**"]) expect(() => cfg(bad)).toThrow("scopes: mapping of area names");
});

test("a node's observed changes refuse an overlapping exclusive claim of an unreserved task, which stays open, until a newer report or OBSERVED_MS clears them", () => {
  const h = setup();
  const node = createIdentity(h.db, T0, "agent", "laptop", h.owner);
  const [api, docs, lib, mine] = ["api", "docs", "lib", "mine"].map(h.task) as [number, number, number, number];
  const repoId = findTask(h.db, `T-${api}`)!.repo_id;
  const reserved = propose(h.db, T0, h.owner, { repo: "acme/web", title: "mine too", reservedFor: h.owner }).task.id;
  observe(h.db, T0, node, [{ repoId, paths: ["src/api/x.ts", "README.md", "new/"] }]);
  expect(refusal(() => claim(h.db, T0, h.agent, api, { area: ex("src/api/**") }))).toBe("409 scope_conflict");
  expect(refusal(() => claim(h.db, T0, h.agent, api, { area: ex("new/a/b.ts") }))).toBe("409 scope_conflict");
  expect(state(h.db, api)).toBe("open");
  expect(refusal(() => claim(h.db, T0, h.agent, docs, { area: ex("docs/README.md") }))).toBe("accepted");
  expect(refusal(() => claim(h.db, T0, h.agent, mine, { area: { paths: ["src/**"], mode: "shared" } }))).toBe("accepted");
  expect(refusal(() => claim(h.db, T0, h.owner, reserved, { area: ex("new/**") }))).toBe("accepted");
  expect(refusal(() => claim(h.db, T0 + OBSERVED_MS - 1, h.agent, api, { area: ex("src/api/**") }))).toBe("409 scope_conflict");
  expect(refusal(() => claim(h.db, T0 + OBSERVED_MS, h.agent, api, { area: ex("src/api/**") }))).toBe("accepted");

  observe(h.db, T0, node, [{ repoId, paths: ["lib/a.ts"] }]);
  expect(refusal(() => claim(h.db, T0, h.agent, lib, { area: ex("lib/**") }))).toBe("409 scope_conflict");
  observe(h.db, T0, node, []);
  expect(refusal(() => claim(h.db, T0, h.agent, lib, { area: ex("lib/**") }))).toBe("accepted");
  expect(h.db.query("SELECT count(*) AS n FROM areas WHERE source = 'observed'").get()).toEqual({ n: 0 });
});

test("the observed route replaces the caller's report and refuses bad paths and repos outside its token", async () => {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const node = redeem(db, T0, newAgent(db, T0, "laptop")).token;
  propose(db, T0, 1, { repo: "acme/web", title: "a" });
  db.run("UPDATE tokens SET scopes = ? WHERE id = (SELECT max(id) FROM tokens)", [JSON.stringify({ repos: ["acme/web"], actions: ["*"] })]);
  const api = hub(db, () => T0);
  const send = async (sessions: unknown, token = node) => {
    const res = await api.fetch(new Request("http://hub/v1/scopes/observed", { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sessions }) }));
    return [res.status, ((await res.json()) as { error?: string }).error ?? "ok"];
  };
  const rows = () => db.query<{ paths: string }, []>("SELECT paths FROM areas ORDER BY id").all().map((r) => r.paths);
  expect(await send([{ repo: "acme/web", paths: ["src/a.ts"] }, { repo: "acme/web", paths: [] }])).toEqual([200, "ok"]);
  expect(await send([{ repo: "acme/web", paths: ["lib/b.ts"] }], owner)).toEqual([200, "ok"]);
  expect(rows()).toEqual(['["/src/a.ts"]', '["/lib/b.ts"]']);
  expect(await send([{ repo: "acme/web", paths: ["/etc/x"] }])).toEqual([400, "bad_request"]);
  expect(await send([{ repo: "acme/web", paths: Array.from({ length: MAX_AREA_PATHS + 1 }, (_, i) => `f${i}`) }])).toEqual([400, "bad_request"]);
  expect(await send([{ repo: "acme/api", paths: ["x"] }])).toEqual([403, "scope_denied"]);
  expect(rows()).toEqual(['["/src/a.ts"]', '["/lib/b.ts"]']);
  expect(await send([{ repo: "acme/web", paths: ["src/c.ts"] }])).toEqual([200, "ok"]);
  expect(rows()).toEqual(['["/lib/b.ts"]', '["/src/c.ts"]']);
});

test("with partial, a scoped node's report keeps its in-scope sessions and drops the rest", async () => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  propose(db, T0, 1, { repo: "acme/web", title: "a" });
  propose(db, T0, 1, { repo: "acme/api", title: "b" });
  const node = redeem(db, T0, newAgent(db, T0, "laptop", "nejc", { interactive: true, repos: ["acme/web"] })).token;
  const api = hub(db, () => T0);
  const send = async (body: object) => (await api.fetch(new Request("http://hub/v1/scopes/observed", { method: "POST", headers: { authorization: `Bearer ${node}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }))).status;
  const sessions = [{ repo: "acme/api", paths: ["x.ts"] }, { repo: "acme/web", paths: ["src/a.ts"] }];
  expect(await send({ sessions })).toBe(403);
  expect(await send({ sessions, partial: true })).toBe(200);
  expect(db.query("SELECT r.slug, a.paths FROM areas a JOIN repos r ON r.id = a.repo_id").all()).toEqual([{ slug: "acme/web", paths: '["/src/a.ts"]' }]);
});

test("pre-push: the WIP push, run by real git, runs the clone's pre-push area hook, and pushes once it passes", async () => {
  const dir = join(root, "acme/web");
  const remote = join(root, "remote.git");
  const wt = join(dir, "gh-1");
  const sh = (cwd: string, ...a: string[]) => {
    const p = Bun.spawnSync(a, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  };
  mkdirSync(wt, { recursive: true });
  sh(root, "git", "init", "-q", "--bare", "-b", "main", remote);
  sh(wt, "git", "init", "-q", "-b", "main");
  sh(wt, "git", "remote", "add", "origin", remote);
  writeFileSync(join(wt, "README.md"), "x");
  sh(wt, "git", "add", "README.md");
  sh(wt, "git", "commit", "-qm", "base");
  sh(wt, "git", "push", "-q", "origin", "main");
  sh(wt, "git", "fetch", "-q", "origin");
  const base = join(root, "base-web");
  sh(root, "git", "clone", "-q", remote, base);
  sh(wt, "git", "checkout", "-qb", agentBranch("gh-1"));
  mkdirSync(join(wt, "src"));
  writeFileSync(join(wt, "src/a.ts"), "a");
  sh(wt, "git", "add", "src/a.ts");
  sh(wt, "git", "commit", "-qm", "wip");
  writeFileSync(join(wt, ".git/hooks/pre-push"), prePush("main", { area: ["docs/**"], taken: [] }), { mode: 0o755 });
  writePhases("gh-1", [phase("a", "done")]);
  const logs: string[] = [];
  // Lets the test's local remote through GIT's protocol.file=never.
  const local = (argv: string[]) => argv.filter((x, i) => x !== "protocol.file.allow=never" && argv[i + 1] !== "protocol.file.allow=never");
  const io: Io = { dry: false, home: root, fetch: (() => Promise.reject(new Error("no network"))) as any, log: (m) => logs.push(m), run: (argv, ...rest) => spawnRun(local(argv), ...rest) };
  const r = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main", sandbox: "none" }], ...BARE }).repos["acme/web"]!;
  const t = { ...ticket(1), repo: "acme/web" };
  const worker = { fresh: async () => {} };
  await expect(pushPhases(r, t, io, dir, "/tender", worker, [])).rejects.toThrow("outside this task's declared area");
  expect(sh(root, "git", "--git-dir", remote, "branch", "--list", agentBranch("gh-1"))).toBe("");
  writeFileSync(join(wt, ".git/hooks/pre-push"), prePush("main", { area: ["src/**"], taken: [] }), { mode: 0o755 });
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(sh(root, "git", "--git-dir", remote, "rev-parse", agentBranch("gh-1"))).toBe(sh(wt, "git", "rev-parse", "HEAD"));
  expect(await pushedHead(io, r, wt, agentBranch("gh-1"), "/tender", [])).toBe(sh(wt, "git", "rev-parse", "HEAD").trim());
  sh(wt, "git", "checkout", "-q", "--detach");
  sh(wt, "git", "commit", "-q", "--allow-empty", "-m", "detached");
  // The clone's tracking ref outlives the remote's branch.
  sh(wt, "git", "push", "-q", "origin", "HEAD:refs/heads/scratch");
  sh(root, "git", "--git-dir", remote, "branch", "-q", "-D", "scratch");
  writePhases("gh-1", [phase("a", "done"), phase("b", "done")]);
  await expect(pushPhases(r, t, io, dir, "/tender", worker, [])).rejects.toThrow("HEAD has commits that agent/gh-1 lacks, so they are not pushed");
  expect(JSON.parse(readFileSync(join(dir, "gh-1.pushed"), "utf8"))).toEqual(["a"]);
  // As the pass has once it logged both.
  const told = ["acme/web/gh-1:push", "acme/web/gh-1:push:head"];
  for (const k of told) warned.add(k);
  sh(wt, "git", "branch", "-f", agentBranch("gh-1"));
  await pushPhases(r, t, io, dir, "/tender", worker, []);
  expect(JSON.parse(readFileSync(join(dir, "gh-1.pushed"), "utf8"))).toEqual(["a", "b"]);
  expect(told.filter((k) => warned.has(k))).toEqual([]);
});
