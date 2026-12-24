import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEV_KEYS, HUB_KEYS, REPO_KEYS, RUNNER_KEYS, TOP_KEYS } from "../src/config/config";
import { TYPE_KEYS } from "../src/config/profile";
import { INTAKE_KEYS, REPO_CONFIG_KEYS } from "../src/config/repo-config";
import { CMD_FLAGS, flagsFor, SUBCOMMANDS } from "../src/args";

const ROOT = join(import.meta.dir, "..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const scan = (glob: string, followSymlinks = false) => [...new Bun.Glob(glob).scanSync({ cwd: ROOT, dot: true, followSymlinks })].filter((f) => !f.includes("node_modules/"));
const SKILLS = scan(".agents/skills/*/SKILL.md");
const DOCS = ["README.md", "AGENTS.md", ...scan("docs/**/*.md"), ...SKILLS];

const CONFIG_DOC = read("docs/config.md");
const section = (heading: string) => {
  const body = CONFIG_DOC.slice(CONFIG_DOC.indexOf(`\n${heading}\n`) + 1);
  const end = body.slice(1).search(new RegExp(`\\n#{1,${heading.indexOf(" ")}} `));
  return end < 0 ? body : body.slice(0, end + 1);
};

test("each config section of docs/config.md names every top-level key the parser accepts there", () => {
  const sections: [string, string[]][] = [
    ["### Top level", TOP_KEYS],
    ["### `repos` and `defaults`", REPO_KEYS],
    ["### `hub`", HUB_KEYS],
    ["### `runner`", RUNNER_KEYS],
    ["### `dev`", DEV_KEYS],
    ["## Repo config", REPO_CONFIG_KEYS],
    ["### Intake rules", INTAKE_KEYS],
    ["## Profile", TYPE_KEYS],
  ];
  const missing = sections.flatMap(([h, keys]) => {
    const s = section(h);
    return keys.filter((k) => ![`\`${k}\``, `\`${k}.`, `.${k}\``, `.${k}.`].some((form) => s.includes(form))).map((k) => `${h}: ${k}`);
  });
  expect(missing).toEqual([]);
});

test("auth docs name both nono API-key route URLs and their env vars", () => {
  const auth = read("docs/auth.md");
  expect(auth).toMatch(/`ANTHROPIC_BASE_URL`[^\n]*`http:\/\/127\.0\.0\.1:<port>\/anthropic`/);
  expect(auth).toMatch(/`OPENAI_BASE_URL`[^\n]*`http:\/\/127\.0\.0\.1:<port>\/openai`/);
});

const GLOBAL_FLAGS = ["--config", "--no-plugins", "--help"];
// Prose that reads like a command but names a ticket title or a log prefix.
const NOT_COMMANDS = new Set(["contract", "hook:"]);
const examples = (f: string) => {
  let fenced = false;
  const inFences = read(f).split("\n").flatMap((l) => {
    if (/^\s*```/.test(l)) fenced = !fenced;
    const m = fenced && l.match(/^\s*(?:\w+=\S+\s+)*(?:bun \S*tender\.ts|tender) (.+)$/);
    return m ? [m[1]!] : [];
  });
  return [...[...read(f).matchAll(/`(?:bun \S*tender\.ts|tender) ([^`]+)`/g)].map((m) => m[1]!), ...inFences];
};

test("every tender command, subcommand and flag the docs and skills show exists", () => {
  const bad = DOCS.flatMap((f) =>
    examples(f).flatMap((ex) => {
      const [cmd, sub] = ex.split(/\s+/);
      if (NOT_COMMANDS.has(cmd!) || cmd!.startsWith("<")) return [];
      if (!Object.hasOwn(CMD_FLAGS, cmd!)) return [`${f}: unknown command in ${ex}`];
      const subs = SUBCOMMANDS[cmd!];
      if (subs && sub && /^[a-z]/.test(sub) && !Object.hasOwn(subs, sub)) return [`${f}: unknown subcommand in ${ex}`];
      const ok = [...GLOBAL_FLAGS, ...flagsFor(cmd!, sub)!];
      return (ex.match(/(?<=^|[\s[|(])--?[a-z][a-z-]*/g) ?? []).filter((w) => !ok.includes(w)).map((w) => `${f}: unknown flag ${w} in ${ex}`);
    }),
  );
  expect(bad).toEqual([]);
});

test("relative inline links in the docs and skills point at existing files", () => {
  const bad = DOCS.flatMap((f) =>
    [...read(f).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
      .map((m) => m[1]!)
      .filter((l) => !/^[a-z]+:/.test(l) && !existsSync(join(ROOT, dirname(f), l)))
      .map((l) => `${f}: ${l}`),
  );
  expect(bad).toEqual([]);
});

test("the example intake rules on facts anyone with a public key can send ship without auto-label", () => {
  const rules = [...read("docs/intake.md").matchAll(/^ {2}- name: .*\n(?: {4}.*\n)+/gm)].map(([r]) => r).filter((r) => /intake\/(sentry|posthog-errors)\.ts/.test(r));
  expect(rules.length).toBe(2);
  for (const r of rules) expect(r).toContain("autoLabel: []");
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
  const ours = new Set(Bun.spawnSync(["git", "-C", ROOT, "ls-files", "-co", "--exclude-standard", "-z"]).stdout.toString().split("\0"));
  expect(scan("**/*{.,_}{test,spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}").filter((f) => ours.has(f) && !f.startsWith("tests/"))).toEqual([]);
});

test("src/ has no direct fetch( or globalThis.fetch call outside comments", () => {
  const hits = scan("src/**/*.ts").flatMap((f) => read(f).split("\n").flatMap((l, i) => (!/^\s*(\/\/|\/?\*)/.test(l) && /(^|[^.\w])fetch\s*\(|globalThis\.fetch/.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(hits).toEqual([]);
});
