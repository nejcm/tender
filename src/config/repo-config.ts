import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { AUTO_MERGE, GLOB_RULES, INTAKE_NAME, SHARES, validGlob } from "./config";
import { agentPrefixes, DEFAULT_AGENT } from "../agents";
import { agentConfig, defaultProfile, mergeTypes, parseTypes, repoPath } from "./profile";
import { baseBranch, forgeOf } from "../forges";
import { adapter, adapters, secretEnv } from "../trackers";
import type { AutoMerge, Check, IntakeRule, Io, Profile, Repo, RepoConfig, Session, TaskType } from "../types";
import { DURATION } from "../intake-protocol";
import { MAX_AREA_CHARS, MAX_AREA_PATHS } from "../protocol";
import { GIT, read, TENDER_DIR, write } from "../util";

const MAX_FILE = 64 * 1024;
export const REPO_CONFIG_KEYS = ["agent", "autoMerge", "feedback", "criticalPaths", "testPaths", "trust", "escapeHatches", "types", "tracker", "intake", "scopes", "share"];
const AREA_NAME = /^[a-z][a-z0-9-]{0,31}$/;
// A scope has to fit in one claim; the other lists share its limits.
const GLOB_LIMITS = `at most ${MAX_AREA_PATHS} globs of ${MAX_AREA_CHARS} characters together`;
const MAX_HATCHES = 20;
const MAX_HATCH_CHARS = 200;

/** A file under `.tender/`, `name` relative to it (`.` for `.tender` itself); `text` only for a regular file within the size cap. */
export interface Entry {
  name: string;
  regular: boolean;
  size: number;
  text?: string;
}

const wanted = (name: string) => name === "config.yaml";

