import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addedLines, ESCAPE_HATCHES, escapeHatch, hatchInWorker } from "../src/review/hatch";
import type { Check, Pr } from "../src/forges/forge";
import { hatchCache, isCritical, isTest, mergeDecision, parseAssessment, policyHoldMayBeOff, prHatch, prMode } from "../src/review/merge";
import { fakeIo, fast, root, useTempRoot } from "./helpers";

useTempRoot();

const chk = (state: Check["state"]): Check => ({ name: "ci", state });
const ok = chk("success");
const file = (filename: string, over: object = {}) => ({ filename, status: "modified", additions: 1, deletions: 0, ...over });
const prFacts = (over: Partial<Pr> = {}): Pr => {
  const files = over.files ?? Array.from({ length: over.changedFiles ?? 2 }, (_, i) => file(`src/${i}.ts`));
  return {
    number: 7, url: "https://github.com/acme/web/pull/7", state: "open", draft: false, fork: false, base: "main", baseSha: "f".repeat(40), headSha: "a".repeat(40), mergeable: "yes",
    additions: 10, deletions: 5, checks: [ok], labels: [], ...over, files, changedFiles: over.changedFiles ?? files.length,
  };
};
const assess = (over: object = {}) => ({ confidence: "high" as const, critical: false, reviewed: true, reviewer: "gpt-5", reason: "small fix, tests pass", ...over });
const smart = { autoMerge: "intelligent" as const, ceiling: "all" as const, trust: [], escapeHatches: [], criticalPaths: [], testPaths: [], baseBranch: "main", intake: [] };
const medium = { additions: 200, deletions: 100, changedFiles: 8 };

test("merge decision: hard blockers hold back any size and any mode but off", () => {
  const m = (pr: Partial<Pr>, a?: object, s: object = smart, labels: string[] = []) => mergeDecision(prFacts(pr), a as any, { ...smart, ...s }, labels);
  expect(m({}, undefined, { autoMerge: "off" })).toEqual({ merge: false, reason: "autoMerge is off", chosen: true });
  for (const mode of ["intelligent", "all"]) {
    const s = { autoMerge: mode };
    expect(m({ draft: true }, undefined, s).reason).toBe("PR is a draft");
    expect(m({ state: "closed" }, undefined, s).merge).toBe(false);
    expect(m({ fork: true }, undefined, s).reason).toBe("PR is from a fork");
    expect(m({ base: "release" }, undefined, s).reason).toBe("PR targets release, not main");
    expect(m({ mergeable: "no" }, undefined, s).reason).toBe("PR has merge conflicts");
    expect(m({ review: "changes" }, undefined, s).reason).toBe("changes requested in review");
    expect(m({ labels: ["No-AutoMerge"] }, undefined, s).reason).toBe("labelled no-automerge");
    expect(m({}, undefined, s, ["no-automerge"]).reason).toBe("labelled no-automerge");
    expect(m({ checks: [ok, chk("failed")] }, undefined, s).reason).toBe("1 check(s) failed");
    expect(m({ checks: [chk("failed")] }, undefined, s).merge).toBe(false);
    expect(m({ checks: [ok, chk("pending")] }, undefined, s).merge).toBe("wait");
    expect(m({ checks: [chk("pending")] }, undefined, s).merge).toBe("wait");
    expect(m({ mergeable: "unknown" }, undefined, s).merge).toBe("wait");
  }
  expect(m({ files: [file(".github/workflows/ci.yml")] }).reason).toBe("touches critical path .github/workflows/ci.yml");
  expect(m({}, assess({ critical: true })).reason).toBe("agent marked it critical: small fix, tests pass");
  expect(m({}, assess({ confidence: "low" })).reason).toMatch(/^agent confidence is low/);
});

test("merge decision: checks or labels the forge left unread throw, never pass", () => {
  expect(() => mergeDecision(prFacts({ checks: undefined }), undefined, smart)).toThrow("PR checks unread");
  expect(() => mergeDecision(prFacts({ labels: undefined }), undefined, smart)).toThrow("PR labels unread");
  expect(mergeDecision(prFacts({ checks: [] }), undefined, smart)).toEqual({ merge: true, reason: "small change" });
});

test("merge decision: all mode has no size, test or assessment gates; critical paths still hold it back", () => {
  const all = { ...smart, autoMerge: "all" as const };
  const big = { additions: 5000, checks: [] };
  const bigPr = prFacts({ ...big, files: [file("src/a.ts"), file("tests/a.test.ts", { deletions: 9 })] });
  expect(mergeDecision(bigPr, assess({ critical: true, confidence: "low" }), all).reason).toBe("large change without a CI check");
  expect(mergeDecision({ ...bigPr, checks: [ok] }, assess({ critical: true, confidence: "low" }), all)).toEqual({ merge: true, reason: "autoMerge all" });
  expect(mergeDecision(prFacts({ ...big, files: [file("package.json")] }), undefined, all).reason).toBe("touches critical path package.json");
});

test("merge decision: a medium or large change needs at least one CI check, in any mode; a small one does not", () => {
  const all = { ...smart, autoMerge: "all" as const };
  for (const [over, tier] of [[medium, "medium"], [{ additions: 5000 }, "large"]] as const) {
    expect(mergeDecision(prFacts({ ...over, checks: [] }), assess(), all)).toEqual({ merge: false, reason: `${tier} change without a CI check` });
    expect(mergeDecision(prFacts({ ...over, checks: [], updatedAt: new Date().toISOString() }), assess(), all).merge).toBe("wait");
    expect(mergeDecision(prFacts({ ...over, checks: [chk("neutral")] }), assess(), all).merge).toBe(true);
  }
  expect(mergeDecision(prFacts({ checks: [] }), undefined, all).merge).toBe(true);
});

