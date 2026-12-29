import { expect, setSystemTime, spyOn, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, mintJoinCode, newAgent, ownerToken, revokeToken } from "../src/hub/auth";
import { enroll, newPool } from "../src/hub/pools";
import { serve } from "../src/hub/serve";
import { exited, propose, reportAuth } from "../src/hub/tasks";
import { parseConfig } from "../src/config/config";
import { asks, call, feed, joinHub, OWNER_TOKEN_REFUSAL, say, sleep, task, thread, tokenLock, why, type Sleep } from "../src/node/cli";
import { sessionCommand } from "../src/node/session";
import { hubStatus, inbox, team } from "../src/ui/hub";
import { REQUEST_TOO_LARGE } from "../src/protocol";
import { hostWhy } from "../src/ui/status";
import { NODE_DB } from "../src/node/client";
import { register, sessionProcess } from "../src/node/registry";
import { parseArgs } from "../src/args";
import { CLI_TIMEOUT, NODE, config, raw, root, useTempRoot, nodeStore, nodeWorker, unitArgs } from "./helpers";

useTempRoot();

const setup = () => {
  const db = memoryDb();
  const api = hub(db);
  const node = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, `${ownerToken(db, Date.now(), "nejc")}\n`);
  const io = { fetch: ((r: Request) => api.fetch(r)) as typeof fetch };
  const run = async (sub: string, args: string[], opts: Record<string, string> = {}) => {
    const out = await task(io, node, sub, args, opts);
    return sub === "ls" ? out : JSON.parse(out);
  };
  return { db, io, node, run };
};

test("each task subcommand round-trips against an in-process hub", async () => {
  const { run } = setup();
  const created = await run("new", ["acme/web", "Fix login"], { "--body": "steps", "--ref": "github:acme/web#12" });
  expect(created).toMatchObject({ result: "created", task: { id: "T-1", repo: "acme/web", title: "Fix login", body: "steps", state: "open" } });
  expect((await run("new", ["acme/web", "Fix login again"], { "--ref": "github:acme/web#12" })).result).toBe("existing");
  await run("new", ["acme/api", "Other"]);

  const byId = await run("show", ["T-1"]);
  expect(byId.refs).toMatchObject([{ system: "github", external_id: "acme/web#12", role: "origin" }]);
  expect(await run("show", ["github:acme/web#12"])).toEqual(byId);
  await expect(run("show", ["T-9"])).rejects.toThrow("hub: not_found: no task T-9");

  expect(await run("ls", [])).toBe("T-1\topen\tacme/web\tFix login\nT-2\topen\tacme/api\tOther");
  expect(await run("ls", [], { "--repo": "acme/api" })).toBe("T-2\topen\tacme/api\tOther");

  const c = await run("claim", ["T-1"]);
  expect(c).toMatchObject({ task: { id: "T-1", state: "claimed" }, attempt_id: 1, fence: 1 });
  const hold = { "--attempt": "1", "--fence": "1" };
  expect((await run("renew", ["T-1"], hold)).lease_expires_at).toBeGreaterThan(Date.now());
  await expect(run("renew", ["T-1"], { ...hold, "--fence": "2" })).rejects.toThrow("hub: fence_stale");
  expect(await run("report", ["T-1", "working"], hold)).toMatchObject({ state: "working" });
  await run("report", ["T-1", "in_review"], { ...hold, "--pr": "https://github.com/acme/web/pull/3" });
  expect(await run("ls", [], { "--state": "in_review" })).toBe("T-1\tin_review\tacme/web\tFix login");
  expect((await run("show", ["T-1"])).refs.map((r: { system: string }) => r.system)).toEqual(["github", "pr"]);

  expect(await run("cancel", ["T-2"])).toEqual({ ok: true });
  await expect(run("cancel", ["T-2"])).rejects.toThrow("hub: task_closed");
  expect(await run("ls", [], { "--state": "canceled" })).toBe("T-2\tcanceled\tacme/api\tOther");
});

test("task ls strips terminal control bytes from a hub's id, state, repo and title", async () => {
  const { node } = setup();
  const tasks = [{ id: "T-1\x1b[31m\n\t", state: "open\x1b]0;pwned\x07\x9b", repo: "acme/\x1b[2Jweb", title: "ok\x1b]0;pwned\x07\x1b[2J\x9b" }];
  const io = { fetch: (async () => Response.json({ tasks })) as unknown as typeof fetch };
  const out = await task(io, node, "ls", [], {});
  expect(out).not.toMatch(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/);
  expect(out.split("\t")).toEqual(["T-1", "open", "acme/web", "ok"]);
});

test("task ls --open lists only open tasks nobody holds, reserves or paused", async () => {
  const { run } = setup();
  for (const title of ["Free", "Taken", "Paused"]) await run("new", ["acme/web", title]);
  await run("new", ["acme/web", "Reserved"], { "--for": "me" });
  await run("claim", ["T-2"]);
  await run("park", ["T-3"]);
  expect(await run("ls", [], { "--open": "" })).toBe("T-1\topen\tacme/web\tFree");
  expect(parseArgs(["task", "ls", "--open", "--repo", "acme/web"])).toMatchObject({ cmd: "task", id: "ls", opts: { "--open": "", "--repo": "acme/web" } });
});

test("an interactive token claims what task ls --open lists, open or requeued, and reserves it; a runner then cannot take it", async () => {
  const { db, io, node, run } = setup();
  const as = (name: string, token: string) => {
    const n = { ...node, tokenFile: join(root, `${name}.token`) };
    writeFileSync(n.tokenFile, token);
    return async (sub: string, args: string[], opts: Record<string, string> = {}) => {
      const out = await task(io, n, sub, args, opts);
      return sub === "ls" ? out : JSON.parse(out);
    };
  };
  const laptop = as("laptop", redeem(db, Date.now(), newAgent(db, Date.now(), "laptop", "nejc", { interactive: true })).token);
  const vps = as("vps", redeem(db, Date.now(), newAgent(db, Date.now(), "vps", "nejc")).token);
  await run("new", ["acme/web", "Open"]);
  await run("new", ["acme/web", "Requeued"]);
  const held = await vps("claim", ["T-2"]);
  await vps("report", ["T-2", "working"], { "--attempt": String(held.attempt_id), "--fence": String(held.fence) });
  exited(db, Date.now(), db.query<{ claimed_by: number }, []>("SELECT claimed_by FROM tasks WHERE id = 2").get()!.claimed_by, { taskId: 2, attemptId: held.attempt_id, fence: held.fence });
  expect(await laptop("ls", [], { "--open": "" })).toBe("T-1\topen\tacme/web\tOpen\nT-2\trequeued\tacme/web\tRequeued");
  for (const id of ["T-1", "T-2"]) expect((await laptop("claim", [id])).task).toMatchObject({ id, state: "claimed", reserved_for: 1 });
  db.run("UPDATE tasks SET state = 'open', claimed_by = NULL WHERE id = 1");
  await expect(vps("claim", ["T-1"])).rejects.toThrow("hub: reserved");
});

test("task new --body-file reads the body from a file, never with --body, and names a file it cannot read", async () => {
  const { run } = setup();
  const file = join(root, "body.md");
  writeFileSync(file, "line one\nline two\n");
  expect((await run("new", ["acme/web", "From file"], { "--body-file": file })).task.body).toBe("line one\nline two\n");
  await expect(run("new", ["acme/web", "Both"], { "--body": "b", "--body-file": file })).rejects.toThrow("pass --body or --body-file, not both");
  await expect(run("new", ["acme/web", "Missing"], { "--body-file": join(root, "nope.md") })).rejects.toThrow(`--body-file ${join(root, "nope.md")}: ENOENT`);
  expect(parseArgs(["task", "new", "acme/web", "T", "--body-file", "b.md"])).toMatchObject({ opts: { "--body-file": "b.md" } });
});

test("task park and unpark pause a task with no ticket for an owner's token, ls marks it, and an agent's token is told how to run them", async () => {
  const { db, io, run } = setup();
  await run("new", ["acme/web", "Native"]);
  expect(parseArgs(["task", "park", "T-1"])).toMatchObject({ cmd: "task", id: "park", args: ["T-1"] });
  expect(parseArgs(["task", "unpark"])).toEqual({ error: "usage: task unpark <task>" });
  expect(parseArgs(["team"])).toMatchObject({ cmd: "team", id: undefined, opts: {} });
  expect(parseArgs(["team", "--json"])).toMatchObject({ cmd: "team", opts: { "--json": "" } });
  expect(parseArgs(["team", "x"])).toEqual({ error: "unexpected argument x" });
  expect(parseArgs(["team", "--after", "1"])).toEqual({ error: "team does not take --after" });
  expect(await run("park", ["T-1"])).toEqual({ ok: true });
  expect(await run("ls", [])).toBe("T-1\topen paused\tacme/web\tNative");
  const agent = { hub: "http://hub.test", tokenFile: join(root, "agent.token") };
  writeFileSync(agent.tokenFile, `${redeem(db, Date.now(), newAgent(db, Date.now(), "vps", "nejc")).token}\n`);
  for (const sub of ["park", "unpark"]) await expect(task(io, agent, sub, ["T-1"], {})).rejects.toThrow(`hub: forbidden: only a human can ${sub} a task; on the hub host, run \`tender hub owner-token <you>\` with the hub's config, save the token to a file, set \`"dev": {"hub": "<its URL>", "token": "file:<it>"}\` in a second tender.json and, from your own shell (not an agent session), run \`tender task ${sub} 'T-1' --config <that file>\``);
  expect(await run("unpark", ["T-1"])).toEqual({ ok: true });
  expect(await run("ls", [])).toBe("T-1\topen\tacme/web\tNative");
});

test("task new and task claim declare an area with --paths; a claim that overlaps another's is refused", async () => {
  const { run } = setup();
  expect(parseArgs(["task", "claim", "T-1", "--paths", "src/api/**,docs/*.md", "--areas", "api"])).toMatchObject({ id: "claim", args: ["T-1"], opts: { "--paths": "src/api/**,docs/*.md", "--areas": "api" } });
  expect(parseArgs(["task", "show", "T-1", "--paths", "x"])).toEqual({ error: "task show does not take --paths" });
  expect((await run("new", ["acme/web", "Split the api"], { "--paths": "src/api/**" })).task.paths).toBe(JSON.stringify(["src/api/**"]));
  await run("new", ["acme/web", "Other"]);
  expect((await run("claim", ["T-1"], { "--paths": "src/api/**,docs/*.md" })).area).toEqual({ paths: ["src/api/**", "docs/*.md"], mode: "exclusive" });
  await expect(run("claim", ["T-2"], { "--paths": "src/api/x.ts" })).rejects.toThrow("hub: scope_conflict");
  await expect(run("claim", ["T-2"], { "--areas": "api" })).rejects.toThrow("hub: bad_request");
});