/** Validates a repo's `.tender/config.yaml`, its `types` against `profile`; throws listing every problem. */
export function parseRepoConfig(entries: Entry[], profile: Profile = defaultProfile()): RepoConfig {
  const errs: string[] = [];
  const check = (ok: unknown, msg: string) => ok || errs.push(msg);
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
  let yaml: string | undefined;
  for (const e of entries) {
    if (e.name === ".") errs.push(".tender: must be a directory");
    else if (!wanted(e.name)) errs.push(`${e.name}: not expected here`);
    else if (!e.regular) errs.push(`${e.name}: must be a regular file`);
    else if (e.size > MAX_FILE || e.text === undefined) errs.push(`${e.name}: over 64 KiB`);
    else yaml = e.text;
  }
  let raw: any = {};
  try {
    raw = yaml === undefined ? {} : (Bun.YAML.parse(yaml) ?? {});
  } catch (e) {
    errs.push(`config.yaml: ${(e as Error).message}`);
  }
  check(obj(raw), "config.yaml: must be a mapping");
  raw = obj(raw) ? raw : {};
  for (const k of Object.keys(raw)) check(REPO_CONFIG_KEYS.includes(k), `${k}: unknown key`);
  const agent = agentConfig(raw.agent === undefined ? DEFAULT_AGENT : raw.agent, "agent", check);
  const fb = raw.feedback;
  check(fb === undefined || (obj(fb) && Object.keys(fb).every((k) => k === "maxRounds")), "feedback: mapping with maxRounds");
  if (obj(fb)) check(Number.isInteger(fb.maxRounds) && fb.maxRounds >= 1 && fb.maxRounds <= 10, "feedback.maxRounds: integer 1-10");
  const c: RepoConfig = {
    agent: agent.name,
    model: agent.model,
    effort: agent.effort,
    autoMerge: raw.autoMerge,
    criticalPaths: raw.criticalPaths === undefined ? [] : raw.criticalPaths,
    testPaths: raw.testPaths === undefined ? [] : raw.testPaths,
    trust: raw.trust === undefined ? [] : raw.trust,
    escapeHatches: raw.escapeHatches === undefined ? [] : raw.escapeHatches,
    types: mergeTypes(profile.types, raw.types === undefined ? [] : parseTypes(raw.types, "types", profile.dir, check)),
    tracker: raw.tracker,
    intake: parseIntake(raw.intake, check),
    feedbackRounds: obj(fb) ? fb.maxRounds : undefined,
    areas: raw.scopes,
    share: raw.share,
  };
  const modes = AUTO_MERGE.map((m) => `"${m}"`).join(" | ");
  check(c.autoMerge === undefined || AUTO_MERGE.includes(c.autoMerge), `autoMerge: ${modes}`);
  const globs = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_AREA_PATHS && v.every(validGlob) && v.join("").length <= MAX_AREA_CHARS;
  for (const k of ["criticalPaths", "testPaths"] as const) check(globs(c[k]), `${k}: list of non-empty glob strings (${GLOB_RULES}), ${GLOB_LIMITS}`);
  check(Array.isArray(c.trust) && c.trust.every((t) => obj(t) && Object.keys(t).every((k) => ["paths", "autoMerge"].includes(k)) && Array.isArray(t.paths) && t.paths.length > 0 && AUTO_MERGE.includes(t.autoMerge)) && globs(c.trust.flatMap((t) => t.paths)), `trust: list of { paths: [glob, …], autoMerge: ${modes} } (${GLOB_RULES}), ${GLOB_LIMITS} over all rules`);
  check(c.areas === undefined || (obj(c.areas) && Object.entries(c.areas).every(([k, v]) => AREA_NAME.test(k) && globs(v) && v.length > 0)), `scopes: mapping of area names ([a-z0-9-], ≤ 32 chars) to non-empty lists of globs (${GLOB_RULES}), ${GLOB_LIMITS} in each`);
  check(c.share === undefined || SHARES.includes(c.share), `share: ${SHARES.join(" | ")}`);
  const regex = (p: unknown) => {
    try {
      return str(p) && p.length <= MAX_HATCH_CHARS && !!new RegExp(p);
    } catch {
      return false;
    }
  };
  // Run on agent-written lines in a worker with a time limit, so a backtracking pattern stalls only its own check.
  check(Array.isArray(c.escapeHatches) && c.escapeHatches.length <= MAX_HATCHES && c.escapeHatches.every(regex), `escapeHatches: at most ${MAX_HATCHES} valid regexes of at most ${MAX_HATCH_CHARS} chars`);
  const routed = adapters().filter((a) => a.parseRepo);
  check(c.tracker === undefined || (obj(c.tracker) && Object.keys(c.tracker).every((k) => routed.some((a) => a.system === k))), `tracker: mapping with ${routed.map((a) => a.system).join(", ")}`);
  if (obj(c.tracker)) c.tracker = Object.fromEntries(Object.entries(c.tracker).flatMap(([k, v]) => (adapter(k)?.parseRepo ? [[k, adapter(k)!.parseRepo!(v, `tracker.${k}`, check)]] : [])));
  if (errs.length) throw new Error(errs.join("\n  "));
  // tender runs it through the Docker daemon, which is host root, so a change to it never auto-merges.
  const compose = c.types.flatMap((x) => x.needs?.compose ?? []);
  c.criticalPaths = [...new Set([...c.criticalPaths, ...compose])];
  return c;
}

export const INTAKE_KEYS = ["name", "run", "args", "every", "maxPerRun", "secrets", "network", "autoLabel", "labels", "recheck", "recheckAfter", "onReturn", "private", "loopback", "judge", "inputs"];
export const INTAKE_INPUTS = ["warnings"] as const;
/** A `categories` fact listing SECURITY, as splinter's lints do: such a finding never gets the ready label. */
export const securityFact = (v: unknown) => typeof v === "string" && v.toUpperCase().split(",").some((c) => c.trim() === "SECURITY");
export const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;
// Bash would not set these from a none session's launch script, or exporting them changes how that script runs.
const CONTROL_NAME = /^(BASHOPTS|SHELLOPTS|UID|EUID|PPID|BASHPID|RANDOM|SRANDOM|SECONDS|LINENO|HISTCMD|EPOCHSECONDS|EPOCHREALTIME|GROUPS|FUNCNAME|DIRSTACK|OPTIND|SHLVL|IFS|PWD|OLDPWD|PIPESTATUS|COMP_WORDBREAKS)$/;
// No gh token and no tracker key ever reach a script: every tracker's `<SYSTEM>_` prefix and secret names; the rest is the environment tender sets itself, a session profile passes through or sets, nono 0.81.0 sets (proxy, CA bundles, browser helper), or that makes git, a loader, a shell or a runtime run or print other code.
const trackerPrefixes = () => ["GH", ...adapters().filter((a) => a.parse).map((a) => a.system.toUpperCase().replace(/-/g, "_"))];
export const reserved = (k: string) =>
  [...trackerPrefixes(), "GITHUB", "TENDER", "NONO", "LC", "GIT", "LD", "DYLD", "BASH", ...agentPrefixes()].some((p) => k.startsWith(`${p}_`)) ||
  secretEnv().includes(k) ||
  CONTROL_NAME.test(k) ||
  /^(PATH|HOME|LANG|TZ|TMPDIR|TMP|TEMP|USER|LOGNAME|SHELL|SHLVL|TERM|COLORTERM|TMUX|TMUX_PANE|XDG_(RUNTIME_DIR|CONFIG_HOME|DATA_HOME|CACHE_HOME|STATE_HOME)|NPM_CONFIG_CACHE|(HTTPS?|ALL)_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|AWS_CA_BUNDLE|BROWSER|ENV|NODE_OPTIONS|NODE_PATH|PYTHON(STARTUP|PATH|HOME)|PERL5(OPT|LIB)|RUBY(OPT|LIB)|JAVA_TOOL_OPTIONS|PROMPT_COMMAND|PS[1-4])$/.test(k);
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const FACT = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
// No comma: gh --label splits on it.
const LABEL = /^(?=.{1,50}$)[\w./:-]+( [\w./:-]+)*$/;