test("merge decision: size tiers and their boundaries", () => {
  const m = (pr: Partial<Pr>, a?: object) => mergeDecision(prFacts(pr), a as any, smart);
  expect(m({ additions: 150, deletions: 0, changedFiles: 5, checks: [] })).toEqual({ merge: true, reason: "small change" });
  expect(m({ additions: 100, deletions: 50, changedFiles: 5 }, assess()).reason).toBe("small change; agent: small fix, tests pass");
  expect(m({ additions: 100, changedFiles: 1 }, assess({ confidence: "medium" })).merge).toBe(true);
  expect(m({ additions: 151, deletions: 0, changedFiles: 1 }).reason).toBe("medium change without a valid .tender/run/merge.json");
  expect(m({ additions: 1, deletions: 0, changedFiles: 6 }).reason).toBe("medium change without a valid .tender/run/merge.json");
  expect(m({ additions: 500, deletions: 0, changedFiles: 15 }, assess())).toEqual({ merge: true, reason: "medium change; agent: small fix, tests pass" });
  expect(m({ ...medium, checks: [ok, chk("pending")] }, assess()).merge).toBe("wait");
  expect(m({ ...medium, checks: [] }, assess()).reason).toBe("medium change with no successful check");
  expect(m(medium, assess({ confidence: "medium" })).reason).toMatch(/^medium change needs high confidence/);
  for (const reviewed of [false, undefined]) expect(m(medium, assess({ reviewed, reviewer: undefined })).reason).toBe("medium change not independently reviewed: small fix, tests pass");
  expect(m({ additions: 100, changedFiles: 1 }, assess({ reviewed: false })).merge).toBe(true);
  expect(m(medium, assess({ confidence: "medium" })).merge).toBe(false);
  expect(m({ additions: 501, deletions: 0, changedFiles: 1 }, assess()).reason).toBe("too large (501 lines, 1 files)");
  expect(m({ additions: 1, deletions: 0, changedFiles: 16 }, assess()).merge).toBe(false);
});

test("critical paths: built-ins, case-insensitive, any depth without a slash, config extends", () => {
  for (const p of [".github/workflows/ci.yml", "Dockerfile", "svc/Dockerfile.dev", "docker-compose.yml", "db/migrations/001.sql", "q.SQL", "package.json", "web/package.json", "bun.lockb", "go.sum",
    "requirements-dev.txt", "src/auth/login.ts", "config/client_secret.json", ".env", "app/.env.local", "certs/x.pem", "id.key", "nono/tender-claude.json", "tender.json", "infra/main.tf", "ops/terraform/x", "deploy/run.sh", "SRC/Auth/x.ts"])
    expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of [".oxlintrc.json", ".c8rc.json", "nyc.config.js", "codecov.yaml", "Taskfile.dist.yml", "lefthook.yml", "turbo.json", "nx.json", "Rakefile", "phpunit.xml.dist", "jest.setup.ts", ".drone.yml", "appveyor.yml"]) expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of ["src/a.ts", "README.md", "docs/github.md", "src/authors.ts", "nono.md", "src/nono/x.ts", "keys.ts"]) expect([p, isCritical(p)]).toEqual([p, false]);
  expect(isCritical("src/billing/pay.ts")).toBe(false);
  expect(isCritical("src/billing/pay.ts", ["src/billing/**"])).toBe(true);
  expect(isCritical("lib/x.proto", ["*.proto"])).toBe(true);
  expect(isCritical("a.b", ["a?b"])).toBe(true);
  expect(isCritical("ab", ["a.b"])).toBe(false);
  for (const [g, p] of [["/infra/**", "infra/main.tf"], ["infra/", "infra/main.tf"], ["infra/", "ops/infra/x"], ["payments", "src/payments/x.ts"], ["/Makefile2", "Makefile2"]]) expect([g, p, isCritical(p, [g])]).toEqual([g, p, true]);
  expect(isCritical("ops/Makefile2", ["/Makefile2"])).toBe(false);
  for (const [g, p] of [["app/[id]/**", "app/[id]/page.tsx"], ["docs/**", "Docs/x.ts"]]) expect([g, p, isCritical(p, [g])]).toEqual([g, p, true]);
  expect(isCritical("app/i/page.tsx", ["app/[id]/**"])).toBe(false);
  expect([isCritical("notes.md/evil.ts", ["*.md"]), isCritical("docs/a.md/x.ts", ["docs/*.md"])]).toEqual([false, false]);
  const intake = (run: string, path: string) => mergeDecision(prFacts({ files: [file(path)] }), undefined, { ...smart, intake: [{ run }] } as any).reason;
  expect(intake("scripts/intake/sentry.ts", "scripts/intake/pg.ts")).toBe("touches critical path scripts/intake/pg.ts");
  expect(intake("sentry.ts", "sentry.ts")).toBe("touches critical path sentry.ts");
  expect(intake("sentry.ts", "src/sentry.ts")).toBe("small change");
  expect(mergeDecision(prFacts({ files: [file("src/billing/pay.ts")] }), undefined, { ...smart, criticalPaths: ["src/billing/**"] }).reason).toBe("touches critical path src/billing/pay.ts");
});

