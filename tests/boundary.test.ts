import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ALLOWED = /^src\/(trackers\/|github\.ts$|hub\/github-app\.ts$)/;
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

const AGENT_NAMED = /claude|codex|anthropic|openai|chatgpt/i;
// Not yet routed through the agent adapters; later phases shrink this list.
const AGENT_PENDING = new Set(["tender.ts", "src/config/profile.ts", "src/config/repo-config.ts", "src/doctor.ts", "src/guardrail.ts", "src/judge.ts", "src/node/deliver.ts", "src/node/registry.ts", "src/pass.ts", "src/review/merge.ts", "src/service.ts", "src/session/handoff.ts", "src/session/launcher.ts", "src/session/question.ts", "src/trackers/index.ts", "src/ui/status.ts", "src/ui/tail.ts", "src/util.ts"]);

test("no agent CLI name outside the agent adapters", () => {
  const files = ["tender.ts", ...new Bun.Glob("src/**/*.ts").scanSync(ROOT)].filter((f) => !f.startsWith("src/agents/") && !AGENT_PENDING.has(f));
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (AGENT_NAMED.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])));
  expect(files.length).toBeGreaterThan(20);
  expect(hits).toEqual([]);
});
