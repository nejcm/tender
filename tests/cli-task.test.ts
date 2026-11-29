import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, mintJoinCode, newAgent, ownerToken, revokeToken } from "../src/hub/auth";
import { serve } from "../src/hub/serve";
import { feed, joinHub, task } from "../src/node/cli";
import { parseArgs } from "../tender";
import { config, raw, root, useTempRoot } from "./helpers";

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
  expect(await run("report", ["T-1", "working"], hold)).toEqual({ ok: true });
  await run("report", ["T-1", "in_review"], { ...hold, "--pr": "https://github.com/acme/web/pull/3" });
  expect(await run("ls", [], { "--state": "in_review" })).toBe("T-1\tin_review\tacme/web\tFix login");
  expect((await run("show", ["T-1"])).refs.map((r: { system: string }) => r.system)).toEqual(["github", "pr"]);

  expect(await run("cancel", ["T-2"])).toEqual({ ok: true });
  await expect(run("cancel", ["T-2"])).rejects.toThrow("hub: task_closed");
  expect(await run("ls", [], { "--state": "canceled" })).toBe("T-2\tcanceled\tacme/api\tOther");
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
  expect(await joinHub(io, agent, code)).toBeGreaterThan(0);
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
  const laptop = as("laptop", redeem(db, Date.now(), newAgent(db, Date.now(), "laptop", "nejc", false, true)).token);
  const vps = as("vps", redeem(db, Date.now(), newAgent(db, Date.now(), "vps", "nejc")).token);
  await run("new", ["acme/web", "Anyone"]);
  expect((await laptop("new", ["acme/web", "Mine"], { "--for": "me" })).task).toMatchObject({ id: "T-2", reserved_for: 1 });
  await ana("new", ["acme/web", "Ana's"], { "--for": "me" });
  await run("new", ["acme/web", "Also mine"], { "--for": "me" });

  await expect(laptop("claim", ["T-1"])).rejects.toThrow("hub: not_reserved: T-1 is not reserved");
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

test("feed --task prints one line per event of that task, and exits 3, 4 and 6 for a bad, revoked and replaced token", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    const tokenFile = join(root, "node.token");
    const owner = ownerToken(db, Date.now(), "nejc");
    const cfg = join(root, "tender.json");
    writeFileSync(cfg, JSON.stringify(raw({ node: { hub: s.url.origin, token: `file:${tokenFile}` } })));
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
    redeem(db, Date.now(), mintJoinCode(db, Date.now(), 1, first.agentId, true));
    expect((await feedTask(first.token)).code).toBe(6);
  } finally {
    await s.stop();
  }
});

test("hub serve answers over a real socket and refuses an oversized body", async () => {
  const db = memoryDb();
  const s = serve(db, "127.0.0.1", 0, () => {});
  try {
    const node = { hub: s.url.origin, tokenFile: join(root, "node.token") };
    writeFileSync(node.tokenFile, ownerToken(db, Date.now(), "nejc"));
    expect(JSON.parse(await task({ fetch }, node, "new", ["acme/web", "Over HTTP"], {})).task.id).toBe("T-1");
    expect(await task({ fetch }, node, "ls", [], {})).toBe("T-1\topen\tacme/web\tOver HTTP");
    expect((await fetch(`${s.url.origin}/v1/tasks/propose`, { method: "POST", body: "x".repeat(2 << 20) })).status).toBe(413);
  } finally {
    await s.stop();
  }
});

test("hub and node config keys are validated; neither section leaves the config unchanged", () => {
  expect(config()).not.toHaveProperty("hub");
  expect(config()).not.toHaveProperty("node");
  expect(config({ hub: {} }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db") });
  expect(config({ hub: { listen: "[::1]:8080", db: "/x/hub.db" } }).hub).toEqual({ hostname: "::1", port: 8080, db: "/x/hub.db" });
  expect(config({ hub: { limits: { hopLimit: 2 } } }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db"), hopLimit: 2 });
  expect(config({ hub: { limits: { staggerSeconds: 90 } } }).hub).toEqual({ hostname: "127.0.0.1", port: 7420, db: join(root, "tender.db"), staggerMs: 90_000 });
  expect(config({ hub: { mention: { github: "@nejc", jira: "[~accountid:5b10]" } } }).hub?.mention).toEqual({ github: "@nejc", jira: "[~accountid:5b10]" });
  expect(config({ node: { hub: "https://hub.tailnet:7420/", token: "file:/t/node.token" } }).node).toEqual({ hub: "https://hub.tailnet:7420", tokenFile: "/t/node.token" });
  for (const [over, msg] of [
    [{ hub: { listen: "7420" } }, "hub.listen"],
    [{ hub: { listen: "a:70000" } }, "hub.listen"],
    [{ hub: { lease: {} } }, "hub: object with listen, db, limits and mention"],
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
    [{ hub: { db: "" } }, "hub.db"],
    [{ hub: { listen: null } }, "hub.listen"],
    [{ hub: { listen: ["a:1"] } }, "hub.listen"],
    [{ hub: { listen: { toString: null } } }, "hub.listen"],
    [{ node: { hub: "http://h:1 ", token: "file:/t" } }, "node.hub"],
    [{ node: { hub: "hub:7420", token: "file:/t" } }, "node.hub"],
    [{ node: { hub: "http://h/v1", token: "file:/t" } }, "node.hub"],
    [{ node: { hub: "http://h:1" } }, "node.token"],
    [{ node: { hub: "http://h:1", token: "tdr_secret" } }, "node.token"],
    [{ node: { hub: "http://h:1", token: "file:/t", slots: 2 } }, "node: object with hub and token"],
  ] as const)
    expect(() => config(over)).toThrow(msg);
});