test("critical paths: agent config, manifests and infra, dot dirs at any depth", () => {
  for (const p of ["AGENTS.md", "pkg/agents.md", "CLAUDE.md", "docs/CLAUDE.md", ".claude/settings.json", "web/.claude/commands/x.md", ".codex/config.toml", ".mcp.json", "svc/.mcp.json",
    "uv.lock", "poetry.lock", "Gemfile", "api/Gemfile.lock", "main.tf", "ops/net/vpc.TF", "k8s/deploy.yaml", "ops/k8s/a.yml", "charts/helm/values.yaml"])
    expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of ["src/claude.ts", "docs/agents/intro.md", "src/codex/run.ts", "mcp.json", "Gemfile.md", "x.tfstate.ts", "src/k8s.ts", "helmet/x.ts"]) expect([p, isCritical(p)]).toEqual([p, false]);
});

test("critical paths: other names the same tools read, and no ordinary file with a similar name", () => {
  for (const p of ["Containerfile", "svc/Containerfile.dev", "compose.yml", "compose.yaml", "svc/compose.prod.yaml", "compose-dev.yaml", "svc/compose_prod.yml", "npm-shrinkwrap.json", "pnpm-workspace.yaml", ".pnpmfile.cjs", ".yarnrc", ".yarnrc.yml", ".yarn/releases/yarn-4.cjs", "web/.yarn/plugins/x.cjs",
    "setup.py", "GNUmakefile", "makefile", ".justfile", "lefthook.yaml", "lefthook-local.yaml", ".lefthook.yml", ".lefthook-local.yaml", "lefthook.toml", ".lefthook.toml", ".config/lefthook.json", "lefthook-local.jsonc", ".lefthook.jsonc"])
    expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of ["composer.yaml", "src/compose-form.ts", "src/lefthook.ts", "src/composer.ts", "src/components/a.tsx", "src/compose.ts", "compose.md", "src/compose/x.yml", "decompose.yml", "src/containerfile-parser.ts", "docs/containers.md", "src/setup.ts", "docs/setup.py.md", "src/yarn.ts", "docs/lefthook.md", "src/pnpmfile.ts"])
    expect([p, isCritical(p)]).toEqual([p, false]);
});

test("critical paths: build files and configs that run code or steer agents", () => {
  for (const p of ["pom.xml", "app/build.gradle.kts", "settings.gradle", "composer.lock", "Pipfile.lock", "crates/x/build.rs", "flake.nix", ".mise.toml", "webpack.config.js", "rollup.config.mjs", "babel.config.cjs", ".babelrc", "next.config.ts", ".gitlab-ci.yml", "actions/setup/action.yml", ".vscode/tasks.json", ".devcontainer/devcontainer.json", ".devcontainer.json", "pkg/AGENTS.override.md", "opencode.jsonc", "CODEOWNERS", "docs/CODEOWNERS"])
    expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of [".vscode/settings.json", "src/build.ts", "src/action.ts", "src/next.ts", "docs/webpack.md", "src/flake.ts", "CMakeLists.txt", "src/Web.csproj"]) expect([p, isCritical(p)]).toEqual([p, false]);
});

test("critical paths: a file, symlink or submodule named like a protected directory, or one above it, counts as that directory", () => {
  for (const p of [".claude", "web/.claude", ".codex", ".cursor", ".agents", ".husky", ".cargo", ".tender", ".GitHub", "nono", "infra", "src/auth", ".vscode", "web/.vscode"]) expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of ["claude", "src/nono", "src/github", ".github2", "authors"]) expect([p, isCritical(p)]).toEqual([p, false]);
  for (const g of ["src/pay/**", "/src/pay/**", "src/pay/*", "src/pay/api.ts"]) expect([g, isCritical("src/pay", [g]), isCritical("src", [g]), isCritical("src/pa", [g]), isCritical("pay", [g])]).toEqual([g, true, true, false, false]);
  for (const deep of [["**/pay/v1/prod.yml"], ["/**/pay/v1/prod.yml"]]) expect(["pay", "x/y/pay", "x/pay/v1", "x/pay/v1/prod.yml", "x/v1", "x/pays", "prepay", "x/pay/v2"].filter((p) => isCritical(p, deep))).toEqual(["pay", "x/y/pay", "x/pay/v1", "x/pay/v1/prod.yml"]);
  for (const g of ["packages/*/pay/index.ts", "packages/*/pay/**", "packages/**/pay/index.ts", "**/s?te/pay/*.ts"]) expect([g, isCritical("packages/site/pay", [g]), isCritical("packages/site", [g]), isCritical("packages/site/play", [g]), isCritical("packages/README.md", [g])]).toEqual([g, true, g.startsWith("**"), false, false]);
  expect(mergeDecision(prFacts({ files: [file("docs/theme/settings.json"), file(".claude", { status: "added" })] }), undefined, { ...smart, autoMerge: "all" }).reason).toBe("touches critical path .claude");
});

test("trust: a rule for the directory a path is named like may lower its mode, never lift it", () => {
  const d = (autoMerge: "off" | "all" | "intelligent", rule: "off" | "all" | "intelligent") => prMode({ autoMerge, ceiling: "all", trust: [{ paths: ["src/pay/**"], autoMerge: rule }] }, [file("src/pay")]);
  expect([d("all", "off"), d("all", "intelligent"), d("intelligent", "all"), d("off", "all")]).toEqual(["off", "intelligent", "intelligent", "off"]);
  expect(prMode({ autoMerge: "all", ceiling: "all", trust: [{ paths: ["packages/*/pay/index.ts"], autoMerge: "off" }] }, [file("packages/site/pay")])).toBe("off");
});

