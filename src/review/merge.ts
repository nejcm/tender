import { AUTO_MERGE } from "../config/config";
import { hatchInWorker } from "./hatch";
import type { AutoMerge, Io, Session } from "../types";
import { read } from "../util";

export const MAX_MERGE_BYTES = 4 * 1024;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export interface Assessment {
  confidence: "high" | "medium" | "low";
  critical: boolean;
  reviewed: boolean;
  reviewer?: string;
  reason: string;
}

/** Validates the agent-written merge file; it is untrusted, so anything off throws. */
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

export const CRITICAL_PATHS = [
  ".github/**", "**/Dockerfile*", "docker-compose*", "**/migrations/**", "**/*.sql",
  "package.json", "bun.lock*", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "pyproject.toml", "requirements*.txt",
  "**/auth/**", "**/*secret*", "**/*.env*", "**/*.pem", "**/*.key", "nono/**", "tender.json", ".tender/**", "**/.agents/**", "**/SKILL.md", "**/infra/**", "**/terraform/**", "**/deploy/**",
  "AGENTS.md", "CLAUDE.md", "**/.claude/**", "**/.codex/**", ".mcp.json", "CLAUDE.local.md", "GEMINI.md", "**/.gemini/**", "**/.cursor/**", ".cursorrules", "uv.lock", "poetry.lock", "Gemfile", "Gemfile.lock", "**/*.tf", "**/k8s/**", "**/helm/**",
  ".npmrc", "bunfig.toml", ".gitmodules", "**/.husky/**", ".pre-commit-config.yaml", "Makefile",
  "conftest.py", "pytest.ini", "jest.config.*", "vitest.config.*", "playwright.config.*",
  "tsconfig*.json", "eslint.config.*", ".eslintrc*", "biome.json*", "ruff.toml", ".ruff.toml", "mypy.ini", "setup.cfg", "tox.ini", ".golangci.*",
  ".eslintignore", "jsconfig.json", "deno.json*", ".flake8", "pylintrc", ".pylintrc", "pyrightconfig.json", ".mypy.ini", "clippy.toml", ".clippy.toml", "**/.cargo/**", "go.work*",
  "vite.config.*", "vitest.workspace.*", "karma.conf.*", ".mocharc*", "cypress.config.*", "noxfile.py", ".coveragerc", ".nycrc*", "codecov.y*ml", ".codecov.y*ml", ".c8rc*", "nyc.config.*", "jest.setup.*", "vitest.setup.*", "phpunit.xml*", "justfile", "Taskfile*.y*ml", "Rakefile", "turbo.json", "nx.json", "lefthook*.yml", ".oxlintrc*",
  ".circleci/**", ".buildkite/**", "azure-pipelines*.yml", "Jenkinsfile", ".travis.yml", ".drone.yml", "appveyor.yml", ".appveyor.yml", ".gitattributes",
  "node_modules",
];

export const TEST_PATHS = ["**/*.test.*", "**/*.spec.*", "**/tests/**", "**/test/**", "**/__tests__/**", "**/e2e/**", "**/spec/**", "**/test_*.py", "**/*_test.go", "**/*_test.py"];

// gitignore-style: a pattern without "/" matches at any depth, a leading "/" anchors, a literal last segment also covers everything under it.
export const globRe = (glob: string) => {
  const g = glob.replace(/\/+$/, "");
  return new RegExp(`^${g.includes("/") ? "" : "(?:.*/)?"}${g.replace(/^\//, "").replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[m] ?? `\\${m}`)}${/[*?][^/]*$/.test(g) ? "" : "(?:/.*)?"}$`, "is");
};
export const isCritical = (path: string, extra: string[] = []) => [...CRITICAL_PATHS, ...extra].some((g) => globRe(g).test(path));
export const isTest = (path: string, extra: string[] = []) => [...TEST_PATHS, ...extra].some((g) => globRe(g).test(path));

type Trust = Pick<Session, "autoMerge" | "ceiling" | "trust">;
type PrFile = NonNullable<PrFacts["files"]>[number];
const rank = (m: AutoMerge) => AUTO_MERGE.indexOf(m);
const paths = (f: PrFile) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])];
export const trustRule = (s: Pick<Session, "trust">, path: string) => s.trust.find((t) => t.paths.some((g) => globRe(g).test(path)));

/** The lowest mode across the PR's files and old paths, capped by the host; without files, the highest any file could get. */
export function prMode(s: Trust, files?: PrFile[]): AutoMerge {
  const ranks = (files ?? []).flatMap(paths).map((p) => rank(trustRule(s, p)?.autoMerge ?? s.autoMerge));
  const r = !files ? Math.max(rank(s.autoMerge), ...s.trust.map((t) => rank(t.autoMerge))) : ranks.length ? Math.min(...ranks) : rank(s.autoMerge);
  return AUTO_MERGE[Math.min(r, rank(s.ceiling))]!;
}

