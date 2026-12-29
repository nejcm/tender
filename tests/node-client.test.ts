import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { ownerToken } from "../src/hub/auth";
import { position } from "../src/hub/feed";
import type { FeedEvent } from "../src/protocol";
import { propose } from "../src/hub/tasks";
import { backoff } from "../src/node/cli";
import { cursor, DEAD_MS, follow, NODE_DB, type Sleep } from "../src/node/client";
import { root, useTempRoot, nodeStore } from "./helpers";

useTempRoot();

const MIN = 60_000;
type Mode = "up" | "refuse" | "stall";

const setup = () => {
  const db = memoryDb();
  const api = hub(db);
  const node = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, `${ownerToken(db, Date.now(), "nejc")}\n`);
  const s = {
    db,
    node,
    mode: "up" as Mode,
    clock: 0,
    outageAt: undefined as number | undefined,
    sent: [] as { mode: Mode; path: string; body?: Record<string, number> }[],
    backoffs: [] as number[],
    logs: [] as string[],
    file: join(root, NODE_DB),
    last: () => db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id,
    all: () => db.query<{ id: number }, []>("SELECT id FROM events ORDER BY id").all().map((r) => r.id),
    task: (title: string) => propose(db, Date.now(), 1, { repo: "acme/web", title }),
  };
  const io = {
    log: (m: string) => s.logs.push(m),
    fetch: (async (r: Request) => {
      const url = new URL(r.url);
      s.sent.push({ mode: s.mode, path: url.pathname + url.search, body: r.method === "POST" ? await r.clone().json() : undefined });
      if (s.mode === "refuse") throw new TypeError("connection refused");
      if (s.mode === "stall") return new Promise((_, fail) => (r.signal.aborted ? fail(r.signal.reason) : r.signal.addEventListener("abort", () => fail(r.signal.reason))));
      return api.fetch(r);
    }) as typeof fetch,
  };
  // The dead-connection timer fires only while the hub is silent; every other sleep advances the clock at once.
  const wait: Sleep = async (ms, signal) => {
    if (ms === DEAD_MS && s.mode !== "stall") return new Promise((done) => signal!.addEventListener("abort", () => done(), { once: true }));
    s.clock += ms;
    if (ms !== DEAD_MS) s.backoffs.push(ms);
    if (s.outageAt !== undefined) s.mode = s.clock - s.outageAt >= 10 * MIN ? "up" : s.clock - s.outageAt >= 5 * MIN ? "stall" : "refuse";
  };
  const run = (deliver: (e: FeedEvent, stop: () => void) => unknown) => {
    const stop = new AbortController();
    const nodeDb = nodeStore(s.file);
    return follow(io, node, nodeDb, (e) => deliver(e, () => stop.abort()), stop.signal, wait).finally(() => nodeDb.close());
  };
  return { s, run };
};

test("after the hub is gone for 10 simulated minutes the node resumes from its cursor with no gap and no duplicate", async () => {
  using _ = spyOn(Math, "random").mockReturnValue(0.5);
  const { s, run } = setup();
  s.task("Before");
  const got: number[] = [];
  let before = 0;
  let last = Infinity;
  await run((e, stop) => {
    got.push(e.id);
    if (e.kind === "task.created" && s.outageAt === undefined) {
      before = e.id;
      s.outageAt = s.clock;
      s.mode = "refuse";
      for (const t of ["During 1", "During 2", "During 3"]) s.task(t);
      last = s.last();
    }
    if (e.id === last) stop();
  });

  expect(got).toEqual(s.all());
  expect(s.clock - s.outageAt!).toBeGreaterThanOrEqual(10 * MIN);
  expect(s.logs.some((l) => l.includes("connection refused"))).toBe(true);
  expect(s.logs.some((l) => l.includes(`no answer from the hub in ${DEAD_MS / 1000}s`))).toBe(true);
  expect(s.backoffs.slice(0, 8)).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  expect(Math.max(...s.backoffs)).toBe(MIN / 2);
  expect(s.logs.map((l) => Number(/retrying in (.+)s$/.exec(l)![1]) * 1000)).toEqual(s.backoffs);
  const back = s.sent.findIndex((r, i) => r.mode === "up" && i > 0 && s.sent[i - 1]!.mode !== "up");
  expect(s.sent.slice(back, back + 2)).toEqual([
    { mode: "up", path: "/v1/ack", body: { event_id: before } },
    { mode: "up", path: `/v1/feed?wait=25&after=${before}`, body: undefined },
  ]);
  const nodeDb = nodeStore(s.file);
  expect(cursor(nodeDb)).toBe(last);
  nodeDb.close();
});