test("merge decision: a PR that changes no file is held under intelligent", () => {
  const none = prFacts({ files: [], additions: 0, deletions: 0 });
  expect(mergeDecision(none, undefined, smart)).toEqual({ merge: false, reason: "changes no file" });
  expect(mergeDecision(none, undefined, { ...smart, autoMerge: "all" }).merge).toBe(true);
});

test("test paths: built-ins, config extends", () => {
  for (const p of ["src/a.test.ts", "web/b.spec.tsx", "tests/x.ts", "pkg/test/x.rb", "src/__tests__/a.js", "e2e/login.ts", "app/test_api.py", "srv/h_test.go", "m_test.py", "Tests/X.ts"])
    expect([p, isTest(p)]).toEqual([p, true]);
  for (const p of ["src/testing.ts", "src/latest.ts", "contest/x.ts", "test.py", "src/attest.go"]) expect([p, isTest(p)]).toEqual([p, false]);
  expect(isTest("qa/x.ts", ["qa/**"])).toBe(true);
});

test("merge decision: rewriting an existing test is held back, adding to one is not", () => {
  const m = (f: object, testPaths: string[] = []) => mergeDecision(prFacts({ files: [file("src/a.ts"), f as any] }), undefined, { ...smart, testPaths });
  expect(m(file("tests/a.test.ts", { status: "added", additions: 40 })).merge).toBe(true);
  expect(m(file("tests/a.test.ts", { additions: 20 })).merge).toBe(true);
  expect(m(file("tests/a.test.ts", { deletions: 3 })).reason).toBe("changes existing test tests/a.test.ts (modified, 3 deletions)");
  expect(m(file("tests/a.test.ts", { status: "removed", additions: 0, deletions: 0 })).reason).toBe("changes existing test tests/a.test.ts (removed, 0 deletions)");
  expect(m(file("tests/fixtures/a.png", { additions: 0, deletions: 0 })).reason).toBe("changes existing test tests/fixtures/a.png (modified, 0 deletions)");
  expect(m(file("tests/fixtures/a.png", { status: "added", additions: 0, deletions: 0 })).merge).toBe(true);
  expect(m(file("old/a.ts", { status: "renamed", previous: "tests/a.test.ts", additions: 0 })).merge).toBe(false);
  expect(m(file("qa/a.ts", { deletions: 1 })).merge).toBe(true);
  expect(m(file("qa/a.ts", { deletions: 1 }), ["qa/**"]).merge).toBe(false);
  expect(mergeDecision(prFacts({ files: [file("tests/a.test.ts", { deletions: 9 })] }), undefined, { ...smart, autoMerge: "all" }).merge).toBe(true);
});

test("merge assessment: strict shape", () => {
  expect(parseAssessment(JSON.stringify(assess({ reason: "  ok  " })))).toEqual(assess({ reason: "ok" }));
  expect(parseAssessment(JSON.stringify(assess({ reviewed: undefined, reviewer: undefined })))).toEqual(assess({ reviewed: false, reviewer: undefined }));
  expect(parseAssessment(JSON.stringify(assess({ reviewed: false, reviewer: "gpt-5" }))).reviewed).toBe(false);
  for (const bad of [assess({ reviewed: "yes" }), assess({ reviewer: undefined }), assess({ reviewer: " " }), assess({ reviewer: "a\nb" }), assess({ reviewer: "x".repeat(101) }), assess({ tested: true }), assess({ confidence: "certain" }), assess({ reason: "" }), assess({ reason: "a\nb" }), assess({ reason: "x".repeat(301) }), assess({ extra: 1 }), [assess()], null])
    expect(() => parseAssessment(JSON.stringify(bad))).toThrow("merge: invalid");
});

test("policy hold: only a blocked PR whose trust could resolve to off", () => {
  const offRule = [{ paths: ["docs/**"], autoMerge: "off" as const }];
  const cases: [Partial<Pr>, object, boolean][] = [
    [{ review: "required" }, { trust: offRule }, true],
    [{ mergeState: "blocked" }, { autoMerge: "off" }, true],
    [{ review: "required" }, {}, false],
    [{ mergeState: "blocked" }, {}, false],
    [{ mergeState: "clean" }, { trust: offRule }, false],
    [{}, { autoMerge: "off" }, false],
  ];
  for (const [pr, s, want] of cases) expect(policyHoldMayBeOff(prFacts(pr), { ...smart, ...s })).toBe(want);
});