export interface PrFacts {
  state: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  mergeable: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** From the REST files endpoint, fetched only when everything else would merge. */
  files?: { filename: string; previous_filename?: string | null; status: string; additions: number; deletions: number }[];
  /** From the diff, read once the file gates pass: why it holds back, or "" if nothing does; undefined skips the gate. */
  hatch?: string;
  statusCheckRollup: any[];
  labels: { name: string }[];
  reviewDecision?: string;
  mergeStateStatus?: string;
  updatedAt?: string;
}

/** What `viewPr` returns with PR_FIELDS, plus feedback's reviews and comments and the hub's headRefName and mergedAt. */
export interface PrView extends PrFacts {
  number: number;
  url: string;
  baseRefOid: string;
  headRefOid: string;
  reviews?: any[];
  comments?: any[];
  headRefName?: string;
  mergedAt?: string;
}

const OPT_OUT = "no-automerge";
// updatedAt moves on every push, so with zero checks it bounds how long CI had to register one.
const CI_GRACE_MS = 2 * 60_000;

// CheckRun has status + conclusion; StatusContext has state.
export const checkState = (c: any) =>
  c?.state !== undefined
    ? c.state === "SUCCESS" ? "success" : ["PENDING", "EXPECTED"].includes(c.state) ? "pending" : "failed"
    : c?.status !== "COMPLETED" ? "pending" : c.conclusion === "SUCCESS" ? "success" : ["NEUTRAL", "SKIPPED"].includes(c.conclusion) ? "neutral" : "failed";

/** Whether tender may merge the PR now. The assessment is agent-written and untrusted: it can only hold a merge back. */
export function mergeDecision(pr: PrFacts, a: Assessment | undefined, s: Pick<Session, "autoMerge" | "ceiling" | "trust" | "criticalPaths" | "testPaths" | "baseBranch" | "intake">, ticketLabels: string[] = []): { merge: boolean | "wait"; reason: string } {
  const no = (reason: string) => ({ merge: false, reason });
  const mode = prMode(s, pr.files);
  const offAt = pr.files?.flatMap(paths).find((p) => trustRule(s, p)?.autoMerge === "off");
  if (mode === "off") return no(offAt ? `trust sets ${offAt} to off` : "autoMerge is off");
  if (pr.isCrossRepository) return no("PR is from a fork");
  if (pr.baseRefName !== s.baseBranch) return no(`PR targets ${pr.baseRefName}, not ${s.baseBranch}`);
  if (pr.state !== "OPEN") return no(`PR is ${pr.state}`);
  if (pr.isDraft) return no("PR is a draft");
  if ([...pr.labels.map((l) => l.name), ...ticketLabels].some((x) => x.toLowerCase() === OPT_OUT)) return no(`labelled ${OPT_OUT}`);
  if (pr.mergeable === "CONFLICTING") return no("PR has merge conflicts");
  if (pr.reviewDecision === "CHANGES_REQUESTED") return no("changes requested in review");
  const checks = pr.statusCheckRollup.map(checkState);
  const failed = checks.filter((x) => x === "failed").length;
  if (failed) return no(`${failed} check(s) failed`);
  if (pr.reviewDecision === "REVIEW_REQUIRED") return no("needs review");
  const lines = pr.additions + pr.deletions;
  const tier = lines <= 150 && pr.changedFiles <= 5 ? "small" : lines <= 500 && pr.changedFiles <= 15 ? "medium" : "large";
  if (pr.files) {
    if (pr.files.length !== pr.changedFiles) return no(`file list has ${pr.files.length} of ${pr.changedFiles} files`);
    // Intake scripts run on the base branch with the rule's secrets; their dir covers sibling imports.
    const intakeDirs = s.intake.map((i) => `/${i.run.includes("/") ? i.run.slice(0, i.run.lastIndexOf("/")) : i.run}`);
    const hit = pr.files.flatMap(paths).find((p) => isCritical(p, [...s.criticalPaths, ...intakeDirs]));
    if (hit) return no(`touches critical path ${hit}`);
  }
  if (pr.files && mode !== "all") {
    // A modified file with 0/0 lines is binary (or mode-only), so its deletions are uncountable.
    const rewritten = pr.files.find((f) => (f.deletions > 0 || ["removed", "renamed"].includes(f.status) || (f.status === "modified" && !f.additions)) && paths(f).some((p) => isTest(p, s.testPaths)));
    if (rewritten) return no(`changes existing test ${rewritten.filename} (${rewritten.status}, ${rewritten.deletions} deletions)`);
    if (tier === "large") return no(`too large (${lines} lines, ${pr.changedFiles} files)`);
    if (a?.critical) return no(`agent marked it critical: ${a.reason}`);
    if (a?.confidence === "low") return no(`agent confidence is low: ${a.reason}`);
    if (tier === "medium") {
      if (!a) return no("medium change without a valid .tender/run/merge.json");
      if (a.confidence !== "high") return no(`medium change needs high confidence from the agent: ${a.reason}`);
      if (!a.reviewed) return no(`medium change not reviewed by a model from another family: ${a.reason}`);
      if (!checks.includes("success")) return no("medium change with no successful check");
    }
  }
  if (pr.hatch) return no(pr.hatch);
  if (pr.mergeable !== "MERGEABLE" || checks.includes("pending")) return { merge: "wait", reason: "checks pending or mergeability unknown" };
  if (!checks.length && pr.updatedAt && Date.now() - Date.parse(pr.updatedAt) < CI_GRACE_MS) return { merge: "wait", reason: "no checks yet on a fresh head" };
  // Even in `all`: CI is what stands in for tests on anything but a small change.
  if (!checks.length && tier !== "small") return no(`${tier} change without a CI check`);
  if (pr.mergeStateStatus === "BLOCKED") return no("blocked by branch protection");
  return { merge: true, reason: mode === "all" ? "autoMerge all" : `${tier} change${a ? `; agent: ${a.reason}` : ""}` };
}

