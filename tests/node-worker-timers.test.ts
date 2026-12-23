import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NODE_DB } from "../src/db";
import type { Grant } from "../src/node/tender";
import { closeStores, config, fakeIo, nodeStore, nodeWorker, root, useTempRoot } from "./helpers";

useTempRoot();
const spies: { mockRestore: () => void }[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

/** The timers set and not yet cleared from here on. */
const pendingTimers = () => {
  const pending = new Set<unknown>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  spies.push(
    spyOn(globalThis, "setTimeout").mockImplementation(((...a: Parameters<typeof set>) => {
      const t = set(...a);
      pending.add(t);
      return t;
    }) as typeof set),
    spyOn(globalThis, "clearTimeout").mockImplementation(((t?: Timer) => (pending.delete(t), clear(t))) as typeof clear),
  );
  return pending;
};

test("the shared cleanup clears the stop timers of a claim and an intake run a test left held", async () => {
  const ws = join(root, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "token"), "fake");
  const cfg = config({ workspaceRoot: ws, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
  const { io } = fakeIo();
  io.fetch = (async () => Response.json({ state: "working", requeue_ms: 3_600_000 })) as unknown as typeof fetch;
  const grant = (id: string) => ({ task: { id }, attempt_id: 1, fence: 1, at: Date.now() }) as Grant;
  const pending = pendingTimers();
  const w = nodeWorker({ ...cfg, node: cfg.node! }, io, nodeStore(join(ws, NODE_DB)));
  await w.hold("acme/web", "gh-1", grant("T-1"));
  await new Promise<void>((started) => w.intake(grant("T-2"), () => (started(), new Promise(() => {}))));
  expect(pending.size).toBe(2);
  closeStores();
  expect(pending.size).toBe(0);
});

test("only the shared helpers build a worker, so every test's worker is closed", () => {
  const direct = /import \{[^}]*\bworker\b[^}]*\} from "\.\.\/src\/node\/worker"/;
  const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((f) => direct.test(readFileSync(join(import.meta.dir, f), "utf8")));
  expect(files).toEqual(["helpers.ts"]);
});