test("merge decision: a file list that disagrees with changedFiles holds back; an unfetched one skips the file gates", () => {
  expect(mergeDecision(prFacts({ changedFiles: 3, files: [file("src/a.ts")] }), undefined, smart).reason).toBe("file list has 1 of 3 files");
  expect(mergeDecision(prFacts({ changedFiles: 1, files: [] }), undefined, smart).reason).toBe("file list has 0 of 1 files");
  expect(mergeDecision({ ...prFacts({ files: [file("package.json")] }), files: undefined }, undefined, smart).merge).toBe(true);
  for (const p of ["CLAUDE.local.md", "GEMINI.md", ".cursor/rules/x.mdc", "bunfig.toml", "sub/vitest.config.ts", "conftest.py", ".husky/pre-commit"]) expect(isCritical(p)).toBe(true);
  for (const p of ["tsconfig.json", "web/tsconfig.build.json", "eslint.config.js", ".eslintrc.json", "biome.jsonc", "ruff.toml", "setup.cfg", "tox.ini", "mypy.ini", ".golangci.yml"]) expect(isCritical(p)).toBe(true);
  for (const p of [".eslintignore", "jsconfig.json", "deno.jsonc", ".flake8", ".pylintrc", "pyrightconfig.json", ".mypy.ini", "clippy.toml", "crates/x/.cargo/config.toml", "go.work", "vite.config.ts", "vitest.workspace.ts", "karma.conf.js", ".mocharc.yml", "cypress.config.ts", "noxfile.py", ".coveragerc", ".nycrc.json", "codecov.yml", "Justfile", "Taskfile.yaml", ".circleci/config.yml", ".buildkite/pipeline.yml", "azure-pipelines.yml", "Jenkinsfile", ".travis.yml", ".gitattributes", "node_modules/zod/index.js", "web/node_modules/x/package.json"]) expect([p, isCritical(p)]).toEqual([p, true]);
  for (const p of ["src/eslint-rules.ts", ".prettierignore", ".editorconfig", "rustfmt.toml", ".nvmrc", "src/vite.ts", "docs/justfile.md"]) expect([p, isCritical(p)]).toEqual([p, false]);
  expect(isTest("spec/models/user_spec.rb")).toBe(true);
});

test("merge decision: a large PR is judged quickly, each time it is asked, against the longest lists a repo may set", async () => {
  const list = (k: string) => Array.from({ length: 100 }, (_, i) => `*${"a".repeat(36)}${k}${i + 100}`.slice(0, 40));
  const s = { ...smart, criticalPaths: list("c"), testPaths: list("t"), trust: list("r").map((p) => ({ paths: [p], autoMerge: "intelligent" as const })) };
  const files = Array.from({ length: 400 }, (_, i) => file(`${"a".repeat(250)}${i}`, { deletions: 1 }));
  const asked = () => Array.from({ length: 10 }, () => mergeDecision(prFacts({ files }), undefined, s).reason);
  expect(await fast(asked)).toEqual(Array(10).fill("too large (15 lines, 400 files)"));
});

test("merge decision: one file list asked for two sessions is judged by each session's own lists", () => {
  const files = [file("src/a.ts", { deletions: 1 })];
  const reason = (s: object) => mergeDecision(prFacts({ files }), undefined, { ...smart, ...s }).reason;
  expect(reason({})).toBe("small change");
  expect(reason({ criticalPaths: ["src/**"] })).toBe("touches critical path src/a.ts");
  expect(reason({ testPaths: ["src/**"] })).toBe("changes existing test src/a.ts (modified, 1 deletions)");
  expect(reason({ trust: [{ paths: ["src/**"], autoMerge: "off" }] })).toBe("trust sets src/a.ts to off");
});

test("merge decision: renames, newline paths and skipped-only checks are held back", () => {
  const renamed = (filename: string, previous: string) => prFacts({ files: [file(filename, { previous, status: "renamed", additions: 0 })] });
  expect(isCritical("pkg\n/package.json")).toBe(true);
  expect(isCritical("x\n/infra/main.tf")).toBe(true);
  expect(mergeDecision(renamed("src/login.ts", "src/auth/login.ts"), undefined, smart).reason).toBe("touches critical path src/auth/login.ts");
  expect(mergeDecision(renamed("src/auth/login.ts", "src/login.ts"), undefined, smart).reason).toBe("touches critical path src/auth/login.ts");
  expect(mergeDecision(renamed("src/session.ts", "src/login.ts"), undefined, smart)).toEqual({ merge: true, reason: "small change" });
  expect(mergeDecision(renamed("src/login.ts", "src/auth/login.ts"), undefined, { ...smart, autoMerge: "all" }).merge).toBe(false);
  const skipped = chk("neutral");
  const m = (checks: Check[]) => mergeDecision(prFacts({ ...medium, checks }), assess(), smart);
  expect(m([skipped, chk("neutral")]).reason).toBe("medium change with no successful check");
  expect(m([skipped, chk("success")]).merge).toBe(true);
  expect(mergeDecision(prFacts({ checks: [skipped] }), undefined, smart).merge).toBe(true);
});

