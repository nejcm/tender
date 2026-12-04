import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { OFFLINE_MS, report, STALE_MS } from "../src/hub/presence";
import { propose } from "../src/hub/tasks";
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

const X = "acme/x";
const Y = "acme/y";

// nejc's agents report: box holds [X, Y], laptop holds *; eve's agents read: rx holds [X], all holds *.
const team = () => {
  const h = setup();
  const box = redeem(h.db, T0, newAgent(h.db, T0, "box2", "nejc", false, false, [X, Y])).token;
  const laptop = redeem(h.db, T0, newAgent(h.db, T0, "laptop", "nejc", false, true)).token;
  const rx = redeem(h.db, T0, newAgent(h.db, T0, "rx", "eve", false, false, [X])).token;
  const all = redeem(h.db, T0, newAgent(h.db, T0, "all", "eve")).token;
  propose(h.db, T0, 1, { repo: X, title: "on x" });
  propose(h.db, T0, 1, { repo: Y, title: "on y" });
  const rows = async (token: string) => ((await h.call(token, "GET")).body.sessions as Record<string, unknown>[]).map((s) => `${s.identity}/${s.owner} ${s.session_ref} ${s.state} ${s.task} ${s.repo} ${s.branch}`);
  return { ...h, box, laptop, rx, all, rows };
};

test("GET /v1/presence shows another owner's session whose task or known checkout repo the reader holds, masking task and checkout details by their own repos", async () => {
  const h = team();
  await h.call(h.box, "POST", {
    sessions: [
      { session_ref: "c:xy", state: "working", task: "T-1", branch: "x-on-y", repo: Y, verified: true },
      { session_ref: "c:yx", state: "idle", task: "T-2", branch: "y-on-x", repo: X, verified: true },
      { session_ref: "c:z", state: "idle", branch: "z", repo: "acme/z", verified: true },
    ],
  });
  await h.call(h.laptop, "POST", {
    sessions: [
      { session_ref: "c:me", state: "idle", branch: "mine", repo: "nejc/dotfiles", verified: true },
      { session_ref: "c:head", state: "idle", repo: X, verified: true },
      { session_ref: "c:none", state: "idle" },
    ],
  });
  expect(h.db.query("SELECT branch, repo FROM presence WHERE session_ref = 'c:z'").get()).toEqual({ branch: null, repo: null });
  expect(await h.rows(h.rx)).toEqual(["box2/nejc c:xy working T-1 null null", "box2/nejc c:yx idle null acme/x y-on-x", "laptop/nejc c:head idle null acme/x null"]);
  expect(await h.rows(h.all)).toEqual(["box2/nejc c:xy working T-1 acme/y x-on-y", "box2/nejc c:yx idle T-2 acme/x y-on-x", "laptop/nejc c:head idle null acme/x null"]);
  expect(await h.rows(h.box)).toEqual(["box2/nejc c:xy working T-1 acme/y x-on-y", "box2/nejc c:yx idle T-2 acme/x y-on-x", "box2/nejc c:z idle null null null", "laptop/nejc c:head idle null acme/x null"]);
  const owned = ["box2/nejc c:xy working T-1 acme/y x-on-y", "box2/nejc c:yx idle T-2 acme/x y-on-x", "box2/nejc c:z idle null null null", "laptop/nejc c:head idle null acme/x null", "laptop/nejc c:me idle null nejc/dotfiles mine", "laptop/nejc c:none idle null null null"];
  expect(await h.rows(h.owner)).toEqual(owned);
  expect(await h.rows(h.laptop)).toEqual(["box2/nejc c:xy working T-1 acme/y x-on-y", "box2/nejc c:yx idle T-2 acme/x y-on-x", "laptop/nejc c:head idle null acme/x null", "laptop/nejc c:me idle null nejc/dotfiles mine", "laptop/nejc c:none idle null null null"]);

  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: [X], actions: ["*"] }), authenticate(h.db, T0, h.owner).tokenId]);
  expect(await h.rows(h.owner)).toEqual(["box2/nejc c:xy working T-1 null null", "box2/nejc c:yx idle null acme/x y-on-x", "box2/nejc c:z idle null null null", "laptop/nejc c:head idle null acme/x null", "laptop/nejc c:me idle null null null", "laptop/nejc c:none idle null null null"]);

  // A repo gains its hub row only by a proposal; then its sessions reach its readers.
  expect(await h.rows(h.all)).not.toContain("laptop/nejc c:me idle null nejc/dotfiles mine");
  propose(h.db, T0, 1, { repo: "nejc/dotfiles", title: "dots" });
  expect(await h.rows(h.all)).toContain("laptop/nejc c:me idle null nejc/dotfiles mine");

  h.db.run("UPDATE identities SET disabled_at = ? WHERE name = 'box2'", [T0]);
  expect((await h.rows(h.owner)).filter((r) => r.startsWith("box2"))).toEqual([]);
  expect((await h.rows(h.rx)).filter((r) => r.startsWith("box2"))).toEqual([]);
});

