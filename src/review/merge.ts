import { AUTO_MERGE } from "../config/config";
import { forgeOf } from "../forges";
import type { Pr, PrFile } from "../forges/forge";
import { matchesAny, standsIn } from "./glob";
import { addedLines, hatchInWorker } from "./hatch";
import type { AutoMerge, Io, Session } from "../types";

export const MAX_MERGE_BYTES = 4 * 1024;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export interface Assessment {
  confidence: "high" | "medium" | "low";
  critical: boolean;
  reviewed: boolean;
  reviewer?: string;
  reason: string;
}

/** Agent-written, so untrusted: anything off throws. */
export function parseAssessment(raw: string): Assessment {
  const a = JSON.parse(raw);
  const line = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
  const ok =
    a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).every((k) => ["confidence", "critical", "reviewed", "reviewer", "reason"].includes(k)) &&
    typeof a.critical === "boolean" && ["high", "medium", "low"].includes(a.confidence) &&
    (a.reviewed === undefined || typeof a.reviewed === "boolean") && (a.reviewer === undefined ? a.reviewed !== true : line(a.reviewer, 100)) && line(a.reason, 300);
  if (!ok) throw new Error("merge: invalid");
  return { confidence: a.confidence, critical: a.critical, reviewed: a.reviewed === true, reviewer: a.reviewer?.trim(), reason: a.reason.trim() };
}