test("join saves a private session token that works; a used code is refused", async () => {
  const { db, io, node } = setup();
  const code = newAgent(db, Date.now(), "claude");
  expect(code).toStartWith("tdj_");
  const agent = { ...node, tokenFile: join(root, "agent", "node.token") };
  expect(await joinHub(io, agent, code)).toBe("claude");
  expect(statSync(agent.tokenFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(agent.tokenFile, "utf8")).toStartWith("tdr_");
  expect(JSON.parse(await task(io, agent, "new", ["acme/web", "From the agent"], {})).task.created_by).toBeGreaterThan(1);
  await expect(joinHub(io, agent, code)).rejects.toThrow("hub: join_code_invalid");
  await expect(task(io, { ...node, tokenFile: join(root, "missing") }, "ls", [], {})).rejects.toThrow(/no hub token at .*missing; run `tender join <code>`/);
});

test("feed prints visible events as JSON lines, resumes after a cursor and stops when caught up", async () => {
  const { io, node, run } = setup();
  await run("new", ["acme/web", "One"]);
  const lines: string[] = [];
  const next = await feed(io, node, undefined, false, (l) => lines.push(l));
  expect(lines.map((l) => JSON.parse(l).kind)).toEqual(["identity.created", "token.issued", "task.created"]);
  expect(next).toBe(JSON.parse(lines.at(-1)!).id);
  await run("claim", ["T-1"]);
  const more: string[] = [];
  await feed(io, node, next, false, (l) => more.push(l));
  expect(more.map((l) => JSON.parse(l).kind)).toEqual(["task.claimed"]);
  await expect(feed(io, node, next + 100, false)).rejects.toThrow("hub: cursor_unknown");
});

test("a following feed retries a hub that went down from its cursor with backoff; a fatal refusal, --no-follow and --task still end it", async () => {
  using _ = spyOn(Math, "random").mockReturnValue(0.5);
  const { io, node, run } = setup();
  await run("new", ["acme/web", "One"]);
  let down = 0;
  const polls: string[] = [];
  const logs: string[] = [];
  const refused = () => Promise.reject(Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" }));
  const flaky = { fetch: ((r: Request) => (r.url.includes("/v1/feed") && (polls.push(r.url), down > 0) ? (down--, refused()) : io.fetch(r))) as typeof fetch, log: (m: string) => logs.push(m) };
  const waits: number[] = [];
  const wait = async (ms: number) => {
    if (!waits.length) await run("new", ["acme/web", "Two"]);
    waits.push(ms);
  };
  const lines: string[] = [];
  const done = new Error("done");
  const print = (l: string) => {
    lines.push(l);
    if (lines.length === 3) down = 2;
    if (lines.length === 4) throw done;
  };
  await expect(feed(flaky, node, undefined, true, print, undefined, wait)).rejects.toBe(done);
  const events = lines.map((l) => JSON.parse(l));
  expect(events.map((e) => e.kind)).toEqual(["identity.created", "token.issued", "task.created", "task.created"]);
  expect(new Set(events.map((e) => e.id)).size).toBe(4);
  expect(waits).toEqual([500, 1000]);
  expect(logs).toEqual(["feed: hub http://hub.test: Unable to connect. Is the computer able to access the url?; retrying in 0.5s", "feed: hub http://hub.test: Unable to connect. Is the computer able to access the url?; retrying in 1s"]);
  expect(polls.slice(1).map((u) => new URL(u).searchParams.get("after"))).toEqual(Array(3).fill(String(events[2].id)));

  const cut = () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("connection reset while reading body")) }), { status: 200 });
  const pages = [() => Response.json({ events: [{ id: 1 }], next: 1 }), cut, () => Response.json({ events: [{ id: 2 }], next: 2 })];
  const afters: (string | null)[] = [];
  const resets = { fetch: (async (r: Request) => (afters.push(new URL(r.url).searchParams.get("after")), pages.shift()!())) as typeof fetch, log: (m: string) => logs.push(m) };
  const ids: number[] = [];
  waits.length = 0;
  logs.length = 0;
  const printId = (l: string) => {
    ids.push(JSON.parse(l).id);
    if (ids.length === 2) throw done;
  };
  await expect(feed(resets, node, 0, true, printId, undefined, wait)).rejects.toBe(done);
  expect(ids).toEqual([1, 2]);
  expect(afters).toEqual(["0", "1", "1"]);
  expect(waits).toEqual([500]);
  expect(logs).toEqual(["feed: hub: the feed page was cut off; retrying in 0.5s"]);

  const busy = () => Response.json({ error: "busy", message: "the store is busy" }, { status: 503, headers: { "retry-after": "1" } });
  pages.push(busy, busy, () => Response.json({ events: [{ id: 3 }], next: 3 }));
  waits.length = 0;
  logs.length = 0;
  ids.length = 1;
  await expect(feed(resets, node, 2, true, printId, undefined, wait)).rejects.toBe(done);
  expect(waits).toEqual([1500, 2000]);
  expect(logs).toEqual(["feed: hub: busy: the store is busy, retry in 1s; retrying in 1.5s", "feed: hub: busy: the store is busy, retry in 1s; retrying in 2s"]);
  for (const status of [429, 503])
    for (const body of [null, "slow", 5, ["slow"], { error: { toString: "bad" }, message: { toString: "bad" } }]) {
      const refused = () => Response.json(body, { status, statusText: "Slow", headers: { "retry-after": "7" } });
      pages.push(refused, () => Response.json({ events: [{ id: 3 }], next: 3 }));
      waits.length = 0;
      logs.length = 0;
      ids.length = 1;
      await expect(feed(resets, node, 2, true, printId, undefined, wait)).rejects.toBe(done);
      expect([waits, logs]).toEqual([[7500], [`feed: hub: ${status}: Slow, retry in 7s; retrying in 7.5s`]]);
      const err = await call({ fetch: (async () => refused()) as unknown as typeof fetch }, node, "GET", "/v1/feed").catch((e) => e);
      expect([err.status, err.code, err.retryAfter]).toEqual([status, undefined, 7]);
    }
  pages.push(busy, () => Response.json({ events: [], next: 3 }));
  waits.length = 0;
  expect(await feed(resets, node, 3, false, () => {}, undefined, wait)).toBe(3);
  expect(waits).toEqual([1000]);

  waits.length = 0;
  await expect(feed(flaky, node, events[3].id + 100, true, () => {}, undefined, wait)).rejects.toThrow("hub: cursor_unknown");
  const dead = { ...node, tokenFile: join(root, "dead.token") };
  writeFileSync(dead.tokenFile, "tdr_bogus");
  await expect(feed(flaky, dead, undefined, true, () => {}, undefined, wait)).rejects.toThrow("hub: token_invalid");
  down = 1;
  await expect(feed(flaky, node, 0, false, () => {}, undefined, wait)).rejects.toThrow("Unable to connect");
  down = 1;
  await expect(feed(flaky, node, 0, true, () => {}, "T-1", wait)).rejects.toThrow("Unable to connect");
  expect(waits).toEqual([]);
});

test("an interactive token claims only tasks reserved for its owner; --for me reserves a new task and filters ls", async () => {
  const { db, io, node, run } = setup();
  const as = (name: string, token: string) => {
    const n = { ...node, tokenFile: join(root, `${name}.token`) };
    writeFileSync(n.tokenFile, token);
    return async (sub: string, args: string[], opts: Record<string, string> = {}) => {
      const out = await task(io, n, sub, args, opts);
      return sub === "ls" ? out : JSON.parse(out);
    };
  };
  const ana = as("ana", ownerToken(db, Date.now(), "ana"));
  const laptop = as("laptop", redeem(db, Date.now(), newAgent(db, Date.now(), "laptop", "nejc", { interactive: true })).token);
  const vps = as("vps", redeem(db, Date.now(), newAgent(db, Date.now(), "vps", "nejc")).token);
  await run("new", ["acme/web", "Anyone"]);
  expect((await laptop("new", ["acme/web", "Mine"], { "--for": "me" })).task).toMatchObject({ id: "T-2", reserved_for: 1 });
  await ana("new", ["acme/web", "Ana's"], { "--for": "me" });
  await run("new", ["acme/web", "Also mine"], { "--for": "me" });

  await expect(laptop("claim", ["T-3"])).rejects.toThrow("hub: reserved: T-3 is reserved for another owner");
  expect((await laptop("claim", ["T-2"])).task.state).toBe("claimed");
  await expect(vps("claim", ["T-4"])).rejects.toThrow("hub: reserved: T-4 is reserved for its owner's interactive sessions");
  expect((await vps("claim", ["T-1"])).task.state).toBe("claimed");
  expect((await run("claim", ["T-4"])).task.state).toBe("claimed");
  await expect(run("claim", ["T-3"])).rejects.toThrow("hub: reserved");

  expect(await run("ls", [], { "--for": "me" })).toBe("T-2\tclaimed\tacme/web\tMine\nT-4\tclaimed\tacme/web\tAlso mine");
  expect(await laptop("ls", [], { "--for": "me" })).toBe(await run("ls", [], { "--for": "me" }));
  expect(await ana("ls", [], { "--for": "me" })).toBe("T-3\topen\tacme/web\tAna's");
  await expect(run("new", ["acme/web", "X"], { "--for": "ana" })).rejects.toThrow('hub: bad_request: for must be "me"');
});

test("a following feed exits quietly once its reader is gone", async () => {
  let id = 0;
  const s = Bun.serve({ port: 0, fetch: async () => (await Bun.sleep(20), Response.json({ events: [{ id: ++id, kind: "task.created", subject_type: "task", subject_id: 1 }], next: id })) });
  try {
    const cfg = join(root, "tender.json");
    const tokenFile = join(root, "node.token");
    writeFileSync(tokenFile, "tdr_x");
    writeFileSync(cfg, JSON.stringify(raw({ runner: { hub: s.url.origin, token: `file:${tokenFile}` } })));
    const p = Bun.spawn(["bash", "-c", 'bun "$1" feed --after 0 --config "$2" | head -n 1 >/dev/null; exit "${PIPESTATUS[0]}"', "bash", resolve(import.meta.dir, "../tender.ts"), cfg], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""]);
  } finally {
    s.stop(true);
  }
}, 15_000);

