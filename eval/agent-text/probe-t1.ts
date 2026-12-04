import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { notifying } from "../src/notify";
import { config, useTempRoot } from "./helpers";

useTempRoot();
const ROOT = join(import.meta.dir, "..");

test("t1.accepts: 30 parses to notifyTimeoutMs 30000; bounds 1 and 600 accepted", () => {
  expect((config({ notifyTimeoutSeconds: 30 }) as any).notifyTimeoutMs).toBe(30000);
  expect((config({ notifyTimeoutSeconds: 1 }) as any).notifyTimeoutMs).toBe(1000);
  expect((config({ notifyTimeoutSeconds: 600 }) as any).notifyTimeoutMs).toBe(600000);
});

test("t1.absent: no key leaves notifyTimeoutMs undefined", () => {
  expect((config() as any).notifyTimeoutMs).toBeUndefined();
});

test("t1.rejects: 0, 601, 1.5, -1, '10', null are refused naming the key", () => {
  for (const v of [0, 601, 1.5, -1, "10", null]) expect(() => config({ notifyTimeoutSeconds: v })).toThrow("notifyTimeoutSeconds");
});

test("t1.applies: notifying uses cfg.notifyTimeoutMs when no explicit timeout is passed", async () => {
  const logs: string[] = [];
  notifying(() => {}, { host: "box", notify: ["sh", "-c", "sleep 5"], notifyTimeoutMs: 150 } as any, (m) => logs.push(m))!("park", "acme/web", "gh-1");
  const end = Date.now() + 3000;
  while (!logs.length && Date.now() < end) await Bun.sleep(20);
  expect(logs).toEqual(["notify park acme/web/gh-1 failed: timed out after 0.15s"]);
});

test("t1.default: without cfg.notifyTimeoutMs the 10 s default still holds", async () => {
  const logs: string[] = [];
  notifying(() => {}, { host: "box", notify: ["sh", "-c", "sleep 1"] }, (m) => logs.push(m))!("park", "acme/web", "gh-1");
  await Bun.sleep(1500);
  expect(logs).toEqual([]);
});

test("t1.cli: tender.ts hands notifying a cfg that carries notifyTimeoutMs", () => {
  const cli = readFileSync(join(ROOT, "tender.ts"), "utf8");
  const call = cli.split("\n").find((l) => l.includes("notifying("))!;
  // The whole parsed cfg, or the field explicitly.
  expect(/notifying\([^]*,\s*cfg\s*,/.test(call) || call.includes("notifyTimeoutMs")).toBe(true);
});

test("t1.docs: docs/config.md documents notifyTimeoutSeconds", () => {
  expect(readFileSync(join(ROOT, "docs/config.md"), "utf8")).toContain("`notifyTimeoutSeconds`");
});
