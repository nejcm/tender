import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchTool } from "../src/handoff/launch";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const printed: unknown[] = [];
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  printed.splice(0);
  log = spyOn(console, "log").mockImplementation((...a: unknown[]) => void printed.push(...a));
});
afterEach(() => log.mockRestore());

test("[] prints the clone, with or without --exec, and runs nothing", async () => {
  for (const exec of [false, true]) expect(await launchTool(root, [], { exec, env: {} })).toBeUndefined();
  expect(printed).toEqual([root, root]);
});

test("without --exec it prints the paste-safe line and runs nothing", async () => {
  const out = join(root, "ran");
  expect(await launchTool(root, ["sh", "-c", "touch \"$1\"", "sh", out], { exec: false, env: {} })).toBeUndefined();
  expect(printed).toEqual([`cd ${root} && sh -c 'touch "$1"' sh ${out}`]);
  expect(existsSync(out)).toBe(false);
});

test("--exec runs the argv in the clone with exactly the env given and returns its exit code", async () => {
  const out = join(root, "env");
  expect(await launchTool(root, ["sh", "-c", '{ pwd; env; } > "$1"; exit 3', "sh", out], { exec: true, env: { PATH: process.env.PATH, ONLY: "1" } })).toBe(3);
  const seen = readFileSync(out, "utf8");
  expect(seen).toStartWith(`${root}\n`);
  expect(seen).toContain("ONLY=1");
  expect(printed).toEqual([]);
});