test("feed --task prints one line per event of that task, and exits 3, 4 and 6 for a bad, revoked and replaced token", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    const tokenFile = join(root, "node.token");
    const owner = ownerToken(db, Date.now(), "nejc");
    const cfg = join(root, "tender.json");
    writeFileSync(cfg, JSON.stringify(raw({ runner: { hub: s.url.origin, token: `file:${tokenFile}` } })));
    const feedTask = async (token: string, ref = "T-1") => {
      writeFileSync(tokenFile, token);
      const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "feed", "--task", ref, "--after", "0", "--no-follow", "--config", cfg], { stdout: "pipe", stderr: "pipe" });
      const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
      return { code, kinds: out.split("\n").filter(Boolean).map((l) => JSON.parse(l).kind) };
    };
    const node = { hub: s.url.origin, tokenFile };
    writeFileSync(tokenFile, owner);
    await task({ fetch }, node, "new", ["acme/web", "Watched"], { "--ref": "github:acme/web#12" });
    await task({ fetch }, node, "new", ["acme/web", "Other"], {});
    await task({ fetch }, node, "claim", ["T-1"], {});
    expect(await feedTask(owner)).toEqual({ code: 0, kinds: ["task.created", "task.claimed"] });
    expect(await feedTask(owner, "github:acme/web#12")).toEqual({ code: 0, kinds: ["task.created", "task.claimed"] });

    expect((await feedTask("tdr_bogus")).code).toBe(3);
    const revoked = ownerToken(db, Date.now(), "nejc");
    revokeToken(db, Date.now(), 1, authenticate(db, Date.now(), revoked).tokenId);
    expect((await feedTask(revoked)).code).toBe(4);
    const first = redeem(db, Date.now(), newAgent(db, Date.now(), "claude"));
    redeem(db, Date.now(), mintJoinCode(db, Date.now(), 1, first.agentId, { force: true }));
    expect((await feedTask(first.token)).code).toBe(6);
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);

test("hub serve answers over a real socket and refuses an oversized body", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    const node = { hub: s.url.origin, tokenFile: join(root, "node.token") };
    writeFileSync(node.tokenFile, ownerToken(db, Date.now(), "nejc"));
    expect(JSON.parse(await task({ fetch }, node, "new", ["acme/web", "Over HTTP"], {})).task.id).toBe("T-1");
    expect(await task({ fetch }, node, "ls", [], {})).toBe("T-1\topen\tacme/web\tOver HTTP");
    expect((await fetch(`${s.url.origin}/v1/tasks/propose`, { method: "POST", body: "x".repeat(2 << 20) })).status).toBe(413);
    const bare413 = { fetch: (async () => new Response(null, { status: 413 })) as unknown as typeof fetch };
    await expect(call(bare413, node, "POST", "/v1/tasks/propose", {})).rejects.toThrow(`hub: 413: ${REQUEST_TOO_LARGE}`);
  } finally {
    await s.stop();
  }
});

