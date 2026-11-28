import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { newAgent, ownerToken } from "../src/hub/auth";
import { serve } from "../src/hub/serve";
import { feed, joinHub, task } from "../src/node/cli";
import { config, root, useTempRoot } from "./helpers";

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
  expect(config({ node: { hub: "https://hub.tailnet:7420/", token: "file:/t/node.token" } }).node).toEqual({ hub: "https://hub.tailnet:7420", tokenFile: "/t/node.token" });
  for (const [over, msg] of [
    [{ hub: { listen: "7420" } }, "hub.listen"],
    [{ hub: { listen: "a:70000" } }, "hub.listen"],
    [{ hub: { lease: {} } }, "hub: object with listen and db"],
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