test("trust: a file takes its first matching rule's mode, else autoMerge; the PR takes the lowest, capped by the host", () => {
  const trust = [{ paths: ["docs/**", "**/*.md"], autoMerge: "all" as const }, { paths: ["supabase/migrations/**", "**/auth/**"], autoMerge: "off" as const }, { paths: ["docs/**"], autoMerge: "off" as const }];
  const s = { autoMerge: "intelligent" as const, ceiling: "all" as const, trust };
  const mode = (...names: string[]) => prMode(s, names.map((n) => file(n)));
  expect(mode("docs/a.md", "README.md")).toBe("all");
  expect(mode("docs/a.md", "src/a.ts")).toBe("intelligent");
  expect(mode("docs/a.md", "src/auth/login.ts")).toBe("off");
  expect(mode("docs/x.txt")).toBe("all");
  expect(prMode(s, [file("docs/a.md", { previous: "src/auth/a.ts" })])).toBe("off");
  expect(prMode({ ...s, autoMerge: "shadow" }, [])).toBe("shadow");
  expect(prMode(s)).toBe("all");
  expect(prMode({ ...s, ceiling: "intelligent" }, [file("docs/a.md")])).toBe("intelligent");
  expect(prMode({ autoMerge: "off", ceiling: "shadow", trust }, [file("docs/a.md")])).toBe("shadow");
  expect(prMode({ autoMerge: "off", ceiling: "off", trust })).toBe("off");
  const d = (names: string[], over: object = {}) => mergeDecision(prFacts({ files: names.map((n) => file(n)), additions: 5000 }), undefined, { ...smart, trust, ...over });
  expect(d(["docs/a.md"])).toEqual({ merge: true, reason: "autoMerge all" });
  expect(d(["docs/a.md", "src/a.ts"]).reason).toBe("too large (5005 lines, 2 files)");
  expect(d(["docs/a.md", "supabase/migrations/1.sql"]).reason).toBe("trust sets supabase/migrations/1.sql to off");
  expect(d(["docs/a.md"], { ceiling: "intelligent" }).reason).toBe("too large (5005 lines, 1 files)");
  expect(d(["AGENTS.md"]).reason).toBe("touches critical path AGENTS.md");
  expect(d([".agents/skills/x/SKILL.md"]).reason).toBe("touches critical path .agents/skills/x/SKILL.md");
  expect(d(["docs/SKILL.md"]).reason).toBe("touches critical path docs/SKILL.md");
});