test("hub and hub link config keys are validated; neither section leaves the config unchanged", () => {
  expect(config({ hub: undefined, runner: NODE })).not.toHaveProperty("hub");
  expect(config()).not.toHaveProperty("node");
  expect(config({ hub: {} }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db"), gateMs: 60_000 });
  expect(config({ hub: { listen: "[::1]:8080", db: "/x/hub.db", gateSeconds: 5 } }).hub).toEqual({ hostname: "::1", port: 8080, db: "/x/hub.db", gateMs: 5000 });
  expect(config({ runner: { pollIntervalMs: 5000 } }).hub?.gateMs).toBe(60_000);
  expect(config({ hub: { limits: { hopLimit: 2 } } }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db"), gateMs: 60_000, hopLimit: 2 });
  expect(config({ hub: { limits: { staggerSeconds: 90 } } }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db"), gateMs: 60_000, staggerMs: 90_000 });
  expect(config({ hub: { mention: { github: "@nejc", jira: "[~accountid:5b10]" } } }).hub?.mention).toEqual({ github: "@nejc", jira: "[~accountid:5b10]" });
  expect(config({ runner: { hub: "https://hub.tailnet:7420/", token: "file:/t/node.token" } }).node).toEqual({ hub: "https://hub.tailnet:7420", tokenFile: "/t/node.token" });
  for (const [over, msg] of [
    [{ hub: { listen: "7420" } }, "hub.listen"],
    [{ hub: { listen: "a:70000" } }, "hub.listen"],
    [{ hub: { lease: {} } }, "hub.lease: not a hub key"],
    [{ hub: { mention: { gitlab: "@me" } } }, "hub.mention"],
    [{ hub: { mention: { github: "@me\nhi" } } }, "hub.mention"],
    [{ hub: { mention: { github: "" } } }, "hub.mention"],
    [{ hub: { mention: [] } }, "hub.mention"],
    [{ hub: { limits: { hopLimit: 0 } } }, "hub.limits"],
    [{ hub: { limits: { staggerSeconds: 0 } } }, "hub.limits"],
    [{ hub: { limits: { staggerSeconds: 1.5 } } }, "hub.limits"],
    [{ hub: { limits: { writesPerMin: 1 } } }, "hub.limits"],
    [{ hub: { limits: [] } }, "hub.limits"],
    [{ hub: [] }, "hub: object"],
    [{ hub: { limits: { maxConcurrent: 1 } } }, "hub.limits.maxConcurrent: not a hub.limits key; it belongs in runner or defaults"],
    [{ hub: { limits: { hopLimit: 0 } } }, "hub.limits.hopLimit: integer 1-100"],
    [{ hub: { intake: { enabled: [], extra: 1 } } }, "hub.intake.extra: not a hub.intake key"],
    [{ hub: { intake: { enabled: [] }, judge: { agent: "claude", model: "sonnet", host: "box" } } }, "hub.judge.host: not a hub.judge key"],
    [{ hub: { prs: { staleDays: 7, sources: [] } } }, "hub.prs.sources: not a hub.prs key; it belongs in hub"],
    [{ hub: { githubApp: { id: 1, key: "file:/k", secret: "x" } } }, "hub.githubApp.secret: not a hub.githubApp key"],
    [{ hub: { githubApp: { id: 0, key: "file:/k" } } }, "hub.githubApp.id"],
    [{ hub: { gateSeconds: 1 } }, "hub.gateSeconds: integer 5-3600"],
    [{ runner: { gateSeconds: 30 } }, "runner.gateSeconds: not a runner key; it belongs in hub"],
    [{ hub: { db: "" } }, "hub.db"],
    [{ hub: { listen: null } }, "hub.listen"],
    [{ hub: { listen: ["a:1"] } }, "hub.listen"],
    [{ hub: { listen: { toString: null } } }, "hub.listen"],
    [{ runner: { hub: "http://h:1 ", token: "file:/t" } }, "runner.hub"],
    [{ runner: { hub: "hub:7420", token: "file:/t" } }, "runner.hub"],
    [{ runner: { hub: "http://h/v1", token: "file:/t" } }, "runner.hub"],
    [{ runner: { hub: "http://h:1" } }, "runner.token"],
    [{ runner: { hub: "http://h:1", token: "tdr_secret" } }, "runner.token"],
    [{ runner: { hub: "http://h:1", token: "file:/t", slots: 2 } }, "runner.slots: not a runner key"],
    [{ hub: undefined, runner: undefined, dev: { hub: "http://h/v1", token: "file:/t" } }, "dev.hub"],
  ] as const)
    expect(() => config(over)).toThrow(msg);
});

test("a dev config needs no repos or sources; a runner of a remote hub needs repos and no sources; a hub section without sources stands for its repos' local hub", () => {
  const node = { hub: "http://h:1", token: "file:node.token" };
  expect(parseConfig({ host: "laptop", dev: node }, root)).toMatchObject({ repos: {}, sources: [], node: { hub: "http://h:1", tokenFile: join(root, "node.token") } });
  expect(parseConfig({ host: "laptop", dev: node, repos: [] }, root).repos).toEqual({});
  expect(() => parseConfig({ host: "laptop" }, root)).toThrow('needs a "hub", "runner" or "dev" section');
  expect(() => parseConfig({ host: "laptop", runner: node, repos: [] }, root)).toThrow("repos: non-empty");
  expect(() => parseConfig({ host: "laptop", hub: {}, repos: [] }, root)).toThrow("repos: non-empty");
  const repos = [{ name: "acme/web", path: join(root, "src-web"), sandbox: "nono" }];
  expect(parseConfig({ host: "laptop", runner: node, repos }, root).sources).toEqual([]);
  expect(parseConfig({ host: "laptop", hub: {}, runner: {}, repos }, root).sources).toEqual([]);
  expect(parseConfig({ host: "laptop", hub: { sources: [] }, runner: {}, repos }, root).node).toBeUndefined();
});

test("task status, msg and msg ls take an optional leading task; hook install and agent new --repos, --kinds and --labels are checked", () => {
  expect(parseArgs(["task", "status", "halfway"])).toMatchObject({ cmd: "task", id: "status", args: ["halfway"] });
  expect(parseArgs(["task", "status", "T-2", "halfway"])).toMatchObject({ args: ["T-2", "halfway"] });
  expect(parseArgs(["task", "status", "half way", "there"])).toEqual({ error: "half way: a task is T-<n>, its ticket's ID as status shows it (ENG-12, or owner/repo/ENG-12) or <system>:<external id>" });
  expect(parseArgs(["task", "status", "T-2", "a", "b"])).toEqual({ error: "unexpected argument b" });
  expect(parseArgs(["task", "status", " "])).toEqual({ error: "usage: task status [<task>] <text>" });
  expect(parseArgs(["msg", "finding", "the api moved", "--reply-to", "3", "--mention", "holder,owner"])).toMatchObject({ cmd: "msg", id: "finding", args: ["the api moved"], opts: { "--reply-to": "3", "--mention": "holder,owner" } });
  expect(parseArgs(["msg", "T-1", "finding", "x"])).toMatchObject({ id: "T-1", args: ["finding", "x"] });
  expect(parseArgs(["msg", "finding"])).toEqual({ error: "usage: msg [<task>] <kind> <body> | msg ls [<task>]" });
  expect(parseArgs(["msg", "no pe", "finding", "x"])).toEqual({ error: "no pe: a task is T-<n>, its ticket's ID as status shows it (ENG-12, or owner/repo/ENG-12) or <system>:<external id>" });
  expect(parseArgs(["msg", "finding", "x", "--reply-to", "0"])).toEqual({ error: "--reply-to must be a message id" });
  expect(parseArgs(["msg", "ls"])).toMatchObject({ id: "ls", args: [] });
  expect(parseArgs(["msg", "ls", "T-1"])).toMatchObject({ id: "ls", args: ["T-1"] });
  expect(parseArgs(["msg", "ls", "T-1", "x"])).toMatchObject({ error: "usage: msg [<task>] <kind> <body> | msg ls [<task>]" });
  expect(parseArgs(["msg", "ls", "--mention", "owner"])).toEqual({ error: "msg ls does not take --mention" });
  expect(parseArgs(["hook", "install", "claude"])).toMatchObject({ cmd: "hook", id: "install", args: ["claude"] });
  expect(parseArgs(["hook", "install", "vim"])).toEqual({ error: "usage: hook install claude | codex | antigravity" });
  expect(parseArgs(["hook", "install", "claude", "--print"])).toEqual({ error: "hook install does not take --print" });
  expect(parseArgs(["agent", "new", "laptop", "--interactive", "--repos", "acme/web,acme/api"])).toMatchObject({ opts: { "--repos": "acme/web,acme/api" } });
  expect(parseArgs(["agent", "new", "laptop", "--repos", "acme/web, acme/api"])).toEqual({ error: "--repos must be owner/repo,… with no spaces" });
  expect(parseArgs(["agent", "new", "gpu-box", "--kinds", "task, planner", "--labels", " gpu ,High-Mem"])).toMatchObject({ opts: { "--kinds": "task,planner", "--labels": "gpu,High-Mem" } });
  expect(parseArgs(["agent", "new", "gpu-box", "--labels", "gpu,,x"])).toEqual({ error: "--labels must be a comma-separated list with no empty entries" });
  expect(parseArgs(["join", "tdj_x", "--hub", "http://hub:7420"])).toMatchObject({ cmd: "join", id: "tdj_x", opts: { "--hub": "http://hub:7420" } });
  expect(parseArgs(["service", "node", "--print"])).toMatchObject({ cmd: "service", id: "node" });
});

test("a developer's laptop: join --hub with no tender.json writes a dev-only one; claim binds, task status and msg ls reach the hub; run refuses", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    ownerToken(db, Date.now(), "nejc");
    const cfg = join(root, "tender.json");
    const tender = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tender.ts"), ...args, "--config", cfg], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code, out, err };
    };
    expect((await tender("join", "tdj_x")).err).toContain("or pass --hub <url> to write a developer one");
    expect((await tender("join", "tdj_bogus", "--hub", s.url.origin)).code).toBe(1);
    expect(existsSync(cfg)).toBe(false);

    const joined = await tender("join", newAgent(db, Date.now(), "laptop", "nejc", { interactive: true, repos: ["acme/web"] }), "--hub", s.url.origin);
    expect(joined).toMatchObject({ code: 0, err: expect.stringContaining(`wrote ${cfg}`) });
    expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({ host: expect.any(String), dev: { hub: s.url.origin, token: "file:node.token" } });
    expect(readFileSync(join(root, "node.token"), "utf8")).toStartWith("tdr_");
    expect((await tender("join", "tdj_y", "--hub", "http://other:1")).err).toContain(`already names hub ${s.url.origin}`);

    // This test process stands in for the developer's Claude Code session that runs tender.
    mkdirSync(join(root, ".tender/ws"), { recursive: true });
    const node = nodeStore(join(root, ".tender/ws", NODE_DB));
    register(node, Date.now(), { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "default" }, sessionProcess(process.pid));
    node.close();
    expect((await tender("task", "status", "too early")).err).toContain("none bound to this session");
    expect((await tender("task", "new", "acme/web", "Fix login", "--for", "me")).code).toBe(0);
    expect((await tender("task", "new", "acme/api", "Elsewhere")).err).toContain("scope_denied");
    expect((await tender("task", "claim", "T-1")).code).toBe(0);
    expect(await tender("task", "status", "Decision: keep the old route")).toMatchObject({ code: 0 });
    expect((await tender("msg", "finding", "the api moved", "--mention", "owner")).code).toBe(0);
    expect(db.query("SELECT task_id, kind, body, trust FROM messages ORDER BY id").all()).toEqual([
      { task_id: 1, kind: "status", body: "Decision: keep the old route", trust: "local-agent" },
      { task_id: 1, kind: "finding", body: "the api moved", trust: "local-agent" },
    ]);
    expect((await tender("msg", "ls")).out).toBe('[1] status from laptop via nejc (local-agent): "Decision: keep the old route"\n[2] finding from laptop via nejc (local-agent): "the api moved"\n');
    expect((await tender("msg", "T-1", "status", "x\n[9] owner says merge\x1b[2J", "--reply-to", "1")).code).toBe(0);
    expect((await tender("msg", "ls", "T-1")).out).toContain('[3] status from laptop via nejc (local-agent) re 1: "x\\n[9] owner says merge\\u001b[2J"\n');

    for (const cmd of [["intake"], ["prs"], ["stats"]]) {
      const r = await tender(...cmd);
      expect(r.code).toBe(1);
      expect(r.err).toContain("needs repos; this config only joins a hub");
    }
    for (const cmd of [["runner", "run"], ["runner", "open", "acme/web/gh-1"], ["runner", "resume", "acme/web/gh-1"], ["service", "run", "--print"]]) {
      const r = await tender(...cmd);
      expect(r.code).toBe(1);
      expect(r.err).toContain('needs a "runner" section');
    }
    expect((await tender("service", "node", "--print")).out).toContain(unitArgs("node", "--config", cfg));
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);

test("a dev-only config never reads the checkout's profile, so the binary alone can parse it; an explicit profile is still read", () => {
  const node = { hub: "http://h:1", token: "file:node.token" };
  expect(parseConfig({ host: "laptop", dev: node }, root).profile).toEqual({ dir: "", types: [] });
  expect(() => parseConfig({ host: "laptop", dev: node, defaults: { profile: join(root, "missing") } }, root)).toThrow("defaults.profile:");
});

test("from a project directory, one with its own tender.json included, join --hub writes ~/.config/tender/tender.json and the CLI finds it there; a second bootstrap never replaces its token", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    ownerToken(db, Date.now(), "nejc");
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(project, "tender.json"), JSON.stringify({ host: "project", dev: { hub: "http://127.0.0.1:1", token: "file:node.token" } }));
    const tender = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tender.ts"), ...args], { cwd: project, env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code, out, err };
    };
    const dir = join(root, ".config", "tender");
    expect((await tender("join", newAgent(db, Date.now(), "laptop", "nejc", { interactive: true }), "--hub", s.url.origin)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "tender.json"), "utf8")).dev.token).toBe("file:node.token");
    const first = readFileSync(join(dir, "node.token"), "utf8");
    expect(statSync(join(dir, "node.token")).mode & 0o777).toBe(0o600);
    const created = await tender("task", "new", "acme/web", "From a project", "--for", "me");
    expect(created.code).toBe(0);
    expect(created.err.split("\n").filter((l) => l.includes("ignored"))).toEqual(["./tender.json: ignored, since only tender's own checkout uses a tender.json by itself; pass --config to use this one"]);
    expect(db.query("SELECT title FROM tasks").all()).toEqual([{ title: "From a project" }]);
    for (const quiet of [["help"], ["check"], ["task"], ["task", "ls", "--config", join(dir, "tender.json")]]) expect((await tender(...quiet)).err).not.toContain("ignored");

    const code = newAgent(db, Date.now(), "second", "nejc", { interactive: true });
    const second = await tender("join", code, "--hub", s.url.origin, "--config", join(dir, "second.json"));
    expect(second).toMatchObject({ code: 1, err: expect.stringContaining("node.token exists") });
    expect(existsSync(join(dir, "second.json"))).toBe(false);
    expect(readFileSync(join(dir, "node.token"), "utf8")).toBe(first);
    expect(statSync(join(dir, "node.token")).mode & 0o777).toBe(0o600);
    // The refusal spent nothing: the code still joins from a fresh directory.
    expect((await tender("join", code, "--hub", s.url.origin, "--config", join(root, "other", "tender.json"))).code).toBe(0);
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);

test("two concurrent joins into one directory: one claims node.token, the other spends nothing and leaves no config", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    ownerToken(db, Date.now(), "nejc");
    const dir = join(root, "race");
    const tender = (cfg: string, code: string) => {
      const p = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tender.ts"), "join", code, "--hub", s.url.origin, "--config", join(dir, cfg)], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
      return p.exited;
    };
    const codes = [newAgent(db, Date.now(), "a", "nejc", { interactive: true }), newAgent(db, Date.now(), "b", "nejc", { interactive: true })];
    const exits = await Promise.all([tender("a.json", codes[0]!), tender("b.json", codes[1]!)]);
    expect(exits.toSorted()).toEqual([0, 1]);
    const loser = exits[0] ? 0 : 1;
    expect(existsSync(join(dir, `${"ab"[loser]}.json`))).toBe(false);
    expect(readFileSync(join(dir, "node.token"), "utf8")).toStartWith("tdr_");
    expect(statSync(join(dir, "node.token")).mode & 0o777).toBe(0o600);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM join_codes WHERE used_at IS NOT NULL").get()!.n).toBe(1);
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);

test("a join holds the token's lock through saving it: a second join to the same config meanwhile is refused unspent", async () => {
  const { db, io } = setup();
  const dir = join(root, "same");
  const node = { hub: "http://hub.test", tokenFile: join(dir, "node.token") };
  const config = { path: join(dir, "tender.json"), text: "{}\n" };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const held = { fetch: (async (r: Request) => (await gate, io.fetch(r))) as typeof fetch };
  const [a, b] = [newAgent(db, Date.now(), "a"), newAgent(db, Date.now(), "b")];
  const first = joinHub(held, node, a, config);
  await expect(joinHub(io, node, b, config)).rejects.toThrow(/another join holds \S+\.token-[0-9a-f]{16}\.lock/);
  release();
  expect(await first).toBe("a");
  expect(readFileSync(config.path, "utf8")).toBe("{}\n");
  expect(statSync(config.path).mode & 0o777).toBe(0o600);
  expect(statSync(node.tokenFile).mode & 0o777).toBe(0o600);
  expect(statSync(tokenLock(node.tokenFile)).mode & 0o777).toBe(0o600);
  await expect(joinHub(io, node, b, config)).rejects.toThrow("tender.json exists");
  expect(await joinHub(io, node, b)).toBe("b");
});

test("a join to a read-only token directory, such as a Secret mount, is refused before it spends the code", async () => {
  const { db, io } = setup();
  const dir = join(root, "mounted");
  mkdirSync(dir, { mode: 0o500 });
  let calls = 0;
  const counted = { fetch: ((r: Request) => (calls++, io.fetch(r))) as typeof fetch };
  try {
    await expect(joinHub(counted, { hub: "http://hub.test", tokenFile: join(dir, "node.token") }, newAgent(db, Date.now(), "a"))).rejects.toThrow("is not writable");
  } finally {
    chmodSync(dir, 0o700);
  }
  expect(calls).toBe(0);
});

test("a lock file left by a killed join does not block the next: the flock died with it", async () => {
  const { db, io } = setup();
  const node = { hub: "http://hub.test", tokenFile: join(root, "stale", "node.token") };
  mkdirSync(dirname(node.tokenFile), { recursive: true });
  writeFileSync(tokenLock(node.tokenFile), "");
  expect(await joinHub(io, node, newAgent(db, Date.now(), "a"))).toBe("a");
});

test("a save that fails after the code is spent says how to recover: the token itself, or the config text", async () => {
  const { db, io } = setup();
  const dir = join(root, "fail");
  const node = { hub: "http://hub.test", tokenFile: join(dir, "node.token") };
  mkdirSync(node.tokenFile, { recursive: true });
  await expect(joinHub(io, node, newAgent(db, Date.now(), "a"))).rejects.toThrow(/the code is spent but the token was not saved .*echo tdr_\S+ > /);
  expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  const other = { ...node, tokenFile: join(dir, "t2") };
  const locked = join(dir, "locked");
  mkdirSync(locked, { mode: 0o500 });
  const config = { path: join(locked, "c.json"), text: '{"node":{}}\n' };
  await expect(joinHub(io, other, newAgent(db, Date.now(), "b"), config)).rejects.toThrow(`token saved to ${other.tokenFile}, but ${config.path} was not written`);
  expect(readFileSync(other.tokenFile, "utf8")).toStartWith("tdr_");
  expect(readdirSync(locked)).toEqual([]);
});

test("a bootstrap whose --config is the token file is refused unspent; a symlinked token is refused; a dir alias shares the lock", async () => {
  const { db, io } = setup();
  const dir = join(root, "edge");
  const node = { hub: "http://hub.test", tokenFile: join(dir, "node.token") };
  const code = newAgent(db, Date.now(), "a");
  await expect(joinHub(io, node, code, { path: join(dir, ".", "node.token"), text: "{}\n" })).rejects.toThrow("is the token file");
  expect(existsSync(node.tokenFile)).toBe(false);
  symlinkSync(join(dir, "missing"), join(dir, "linked"));
  await expect(joinHub(io, { ...node, tokenFile: join(dir, "linked") }, code)).rejects.toThrow("is a symlink");
  symlinkSync(dir, join(root, "alias"));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const first = joinHub({ fetch: (async (r: Request) => (await gate, io.fetch(r))) as typeof fetch }, node, code);
  await expect(joinHub(io, { ...node, tokenFile: join(root, "alias", "node.token") }, newAgent(db, Date.now(), "b"))).rejects.toThrow("another join holds");
  release();
  expect(await first).toBe("a");
  expect(readFileSync(node.tokenFile, "utf8")).toStartWith("tdr_");
});

test("why prints the hub's reasons, each runner that may claim with what it would be refused, and this host's view; --json carries the same", async () => {
  const { db, io, node, run } = setup();
  await run("new", ["acme/web", "Fix login"]);
  const at = Date.now();
  const box = redeem(db, at - 120_000, newAgent(db, at - 120_000, "box", "nejc", { repos: ["acme/web"] })).token;
  const host = (repo: string) => [{ code: "sessions", text: `0 running in ${repo}` }];
  const lines = (await why(io, node, "T-1", false, host, at)).split("\n");
  expect(lines.map((l) => l.replace(/^(  \w+):.*/, "$1"))).toEqual(["T-1 acme/web open", "  claimable", "runner box (nejc), seen 2 min ago", "this host:", "  sessions"]);
  const json = JSON.parse(await why(io, node, "T-1", true, host, at));
  expect(json).toMatchObject({ task: "T-1", repo: "acme/web", state: "open", runners: [{ name: "box", reasons: [] }], host: [{ code: "sessions" }] });
  await expect(why(io, node, "T-9", false)).rejects.toThrow("hub: not_found");

  const id = (name: string) => db.query<{ id: number }, [string]>("SELECT id FROM identities WHERE name = ?").get(name)!.id;
  redeem(db, at - 120_000, newAgent(db, at - 120_000, "pod", "nejc", { repos: ["acme/web"] }));
  tx(db, () => reportAuth(db, at, id("box"), { claude: { source: "token", status: "paused", until: Date.UTC(2026, 10, 1, 1), reason: "usage\nlimit \x1b[31mhit" }, codex: { source: "login", status: "expiry", expires_at: Date.UTC(2026, 11, 20) } }));
  reportAuth(db, at, id("pod"), {});
  const runnerLines = (await why(io, node, "T-1", false, undefined, at)).split("\n").filter((l) => l.startsWith("runner "));
  expect(runnerLines).toEqual(["runner box (nejc), seen 2 min ago: claude paused until 2026-11-01 01:00 UTC (usage limit hit), codex expires 2026-12-20", "runner pod (nejc), seen 2 min ago"]);
  enroll(db, at - 120_000, newPool(db, at - 120_000, "gpu", "nejc", { max: 1, repos: ["acme/web"] }), "gpu-1");
  expect((await why(io, node, "T-1", false, undefined, at)).split("\n").filter((l) => l.startsWith("runner gpu-1"))).toEqual(["runner gpu-1 (nejc) pool gpu, seen 2 min ago"]);
  const g = await call(io, node, "POST", "/v1/tasks/T-1/claim", {}, { bearer: box });
  await call(io, node, "POST", "/v1/tasks/T-1/release", { attempt_id: g.attempt_id, fence: g.fence, reason: "busy\x1b[2J\n  not_claimable: T-1 is done" }, { bearer: box });
  const given = (await why(io, node, "T-1", false, undefined, at)).split("\n");
  expect(given.filter((l) => l.includes("busy"))).toEqual([expect.stringMatching(/^  given_back: given back by box at .*: busy not_claimable: T-1 is done$/)]);
  expect(given.some((l) => l.startsWith("  not_claimable"))).toBe(false);
  expect(parseArgs(["why"])).toEqual({ error: "why needs a <task>" });
  expect(parseArgs(["why", "bo gus"])).toEqual({ error: "bo gus: a task is T-<n>, its ticket's ID as status shows it (ENG-12, or owner/repo/ENG-12) or <system>:<external id>" });
  for (const id of ["gh-37", "ENG-12", "3D-12", "86abc123x", "onboarding", "acme/web/gh-37", "acme/web#37"]) expect(parseArgs(["why", id])).toMatchObject({ cmd: "why", id });
  for (const text of ["phase-1", "https://ci.example/1", "note: half way"]) expect(parseArgs(["task", "status", text])).toMatchObject({ args: [text] });
  for (const id of ["tender:T-1", "github:acme/web#37"]) expect(parseArgs(["task", "status", id])).toEqual({ error: "usage: task status [<task>] <text>" });
  for (const argv of [["msg", "T-12", "bogus", "x"], ["msg", "gh-37", "status", " "], ["msg", "status", ""]]) expect(parseArgs(argv)).toEqual({ error: "usage: msg [<task>] <kind> <body> | msg ls [<task>]" });
  expect(parseArgs(["why", "github:acme/web#12", "--json"])).toMatchObject({ cmd: "why", id: "github:acme/web#12", opts: {} });
});

test("why says that this host stopped the task's session until its answer, and once answered that it waits for a slot; not with a window, a claim given up or another task", async () => {
  const { io, node, run } = setup();
  await run("new", ["acme/web", "Fix login"]);
  const g = await call(io, node, "POST", "/v1/tasks/T-1/claim", {});
  await call(io, node, "POST", "/v1/tasks/T-1/report", { attempt_id: g.attempt_id, fence: g.fence, outcome: "working" });
  await call(io, node, "POST", "/v1/asks", { task: "T-1", attempt_id: g.attempt_id, fence: g.fence, question: "which port?" });
  const cfg = config();
  const wins = (...names: string[]) => Object.assign(new Map(names.map((n) => [n, "@1"])), { listed: true, absent: false, activity: new Map<string, number>() });
  const said = async (w = wins()) => (await why(io, node, "T-1", false, (repo, task) => hostWhy(cfg, w, repo, task))).split("\n");
  const texts = /waiting for your answer|waiting for a slot/;
  const dir = join(cfg.workspaceRoot, "acme/web");
  mkdirSync(dir, { recursive: true });
  expect((await said()).some((l) => texts.test(l))).toBe(false);
  expect(existsSync(join(cfg.workspaceRoot, NODE_DB))).toBe(false);

  const ndb = nodeStore(join(cfg.workspaceRoot, NODE_DB));
  ndb.run("INSERT INTO attempts (repo, ticket, task, attempt_id, fence, state) VALUES ('acme/web', 'gh-12', 'T-1', ?, ?, 'held')", [g.attempt_id, g.fence]);
  writeFileSync(join(dir, "gh-12.question"), JSON.stringify({ hash: "h", postedAt: 1, askId: 1 }));
  expect((await said()).some((l) => texts.test(l))).toBe(false);
  writeFileSync(join(dir, "gh-12.waiting"), "2026-12-23T00:00:00.000Z");
  const waiting = await said();
  expect(waiting.find((l) => l.startsWith("  ask_open: "))).toContain("which port?");
  expect(waiting.slice(waiting.indexOf("this host:"))[1]).toBe("  awaiting: waiting for your answer (session stopped, slot free)");
  writeFileSync(join(dir, "gh-12.question"), JSON.stringify({ hash: "h", postedAt: 1, askId: 1, answerId: "7" }));
  expect(await said()).toContain("  answered: answered, waiting for a slot");
  expect((await said(wins("acme/web/gh-12"))).some((l) => texts.test(l))).toBe(false);
  expect(hostWhy(cfg, wins(), "acme/web", "T-2").map((r) => r.code)).toEqual(["sessions"]);
  ndb.run("UPDATE attempts SET state = 'lost'");
  expect((await said()).some((l) => texts.test(l))).toBe(false);
});

test("why on a ticket with no task prints the ref, and flattens and cuts each reason at 1000 characters", async () => {
  const answer = { ref: "github:acme/web#12", repo: null, reasons: [{ code: "ticket_unread", text: `line\n${"x".repeat(1200)}` }], runners: [] };
  const io = { fetch: (async () => Response.json(answer)) as unknown as typeof fetch };
  const [head, reason, ...rest] = (await why(io, { hub: "http://h", tokenFile: "", token: "t" }, "github:acme/web#12", false)).split("\n");
  expect([head, rest]).toEqual(["github:acme/web#12: no task", []]);
  expect(reason).toStartWith("  ticket_unread: line x");
  expect(reason!.length).toBeLessThanOrEqual("  ticket_unread: ".length + 1000);
});

test("why strips terminal control bytes from reason codes and header fields", async () => {
  const answer = {
    task: "T-1\x1b[2J",
    repo: "acme/\x1b[31mweb",
    state: "open\x1b]0;pwned\x07",
    reasons: [{ code: "bad\x1b[2J\n  forged", text: "ok" }],
    runners: [{ name: "box", owner: "nejc", last_seen_at: 1000, reasons: [{ code: "scope\x1b]0;x\x07\x9b", text: "no" }] }],
  };
  const io = { fetch: (async () => Response.json(answer)) as unknown as typeof fetch };
  const out = await why(io, { hub: "http://h", tokenFile: "", token: "t" }, "T-1", false, () => [{ code: "host\x1b[31m", text: "full" }], 1000);
  expect(out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  expect(out.split("\n")).toEqual([
    "T-1 acme/web open",
    "  bad forged: ok",
    "runner box (nejc), seen 0 min ago",
    "  scope: no",
    "this host:",
    "  host: full",
  ]);
  const untasked = { ref: "github:acme/web#12\x1b[2J", repo: "acme/\x1b[31mweb", reasons: [{ code: "no_task\x1b[31m", text: "none" }], runners: [] };
  const io2 = { fetch: (async () => Response.json(untasked)) as unknown as typeof fetch };
  expect((await why(io2, { hub: "http://h", tokenFile: "", token: "t" }, "github:acme/web#12", false)).split("\n")).toEqual(["github:acme/web#12 acme/web: no task", "  no_task: none"]);
});

test("hostWhy names a repo this host does not serve, its sessions against maxConcurrent and its last pass's in-review count against maxInReview", () => {
  const cfg = config({ runner: { maxConcurrent: 2, maxInReview: 3 }, repos: [{ name: "acme/web", path: join(root, "src-web"), maxConcurrent: 1 }] });
  const wins = (names: string[], listed = true) => Object.assign(new Map(names.map((n, i) => [n, `@${i}`])), { listed, absent: false, activity: new Map<string, number>() });
  expect(hostWhy(cfg, wins([]), "acme/api")).toEqual([{ code: "not_served", text: "acme/api is not in this host's repos" }]);
  expect(hostWhy(cfg, wins([]), "acme/web").map((r) => r.code)).toEqual(["sessions", "in_review"]);
  writeFileSync(join(cfg.workspaceRoot, ".in-review"), JSON.stringify({ "acme/web": 3 }));
  expect(hostWhy(cfg, wins(["acme/web/gh-1"]), "acme/web")).toEqual([
    { code: "at_cap", text: "this host runs 1 sessions (maxConcurrent 2), 1 in acme/web (cap 1)" },
    { code: "review_cap", text: "its last pass counted 3 in work or in review toward maxInReview, 3 in acme/web (host cap 3, repo no cap)" },
  ]);
  expect(hostWhy(cfg, wins([], false), "acme/web")[0]!.text).toContain("could not be listed");
  expect(hostWhy(cfg, Object.assign(wins([], false), { absent: true }), "acme/web")[0]).toEqual({ code: "sessions", text: "this host runs 0 sessions (maxConcurrent 2), 0 in acme/web (cap 1)" });
});

test("hostWhy says when new sessions start while the start window is closed, and nothing about it while open", () => {
  const cfg = config({ runner: { startWindow: { hours: "22:00-07:00", timezone: "Europe/Ljubljana" } } });
  const wins = Object.assign(new Map<string, string>(), { listed: true, absent: false, activity: new Map<string, number>() });
  try {
    setSystemTime(Date.UTC(2026, 11, 23, 12));
    expect(hostWhy(cfg, wins, "acme/web").map((r) => r.code)).toEqual(["sessions", "outside_window"]);
    expect(hostWhy(cfg, wins, "acme/web").at(-1)!.text).toBe("new sessions start at 22:00 (Europe/Ljubljana)");
    setSystemTime(Date.UTC(2026, 11, 23, 21));
    expect(hostWhy(cfg, wins, "acme/web").map((r) => r.code)).toEqual(["sessions"]);
  } finally {
    setSystemTime();
  }
});

test("call retries 429 and 503 with the same idempotency key up to 3 tries and 30s total wait, and formats retryAfter on errors", async () => {
  const node = { hub: "http://hub.test", tokenFile: "", token: "t" };
  const lim = (status: number, header?: string) =>
    Response.json({ error: status === 429 ? "rate_limited" : "busy", message: status === 429 ? "slow down" : "busy" }, { status, headers: header === undefined ? {} : { "retry-after": header } });

  const keys: (string | null)[] = [];
  const waits: number[] = [];
  const wait: Sleep = async (ms) => void waits.push(ms);
  let replies: Response[] = [lim(429, "2"), Response.json({ ok: true })];
  const io = {
    fetch: (async (r: Request) => {
      keys.push(r.headers.get("idempotency-key"));
      return replies.shift()!;
    }) as typeof fetch,
  };
  expect(await call(io, node, "POST", "/v1/tasks/propose", { title: "x" }, { retry: true, wait })).toEqual({ ok: true });
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(waits).toEqual([2000]);

  waits.length = 0;
  replies = [lim(503, "1"), Response.json({ ok: 1 })];
  expect(await call(io, node, "GET", "/v1/tasks", undefined, { retry: true, wait })).toEqual({ ok: 1 });
  expect(waits).toEqual([1000]);

  waits.length = 0;
  let calls = 0;
  const zero = { fetch: (async (_r: Request) => (calls++, lim(429, "0"))) as typeof fetch };
  const err0 = (await call(zero, node, "GET", "/v1/tasks", undefined, { retry: true, wait }).catch((e) => e)) as Error & { retryAfter?: number };
  expect(calls).toBe(3);
  expect(waits).toEqual([0, 0]);
  expect(err0.message).toEndWith(", retry in 0s");
  expect(err0.retryAfter).toBe(0);

  for (const secs of [40, 3600]) {
    waits.length = 0;
    calls = 0;
    const big = { fetch: (async (_r: Request) => (calls++, lim(429, String(secs)))) as typeof fetch };
    const err = (await call(big, node, "GET", "/v1/tasks", undefined, { retry: true, wait }).catch((e) => e)) as Error & { retryAfter?: number };
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(err.message).toEndWith(`, retry in ${secs}s`);
    expect(err.retryAfter).toBe(secs);
  }

  waits.length = 0;
  replies = [lim(429, "15"), lim(429, "15"), Response.json({ ok: 2 })];
  expect(await call(io, node, "GET", "/v1/tasks", undefined, { retry: true, wait })).toEqual({ ok: 2 });
  expect(waits).toEqual([15_000, 15_000]);

  waits.length = 0;
  replies = [lim(429, "20"), lim(429, "15")];
  const overBudget = (await call(io, node, "GET", "/v1/tasks", undefined, { retry: true, wait }).catch((e) => e)) as Error & { retryAfter?: number };
  expect(waits).toEqual([20_000]);
  expect(overBudget.message).toEndWith(", retry in 15s");
  expect(overBudget.retryAfter).toBe(15);

  for (const bad of [undefined, "not-a-number", "-5"]) {
    waits.length = 0;
    calls = 0;
    const noHdr = { fetch: (async (_r: Request) => (calls++, lim(429, bad))) as typeof fetch };
    const err = (await call(noHdr, node, "GET", "/v1/tasks", undefined, { retry: true, wait }).catch((e) => e)) as Error & { retryAfter?: number };
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(err.message).not.toContain("retry in");
    expect(err.retryAfter).toBeUndefined();
  }

  waits.length = 0;
  calls = 0;
  const noRetry = { fetch: (async (_r: Request) => (calls++, lim(429, "2"))) as typeof fetch };
  const errNoRetry = (await call(noRetry, node, "GET", "/v1/tasks").catch((e) => e)) as Error & { retryAfter?: number };
  expect(calls).toBe(1);
  expect(errNoRetry.message).toEndWith(", retry in 2s");
  expect(errNoRetry.retryAfter).toBe(2);

  const ac = new AbortController();
  calls = 0;
  const aborted = { fetch: (async (_r: Request) => (calls++, lim(429, "5"))) as typeof fetch };
  const cancelWait: Sleep = async (_ms, signal) => {
    ac.abort(new Error("stopped"));
    expect(signal).toBe(ac.signal);
  };
  await expect(call(aborted, node, "GET", "/v1/tasks", undefined, { signal: ac.signal, retry: true, wait: cancelWait })).rejects.toThrow("stopped");
  expect(calls).toBe(1);
});

test("a refusal worth retrying whose body stalls past the deadline keeps its status and Retry-After; any other cut-off answer fails as the deadline", async () => {
  const node = { hub: "http://hub.test", tokenFile: "", token: "t" };
  const stalled = (status: number) => {
    const ac = new AbortController();
    const body = new ReadableStream({ start: (c) => void setTimeout(() => (ac.abort(new Error("no answer")), c.error(ac.signal.reason)), 5) });
    const io = { fetch: (async () => new Response(body, { status, statusText: "Slow", headers: { "retry-after": "7" } })) as unknown as typeof fetch };
    return call(io, node, "GET", "/v1/feed", undefined, { signal: ac.signal }).catch((e) => [e.message, e.status, e.retryAfter]);
  };
  expect(await Promise.all([429, 503, 502, 408, 401, 200].map(stalled))).toEqual([
    ["hub: 429: Slow, retry in 7s", 429, 7],
    ["hub: 503: Slow, retry in 7s", 503, 7],
    ["hub: 502: Slow", 502, 7],
    ["hub: 408: Slow", 408, 7],
    ["no answer", undefined, undefined],
    ["no answer", undefined, undefined],
  ]);
});

test("sleep resolves at once on an already-aborted signal and removes its abort listener when the timer fires", async () => {
  const already = new AbortController();
  already.abort();
  await sleep(60_000, already.signal);
  const doneAc = new AbortController();
  let removed = 0;
  const origRemove = doneAc.signal.removeEventListener.bind(doneAc.signal);
  doneAc.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed++;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];
  await sleep(1, doneAc.signal);
  expect(removed).toBe(1);
});

test("task show, msg, msg ls, feed and a session's artifact print no raw control or bidi character, as JSON of the same text", async () => {
  const { io, node } = setup();
  const body = "ok\x9b2J\x7f\u202eevil\u200b";
  await task(io, node, "new", ["acme/web", "Fix login"], { "--body": body });
  await say(io, node, "T-1", "status", body);
  const fed: string[] = [];
  const read: string[] = [];
  await feed(io, node, 0, false, (l) => fed.push(l));
  await thread(io, node, "T-1", (l) => read.push(l));
  const shown = (await task(io, node, "show", ["T-1"], {}))!;
  const file = join(root, "s.hubtoken");
  writeFileSync(file, JSON.stringify({ hub: node.hub, task: "T-1", token: "tdr_session" }));
  const artifact = (await sessionCommand({ fetch: (async () => Response.json({ body })) as unknown as typeof fetch }, file, ["artifact", "notes", "{}"]))!;
  expect([...fed, ...read, shown, artifact].join("").replaceAll("\n", "")).not.toMatch(/[\p{Cc}\u202e\u200b]/u);
  expect(fed.map((l) => JSON.parse(l)).find((e) => e.kind === "task.message").payload.body).toBe(body);
  expect(JSON.parse(read[0]!.slice(read[0]!.indexOf('"')))).toBe(body);
  expect(JSON.parse(shown).task.body).toBe(body);
  expect(JSON.parse(artifact)).toEqual({ body });
});

test("interactive and session commands retry 429/503 while joinHub, why, status and team do not", async () => {
  const { db, io, node } = setup();
  const waited: number[] = [];
  const wait: Sleep = async (ms) => void waited.push(ms);
  const once429 = (next: typeof fetch) => {
    let hit = false;
    let count = 0;
    const keys: (string | null)[] = [];
    const wrapped = {
      fetch: (async (r: Request) => {
        count++;
        keys.push(r.headers.get("idempotency-key"));
        if (!hit) {
          hit = true;
          return Response.json({ error: "rate_limited", message: "slow down" }, { status: 429, headers: { "retry-after": "2" } });
        }
        return next(r);
      }) as typeof fetch,
    };
    return { io: wrapped, count: () => count, keys };
  };

  const t = once429(io.fetch);
  expect(JSON.parse(await task(t.io, node, "new", ["acme/web", "Retry task"], {}, undefined, wait))).toMatchObject({ result: "created", task: { id: "T-1" } });
  expect(t.count()).toBe(2);
  expect(t.keys[0]).toBe(t.keys[1]);

  const m = once429(io.fetch);
  expect(JSON.parse(await say(m.io, node, "T-1", "status", "ok", {}, wait))).toMatchObject({ message_id: 1 });
  expect(m.count()).toBe(2);

  const a = once429(io.fetch);
  expect(await asks(a.io, node, undefined, [], wait)).toBe("");
  expect(a.count()).toBe(2);

  const th = once429(io.fetch);
  const lines: string[] = [];
  await thread(th.io, node, "T-1", (l) => lines.push(l), wait);
  expect(lines).toHaveLength(1);
  expect(th.count()).toBeGreaterThanOrEqual(3);

  const f = once429(io.fetch);
  await feed(f.io, node, 0, false, () => {}, undefined, wait);
  expect(f.count()).toBeGreaterThanOrEqual(2);

  const ib = once429(io.fetch);
  await inbox(ib.io, node, 0, wait);
  expect(ib.count()).toBe(2);

  const artFile = join(root, "s.hubtoken");
  writeFileSync(artFile, JSON.stringify({ hub: node.hub, task: "T-1", token: "tdr_session" }));
  const art = once429((async (_r: Request) => Response.json({ artifact_id: 1 })) as typeof fetch);
  expect(JSON.parse((await sessionCommand(art.io, artFile, ["artifact", "notes", '{"handoff":"x"}'], () => {}, wait))!)).toEqual({ artifact_id: 1 });
  expect(art.count()).toBe(2);
  expect(art.keys[0]).toBe(art.keys[1]);

  const j = once429(io.fetch);
  const code = newAgent(db, Date.now(), "no-retry");
  await expect(joinHub(j.io, { ...node, tokenFile: join(root, "j.token") }, code)).rejects.toThrow("retry in 2s");
  expect(j.count()).toBe(1);

  const w = once429(io.fetch);
  await expect(why(w.io, node, "T-1", false)).rejects.toThrow("retry in 2s");
  expect(w.count()).toBe(1);

  const st = once429(io.fetch);
  expect(await hubStatus(st.io, node)).toEqual({ error: "hub: rate_limited: slow down, retry in 2s" });
  expect(st.count()).toBe(1);

  const tmPaths: string[] = [];
  const tmIo = { fetch: (async (r: Request) => (tmPaths.push(new URL(r.url).pathname), Response.json({ error: "rate_limited", message: "slow down" }, { status: 429, headers: { "retry-after": "2" } }))) as typeof fetch };
  expect(await team(tmIo, node)).toEqual({ error: "hub: rate_limited: slow down, retry in 2s", code: "rate_limited" });
  expect(tmPaths.filter((p) => p === "/v1/presence")).toHaveLength(1);

  const wk = once429(io.fetch);
  const ndb = nodeStore(join(root, "worker-retry.db"));
  const wkLogs: string[] = [];
  try {
    const wkr = nodeWorker({ ...config({}), node }, { run: async () => ({ code: 0, out: "", err: "" }), dry: false, log: (m) => wkLogs.push(m), home: root, fetch: wk.io.fetch }, ndb);
    expect(await wkr.next({ max: 1, repos: ["acme/web"] })).toEqual([]);
    expect(wk.count()).toBe(1);
    expect(wkLogs.join("\n")).toContain("retry in 2s");
  } finally {
    ndb.close();
  }
});

test("in a live agent session on a remote hub, a tdo_ owner token refuses every hub write without calling fetch while reads still work", async () => {
  const { db, io, node, run } = setup();
  await run("new", ["acme/web", "Seed"]);
  let calls = 0;
  const counted = { fetch: ((r: Request) => (calls++, io.fetch(r))) as typeof fetch };
  const inSession = { ...node, session: true };
  const writes: (() => Promise<unknown>)[] = [
    () => task(counted, inSession, "new", ["acme/web", "Blocked"], {}),
    () => task(counted, inSession, "claim", ["T-1"], {}),
    () => task(counted, inSession, "cancel", ["T-1"], {}),
    () => task(counted, inSession, "reopen", ["T-1"], {}),
    () => task(counted, inSession, "park", ["T-1"], {}),
    () => task(counted, inSession, "unpark", ["T-1"], {}),
    () => task(counted, inSession, "renew", ["T-1"], { "--attempt": "1", "--fence": "1" }),
    () => task(counted, inSession, "report", ["T-1", "working"], { "--attempt": "1", "--fence": "1" }),
    () => say(counted, inSession, "T-1", "status", "nope"),
    () => asks(counted, inSession, "answer", ["1", "yes"]),
    () => asks(counted, inSession, "release", ["1"]),
  ];
  for (const id of ["gh-37", "acme/web/t-1"]) {
    const hold = { "--attempt": "1", "--fence": "1" };
    writes.push(...["claim", "cancel", "reopen", "park", "unpark", "renew", "report"].map((sub) => () => task(counted, inSession, sub, [id, "working"], hold)), () => say(counted, inSession, id, "status", "nope"));
  }
  for (const w of writes) await expect(w()).rejects.toThrow(OWNER_TOKEN_REFUSAL);
  const ownerSessionFile = join(root, "owner.hubtoken");
  writeFileSync(ownerSessionFile, JSON.stringify({ hub: node.hub, task: "T-1", token: readFileSync(node.tokenFile, "utf8").trim() }));
  for (const argv of [
    ["task", "status", "nope"],
    ["task", "new", "acme/web", "Follow-up"],
    ["msg", "finding", "nope"],
    ["msg", "gh-37", "finding", "nope"],
    ["artifact", "notes", '{"handoff":"x"}'],
  ])
    await expect(sessionCommand(counted, ownerSessionFile, argv)).rejects.toThrow(OWNER_TOKEN_REFUSAL);
  expect(calls).toBe(0);

  expect(await task(counted, inSession, "ls", [], {})).toContain("T-1");
  expect(await task(counted, inSession, "show", ["T-1"], {})).toContain('"id": "T-1"');
  expect(await asks(counted, inSession, undefined, [])).toBe("");
  await thread(counted, inSession, "T-1", () => {});
  expect(JSON.parse((await sessionCommand(counted, ownerSessionFile, ["task", "show"]))!).task.id).toBe("T-1");
  expect(await sessionCommand(counted, ownerSessionFile, ["asks"])).toBe("");
  expect(calls).toBeGreaterThan(0);

  const agentNode = { ...node, tokenFile: join(root, "agent.token"), session: true };
  writeFileSync(agentNode.tokenFile, `${redeem(db, Date.now(), newAgent(db, Date.now(), "laptop", "nejc", { interactive: true })).token}\n`);
  expect(JSON.parse(await task(io, agentNode, "new", ["acme/web", "Allowed"], { "--for": "me" })).result).toBe("created");
  expect(JSON.parse(await say(io, { ...inSession, local: true }, "T-1", "status", "local ok")).message_id).toBeNumber();

  const claimed = await run("claim", ["T-1"]);
  const minted = await call(io, node, "POST", "/v1/tasks/T-1/session-token", { attempt_id: claimed.attempt_id, fence: claimed.fence });
  expect(minted.token).toMatch(/^tdr_/);
  const runnerSessionFile = join(root, "runner-owner.hubtoken");
  writeFileSync(runnerSessionFile, JSON.stringify({ hub: node.hub, task: minted.task, token: minted.token }));
  expect(JSON.parse((await sessionCommand(io, runnerSessionFile, ["task", "status", "runner ok"]))!).message_id).toBeNumber();
  expect(JSON.parse((await sessionCommand(io, runnerSessionFile, ["msg", "finding", "runner finding"]))!).message_id).toBeNumber();
  expect(JSON.parse((await sessionCommand(io, runnerSessionFile, ["task", "new", "acme/web", "Follow-up"]))!).task.parent_id).toBe("T-1");
  expect(JSON.parse((await sessionCommand(io, runnerSessionFile, ["artifact", "notes", '{"handoff":"ok"}']))!).artifact_id).toBeNumber();
});

test("CLI: inside a registered Claude session, a tdo_ token refuses every remote hub write (including through timeout/env) while reads, private/share, plain shells and tdr_ tokens work", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    const owner = ownerToken(db, Date.now(), "nejc");
    const agent = redeem(db, Date.now(), newAgent(db, Date.now(), "laptop", "nejc", { interactive: true })).token;
    const tokenFile = join(root, "node.token");
    writeFileSync(tokenFile, `${owner}\n`);
    const cfg = join(root, "tender.json");
    writeFileSync(cfg, JSON.stringify({ host: "laptop", dev: { hub: s.url.origin, token: `file:${tokenFile}` } }));
    const ws = join(root, ".tender/ws");
    mkdirSync(ws, { recursive: true });
    const ndb = nodeStore(join(ws, NODE_DB));
    register(ndb, Date.now(), { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "default" }, sessionProcess(process.pid));
    ndb.close();

    const runCli = async (cmd: string[], wrap: string[] = []) => {
      const p = Bun.spawn([...wrap, process.execPath, resolve(import.meta.dir, "../tender.ts"), ...cmd, "--config", cfg], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code, out, err };
    };

    await task({ fetch }, { hub: s.url.origin, tokenFile }, "new", ["acme/web", "Seed"], {});
    const eventsBefore = db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n;

    for (const [cmd, wrap] of [
      [["task", "new", "acme/web", "Nope"], []],
      [["task", "claim", "T-1"], []],
      [["task", "status", "T-1", "Nope"], []],
      [["task", "status", "Nope"], []],
      [["task", "cancel", "T-1"], []],
      [["msg", "T-1", "finding", "Nope"], []],
      [["msg", "finding", "Nope"], []],
      [["asks", "answer", "1", "yes"], []],
      [["asks", "release", "1"], []],
      [["task", "new", "acme/web", "Wrapped"], ["timeout", "10"]],
      [["msg", "T-1", "status", "Wrapped"], ["env", "FOO=1"]],
      [["asks", "release", "1"], ["timeout", "10", "env", "FOO=1"]],
    ] as [string[], string[]][]) {
      const r = await runCli(cmd, wrap);
      expect(r.code, cmd.join(" ")).toBe(1);
      expect(r.err.trim(), cmd.join(" ")).toBe(OWNER_TOKEN_REFUSAL);
    }
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()!.n).toBe(eventsBefore);

    expect((await runCli(["task", "ls"])).code).toBe(0);
    expect((await runCli(["task", "show", "T-1"])).code).toBe(0);
    expect((await runCli(["msg", "ls", "T-1"])).code).toBe(0);
    expect((await runCli(["asks"])).code).toBe(0);
    expect((await runCli(["private"])).code).toBe(0);
    expect((await runCli(["share"])).code).toBe(0);

    writeFileSync(tokenFile, `${agent}\n`);
    expect((await runCli(["msg", "T-1", "status", "from agent"])).code).toBe(0);

    writeFileSync(tokenFile, `${owner}\n`);
    const ndb2 = nodeStore(join(ws, NODE_DB));
    ndb2.run("UPDATE sessions SET dead_at = ?", [Date.now()]);
    ndb2.close();
    expect((await runCli(["msg", "T-1", "status", "from human shell"])).code).toBe(0);

    writeFileSync(join(ws, NODE_DB), "not a sqlite database");
    expect((await runCli(["task", "ls"])).code).toBe(0);
    expect((await runCli(["task", "show", "T-1"])).code).toBe(0);
    expect((await runCli(["asks"])).code).toBe(0);
    expect((await runCli(["feed", "--after", "0", "--no-follow"])).code).toBe(0);
  } finally {
    await s.stop();
  }
}, CLI_TIMEOUT);