export function parseIntake(
  raw: unknown,
  check: Check,
  opts: { at?: string; extraKeys?: readonly string[]; strictNull?: boolean; inputs?: boolean; checkRun?: (run: unknown, at: string) => void; checkExtra?: (o: Record<string, any>, at: string) => void } = {},
): IntakeRule[] {
  if (raw === undefined) return [];
  const root = opts.at ?? "intake";
  const allowed = opts.extraKeys ? [...INTAKE_KEYS, ...opts.extraKeys] : INTAKE_KEYS;
  const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
  const or = <T>(v: any, d: T): T => (opts.strictNull ? (v === undefined ? d : v) : (v ?? d));
  const list = (v: unknown, ok: (x: unknown) => boolean, max = 20) => Array.isArray(v) && v.length <= max && v.every(ok);
  check(Array.isArray(raw) && raw.length <= 20, `${root}: list of at most 20 rules`);
  if (!Array.isArray(raw)) return [];
  const rules = raw.map((r, i): IntakeRule => {
    const at = `${root}[${i}]${obj(r) && typeof r.name === "string" ? ` (${r.name})` : ""}`;
    check(obj(r), `${at}: mapping`);
    const o: Record<string, any> = obj(r) ? r : {};
    for (const k of Object.keys(o)) check(allowed.includes(k), `${at}.${k}: unknown key`);
    const rule: IntakeRule = { name: o.name, run: o.run, args: or(o.args, []), every: or(o.every, "1h"), maxPerRun: or(o.maxPerRun, 3), secrets: or(o.secrets, []), network: or(o.network, []), autoLabel: or(o.autoLabel, []), labels: or(o.labels, []), recheck: or(o.recheck, true), recheckAfter: or(o.recheckAfter, "24h"), private: or(o.private, false), loopback: or(o.loopback, false) };
    check(typeof rule.name === "string" && INTAKE_NAME.test(rule.name), `${at}.name: required, [a-z0-9-]`);
    if (opts.checkRun) opts.checkRun(rule.run, `${at}.run`);
    else check(repoPath(rule.run), `${at}.run: required, a path inside the repo`);
    opts.checkExtra?.(o, at);
    check(list(rule.args, (x) => typeof x === "string" && x.length <= 200 && !/\p{Cc}/u.test(x)), `${at}.args: at most 20 strings of at most 200 chars, no control characters`);
    for (const k of ["every", "recheckAfter"] as const) check(typeof rule[k] === "string" && DURATION.test(rule[k]), `${at}.${k}: duration like 15m, 1h or 1d`);
    check(Number.isInteger(rule.maxPerRun) && rule.maxPerRun > 0 && rule.maxPerRun <= 20, `${at}.maxPerRun: integer 1-20`);
    const taken = Array.isArray(rule.secrets) ? rule.secrets.filter((x) => typeof x === "string" && SECRET.test(x) && reserved(x)) : [];
    check(list(rule.secrets, (x) => typeof x === "string" && SECRET.test(x) && !reserved(x)), `${at}.secrets: env var names (no ${trackerPrefixes().map((p) => `${p}_`).join(", ")} or other reserved names)${taken.length ? `; reserved: ${taken.join(", ")}` : ""}`);
    check(list(rule.network, (x) => typeof x === "string" && DOMAIN.test(x)), `${at}.network: list of lowercase host names the script may reach`);
    check(list(rule.autoLabel, (x) => obj(x) && Object.keys(x).length > 0 && Object.entries(x).every(([k, v]) => FACT.test(k) && (typeof v === "string" || Number.isFinite(v)))), `${at}.autoLabel: list of { fact: value, minFact: number } rules`);
    check(list(rule.labels, (x) => typeof x === "string" && LABEL.test(x), 5), `${at}.labels: at most 5 label names, no commas or colons`);
    for (const k of ["recheck", "private", "loopback"] as const) check(typeof rule[k] === "boolean", `${at}.${k}: boolean`);
    const back: unknown = or(o.onReturn, "ignore");
    check(["ignore", "reopen", "new"].includes(back as string), `${at}.onReturn: ignore, reopen or new`);
    if (back === "reopen" || back === "new") {
      check(rule.recheck !== true, `${at}.onReturn: ${back} needs recheck: false (recheck defaults to true): a rule answers a returning problem one way`);
      rule.onReturn = back;
    }
    const j = o.judge;
    const unit = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
    check(j === undefined || (obj(j) && Object.keys(j).every((k) => ["minWorth", "minFixable"].includes(k)) && unit(j.minWorth) && unit(j.minFixable)), `${at}.judge: { minWorth, minFixable }, both numbers 0-1`);
    if (obj(j)) rule.judge = { minWorth: j.minWorth, minFixable: j.minFixable };
    if (o.inputs !== undefined) {
      check(!!opts.inputs, `${at}.inputs: only an operator rule (hub.intake.rules in tender.json) takes inputs`);
      check(!opts.inputs || (list(o.inputs, (x) => INTAKE_INPUTS.includes(x as never), INTAKE_INPUTS.length) && new Set(o.inputs).size === o.inputs.length), `${at}.inputs: list of ${INTAKE_INPUTS.join(", ")}, each at most once`);
      rule.inputs = o.inputs;
    }
    check(!Array.isArray(rule.autoLabel) || !rule.autoLabel.some((x) => obj(x) && securityFact(x.categories)), `${at}.autoLabel: a SECURITY finding never gets the ready label; a human decides access policies`);
    return rule;
  });
  check(new Set(rules.map((r) => r.name)).size === rules.length, `${root}: rule names must be unique`);
  return rules;
}