/** Whether a PR is ready for a human to merge, from GitHub's view alone; nothing the agent writes counts. */
export const prReady = (pr: PrFacts) =>
  pr.state === "OPEN" && !pr.isDraft && pr.mergeable === "MERGEABLE" && pr.reviewDecision !== "CHANGES_REQUESTED" && pr.statusCheckRollup.every((c) => ["success", "neutral"].includes(checkState(c)));

/** GitHub refuses the merge until a review or another branch rule is satisfied. */
export const policyBlocked = (pr: PrFacts) => pr.reviewDecision === "REVIEW_REQUIRED" || pr.mergeStateStatus === "BLOCKED";

export const WOULD = "would ";

export const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,baseRefName,baseRefOid,mergeable,additions,deletions,changedFiles,statusCheckRollup,labels,headRefOid,reviewDecision,mergeStateStatus,updatedAt";

export const hatchCache = new Map<string, { key: string; hatch: string }>();

// Pinned to both SHAs, so a head pushed after the view cannot land in the cache under it; `head` bounds what is buffered.
export async function prHatch(io: Io, repo: string, pr: PrView, extra: string[]) {
  const range = `${pr.baseRefOid}...${pr.headRefOid}`;
  const key = `${range}\0${extra.join("\0")}`;
  const hit = hatchCache.get(`${repo}#${pr.number}`);
  if (hit?.key === key) return hit.hatch;
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | head -c "$2"';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${range}`, String(MAX_DIFF_BYTES + 1)]);
  const over = Buffer.byteLength(r.out) > MAX_DIFF_BYTES;
  if (r.code !== 0 && !over) throw new Error(`gh api compare: ${r.err.trim() || `exit ${r.code}`}`);
  const hatch = over ? `diff is over ${MAX_DIFF_BYTES / 1024 / 1024} MB` : await hatchInWorker(r.out, extra);
  hatchCache.delete(`${repo}#${pr.number}`);
  hatchCache.set(`${repo}#${pr.number}`, { key, hatch });
  if (hatchCache.size > 256) hatchCache.delete(hatchCache.keys().next().value!);
  return hatch;
}

// T names what `fields` fetches; the default is PR_FIELDS's full view.
export const viewPr = async <T = PrView>(io: Io, repo: string, n: string, fields = PR_FIELDS): Promise<NoInfer<T>> => JSON.parse(await read(io, ["gh", "pr", "view", n, "--repo", repo, "--json", fields]));

// REST, not `gh pr view --json files`: it has a rename's old path and is not capped at 100 files.
export const prFiles = async (io: Io, repo: string, n: string): Promise<PrFile[]> =>
  (await read(io, ["gh", "api", "--paginate", `repos/${repo}/pulls/${n}/files?per_page=100`, "--jq", ".[] | {filename, previous_filename, status, additions, deletions}"])).split("\n").filter(Boolean).map((l) => JSON.parse(l));

export const offPossible = (s: Trust) => s.autoMerge === "off" || s.trust.some((t) => t.autoMerge === "off");

/** A policy hold the PR's files could resolve to off: a human then gets it as Ready to merge, so the files are fetched to decide. */
export const policyHoldMayBeOff = (pr: PrFacts, s: Trust) => policyBlocked(pr) && offPossible(s);
