import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_KEYS, TOP_KEYS } from "../src/config/config";
import { TYPE_KEYS } from "../src/config/profile";
import { INTAKE_KEYS, REPO_CONFIG_KEYS } from "../src/config/repo-config";
import { CMD_FLAGS } from "../tender";

const ROOT = join(import.meta.dir, "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const scan = (glob: string, followSymlinks = false) => [...new Bun.Glob(glob).scanSync({ cwd: ROOT, dot: true, followSymlinks })].filter((f) => !f.includes("node_modules/"));
const SKILLS = scan(".agents/skills/*/SKILL.md");
const DOCS = ["README.md", "AGENTS.md", ...scan("docs/**/*.md"), ...SKILLS];

test("every config key is documented in docs/config.md", () => {
  const doc = read("docs/config.md");
  const keys = [...TOP_KEYS, ...REPO_KEYS, ...REPO_CONFIG_KEYS, ...INTAKE_KEYS, ...TYPE_KEYS];
  expect(keys.filter((k) => !doc.includes(`\`${k}\``) && !doc.includes(`.${k}\``))).toEqual([]);
});

const GLOBAL_FLAGS = ["--config", "--no-plugins", "--help"];
// Prose that reads like a command but names a ticket title or a log prefix.
const NOT_COMMANDS = new Set(["tender contract", "tender hook:"]);

test("every tender command and flag the docs and skills show exists", () => {
  const top = new Set(Object.keys(CMD_FLAGS).filter((k) => !k.includes(" ")));
  const bad = DOCS.flatMap((f) =>
    [...read(f).matchAll(/`(?:bun \S*tender\.ts|tender) ([^`]+)`/g)].flatMap((m) => {
      const words = m[1]!.split(/\s+/);
      const [cmd, sub] = words;
      if (NOT_COMMANDS.has(`tender ${cmd}`)) return [];
      if (!top.has(cmd!)) return [`${f}: unknown command in ${m[0]}`];
      const ok = new Set([...GLOBAL_FLAGS, ...CMD_FLAGS[cmd!]!, ...(CMD_FLAGS[`${cmd} ${sub}`] ?? [])]);
      return words.filter((w) => /^--?[a-z]/.test(w) && !ok.has(w.split("=")[0]!)).map((w) => `${f}: unknown flag ${w} in ${m[0]}`);
    }),
  );
  expect(bad).toEqual([]);
});

test("relative links in the docs and skills resolve", () => {
  const bad = DOCS.flatMap((f) =>
    [...read(f).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
      .map((m) => m[1]!)
      .filter((l) => !/^[a-z]+:/.test(l) && !existsSync(join(ROOT, dirname(f), l)))
      .map((l) => `${f}: ${l}`),
  );
  expect(bad).toEqual([]);
});

test("each skill in .agents/skills has a .claude/skills symlink to it", () => {
  const names = (glob: string) => scan(glob, true).map((f) => f.split("/")[2]!).sort();
  const links = names(".claude/skills/*/SKILL.md");
  expect(links).toEqual(names(".agents/skills/*/SKILL.md"));
  for (const s of links) {
    expect(lstatSync(join(ROOT, ".claude/skills", s)).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(ROOT, ".claude/skills", s))).toBe(realpathSync(join(ROOT, ".agents/skills", s)));
  }
});

test("test files live in tests/", () => {
  expect(scan("**/*.test.ts").filter((f) => !f.startsWith("tests/"))).toEqual([]);
});

test("src/ reaches the network only through an injected io.fetch", () => {
  const hits = scan("src/**/*.ts").flatMap((f) => read(f).split("\n").flatMap((l, i) => (/(^|[^.\w])fetch\s*\(|globalThis\.fetch/.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(hits).toEqual([]);
});