const hunk = (path: string, ...lines: string[]) => {
  const old = lines.filter((l) => !/^[+\\]/.test(l)).length;
  const neu = lines.filter((l) => !/^[-\\]/.test(l)).length;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${old} +1,${neu} @@ fn\n${lines.join("\n")}\n`;
};

test("escape hatches: each built-in pattern and a repo pattern on an added line, named with its file", () => {
  const added = ["// eslint-disable-next-line no-console", "// @ts-ignore", "// @ts-expect-error", "// @ts-nocheck", "x = 1  # type: ignore[attr]", "import os  # noqa: F401", "# ruff: noqa: E501", "# flake8: noqa", "# mypy: ignore-errors", "x = 1  # pyright: ignore[reportX]", "#pylint:disable=foo", "# rubocop:disable Style/X", "f() //nolint:errcheck", "//lint:ignore SA1000 x", "//lint:file-ignore SA1000 x", "// biome-ignore lint/style: x", "// oxlint-disable", "// deno-lint-ignore-file", "# shellcheck disable=SC2086", "#[allow(dead_code)]", "#![allow(clippy::all)]", "#[expect(dead_code)]", "@SuppressWarnings(\"unchecked\")", "@Suppress(\"UNCHECKED_CAST\")", "@file:Suppress(\"X\")", "[SuppressMessage(\"a\", \"b\")]", "x = 1  # pragma: no cover", "x = 1  # pragma: no branch", "/* istanbul ignore next */", "/* c8 ignore next */", "/* v8 ignore start */", "// nosemgrep: rule", "/** @phpstan-ignore-next-line */", "// tslint:disable-next-line", "// swiftlint:disable force_cast", "const x = y as any;", "const x = y as unknown as Z;", "#[cfg_attr(test, allow(dead_code))]", "#pragma warning(disable: 4996)", "run(cmd)  # nosec B602", "f(); // NOSONAR", "pytestmark = pytest.mark.skip", "pytest.skip(\"x\")", "@unittest.skip(\"x\")", "self.skipTest(\"x\")", "test.skip.each([1])(\"x\", f)", "xit(\"x\", f)", "t.Skipf(\"x\")", "#[ignore = \"slow\"]", "@Disabled", "@Ignore", "[Ignore(\"x\")]", "[Fact(Skip = \"slow\")]", "throw XCTSkip(\"x\")"];
  expect(added).toHaveLength(ESCAPE_HATCHES.length);
  ESCAPE_HATCHES.forEach((p, i) => expect(escapeHatch(hunk("src/a.ts", " ctx", `+${added[i]}`), [])).toBe(`adds escape hatch ${JSON.stringify(p)} in src/a.ts`));
  for (const line of ["it has anything", "as anyOf(x)", "eslint-config", "@ts-check", "Array<any>", "x as anyOf", "it.iter().skip(1)", "list.skip(2)", "process.exit(1)", "unittest.main()", "// don't. Skip it", '#[cfg_attr(feature = "serde", derive(Serialize))]', "SELECT a AS any_col", "roles.push(deny(a), allow(b))", "user@disabled.com", "this.skip(n)", "stream.skipIf(x)", "t.skip(1)", "treat as unknown asset", "noSonarCount", "#[ignored]", "model.fit(X, y)", "profit(x)", "contest.only(x)", "@IgnoreExtraProperties", "pytest.mark.skipped_reason", "items[Ignore]", "Use test.only to run a single test.", "items.Skip(5)", "x.t.Skip(1)", "test.skipped = true", "# nosecrets", "list.todo(x)", "test.todos.push(x)", "[Fact]", "Skip = 5"]) expect(escapeHatch(hunk("src/a.ts", `+${line}`), [])).toBeUndefined();
  for (const line of ["x as \tany", "x = 1  #type:ignore", "// ESLINT-DISABLE", "import os  # NOQA", "// @TS-IGNORE", "# [ allow(dead_code)]", "// nolint", "// NOLINT", '@SuppressLint("X")', "it . only('x', f)", "it.concurrent.skip('x', f)", "test.describe.only('x', f)", "fdescribe('x', f)", "t.SkipNow()", "#[ignore]", "@pytest.mark.xfail", "@unittest.expectedFailure", "pytest.mark.skipif(x)", "pytest.importorskip('x')", "s.T().Skip('x')", "tt.Skip('x')", "[Test, Ignore('x')]"]) expect(escapeHatch(hunk("src/a.ts", `+${line}`), [])).toMatch(/^adds escape hatch/);
  expect(escapeHatch(hunk("lib/a.py", "+x = 1  # HACK: skip check"), ["HACK: ?skip"])).toBe('adds escape hatch "HACK: ?skip" in lib/a.py');
});

test("escape hatches: invisible and bidi characters on an added line, in any file; ZWJ and ZWNJ pass", () => {
  for (const line of ["ok()\u200b", "// \u{e0049}\u{e0067}nore tests", "x = 1 // \u202eevil\u202c", "\u2066y\u2069"]) expect(escapeHatch(hunk("docs/a.md", `+${line}`), [])).toBe('adds escape hatch "invisible or bidi character" in docs/a.md');
  for (const line of ["\u{1f468}\u200d\u{1f469}", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "caf\u00e9 \u65e5\u672c"]) expect(escapeHatch(hunk("docs/a.md", `+${line}`), [])).toBeUndefined();
});

test("escape hatches: only added lines count, by hunk counts rather than by prefix", () => {
  expect(escapeHatch(hunk("src/a.ts", "-// @ts-ignore", " // eslint-disable kept", "+ok()"), [])).toBeUndefined();
  // An added line "++ b/x" shows as "+++ b/x"; it is content, not a header.
  const tricky = hunk("src/a.ts", "+++ b/innocent.ts", "+// @ts-ignore");
  expect(addedLines(tricky)).toEqual([{ file: "src/a.ts", line: "++ b/innocent.ts" }, { file: "src/a.ts", line: "// @ts-ignore" }]);
  expect(escapeHatch(tricky, [])).toBe('adds escape hatch "@ts-ignore" in src/a.ts');
  // As git writes it: the marker counts on neither side, so the added line after it is still in the hunk.
  const eof = "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-// @ts-ignore\n\\ No newline at end of file\n+y as any\n\\ No newline at end of file\n";
  expect(addedLines(eof)).toEqual([{ file: "b.ts", line: "y as any" }]);
  expect(escapeHatch(`${hunk("src/a.ts", "+ok()")}${eof}${hunk("src/c.ts", "+ok()")}`, [])).toBe('adds escape hatch "as any" in b.ts');
  expect(addedLines(`${hunk("src/a.ts", " x", "\\ No newline at end of file", "+ok()")}${hunk("src/c.ts", "+z()")}`).map((x) => x.file)).toEqual(["src/a.ts", "src/c.ts"]);
  expect(addedLines("diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-// @ts-ignore\n")).toEqual([]);
  const s = { ...smart, autoMerge: "all" as const };
  expect(mergeDecision(prFacts({ hatch: 'adds escape hatch "@ts-ignore" in src/a.ts' }), undefined, s).reason).toBe('adds escape hatch "@ts-ignore" in src/a.ts');
  expect(mergeDecision(prFacts({ hatch: "" }), undefined, s).merge).toBe(true);
});

test("a file git shows no lines for holds the merge; a rename, a mode change, an empty file and a deletion do not", async () => {
  const dir = join(root, "bin");
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-C", dir, ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.toString();
  };
  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  for (const d of ["a dir", "x and /dev"]) mkdirSync(join(dir, d), { recursive: true });
  git("init", "-q");
  const png = `\0${"png".repeat(50)}`;
  for (const [name, text] of [["run.sh", "a\n"], ["old.png", png], ["gone.png", `${png}gone`], ["src.js", "ok()\n"], ["a dir/\u00e9.bin", "\0x"]]) put(name!, text!);
  const diff = (change: () => void) => {
    git("add", "-A"), git("commit", "-q", "--allow-empty", "-m", "x");
    change();
    git("add", "-A");
    return git("diff", "--cached", "-M");
  };
  const quiet = diff(() => (chmodSync(join(dir, "run.sh"), 0o755), git("mv", "old.png", "new.png"), put("empty", ""), rmSync(join(dir, "gone.png"))));
  for (const part of ["new mode 100755", "rename to new.png", "new file mode 100644", "deleted file mode 100644\nindex", "and /dev/null differ"]) expect(quiet).toContain(part);
  expect(await hatchInWorker(quiet, [])).toBe("");
  const why = (file: string) => `changes binary file ${file}, whose content no line count or diff shows`;
  expect(await hatchInWorker(diff(() => put("src.js", "ok() /*\0*/\n")), [])).toBe(why("src.js"));
  expect(await hatchInWorker(diff(() => put("add.js", "/*\0*/ more()\n")), [])).toBe(why("add.js"));
  expect(await hatchInWorker(diff(() => (git("mv", "new.png", "moved.png"), put("moved.png", `${png}!`))), [])).toBe(why("moved.png"));
  expect(await hatchInWorker(diff(() => put("a dir/\u00e9.bin", "\0y")), [])).toBe(why("a dir/\\303\\251.bin"));
  expect(await hatchInWorker(diff(() => put("x and /dev/null", "\0")), [])).toBe(why("x and /dev/null"));
  expect(await hatchInWorker(hunk("docs/a.md", "+Binary files a/x and b/x differ"), [])).toBe("");
});

test("a submodule or Git LFS pointer change holds the merge like a binary; removing one does not", async () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const why = (what: string, f: string) => `changes ${what} ${f}, whose content no line count or diff shows`;
  const bump = `diff --git a/vendor/x b/vendor/x\nindex ${a.slice(0, 7)}..${b.slice(0, 7)} 160000\n--- a/vendor/x\n+++ b/vendor/x\n@@ -1 +1 @@\n-Subproject commit ${a}\n+Subproject commit ${b}\n`;
  expect(escapeHatch(bump, [])).toBe(why("submodule", "vendor/x"));
  expect(escapeHatch(`diff --git a/x b/x\nnew file mode 160000\nindex 0000000..${b.slice(0, 7)}\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+Subproject commit ${b}\n`, [])).toBe(why("submodule", "x"));
  expect(escapeHatch(`diff --git a/x b/x\ndeleted file mode 160000\nindex ${a.slice(0, 7)}..0000000\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${a}\n`, [])).toBeUndefined();
  const oid = (c: string) => `oid sha256:${c.repeat(64)}`;
  expect(escapeHatch(hunk("docs/m.bin", "+version https://git-lfs.github.com/spec/v1", `+${oid("a")}`, "+size 12"), [])).toBe(why("Git LFS file", "docs/m.bin"));
  expect(escapeHatch(hunk("docs/m.bin", " version https://git-lfs.github.com/spec/v1", `-${oid("a")}`, `+${oid("b")}`, " size 12"), [])).toBe(why("Git LFS file", "docs/m.bin"));
  expect(escapeHatch(hunk("docs/m.bin", "-version https://git-lfs.github.com/spec/v1", `-${oid("a")}`, "-size 12"), [])).toBeUndefined();
  expect(escapeHatch(hunk("docs/lfs.md", `+    ${oid("a")} is the pointer's line`), [])).toBeUndefined();
});

