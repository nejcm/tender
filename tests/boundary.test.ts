import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ALLOWED = /^src\/(trackers\/|forges\/)/;
const NAMED = /linear|jira|atlassian|plane|clickup/i;
// The GitHub tracker's shapes: its system name and `gh-<n>` ids; `github.com`, `GITHUB_` env and code-host calls stay allowed.
const GITHUB_TRACKER = /\bgh-|["'`]github["'`]/;
const COMPAT_EXPORT = 'export type { GitHubSource, JiraSource, LinearSource } from "./trackers";';

test("no tracker-specific name outside the adapters and the code host", () => {
  const files = ["tender.ts", ...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((f) => !ALLOWED.test(f));
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => ((NAMED.test(l) || GITHUB_TRACKER.test(l)) && l !== COMPAT_EXPORT ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(files.length).toBeGreaterThan(20);
  expect(hits).toEqual([]);
});

const ALLOWED_FORGE = /^src\/(forges\/|trackers\/github\.ts$)/;
const FORGE_NAMED = [/["'`]gh["'`]/, /\bgh (api|pr|repo|run|issue|label)\b/, /github\.com/, /api\.github/, /GH_(TOKEN|CONFIG_DIR)/];

test("no code-host call or URL outside the forge", () => {
  const files = ["tender.ts", ...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((f) => !ALLOWED_FORGE.test(f));
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (FORGE_NAMED.some((r) => r.test(l)) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(files.length).toBeGreaterThan(20);
  expect(hits).toEqual([]);
});

const PR_SHAPE = /\b(statusCheckRollup|mergeStateStatus|reviewDecision|isCrossRepository|headRefOid|baseRefOid|headRefName|baseRefName|isDraft|PR_FIELDS|PrView|PrFacts)\b/;

test("no code-host PR field outside the forge", () => {
  const files = ["tender.ts", ...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((f) => !f.startsWith("src/forges/"));
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (PR_SHAPE.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(files.length).toBeGreaterThan(20);
  expect(hits).toEqual([]);
});

test("the forge never imports a tracker", () => {
  const files = [...new Bun.Glob("src/forges/**/*.ts").scanSync(ROOT)];
  // scanImports drops type-only imports and `import("…")` types, so those specifiers are read too.
  const scan = new Bun.Transpiler({ loader: "ts" });
  const specifiers = (src: string) => [...scan.scanImports(src).map((i) => i.path), ...[...src.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1])];
  const hits = files.flatMap((f) => specifiers(readFileSync(join(ROOT, f), "utf8")).map((p) => relative(ROOT, resolve(ROOT, dirname(f), p))).filter((p) => /^src\/trackers(\/|\.ts$|$)/.test(p)).map((p) => `${f}: ${p}`));
  expect(files.length).toBeGreaterThan(2);
  expect(hits).toEqual([]);
});

const AGENT_NAMED = /claude|codex|anthropic|openai|chatgpt/i;
// These name instruction files a repo may hold, not CLIs tender runs.
const AGENT_ALLOWED = new Set(["src/guardrail.ts", "src/review/merge.ts"]);

test("no agent CLI name outside the agent adapters", () => {
  const files = ["tender.ts", ...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((f) => !f.startsWith("src/agents/") && !AGENT_ALLOWED.has(f));
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (AGENT_NAMED.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(files.length).toBeGreaterThan(20);
  expect(hits).toEqual([]);
});
