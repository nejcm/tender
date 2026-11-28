import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { OFFLINE_MS, STALE_MS } from "../src/hub/presence";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { hook, presence, register, reportPresence } from "../src/node/registry";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const MIN = 60_000;

const setup = () => {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const box = redeem(db, T0, newAgent(db, T0, "box")).token;
  const eve = ownerToken(db, T0, "eve");
  const api = hub(db, () => clock, [], () => {});
  let n = 0;
  const call = async (token: string, method: "GET" | "POST", body?: object) => {
    const res = await api.fetch(new Request("http://hub/v1/presence", { method, headers: { authorization: `Bearer ${token}`, ...(method === "POST" && { "idempotency-key": `k${++n}` }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const seen = async (token = owner) => ((await call(token, "GET")).body.sessions as { session_ref: string; state: string }[]).map((s) => `${s.session_ref} ${s.state}`);
  return { db, api, owner, box, eve, call, seen, step: (ms: number) => (clock += ms) };
};

test("presence moves working → idle → stale → offline on the clock; a session left out of a report is gone", async () => {
  const h = setup();
  expect((await h.call(h.box, "POST", { sessions: [{ session_ref: "claude:s1", state: "working" }, { session_ref: "codex:t1", state: "idle" }] })).status).toBe(200);
  expect(await h.seen()).toEqual(["claude:s1 working", "codex:t1 idle"]);
  h.step(MIN);
  await h.call(h.box, "POST", { sessions: [{ session_ref: "claude:s1", state: "idle" }] });
  expect(await h.seen()).toEqual(["claude:s1 idle"]);
  h.step(STALE_MS - 1);
  expect(await h.seen()).toEqual(["claude:s1 idle"]);
  h.step(1);
  expect(await h.seen()).toEqual(["claude:s1 stale"]);
  h.step(OFFLINE_MS - STALE_MS - 1);
  expect(await h.seen()).toEqual(["claude:s1 stale"]);
  h.step(1);
  expect(await h.seen()).toEqual(["claude:s1 offline"]);
  await h.call(h.box, "POST", { sessions: [{ session_ref: "claude:s1", state: "working" }] });
  expect(await h.seen()).toEqual(["claude:s1 working"]);
  expect(await h.seen(h.box)).toEqual(["claude:s1 working"]);
  expect(await h.seen(h.eve)).toEqual([]);
});

test("presence reports are validated", async () => {
  const h = setup();
  for (const sessions of [[{ session_ref: "claude:s1", state: "stale" }], [{ session_ref: "a b", state: "idle" }], [{ state: "idle" }], ["claude:s1"], Array.from({ length: 101 }, (_, i) => ({ session_ref: `c:${i}`, state: "idle" }))])
    expect((await h.call(h.box, "POST", { sessions })).status).toBe(400);
  expect(await h.seen()).toEqual([]);
});

test("a node reports its live sessions, busy as working, through POST /v1/presence", async () => {
  const h = setup();
  const db = openNodeDb(join(root, NODE_DB));
  const node = { hub: "http://hub", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, `${h.box}\n`);
  register(db, T0, { cli: "claude", id: "s1", address: null, repo: null, mode: null });
  register(db, T0, { cli: "codex", id: "t1", address: null, repo: null, mode: null });
  register(db, T0, { cli: "claude", id: "gone", address: null, repo: null, mode: null });
  hook(db, T0, "claude", { session_id: "s1", hook_event_name: "UserPromptSubmit" }, undefined, {}, () => undefined);
  db.run("UPDATE sessions SET dead_at = 1 WHERE id = 'gone'");
  expect(presence(db)).toEqual([
    { session_ref: "claude:s1", state: "working" },
    { session_ref: "codex:t1", state: "idle" },
  ]);
  await reportPresence({ fetch: h.api.fetch as typeof fetch }, node, db);
  expect(await h.seen()).toEqual(["claude:s1 working", "codex:t1 idle"]);
});