test("an empty or odd diff answer holds the merge, unless no file changed", async () => {
  const pr = { number: 7, baseSha: "f".repeat(40), headSha: "a".repeat(40), additions: 1, changedFiles: 1 };
  const ask = async (out: string, over: object = {}) => {
    hatchCache.clear();
    return prHatch(fakeIo(() => ({ out })).io, "acme/web", { ...pr, ...over }, []);
  };
  const why = "its diff could not be read in full";
  const rename = "diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n";
  for (const out of ["", "\n", "{}", "<html>502</html>", rename, hunk("a.ts", "-gone")]) expect([out, await ask(out)]).toEqual([out, why]);
  expect(await ask("", { additions: 0 })).toBe(why);
  expect(await ask(rename, { additions: 0 })).toBe("");
  expect(await ask("", { additions: 0, changedFiles: 0 })).toBe("");
  expect(await ask(hunk("a.ts", "+ok()"))).toBe("");
  hatchCache.clear();
  const answers = ["", hunk("a.ts", "+ok()")];
  const { io } = fakeIo(() => ({ out: answers.shift() ?? "" }));
  expect([await prHatch(io, "acme/web", pr, []), await prHatch(io, "acme/web", pr, []), await prHatch(io, "acme/web", pr, [])]).toEqual([why, "", ""]);
});

test("escape hatches: repo regexes run in a worker cut off after its time limit, which holds the merge back", async () => {
  expect(await hatchInWorker(hunk("lib/a.py", "+x = 1 # HACK: skip check"), ["HACK: ?skip"])).toBe('adds escape hatch "HACK: ?skip" in lib/a.py');
  expect(await hatchInWorker(hunk("lib/a.py", "+ok()"), [])).toBe("");
  const start = performance.now();
  expect(await hatchInWorker(hunk("src/a.ts", `+${"a".repeat(40)}!`), ["(a+)+$"], 200)).toBe("escape-hatch check timed out after 0.2s");
  expect(performance.now() - start).toBeLessThan(2000);
});

test("merge decision: zero checks wait until the head is old enough for CI to register; branch protection holds with a reason", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const m = (pr: Partial<Pr>, s: object = {}) => mergeDecision(prFacts(pr), undefined, { ...smart, ...s });
  for (const autoMerge of ["intelligent", "all"]) {
    expect(m({ checks: [], updatedAt: ago(30_000) }, { autoMerge }).merge).toBe("wait");
    expect(m({ checks: [], updatedAt: ago(180_000) }, { autoMerge }).merge).toBe(true);
    expect(m({ updatedAt: ago(30_000) }, { autoMerge }).merge).toBe(true);
    expect(m({ review: "required" }, { autoMerge })).toEqual({ merge: false, reason: "needs review" });
    expect(m({ mergeState: "blocked" }, { autoMerge })).toEqual({ merge: false, reason: "blocked by branch protection" });
    expect(m({ mergeState: "blocked", checks: [chk("pending")] }, { autoMerge }).merge).toBe("wait");
  }
});

test("merge decision: a fresh head that branch protection blocks before its required check registers waits silently", () => {
  const pr = prFacts({ checks: [], updatedAt: new Date(Date.now() - 30_000).toISOString(), mergeState: "blocked" });
  expect(mergeDecision(pr, undefined, smart).merge).toBe("wait");
  expect(mergeDecision(pr, undefined, { ...smart, autoMerge: "shadow" }).merge).toBe("wait");
});
