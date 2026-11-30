import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { worker } from "../src/node/worker";
import type { Ticket } from "../src/types";
import { config, fakeIo, root, ticket, useTempRoot, windowsOut } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1 = { ...ticket(1), externalId: "acme/web#1" } as Ticket & { repo: string };

// A real hub whose fenced task answers have their `standing` replaced by `rewrite`.
function setup(rewrite: (standing: unknown) => unknown) {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const api = hub(db, () => T0, [], () => {});
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1" }] });
  const ws = join(root, "vps");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "token"), redeem(db, T0, newAgent(db, T0, "vps")).token);
  const cfg = config({ workspaceRoot: ws, node: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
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
  const w = worker({ ...cfg, node: cfg.node! }, f.io, openNodeDb(join(ws, NODE_DB)));
  return { db, owner, api, w, f, seen };
}

test("the hub's fenced task answer says how the asking attempt stands", async () => {
  const { w, seen } = setup((s) => s);
  expect(await w.lease("github", t1)).toBeTruthy();
  expect(await w.check("github", t1)).toBe("mine");
  expect(seen).toEqual([{ as: "holder", mine: true, live: true }]);
});

test("a reported attempt stands in review on its work", async () => {
  const { w, seen } = setup((s) => s);
  expect(await w.lease("github", t1)).toBeTruthy();
  expect(await w.report("acme/web", "gh-1", "https://github.com/acme/web/pull/7")).toBe(true);
  expect(await w.check("github", t1)).toBe("mine");
  expect(seen).toEqual([{ as: "review", of: "work", mine: true }]);
});

test("a node follows the hub's standing over the task's state", async () => {
  const { w, f } = setup(() => ({ as: "stale", mine: true }));
  expect(await w.lease("github", t1)).toBeTruthy();
  expect(await w.check("github", t1)).toBeUndefined();
  expect(f.logs.some((l) => l.includes("stopped acme/web/gh-1"))).toBe(true);
});

test("a hub that does not answer standing is read from the task's state, as before", async () => {
  const { w } = setup(() => undefined);
  expect(await w.lease("github", t1)).toBeTruthy();
  expect(await w.check("github", t1)).toBe("mine");
});
