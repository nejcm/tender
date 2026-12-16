import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchTool } from "../src/handoff/launch";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const printed: unknown[] = [];
const warned: unknown[] = [];
let log: ReturnType<typeof spyOn>;
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  printed.splice(0);
  warned.splice(0);
  log = spyOn(console, "log").mockImplementation((...a: unknown[]) => void printed.push(...a));
  warn = spyOn(console, "error").mockImplementation((...a: unknown[]) => void warned.push(...a));
});
afterEach(() => (log.mockRestore(), warn.mockRestore()));
const WARNING = "the clone was written inside the sandbox; x opens it with your own login, settings and permissions";

test("[] prints the clone, with or without --exec, and runs nothing", async () => {
  for (const exec of [false, true]) expect(await launchTool("x", root, [], { exec, env: {} })).toBeUndefined();
  expect(printed).toEqual([root, root]);
  expect(warned).toEqual([]);
});

test("without --exec it warns on stderr, prints the paste-safe line and runs nothing", async () => {
  const out = join(root, "ran");
  expect(await launchTool("x", root, ["sh", "-c", "touch \"$1\"", "sh", out], { exec: false, env: {} })).toBeUndefined();
  expect(printed).toEqual([`cd ${root} && sh -c 'touch "$1"' sh ${out}`]);
  expect(existsSync(out)).toBe(false);
  expect(warned).toEqual([WARNING]);
});

test("--exec warns on stderr, runs the argv in the clone with exactly the env given and returns its exit code", async () => {
  const out = join(root, "env");
  expect(await launchTool("x", root, ["sh", "-c", '{ pwd; env; } > "$1"; exit 3', "sh", out], { exec: true, env: { PATH: process.env.PATH, ONLY: "1" } })).toBe(3);
  const seen = readFileSync(out, "utf8");
  expect(seen).toStartWith(`${root}\n`);
  expect(seen).toContain("ONLY=1");
  expect(printed).toEqual([]);
  expect(warned).toEqual([WARNING]);
});
