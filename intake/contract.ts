#!/usr/bin/env -S bun --no-env-file
// tender intake example: one ticket per broken piece of the repo's tender contract. Needs only the clone: no network, no secrets.
// Copy to .tender/intake/contract.ts (executable) and add a rule with `labels: [contract]`; see docs/intake.md.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type Item = { key: string; title: string; body: string; facts: Record<string, string> };

// tender's own parser, present when this runs from tender's checkout; a copy in a repo has none beside it.
export const PARSER = join(import.meta.dir, "../src/config/repo-config.ts");
const CONFIG_KEY = "contract:config:check";
const KEY = /^contract:(config:check|(criticalPaths|trust):[A-Za-z0-9./-]{0,60}-[0-9a-f]{8})$/;
// tender's collect cap (LIMITS.lines in src/intake-protocol.ts); more lines and the whole run files nothing.
const MAX_LINES = 100;

// Same as globRe in tender's src/review/merge.ts (a test keeps them equal): gitignore-style, a pattern without "/" matches at any depth, a literal last segment also covers everything under it.
export const globRe = (glob: string) => {
  const g = glob.replace(/\/+$/, "");
  return new RegExp(`^${g.includes("/") ? "" : "(?:.*/)?"}${g.replace(/^\//, "").replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (m) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[m] ?? `\\${m}`)}${/[*?][^/]*$/.test(g) ? "" : "(?:/.*)?"}$`, "is");
};

export const globKey = (field: string, glob: string) => `contract:${field}:${glob.replace(/[^A-Za-z0-9./-]/g, "-").slice(0, 60)}-${createHash("sha256").update(glob).digest("hex").slice(0, 8)}`;

// undefined when tender's parser is not beside this script: under tender, the rule ran only because the config parsed.
// --config or TENDER_CONFIG (a tender.json) selects the repo's profile, as `tender check --config` does; only --config loads its plugins, as a checkout's .env can set the variable.
async function configError(dir: string, parser: string, host: string | undefined, plugins: boolean) {
  if (!existsSync(parser)) return undefined;
  const { dirEntries, parseRepoConfig } = await import(parser);
  const { checkTarget, loadConfig } = await import(join(dirname(parser), "config.ts"));
  const profile = host ? checkTarget(await loadConfig(resolve(host), plugins), dir).profile : undefined;
  try {
    parseRepoConfig(dirEntries(dir), profile);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} exited ${r.exitCode}: ${r.stderr.toString().slice(0, 300)}`);
  return r.stdout.toString();
}

// git walks up to an enclosing repo (a version-controlled $HOME), where ls-files lists only the subtree, relative to it.
function trackedFiles(dir: string) {
  const prefix = git(dir, "rev-parse", "--show-prefix").trim();
  if (prefix) throw new Error(`${dir} is not the top of a git work tree (it is ${prefix} in one); run from the repo root`);
  return git(dir, "ls-files", "-z").split("\0").filter(Boolean);
}

function configGlobs(dir: string) {
  const file = join(dir, ".tender/config.yaml");
  const raw: any = existsSync(file) ? (Bun.YAML.parse(readFileSync(file, "utf8")) ?? {}) : {};
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const globs = new Map<string, [string, string]>();
  for (const g of strs(raw.criticalPaths)) globs.set(globKey("criticalPaths", g), ["criticalPaths", g]);
  for (const t of Array.isArray(raw.trust) ? raw.trust : []) for (const g of strs(t?.paths)) globs.set(globKey("trust", g), ["trust", g]);
  return globs;
}

function unmatched(dir: string, globs: Map<string, [string, string]>): Item[] {
  if (!globs.size) return [];
  const files = trackedFiles(dir);
  return [...globs].flatMap(([key, [field, glob]]) => {
    const re = globRe(glob);
    if (files.some((f) => re.test(f))) return [];
    const body = `\`${glob}\` in \`${field}\` of \`.tender/config.yaml\` matches no tracked file, so it protects or trusts nothing. Point it at the files it was meant for (they may have moved) or remove it. Proof in the PR: \`bun <tender>/tender.ts check .\` passes and the glob matches a file in \`git ls-files\`.`;
    return [{ key, title: `tender contract: ${field} glob ${glob} matches no file`, body, facts: { check: field, glob: glob.slice(0, 200) } }];
  });
}

/** stdout for `args` (`--config <tender.json>`, then none or `--recheck <key>`), checking the repo at `dir`. */
export async function main(args: string[], dir = process.cwd(), parser = PARSER) {
  const usage = "usage: contract.ts [--config <tender.json>] [--recheck contract:<check>:<subject>]";
  const configured = args[0] === "--config" ? args[1] : undefined;
  if (args[0] === "--config" && !configured) throw new Error(usage);
  const argv = configured ? args.slice(2) : args;
  const recheck = argv[0] === "--recheck" && argv.length === 2 ? argv[1]! : undefined;
  if (argv.length && !KEY.test(recheck ?? "")) throw new Error(usage);
  if (recheck === CONFIG_KEY && !existsSync(parser)) throw new Error(`--recheck ${CONFIG_KEY}: tender's parser is not at ${parser}`);
  const host = configured ?? process.env.TENDER_CONFIG;
  const err = await configError(dir, parser, host, configured !== undefined);
  const cmd = `bun <tender>/tender.ts check .${host ? " --config <tender.json>" : ""}`;
  const config = err ? [{ key: CONFIG_KEY, title: "tender contract: .tender/ fails tender check", body: `\`${cmd}\` reports:\n\n\`\`\`\n${err}\n\`\`\`\n\nUntil it passes on the base branch, tender starts no tickets in this repo.`, facts: { check: "config" } }] : [];
  let globs = new Map<string, [string, string]>();
  if (recheck !== CONFIG_KEY) {
    try {
      globs = configGlobs(dir);
    } catch (e) {
      // An unparseable config.yaml is already the config item; a recheck of a glob cannot be decided.
      if (!config.length || recheck !== undefined) throw e;
    }
  }
  const found = [...config, ...unmatched(dir, globs)];
  if (recheck === undefined) return found.slice(0, MAX_LINES).map((i) => JSON.stringify(i)).join("\n");
  const hit = found.find((i) => i.key === recheck);
  return JSON.stringify(hit ? { state: "still", detail: hit.title } : { state: "gone", detail: "the check passes, or its glob is no longer in the config" });
}

if (import.meta.main) console.log(await main(process.argv.slice(2)));