test("an event whose delivery fails is not acked and is retried, in order", async () => {
  const { s, run } = setup();
  s.task("One");
  s.task("Two");
  const [one, two] = s.all().slice(-2) as [number, number];
  const got: number[] = [];
  let fails = 0;
  await run((e, stop) => {
    if (e.id === two && fails++ < 2) {
      const nodeDb = nodeStore(s.file);
      const saved = cursor(nodeDb);
      nodeDb.close();
      expect(saved).toBe(one);
      if (fails === 2) expect(position(s.db, 1)).toBe(one);
      throw new Error("session gone");
    }
    got.push(e.id);
    if (e.id === two) stop();
  });
  expect(got).toEqual(s.all());
  expect(s.logs.filter((l) => l.includes("session gone"))).toHaveLength(2);
  expect(s.sent.filter((r) => r.path === "/v1/ack").map((r) => r.body!.event_id)).toEqual([one]);
});

test("a busy feed is acked at most every 10 seconds, however many pages it brings", async () => {
  const { s, run } = setup();
  let now = Date.now();
  using _ = spyOn(Date, "now").mockImplementation(() => now);
  s.task("Task 0");
  let made = 0;
  const seen: number[] = [];
  await run((e, stop) => {
    if (e.kind !== "task.created") return;
    seen.push(e.id);
    if (made === 40) return stop();
    now += 1000;
    s.task(`Task ${++made}`);
  });
  const acks = s.sent.filter((r) => r.path === "/v1/ack").map((r) => r.body!.event_id);
  expect(seen).toHaveLength(41);
  expect(acks).toEqual([0, 10, 20, 30].map((i) => seen[i]!));
});

test("a clock set back does not hold the ack until it has caught up", async () => {
  const { s, run } = setup();
  let now = Date.now();
  using _ = spyOn(Date, "now").mockImplementation(() => now);
  s.task("Task 0");
  let made = 0;
  await run((e, stop) => {
    if (e.kind !== "task.created") return;
    if (made === 3) return stop();
    if (made === 1) now -= 60 * 60_000;
    s.task(`Task ${++made}`);
  });
  expect(s.sent.filter((r) => r.path === "/v1/ack").length).toBeGreaterThan(1);
});

test("a restarted node reads its cursor from node.db, not the hub's read position", async () => {
  const { s, run } = setup();
  s.task("One");
  const first = s.last();
  await run((e, stop) => void (e.id === first && stop()));
  expect(position(s.db, 1)).toBe(0);

  s.task("Two");
  s.sent.length = 0;
  const got: number[] = [];
  await run((e, stop) => {
    got.push(e.id);
    if (e.id === s.last()) stop();
  });
  expect(got).toEqual(s.all().filter((id) => id > first));
  expect(s.sent.slice(0, 2).map((r) => r.path)).toEqual(["/v1/ack", `/v1/feed?wait=25&after=${first}`]);
  expect(position(s.db, 1)).toBe(first);
});

test("a cursor a restored hub never gave out is cleared once and the feed resumes from the hub's read position", async () => {
  const { s, run } = setup();
  s.task("One");
  const nodeDb = nodeStore(s.file);
  nodeDb.run("INSERT INTO feed_cursor VALUES (1, 999)");
  nodeDb.close();
  const got: number[] = [];
  await run((e, stop) => {
    got.push(e.id);
    if (e.id === s.last()) stop();
  });
  expect(got).toEqual(s.all());
  expect(s.logs).toEqual([expect.stringContaining("hub: cursor_unknown")]);
  expect(s.logs[0]).toContain("saved cursor is cleared");
  expect(s.backoffs).toEqual([]);
});

test("a backoff is anywhere from 0 to its cap, on top of the server's Retry-After", () => {
  using random = spyOn(Math, "random");
  for (const [r, plain, asked] of [[0, 0, 7000], [0.25, 250, 7250], [0.999999, 1000, 8000]] as const) {
    random.mockReturnValue(r);
    expect([backoff(1000, new Error("down")), backoff(1000, { retryAfter: 7 })]).toEqual([plain, asked]);
  }
  expect(backoff(1000, { retryAfter: 2_592_000 })).toBe(2 ** 31 - 1);
});

test("a refused token stops the node instead of retrying", async () => {
  const { s, run } = setup();
  writeFileSync(s.node.tokenFile, "tdr_bogus\n");
  await expect(run(() => {})).rejects.toThrow("hub: token_invalid");
  expect(s.logs).toEqual([]);
});