export const CRITICAL_PATHS: readonly string[] = [
  ".github/**", "**/Dockerfile*", "**/Containerfile", "**/Containerfile.*", "docker-compose*", "compose.y*ml", "compose.*.y*ml", "compose-*.y*ml", "compose_*.y*ml", "**/migrations/**", "**/*.sql",
  "package.json", "bun.lock*", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.*", "yarn.lock", ".yarnrc*", "**/.yarn/**", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "pyproject.toml", "setup.py", "requirements*.txt",
  "**/auth/**", "**/*secret*", "**/*.env*", "**/*.pem", "**/*.key", "nono/**", "tender.json", ".tender/**", "**/.agents/**", "**/SKILL.md", "**/infra/**", "**/terraform/**", "**/deploy/**",
  "AGENTS.md", "CLAUDE.md", "**/.claude/**", "**/.codex/**", ".mcp.json", "CLAUDE.local.md", "GEMINI.md", "**/.gemini/**", "**/.cursor/**", ".cursorrules", "uv.lock", "poetry.lock", "Gemfile", "Gemfile.lock", "**/*.tf", "**/k8s/**", "**/helm/**",
  ".npmrc", "bunfig.toml", ".gitmodules", "**/.husky/**", ".pre-commit-config.yaml", "Makefile", "GNUmakefile",
  "conftest.py", "pytest.ini", "jest.config.*", "vitest.config.*", "playwright.config.*",
  "tsconfig*.json", "eslint.config.*", ".eslintrc*", "biome.json*", "ruff.toml", ".ruff.toml", "mypy.ini", "setup.cfg", "tox.ini", ".golangci.*",
  ".eslintignore", "jsconfig.json", "deno.json*", ".flake8", "pylintrc", ".pylintrc", "pyrightconfig.json", ".mypy.ini", "clippy.toml", ".clippy.toml", "**/.cargo/**", "go.work*",
  "vite.config.*", "vitest.workspace.*", "karma.conf.*", ".mocharc*", "cypress.config.*", "noxfile.py", ".coveragerc", ".nycrc*", "codecov.y*ml", ".codecov.y*ml", ".c8rc*", "nyc.config.*", "jest.setup.*", "vitest.setup.*", "phpunit.xml*", "justfile", ".justfile", "Taskfile*.y*ml", "Rakefile", "turbo.json", "nx.json", "lefthook*.y*ml", ".lefthook*.y*ml", "lefthook*.toml", ".lefthook*.toml", "lefthook*.json*", ".lefthook*.json*", ".oxlintrc*",
  ".circleci/**", ".buildkite/**", "azure-pipelines*.yml", "Jenkinsfile", ".travis.yml", ".drone.yml", "appveyor.yml", ".appveyor.yml", ".gitattributes",
  "pom.xml", "build.gradle*", "settings.gradle*", "composer.json", "composer.lock", "Pipfile*", "build.rs", "flake.nix", "flake.lock", "mise.toml", ".mise.toml", "webpack.config.*", "rollup.config.*", "babel.config.*", ".babelrc*", "next.config.*",
  ".gitlab-ci.yml", "action.y*ml", "**/.vscode/tasks.json", "**/.devcontainer/**", ".devcontainer.json", "AGENTS.override.md", "opencode.json*", "CODEOWNERS",
  "node_modules",
];

export const TEST_PATHS: readonly string[] = ["**/*.test.*", "**/*.spec.*", "**/tests/**", "**/test/**", "**/__tests__/**", "**/e2e/**", "**/spec/**", "**/test_*.py", "**/*_test.go", "**/*_test.py"];

// gitignore-style: a pattern without "/" matches at any depth, a leading "/" anchors, a literal last segment also covers everything under it.
// It backtracks, so tender itself matches with `matchesAny`; this is the source of the pre-push hook's grep and of `intake/contract.ts`'s copy.
export const globRe = (glob: string) => {
  const g = glob.replace(/\/+$/, "");
  return new RegExp(`^${g.includes("/") ? "" : "(?:.*/)?"}${g.replace(/^\//, "").replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[m] ?? `\\${m}`)}${/[*?][^/]*$/.test(g) ? "" : "(?:/.*)?"}$`, "is");
};
export const isCritical = (path: string, extra: readonly string[] = []) => [CRITICAL_PATHS, extra].some((globs) => matchesAny(globs, path) || standsIn(globs, path));
export const isTest = (path: string, extra: readonly string[] = []) => matchesAny(TEST_PATHS, path) || matchesAny(extra, path);

type Trust = Pick<Session, "autoMerge" | "ceiling" | "trust">;
const rank = (m: AutoMerge) => AUTO_MERGE.indexOf(m);
const paths = (f: PrFile) => [f.filename, ...(f.previous ? [f.previous] : [])];
export const trustRule = (s: Pick<Session, "trust">, path: string) => s.trust.find((t) => matchesAny(t.paths, path));

// A gate round asks the same of one file list several times; a list keeps its answers for the last session that asked, so change neither in place.
const answers = new WeakMap<PrFile[], { s: object; of: Map<string, unknown> }>();
function ask<T>(files: PrFile[], s: object, what: string, f: () => T): T {
  let a = answers.get(files);
  if (a?.s !== s) answers.set(files, (a = { s, of: new Map() }));
  if (!a.of.has(what)) a.of.set(what, f());
  return a.of.get(what) as T;
}
// A rule for a directory whose name `path` takes may lower the mode, never lift it.
function trustMode(s: Trust, path: string) {
  const mode = trustRule(s, path)?.autoMerge;
  return s.trust.filter((t) => standsIn(t.paths, path)).reduce((m, t) => (rank(t.autoMerge) < rank(m ?? s.autoMerge) ? t.autoMerge : m), mode);
}
const trusted = (s: Trust, files: PrFile[]) => ask(files, s, "trust", () => files.flatMap(paths).map((path) => ({ path, mode: trustMode(s, path) })));

/** Without files, the highest mode any file could get. */
export function prMode(s: Trust, files?: PrFile[]): AutoMerge {
  const ranks = (files ? trusted(s, files) : []).map((p) => rank(p.mode ?? s.autoMerge));
  const r = !files ? Math.max(rank(s.autoMerge), ...s.trust.map((t) => rank(t.autoMerge))) : ranks.length ? Math.min(...ranks) : rank(s.autoMerge);
  return AUTO_MERGE[Math.min(r, rank(s.ceiling))]!;
}

const OPT_OUT = "no-automerge";
// updatedAt moves on every push, so with zero checks it bounds how long CI had to register one.
export const CI_GRACE_MS = 2 * 60_000;

/** Throws on a field the forge left unread, so the gate never reads it as passing. */
export const prField = <T>(v: T | undefined, name: string): T => {
  if (v === undefined) throw new Error(`PR ${name} unread`);
  return v;
};

/** The assessment is agent-written and untrusted: it can only hold a merge back. `chosen`: a person asked for this hold. */
export function mergeDecision(pr: Pr, a: Assessment | undefined, s: Pick<Session, "autoMerge" | "ceiling" | "trust" | "criticalPaths" | "testPaths" | "baseBranch" | "intake">, ticketLabels: string[] = []): { merge: boolean | "wait"; reason: string; chosen?: true } {
  const no = (reason: string) => ({ merge: false, reason });
  const mode = prMode(s, pr.files);
  const offAt = pr.files && trusted(s, pr.files).find((p) => p.mode === "off")?.path;
  if (mode === "off") return { ...no(offAt ? `trust sets ${offAt} to off` : "autoMerge is off"), chosen: true };
  if (pr.fork) return no("PR is from a fork");
  if (pr.base !== s.baseBranch) return no(`PR targets ${pr.base}, not ${s.baseBranch}`);
  if (pr.state !== "open") return no(`PR is ${pr.state.toUpperCase()}`);
  if (pr.draft) return no("PR is a draft");
  if ([...prField(pr.labels, "labels"), ...ticketLabels].some((x) => x.toLowerCase() === OPT_OUT)) return { ...no(`labelled ${OPT_OUT}`), chosen: true };
  if (pr.mergeable === "no") return no("PR has merge conflicts");
  if (pr.review === "changes") return no("changes requested in review");
  const checks = prField(pr.checks, "checks").map((c) => c.state);
  const failed = checks.filter((x) => x === "failed").length;
  if (failed) return no(`${failed} check(s) failed`);
  if (pr.review === "required") return no("needs review");
  const lines = pr.additions + pr.deletions;
  const tier = lines <= 150 && pr.changedFiles <= 5 ? "small" : lines <= 500 && pr.changedFiles <= 15 ? "medium" : "large";
  if (pr.files) {
    if (pr.files.length !== pr.changedFiles) return no(`file list has ${pr.files.length} of ${pr.changedFiles} files`);
    // Intake scripts run on the base branch with the rule's secrets; their dir covers sibling imports.
    const intakeDirs = s.intake.map((i) => `/${i.run.includes("/") ? i.run.slice(0, i.run.lastIndexOf("/")) : i.run}`);
    const critical = [...s.criticalPaths, ...intakeDirs];
    const hit = ask(pr.files, s, "critical", () => pr.files!.flatMap(paths).find((p) => isCritical(p, critical)));
    if (hit) return no(`touches critical path ${hit}`);
  }
  if (pr.files && mode !== "all") {
    if (!pr.changedFiles) return no("changes no file");
    // A modified file with 0/0 lines is binary (or mode-only), so its deletions are uncountable.
    const rewritten = ask(pr.files, s, "rewritten", () => pr.files!.find((f) => (f.deletions > 0 || ["removed", "renamed"].includes(f.status) || (f.status === "modified" && !f.additions)) && paths(f).some((p) => isTest(p, s.testPaths))));
    if (rewritten) return no(`changes existing test ${rewritten.filename} (${rewritten.status}, ${rewritten.deletions} deletions)`);
    if (tier === "large") return no(`too large (${lines} lines, ${pr.changedFiles} files)`);
    if (a?.critical) return no(`agent marked it critical: ${a.reason}`);
    if (a?.confidence === "low") return no(`agent confidence is low: ${a.reason}`);
    if (tier === "medium") {
      if (!a) return no("medium change without a valid .tender/run/merge.json");
      if (a.confidence !== "high") return no(`medium change needs high confidence from the agent: ${a.reason}`);
      if (!a.reviewed) return no(`medium change not independently reviewed: ${a.reason}`);
      if (!checks.includes("success")) return no("medium change with no successful check");
    }
  }
  if (pr.hatch) return no(pr.hatch);
  if (pr.mergeable !== "yes" || checks.includes("pending")) return { merge: "wait", reason: "checks pending or mergeability unknown" };
  if (!checks.length && pr.updatedAt && Date.now() - Date.parse(pr.updatedAt) < CI_GRACE_MS) return { merge: "wait", reason: "no checks yet on a fresh head" };
  // Even in `all`: CI is what stands in for tests on anything but a small change.
  if (!checks.length && tier !== "small") return no(`${tier} change without a CI check`);
  if (pr.mergeState === "blocked") return no("blocked by branch protection");
  return { merge: true, reason: mode === "all" ? "autoMerge all" : `${tier} change${a ? `; agent: ${a.reason}` : ""}` };
}

/** From the forge's view alone; nothing the agent writes counts. */
export const prReady = (pr: Pr) => pr.state === "open" && !pr.draft && pr.mergeable === "yes" && pr.review !== "changes" && !!pr.checks?.every((c) => ["success", "neutral"].includes(c.state));

/** The forge refuses the merge until a review or another branch rule is satisfied. */
export const policyBlocked = (pr: Pick<Pr, "review" | "mergeState">) => pr.review === "required" || pr.mergeState === "blocked";

export const WOULD = "would ";

// An empty or odd answer shows no added line, which must not pass for a clean diff.
const unread = (diff: string, pr: Pick<Pr, "additions" | "changedFiles">) => (pr.changedFiles > 0 && !/^diff --git /m.test(diff)) || (pr.additions > 0 && !addedLines(diff).length);

export const hatchCache = new Map<string, { key: string; hatch: string }>();

// Pinned to both SHAs, so a head pushed after the view cannot land in the cache under it; `head` bounds what is buffered.
export async function prHatch(io: Io, repo: string, pr: Pick<Pr, "number" | "baseSha" | "headSha" | "additions" | "changedFiles">, extra: string[]) {
  const range = `${pr.baseSha}...${pr.headSha}`;
  const key = `${range}\0${extra.join("\0")}`;
  const hit = hatchCache.get(`${repo}#${pr.number}`);
  if (hit?.key === key) return hit.hatch;
  const out = await forgeOf(repo).diff(io, repo, pr.baseSha, pr.headSha, MAX_DIFF_BYTES);
  const over = Buffer.byteLength(out) > MAX_DIFF_BYTES;
  // Not cached, so the next round reads it again.
  if (!over && unread(out, pr)) return "its diff could not be read in full";
  const hatch = over ? `diff is over ${MAX_DIFF_BYTES / 1024 / 1024} MB` : await hatchInWorker(out, extra);
  hatchCache.delete(`${repo}#${pr.number}`);
  hatchCache.set(`${repo}#${pr.number}`, { key, hatch });
  if (hatchCache.size > 256) hatchCache.delete(hatchCache.keys().next().value!);
  return hatch;
}

const offPossible = (s: Trust) => s.autoMerge === "off" || s.trust.some((t) => t.autoMerge === "off");

/** A policy hold the PR's files could resolve to off: a human then gets it as Ready to merge, so the files are fetched to decide. */
export const policyHoldMayBeOff = (pr: Pick<Pr, "review" | "mergeState">, s: Trust) => policyBlocked(pr) && offPossible(s);