const NO_ATTRIBUTION = '- Add no AI or tool attribution: no `Co-Authored-By` trailer for the agent or model, no "Generated with ..." line, no emoji signature, in commits, the PR title or the PR body.';

/** The prompt template for a ticket of type `t`: tender's header, the type's instruction file, then tender's protocol with `protocol`'s placeholders filled. */
export function promptFor(t: TaskType, protocol: Record<string, string> = {}, { attribution = false }: { attribution?: boolean } = {}) {
  // Stored as a realpath inside the profile, so an unchanged realpath means no symlink was swapped in since.
  if (realpathSync(t.instructions) !== t.instructions || !statSync(t.instructions).isFile()) throw new Error(`${t.instructions}: changed since the profile was read; restore it or restart tender`);
  const [rawHeader, own, proto] = [join(TENDER_DIR, "prompts/header.md"), t.instructions, join(TENDER_DIR, "prompts/protocol.md")].map((f) => readFileSync(f, "utf8").trim());
  const baseHeader = attribution ? rawHeader! : `${rawHeader}\n${NO_ATTRIBUTION}`;
  const header = protocol.skills ? `${baseHeader}\n\n${protocol.skills}` : baseHeader;
  return [header, own, proto!.replace(/\{\{(\w+)\}\}/g, (m, k) => protocol[k] ?? m)].join("\n\n") + "\n";
}

export async function gitEntries(io: Io, path: string, sha: string): Promise<Entry[]> {
  const top = await read(io, [...GIT, "-C", path, "ls-tree", "-z", sha, "--", ".tender"]);
  if (top && !top.startsWith("040000 tree ")) return [{ name: ".", regular: false, size: 0 }];
  const out = await read(io, [...GIT, "-C", path, "ls-tree", "-r", "-z", "--long", sha, "--", ".tender/config.yaml"]);
  const entries: Entry[] = [];
  for (const line of out.split("\0").filter(Boolean)) {
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t\.tender\/(.+)$/s.exec(line);
    if (!m) throw new Error(`git ls-tree: unexpected output ${JSON.stringify(line.slice(0, 100))}`);
    const [, mode, type, oid, size, name] = m;
    const e: Entry = { name: name!, regular: type === "blob" && ["100644", "100755"].includes(mode!), size: size === "-" ? 0 : Number(size) };
    if (e.regular && e.size <= MAX_FILE && wanted(e.name)) e.text = await read(io, [...GIT, "-C", path, "cat-file", "blob", oid!]);
    entries.push(e);
  }
  return entries;
}

