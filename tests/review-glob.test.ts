import { expect, test } from "bun:test";
import { matchesAny } from "../src/review/glob";
import { globRe } from "../src/review/merge";
import { fast } from "./helpers";

test("a glob reads anchors, slashes, wildcards, case and UTF-16 units as globRe does", () => {
  const table: [glob: string, path: string, want: boolean][] = [
    ["src/", "x/src/a", true],
    ["/src", "x/src", false],
    ["/src", "SRC/a", true],
    ["src/a", "src/a/", true],
    ["src/a", "x/src/a", false],
    ["*", "", true],
    ["*", "a/b", true],
    ["*.md", "a.md/x", false],
    ["*.ts", "x.ts\n", false],
    ["a*/b", "ax/b/c", true],
    ["a?c", "a/c", false],
    ["a/*c", "a/b/c", false],
    ["x/**", "x", false],
    ["x/**", "x/", true],
    ["x/**/", "x/a/b", true],
    ["**/x", "ax", false],
    ["**/x", "a\n/x", true],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/yb", false],
    ["a**b", "a/x/b", true],
    ["a**/b", "ab", true],
    ["a**/b", "axx/yy/b", true],
    ["a**/b", "axxb", false],
    ["**/**/b", "xb", false],
    ["***/b", "a/b", true],
    ["***/b", "b", false],
    ["****/b", "xb", true],
    ["a.[b]", "a.[b]", true],
    ["a.[b]", "axb", false],
    ["ς", "Σ", true],
    ["É.ts", "é.ts", true],
    ["k", "\u212a", false],
    ["ß", "ẞ", false],
    ["s", "ſ", false],
    ["Ι", "ΐ", false],
    ["a?b", "a😀b", false],
    ["a??b", "a😀b", true],
  ];
  expect(table.map(([g, p]) => [g, p, matchesAny([g], p)])).toEqual(table);
  expect(table.map(([g, p]) => [g, p, globRe(g).test(p)])).toEqual(table);
});

test("random globs agree with globRe, alone and in lists, those over 32 characters included", () => {
  let seed = 463;
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
  const text = (from: string[], n: number) => Array.from({ length: n }, () => from[rnd(from.length)]!);
  const wild = ["*", "?", "**", "**/", "/"];
  const pairs = Array.from({ length: 20_000 }, (_, i): [string, string] => {
    if (i % 2) return [text(["a", "B", "/", ".", "[", "\n", "σ", "é", ...wild], rnd(8)).join(""), text(["a", "b", "/", ".", "[", "\n", "ς", "É", "😀"], rnd(9)).join("")];
    const base = text(["a", "b", "/", "é"], 25 + rnd(80));
    return [base.map((c) => wild[rnd(120)] ?? c).join(""), base.map((c) => ["", "a", "/", "B"][rnd(200)] ?? c).join("")];
  });
  const want = pairs.map(([g, p]) => globRe(g).test(p));
  expect(want.filter(Boolean).length).toBeGreaterThan(2_000);
  expect(pairs.filter(([g, p], i) => matchesAny([g], p) !== want[i])).toEqual([]);
  const lists = Array.from({ length: 2_000 }, (_, i) => pairs.slice(i * 10, i * 10 + 10).map(([g]) => g));
  const asked = pairs.map(([, p], i): [string[], string] => [lists[Math.floor(i / 10 + 1) % 2_000]!, p]);
  expect(asked.filter(([l, p]) => matchesAny(l, p) !== l.some((g) => globRe(g).test(p)))).toEqual([]);
});

test("a glob over the 256 characters validGlob allows, as an old store may hold, matches beside short ones", () => {
  const long = "x".repeat(300);
  const globs = ["src/a", `docs/${long}`, `*${long}/**/b?`, "*.md"];
  const paths = ["src/a/b", `docs/${long}`, `docs/${long}/c`, `a${long}/c/bd`, "x/a.md", `docs/${long}x`, `a${long}/c/b`, "docs/x", "src/ab"];
  expect(paths.filter((p) => matchesAny(globs, p))).toEqual(paths.slice(0, 5));
});

test("a full list of the longest globs over many long paths, and a glob of any length, answer quickly", async () => {
  const paths = Array.from({ length: 100 }, (_, i) => `${"a".repeat(1000)}${i}`);
  const globs = Array.from({ length: 100 }, (_, i) => `${"*a".repeat(120)}*b${i}`);
  expect(await fast(() => paths.filter((p) => matchesAny(globs, p)))).toEqual([]);
  const huge = ["*a".repeat(400_000), `a${"/".repeat(400_000)}b`];
  expect(await fast(() => paths.filter((p) => matchesAny(huge, p)))).toEqual([]);
});
