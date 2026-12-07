import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { worker } from "../src/node/worker";
import { config, fakeIo, root, ticket, useTempRoot, windowsOut, nodeStore, claimFor } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1 = { ...ticket(1), repo: "acme/web", externalId: "T-1" };

// A real hub whose fenced task answers have their `standing` replaced by `rewrite`.
function setup(rewrite: (standing: unknown) => unknown) {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {});
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const ws = join(root, "vps");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "token"), redeem(db, T0, newAgent(db, T0, "vps")).token);
  const cfg = config({ workspaceRoot: ws, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
  const f = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : undefined));
  const seen: unknown[] = [];
  f.io.fetch = (async (r: Request) => {
    const res = await api.fetch(r);
    if (r.method !== "GET" || !new URL(r.url).searchParams.has("attempt_id")) return res;
    const body = await res.json();
    seen.push(body.standing);
    const standing = rewrite(body.standing);
    return Response.json(standing === undefined ? { ...body, standing: undefined } : { ...body, standing }, { status: res.status });
  }) as typeof fetch;
  const w = worker({ ...cfg, node: cfg.node! }, f.io, nodeStore(join(ws, NODE_DB)));
  return { db, owner, api, w, f, seen, cfg };
}

test("the hub's fenced task answer says how the asking attempt stands", async () => {
  const { w, seen, f, cfg } = setup((s) => s);
  await claimFor(w, f.io, cfg.node!, "T-1", "acme/web", "gh-1");
  expect(await w.check(t1)).toBe("mine");
  expect(seen).toEqual([{ as: "holder", mine: true, live: true }]);
});

test("a reported attempt stands in review on its work, which the node no longer holds", async () => {
  const { w, seen, f, cfg } = setup((s) => s);
  await claimFor(w, f.io, cfg.node!, "T-1", "acme/web", "gh-1");
  expect(await w.report("acme/web", "gh-1", "https://github.com/acme/web/pull/7")).toBe(true);
  expect(await w.check(t1)).toBeUndefined();
  expect(seen).toEqual([{ as: "review", of: "work", mine: true }]);
});

test("a node follows the hub's standing over the task's state", async () => {
  const { w, f, cfg } = setup(() => ({ as: "stale", mine: true }));
  await claimFor(w, f.io, cfg.node!, "T-1", "acme/web", "gh-1");
  expect(await w.check(t1)).toBeUndefined();
  expect(f.logs.some((l) => l.includes("stopped acme/web/gh-1"))).toBe(true);
});
