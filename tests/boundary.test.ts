import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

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

// Guards against accidental imports across roles, not deliberate evasion; errs towards catching too much: any quoted path counts, comments and strings included.
const scan = new Bun.Transpiler({ loader: "ts" });
const MENTION = /(["'`])((?:\.\.?\\?\/|\/|file:)[^"'`\s]*)\1/dg;
const target = (f: string, spec: string) => {
  if (spec.startsWith("file:")) return fileURLToPath(spec);
  if (spec.startsWith(".")) return join(ROOT, dirname(f), spec);
  return spec;
};
const sideOf = (side: RegExp, path: string) => side.test(relative(ROOT, path)) || side.test(path.replace(/^.*\/(?=src\/)/, ""));
const resolved = (f: string, spec: string) => {
  try {
    return Bun.resolveSync(spec, join(ROOT, dirname(f)));
  } catch {
    return target(f, spec);
  }
};
const REGISTRY = join(ROOT, "src/trackers/registry.ts");
const REGISTRY_IMPORT = /^import\s+(type\s+)?\{([^{}]*)\}\s+from\s+(["'])([^"'\\]*)\3;?$/dgm;
const LOADER = /\b(?:import|require)\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*\((?!\s*(["'])[^"'\n]*\1\s*[,)])/g;
const REGISTRY_NAMES = new Set(["branchTicket", "ticketArg", "ticketRefs", "secretEnv", "withoutTrackerSecrets"]);
const named = (list: string) => list.split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter(Boolean);

// Every place `f` names a module on `side`; `registry` allows its one static named-import form.
const crossings = (f: string, src: string, side: RegExp, registry = false) => {
  const allowed = new Set<number>();
  let runtime = 0;
  if (registry)
    for (const m of src.matchAll(REGISTRY_IMPORT))
      if (resolved(f, m[4]!) === REGISTRY && named(m[2]!).every((n) => REGISTRY_NAMES.has(n))) {
        allowed.add(m.indices![4]![0]);
        if (!m[1]) runtime++;
      }
  const said = [...src.matchAll(MENTION)].flatMap((m) => {
    if (m[2]!.includes("\\")) return [`${f}: escape in ${m[2]}`];
    return sideOf(side, target(f, m[2]!)) && !allowed.has(m.indices![2]![0]) ? [`${f}: mentions ${m[2]}`] : [];
  });
  const computed = [...src.matchAll(LOADER)].map((m) => `${f}: ${m[0].replace(/\s+/g, " ")} of a computed path`);
  const edges = scan.scanImports(src).flatMap((e) => {
    const p = resolved(f, e.path);
    if (p === REGISTRY && e.kind === "import-statement" && registry) return (runtime--, []);
    return sideOf(side, p) ? [`${f}: ${e.kind} ${e.path}`] : [];
  });
  // Each allowed runtime import is one registry edge; a surplus or shortfall means an edge took another statement's place.
  return [...said, ...computed, ...edges, ...(runtime ? [`${f}: registry imports do not match its import statements`] : [])];
};
const REWORD = "a quoted path into the hub or a tracker is refused even in a comment or string; reword the text if it is no import";

test("the forge never imports a tracker", () => {
  const files = [...new Bun.Glob("src/forges/**/*.ts").scanSync(ROOT)];
  expect(files.length).toBeGreaterThan(2);
  expect(files.flatMap((f) => crossings(f, readFileSync(join(ROOT, f), "utf8"), /^src\/trackers(\/|\.ts$|$)/)), REWORD).toEqual([]);
});

// src/local.ts and tender.ts wire both sides into one process; runner and developer code may read only id shapes and secret names from the registry.
// src/intake.ts, src/judge.ts and src/guardrail.ts are the hub's halves of intake, the judge and guardrails; the runner reads their wire format from src/intake-protocol.ts.
const HUB_SIDE = /^src\/(hub|trackers|intake|judge|guardrail)(\/|\.ts$|$)/;
const ROLES = {
  runner: /^src\/(node\/|session\/|agents\/|(review\/round|pass|doctor|notify)\.[^/]+$)/,
  dev: /^src\/ui\//,
  protocol: /^src\/(protocol|intake-protocol)\.[^/]+$/,
};
const inRole = (f: string) => Object.values(ROLES).some((re) => re.test(f));
const notTs = (files: string[]) => files.filter((f) => inRole(f) && !f.endsWith(".ts")).map((f) => `${f}: a role module must be .ts`);
const roleCheck = (f: string, src: string) => crossings(f, src, HUB_SIDE, !ROLES.protocol.test(f));

test("runner, developer and protocol modules never import the hub or a tracker", () => {
  const all = [...new Bun.Glob("src/**/*").scanSync(ROOT)];
  for (const [role, re] of Object.entries(ROLES)) expect(all.filter((f) => re.test(f)).length, role).toBeGreaterThan(0);
  expect(notTs(all)).toEqual([]);
  const files = all.filter((f) => inRole(f) && f.endsWith(".ts"));
  expect(files.flatMap((f) => roleCheck(f, readFileSync(join(ROOT, f), "utf8"))), REWORD).toEqual([]);
});

test("the role check refuses every spelling of a hub or tracker path but one static named import of the registry's id and secret names", () => {
  const caught = (src: string, f = "src/node/x.ts") => roleCheck(f, src).length > 0;
  for (const src of [
    'import type { State } from /* wire */ "../hub/tasks";',
    'import type { State } from "../hub/tasks"; // wire',
    'export type * from /* wire */ "../hub/tasks";',
    'export * from "../hub/tasks";',
    'export { CLOSED } from "../hub/tasks";',
    'type S = import(/* wire */ "../hub/tasks").State;',
    'import type { T } from "../trackers";',
    'const t = await import("../hub/" + "tasks");',
    'const m = "tasks";\nconst t = await import(`../hub/${m}`);',
    'if (flag) /[/*]/.test(value);\nimport type { State } from "../hub/tasks";',
    'type Numeric<T> = T;\nconst k = 8 as Numeric<number> / 2;\n/* import type { State } from "../hub/tasks"; */',
    "const doc = `import(\"../hub/tasks\") // example`;",
    `const s = "from '../hub/tasks'";`,
    `import type { State } from "${ROOT}/src/hub/tasks.ts";`,
    'const t = await import("file:///elsewhere/src/hub/tasks.ts");',
    `const t = await import("file://${ROOT}/src/hub/tasks.ts");`,
    'import { adapter } from "../trackers/registry";',
    'import { adapter } from "../trackers/registry.ts";',
    'import * as r from "../trackers/registry";',
    'import r from "../trackers/registry";',
    'import r, { secretEnv } from "../trackers/registry";',
    'export { secretEnv } from "../trackers/registry";',
    'const { secretEnv } = await import("../trackers/registry");',
    'const { secretEnv } = await import("../trackers/registry").then((r) => ({ secretEnv: r.adapter }));',
    'import { secretEnv } from "../trackers/registry";\nconst r = require("../trackers/registry");',
    'import { secretEnv } from "../trackers/registry";\nconst { adapter } = require("../trackers/registry");',
    'import type { secretEnv } from "../trackers/registry";\nexport { adapter } from "../trac\\u006bers/registry";',
    '/*\nimport { secretEnv } from "../trackers/registry";\n*/\nexport { adapter } from "../trac\\u006bers/registry";',
    '/*\nimport { secretEnv } from "../trackers/registry";\n*/',
    'import type { State } from "../\\u0068ub/tasks";',
    'export type { State } from "../\\u0068ub/tasks";',
    'type S = import("../\\x68ub/tasks").State;',
    'import type { State } from "..\\/hub/tasks";',
    'const p = ["..", "hub", "tasks"].join("/");\nawait import /* load on demand */ (p);',
    'const p = ["..", "hub", "tasks"].join("/");\nawait import // load on demand\n(p);',
    'const r = require(join("..", "trackers", "registry"));',
    'const r = require /* later */ (name);',
  ])
    expect(caught(src), src).toBe(true);
  expect(caught('import { secretEnv } from "./trackers/registry";', "src/protocol.ts")).toBe(true);
  expect(caught('import type { State } from "./\\u0068ub/tasks";', "src/protocol.ts")).toBe(true);
  for (const src of [
    'import { secretEnv, ticketRefs } from "../trackers/registry";',
    'import type { secretEnv } from "../trackers/registry";',
    'import { withoutTrackerSecrets } from "../trackers/registry.ts";',
    'import { CLOSED } from "../protocol";',
    '// the hub module that owns states, src/hub/tasks.ts\nexport const a = 1;',
    'import { secretEnv } from "../trackers/registry";\nimport type { ticketRefs } from "../trackers/registry";',
    `const s = 'try{const f=require("node:fs")}catch{}';`,
    'const fs = require("node:fs");\nconst m = await import("./x");',
  ])
    expect(caught(src), src).toBe(false);
  expect(caught('import { hubChip } from "./hub";', "src/ui/dash.ts")).toBe(false);
  const odd = ["src/node/bridge.mts", "src/ui/panel.tsx", "src/session/x.js", "src/agents/y.cts", "src/review/round.mts", "src/protocol.js"];
  expect(notTs([...odd, "src/node/ok.ts", "src/review/merge.mts", "src/hub/z.js"])).toEqual(odd.map((f) => `${f}: a role module must be .ts`));
});

// The hub schedules intake, the judge and guardrails and files their answers; runners spawn the scripts and the agents.
const SPAWNS = /^src\/session\/intake\.ts$|^src\/agents\//;

test("hub and shared intake modules never spawn a script or an agent", () => {
  const files = ["src/intake.ts", "src/intake-protocol.ts", "src/judge.ts", "src/guardrail.ts", ...new Bun.Glob("src/hub/**/*.ts").scanSync(ROOT)];
  expect(files.length).toBeGreaterThan(10);
  const hits = files.flatMap((f) => {
    const src = readFileSync(join(ROOT, f), "utf8");
    return [...crossings(f, src, SPAWNS), ...(/\bnonoRun\b/.test(src) ? [`${f}: nonoRun`] : [])];
  });
  expect(hits).toEqual([]);
  expect(crossings("src/hub/x.ts", 'import { callJudge } from "../session/intake";', SPAWNS)).not.toEqual([]);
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
