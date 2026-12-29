import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCollect, parseRecheck } from "../src/intake-protocol";

const SCRIPT = join(import.meta.dir, "../intake/shortcuts.ts");
let dir: string;
const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, ...args]);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shortcuts-"));
  git("init", "-q");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  git("add", "-A");
};
const run = (...args: string[]) => {
  const r = Bun.spawnSync([SCRIPT, ...args], { cwd: dir });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const titles = () => parseCollect(run().out).map((f) => f.title).sort();

test("the same comment twice in a file is one finding, whose key stays what it was", () => {
  put("dup.ts", "// shortcut: x\nlet a; // shortcut: x\n# shortcut: y\n");
  const found = parseCollect(run().out);
  expect(found.map((f) => [f.key, f.title])).toEqual([["dup.ts:af2b386bf6a4", "Shortcut in dup.ts: x"], [expect.stringMatching(/^dup\.ts:[0-9a-f]{12}$/), "Shortcut in dup.ts: y"]]);
  expect(found[0]!.body).toStartWith("`dup.ts:1` records a known shortcut:\n\n> x\n");
  expect(parseRecheck(run("--recheck", "dup.ts:af2b386bf6a4").out).state).toBe("still");
  put("dup.ts", "");
  expect(parseRecheck(run("--recheck", "dup.ts:af2b386bf6a4").out).state).toBe("gone");
});

test("file names with colons, spaces, non-ASCII letters or a newline, CRLF lines and git's color and column settings are read right", () => {
  put("a:12:b.ts", "// shortcut: one\n");
  put("café x.ts", "// shortcut: two\r\n// shortcut: three\r\n");
  put("n\nl.ts", "// shortcut: four\n");
  git("config", "color.ui", "always");
  git("config", "grep.column", "true");
  expect(titles()).toEqual(["Shortcut in a:12:b.ts: one", "Shortcut in café x.ts: three", "Shortcut in café x.ts: two", "Shortcut in n\nl.ts: four"]);
});

test("over 100 comments, the first 100 are reported and stderr says so; none is no output", () => {
  expect(run()).toEqual({ code: 0, out: "", err: "" });
  put("many.ts", Array.from({ length: 101 }, (_, n) => `// shortcut: n${n}\n`).join(""));
  const r = run();
  expect([r.code, parseCollect(r.out).length, r.err]).toEqual([0, 100, "101 shortcuts, only the first 100 are reported\n"]);
});