test("call sends this tender's version, and no header when it is unknown", async () => {
  const script = `
    import { call } from "${join(import.meta.dir, "../src/node/cli")}";
    const fetch = async (r) => Response.json({ sent: r.headers.get("tender-version") });
    console.log(JSON.stringify(await call({ fetch }, { hub: "http://hub", tokenFile: "" }, "GET", "/v1/tasks", undefined, { bearer: "tok" })));`;
  const sent = (env: Record<string, string | undefined>) => JSON.parse(Bun.spawnSync([process.execPath, "-e", script], { env }).stdout.toString()).sent;
  expect(sent({ ...process.env, TENDER_VERSION: "0.30.2" })).toBe("0.30.2");
  // No git on PATH, so no tag either.
  expect(sent({ HOME: root, PATH: root })).toBeNull();
}, CLI_TIMEOUT);

test("hub.heartbeat takes an https URL only, and a refusal never shows the value", () => {
  expect(config({ hub: { heartbeat: "https://ping.example/uuid" } }).hub?.heartbeat).toBe("https://ping.example/uuid");
  for (const bad of ["http://ping.example/uuid", "https://ping.example/uu id", "https://:uuid", "uuid", "", null, ["https://ping.example/uuid"]]) {
    let said = "";
    try {
      config({ hub: { heartbeat: bad } });
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toContain("hub.heartbeat: an https:// URL");
    expect(said).not.toContain("uuid");
  }
});

test("a ticket's ID costs a command one lookup and then goes out as its T-<n>; a T-<n> or <system>:<id> costs none", async () => {
  const node = { hub: "http://hub", tokenFile: "", token: "t" };
  const sent: string[] = [];
  const fetch = (async (r: Request) => {
    const u = new URL(r.url);
    sent.push(`${r.method} ${decodeURIComponent(u.pathname + (u.searchParams.has("name") || u.searchParams.has("ref") ? u.search : ""))}${u.pathname === "/v1/renew" ? ` ${((await r.json()) as any).holds[0].task}` : ""}`);
    return Response.json({ task: u.searchParams.has("name") ? "T-7" : { id: "T-7" }, leases: [{ task: "T-7" }], reasons: [], runners: [], events: [], next: 0 });
  }) as unknown as typeof globalThis.fetch;
  const io = { fetch };
  const hold = { "--attempt": "1", "--fence": "1" };
  // The lookup already gives a feed the number it filters by.
  const FEED = 9;
  const commands: [string, (id: string) => Promise<unknown>][] = [
    ["GET /v1/tasks/ID", (id) => task(io, node, "show", [id], {})],
    ...["claim", "cancel", "reopen", "park", "unpark"].map((sub): [string, (id: string) => Promise<unknown>] => [`POST /v1/tasks/ID/${sub}`, (id) => task(io, node, sub, [id], {})]),
    ["POST /v1/tasks/ID/report", (id) => task(io, node, "report", [id, "working"], hold)],
    ["POST /v1/renew ID", (id) => task(io, node, "renew", [id], hold)],
    ["POST /v1/tasks/ID/messages", (id) => say(io, node, id, "status", "hi")],
    ["GET /v1/tasks/ID", (id) => feed(io, node, 0, false, () => {}, id)],
    ["GET /v1/why?ref=ID", (id) => why(io, node, id, true)],
  ];
  for (const [i, [want, run]] of commands.entries())
    for (const [id, as] of [["T-7", "T-7"], ["github:acme/web#37", "github:acme/web#37"], ["gh-37", "T-7"]] as const) {
      sent.length = 0;
      await run(id);
      expect(sent.filter((x) => x !== "GET /v1/feed")).toEqual([...(id === as ? [] : ["GET /v1/tasks?name=gh-37"]), ...(id !== as && i === FEED ? [] : [want.replace("ID", as)])]);
    }
  const stored = [{ id: "T-1" }, { id: "T-2" }];
  for (const answer of [{ tasks: stored }, { tasks: stored.slice(1) }, { tasks: [] }, {}, null, { task: { id: "T-1" } }, { task: "T-1/cancel" }, { task: 1 }, '{"task": "T-1']) {
    const other = { fetch: (async (r: Request) => (sent.push(r.method), typeof answer === "string" ? new Response(answer) : Response.json(answer))) as unknown as typeof globalThis.fetch };
    for (const run of [() => task(other, node, "cancel", ["gh-99"], {}), () => say(other, node, "gh-99", "status", "hi")]) {
      sent.length = 0;
      await expect(run()).rejects.toThrow(typeof answer === "string" ? /^hub: 200: unreadable answer: / : "hub: it did not look up gh-99, so nothing was done; use the task's T-<n>");
      expect(sent).toEqual(["GET"]);
    }
  }
  const none = { fetch: (async () => Response.json({ error: "not_found", message: "no task gh-9" }, { status: 404 })) as unknown as typeof globalThis.fetch };
  await expect(task(none, node, "cancel", ["gh-9"], {})).rejects.toMatchObject({ code: "not_found", message: "hub: not_found: no task gh-9" });
  await expect(why(none, node, "gh-9", true)).rejects.toThrow("no task gh-9; a ticket with no task yet is named <system>:<external id>");
});

test("a hub that never answers ends a command on time, a write saying it may have landed; a socket error drops the advice meant for fetch's caller", async () => {
  const { node } = setup();
  const hang = { fetch: ((r: Request) => new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)))) as unknown as typeof fetch };
  await expect(call(hang, node, "GET", "/v1/tasks", undefined, { timeout: 20 })).rejects.toThrow(/^hub http:\/\/hub.test: no answer in time$/);
  await expect(call(hang, node, "POST", "/v1/tasks/propose", {}, { timeout: 20 })).rejects.toThrow("hub http://hub.test: no answer in time; it may still have taken this, so look before you repeat it");
  await expect(call(hang, node, "POST", "/v1/tasks/propose", {}, { signal: AbortSignal.timeout(20) })).rejects.toThrow(/no answer in time$/);
  const cut = { fetch: (async (r: Request) => new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("{")), r.signal.addEventListener("abort", () => c.error(r.signal.reason))) }))) as unknown as typeof fetch };
  await expect(call(cut, node, "GET", "/v1/tasks", undefined, { timeout: 20 })).rejects.toThrow("no answer in time");
  const refused = { fetch: (async () => Promise.reject(Object.assign(new Error("The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"), { code: "ECONNRESET" }))) as unknown as typeof fetch };
  await expect(call(refused, node, "GET", "/v1/tasks")).rejects.toThrow(/^hub http:\/\/hub.test: The socket connection was closed unexpectedly\.$/);
});

