import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../intake/factory";
import { parseCollect, parseRecheck } from "../src/intake-protocol";

const SCRIPT = join(import.meta.dir, "../intake/factory.ts");
// Wednesday of ISO week 48.
const NOW = new Date("2026-11-25T23:30:00Z");
const SPEC = "# test: cover risky untested changes\nLabels: factory-daily-test-coverage\nPeriod: week\n\nRead the coverage report.\n\nAdd tests.\n";
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "factory-intake-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const spec = (text: string, name = "daily-test-coverage.md") => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};

test("a weekly spec is one intake line keyed by the week's Monday", () => {
  expect(parseCollect(main([spec(SPEC)], NOW))).toEqual([
    { key: "daily-test-coverage:2026-11-23", title: "test: cover risky untested changes (week of 2026-11-23)", body: "Read the coverage report.\n\nAdd tests.", facts: { kind: "recurring", period: "week" } },
  ]);
  expect(parseCollect(main([spec(SPEC)], new Date("2026-11-29T23:59:59Z")))[0]!.key).toBe("daily-test-coverage:2026-11-23");
  expect(parseCollect(main([spec(SPEC)], new Date("2026-11-30T00:00:00Z")))[0]!.key).toBe("daily-test-coverage:2026-11-30");
});

test("a daily spec is keyed by the UTC day", () => {
  const [t] = parseCollect(main([spec(SPEC.replace("Period: week", "Period: day"))], NOW));
  expect([t!.key, t!.title]).toEqual(["daily-test-coverage:2026-11-25", "test: cover risky untested changes (day of 2026-11-25)"]);
});

test("a malformed spec or argv fails", () => {
  for (const bad of [SPEC.replace("# test", "test"), SPEC.replace("Period: week", "Period: month"), SPEC.replace("Period: week\n", ""), "# t\n\nPeriod: day\n"])
    expect(() => main([spec(bad)], NOW)).toThrow();
  expect(() => main([spec(SPEC, "bad name.md")], NOW)).toThrow("entry name");
  expect(() => main([], NOW)).toThrow("usage");
  expect(() => main([spec(SPEC), "--recheck"], NOW)).toThrow("usage");
  expect(() => main([join(dir, "missing.md")], NOW)).toThrow();
});

test("CRLF line ends and a BOM read like plain text; a spec without a period says so", () => {
  const [t] = parseCollect(main([spec(`\ufeff${SPEC.replaceAll("\n", "\r\n")}`)], NOW));
  expect([t!.title, t!.body]).toEqual(["test: cover risky untested changes (week of 2026-11-23)", "Read the coverage report.\n\nAdd tests."]);
  expect(() => main([spec(SPEC.replace("Period: week\n", ""))], NOW)).toThrow("Period is missing");
});

test("a recheck is always gone", () => {
  expect(parseRecheck(main([spec(SPEC), "--recheck", "daily-test-coverage:2026-11-23"], NOW)).state).toBe("gone");
});

test("the script prints the line and exits 0", () => {
  const r = Bun.spawnSync([SCRIPT, spec(SPEC)], { cwd: dir });
  expect(r.exitCode).toBe(0);
  expect(parseCollect(r.stdout.toString())[0]!.key).toMatch(/^daily-test-coverage:\d{4}-\d\d-\d\d$/);
  expect(Bun.spawnSync([SCRIPT, spec("x")], { cwd: dir }).stdout.toString()).toBe("");
});