test("a checkout the node did not verify shows only to its owner", async () => {
  const h = team();
  await h.call(h.box, "POST", { sessions: [{ session_ref: "c:old", state: "idle", branch: "old", repo: X }, { session_ref: "c:new", state: "idle", branch: "new", repo: X, verified: true }] });
  expect(h.db.query("SELECT session_ref, verified FROM presence ORDER BY session_ref").all()).toEqual([{ session_ref: "c:new", verified: 1 }, { session_ref: "c:old", verified: 0 }]);
  expect(await h.rows(h.all)).toEqual(["box2/nejc c:new idle null acme/x new"]);
  expect(await h.rows(h.owner)).toEqual(["box2/nejc c:new idle null acme/x new", "box2/nejc c:old idle null acme/x old"]);
  expect((await h.call(h.box, "POST", { sessions: [{ session_ref: "c:1", state: "idle", verified: "yes" }] })).status).toBe(400);
});

test("a session seen through its task shows another owner's reader no checkout the hub does not know exactly, whatever the reader's repos", async () => {
  const h = team();
  const wide = redeem(h.db, T0, newAgent(h.db, T0, "wide", "eve", false, false, [X, "nejc/dotfiles", "Acme/X"])).token;
  await h.call(h.laptop, "POST", {
    sessions: [
      { session_ref: "c:mix", state: "idle", task: "T-1", branch: "mine", repo: "nejc/dotfiles", verified: true },
      { session_ref: "c:case", state: "idle", task: "T-1", branch: "cased", repo: "Acme/X", verified: true },
    ],
  });
  const hidden = ["laptop/nejc c:case idle T-1 null null", "laptop/nejc c:mix idle T-1 null null"];
  expect(await h.rows(h.all)).toEqual(hidden);
  expect(await h.rows(wide)).toEqual(hidden);
  expect(await h.rows(h.owner)).toEqual(["laptop/nejc c:case idle T-1 Acme/X cased", "laptop/nejc c:mix idle T-1 nejc/dotfiles mine"]);
  for (const token of [h.all, h.owner]) for (const row of (await h.call(token, "GET")).body.sessions) expect(Object.keys(row)).toEqual(["identity_id", "identity", "owner", "session_ref", "state", "repo", "task", "branch", "last_seen_at"]);
});

test("a narrow token reading its own sessions sees each task and checkout only in its repos", async () => {
  const h = team();
  await h.call(h.laptop, "POST", { sessions: [{ session_ref: "c:xy", state: "idle", task: "T-1", branch: "b", repo: Y }] });
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: [X], actions: ["*"] }), authenticate(h.db, T0, h.laptop).tokenId]);
  expect(await h.rows(h.laptop)).toEqual(["laptop/nejc c:xy idle T-1 null null"]);
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: [Y], actions: ["*"] }), authenticate(h.db, T0, h.laptop).tokenId]);
  expect(await h.rows(h.laptop)).toEqual(["laptop/nejc c:xy idle null acme/y b"]);
});

test("another identity's session leaves the reader's view from OFFLINE_MS; the caller's own stays, offline", async () => {
  const h = team();
  await h.call(h.box, "POST", { sessions: [{ session_ref: "c:1", state: "working", repo: X, verified: true }] });
  const at = async (ms: number) => {
    h.step(ms);
    return [await h.rows(h.rx), await h.rows(h.box)];
  };
  const mine = (state: string) => `box2/nejc c:1 ${state} null acme/x null`;
  expect(await at(STALE_MS - 1)).toEqual([[mine("working")], [mine("working")]]);
  expect(await at(1)).toEqual([[mine("stale")], [mine("stale")]]);
  expect(await at(1)).toEqual([[mine("stale")], [mine("stale")]]);
  expect(await at(OFFLINE_MS - STALE_MS - 2)).toEqual([[mine("stale")], [mine("stale")]]);
  expect(await at(1)).toEqual([[], [mine("offline")]]);
  expect(await at(1)).toEqual([[], [mine("offline")]]);
});

test("GET /v1/presence answers 500 sessions, current ones first, and more past that", async () => {
  const h = team();
  const box = authenticate(h.db, T0, h.box).identityId;
  report(h.db, T0, box, Array.from({ length: 501 }, (_, i) => ({ ref: `c:${String(i).padStart(3, "0")}`, state: "idle" as const })));
  h.step(OFFLINE_MS);
  const laptop = authenticate(h.db, T0, h.laptop).identityId;
  report(h.db, T0 + OFFLINE_MS, laptop, [{ ref: "z:live", state: "working" }]);
  const { sessions, more } = (await h.call(h.owner, "GET")).body as { sessions: { session_ref: string; state: string }[]; more: boolean };
  expect([sessions.length, sessions[0], sessions[1]?.state, more]).toEqual([500, expect.objectContaining({ session_ref: "z:live", state: "working" }), "offline", true]);
  h.db.run("DELETE FROM presence WHERE session_ref IN ('c:000', 'c:001')");
  expect((await h.call(h.owner, "GET")).body.more).toBe(false);
});