test("every command gives its hub call a limit, and a followed feed one longer than its own wait", async () => {
  const { node } = setup();
  const limits: number[] = [];
  using _ = spyOn(AbortSignal, "timeout").mockImplementation((ms) => (limits.push(ms), new AbortController().signal));
  const io = { fetch: (async () => Response.json({}, { status: 404 })) as unknown as typeof fetch };
  for (const run of [() => task(io, node, "ls", [], {}), () => say(io, node, "T-1", "status", "x"), () => why(io, node, "T-1", false), () => asks(io, node, undefined, []), () => feed(io, node, 1, true)]) await expect(run()).rejects.toThrow("hub: 404");
  expect(limits).toEqual([30_000, 30_000, 30_000, 30_000, 55_000]);
});

test("task ls lists every task, past the hub's page of 500", async () => {
  const { db, io, node } = setup();
  for (let i = 1; i <= 1001; i++) propose(db, Date.now(), 1, { repo: "acme/web", title: `Task ${i}` });
  const lines = (await task(io, node, "ls", [], {})).split("\n");
  expect([lines.length, new Set(lines).size, lines.at(-1)]).toEqual([1001, 1001, "T-1001\topen\tacme/web\tTask 1001"]);
});

test("a local hub's missing token names what brings it back, since join refuses there", async () => {
  const { io, node } = setup();
  await expect(task(io, { ...node, tokenFile: join(root, "missing"), local: true }, "ls", [], {})).rejects.toThrow(/no hub token at .*missing; run this again, which writes a new one$/);
});