export function dirEntries(dir: string, names = ["config.yaml"]): Entry[] {
  const top = lstatSync(join(dir, ".tender"), { throwIfNoEntry: false });
  if (top && !top.isDirectory()) return [{ name: ".", regular: false, size: 0 }];
  const at = (name: string): Entry[] => {
    const st = lstatSync(join(dir, ".tender", name), { throwIfNoEntry: false });
    if (!st) return [];
    const ok = st.isFile() && st.size <= MAX_FILE && wanted(name);
    return [{ name, regular: st.isFile(), size: st.size, text: ok ? readFileSync(join(dir, ".tender", name), "utf8") : undefined }];
  };
  return names.flatMap(at);
}

export const configCache = new Map<string, { sha: string; committed: Entry[]; own?: string; config?: RepoConfig; error?: string; logged?: boolean }>();

/** The repo's `.tender/` at `origin/<base>` in its clone, never a worktree; when that commit has no config.yaml, the host checkout's own (personal: no PR writes it), re-read when it changes. */
export async function repoConfig(io: Io, r: Repo, base: string) {
  const sha = (await read(io, [...GIT, "-C", r.path, "rev-parse", "--verify", `refs/remotes/origin/${base}^{commit}`])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`${r.key}: no origin/${base} in ${r.path}`);
  const hit = configCache.get(r.key);
  const committed = hit?.sha === sha ? hit.committed : await gitEntries(io, r.path, sha);
  // Fails closed: an unreadable personal file makes the config invalid rather than dropping its policy.
  let mine: Entry[] | Error = [];
  if (!committed.some((e) => e.name === "config.yaml"))
    try {
      mine = dirEntries(r.path, ["config.yaml"]);
    } catch (e) {
      mine = e as Error;
    }
  const own = mine instanceof Error ? `error: ${mine.message}` : mine.length ? JSON.stringify(mine) : undefined;
  if (hit?.sha === sha && hit.own === own) return hit;
  let c: NonNullable<typeof hit>;
  try {
    if (mine instanceof Error) throw mine;
    c = { sha, committed, own, config: parseRepoConfig([...committed, ...mine], r.profile) };
  } catch (e) {
    c = { sha, committed, own, error: (e as Error).message };
  }
  configCache.set(r.key, c);
  return c;
}

const rank = (m: AutoMerge) => AUTO_MERGE.indexOf(m);

/** Host settings plus the repo's config: autoMerge is the lower of the repo's request and the host's ceiling, which also caps trust rules; critical paths add up. */
export function combine(r: Repo, base: string, c: RepoConfig): Session {
  const { baseBranch: _, ...host } = r;
  return { ...host, ...c, feedbackRounds: c.feedbackRounds ?? r.feedbackRounds, baseBranch: base, ceiling: r.autoMerge, criticalPaths: [...r.criticalPaths, ...c.criticalPaths], autoMerge: c.autoMerge !== undefined && rank(c.autoMerge) < rank(r.autoMerge) ? c.autoMerge : r.autoMerge };
}

/** Fetches `origin/<base>` into the clone, then the settings there; undefined if the repo's config is invalid, logged once per commit. */
export async function loadSession(io: Io, r: Repo, secs?: number): Promise<Session | undefined> {
  const base = await baseBranch(io, r);
  await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "fetch", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], undefined, secs);
  const c = await repoConfig(io, r, base);
  if (c.config) return { ...combine(r, base, c.config), baseSha: c.sha };
  if (!c.logged) io.log(`${r.key}: .tender/ on ${base} at ${c.sha.slice(0, 12)} is invalid, so no tickets start:\n  ${c.error}`);
  c.logged = true;
}

export const sessionOf = (io: Io, sessions: Map<string, Promise<Session | undefined>>, r: Repo) => sessions.get(r.key) ?? sessions.set(r.key, loadSession(io, r)).get(r.key)!;
