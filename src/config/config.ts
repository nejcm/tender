import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Config, Io, Profile, Repo, Share, Source } from "../types";
import { defaultProfile, loadProfile } from "./profile";
import { AGENT_NAMES, MODEL } from "../agents";
import { adapter, invalidTracker, makeTracker, sourceSystems } from "../trackers";
import { loadPlugins, plugins as loadedPlugins, said } from "../trackers/plugins";
import { NATIVE } from "../trackers/tender";
import { validBranch } from "../util";
import { DB_FILE } from "../db";
import { forgeOf } from "../forges";
import { NAME as AGENT_NAME } from "../hub/auth";

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const INTAKE_NAME = NAME;

// Owner may not start with "-" (flag to gh/git) or "." (tender's own dirs in workspaceRoot); keys map 1:1 to <owner>/<name> dirs.
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
export const validRepo = (s: unknown) => typeof s === "string" && REPO.test(s) && !s.includes("..") && !s.endsWith("/.") && !/\.git$/i.test(s);
/** Canonical allowlist key for an untrusted repo string, or undefined. */
export const allowedRepo = (cfg: Config, raw: unknown) => (validRepo(raw) ? Object.keys(cfg.repos).find((k) => k.toLowerCase() === (raw as string).toLowerCase()) : undefined);

/** `owner/name` from the `origin` remote of the clone at `dir`, if it is on the code host or one of `cfg.sshAliases`. */
export const originRepo = (dir: string, cfg: Pick<Config, "sshAliases"> = {}) => {
  try {
    return forgeOf().remoteRepo(Bun.spawnSync(["git", "-C", dir, "remote", "get-url", "origin"], { stderr: "ignore" }).stdout.toString().trim(), cfg);
  } catch {}
};
/** The profile a check of the clone at `dir` validates against: its repo entry's, found by `origin`, else the top-level one. */
export const checkProfile = (cfg: Config, dir: string) => ((key) => (key ? cfg.repos[key]!.profile : cfg.profile.types.length ? cfg.profile : defaultProfile()))(allowedRepo(cfg, originRepo(dir, cfg)));
export const feedbackWarnings = (cfg: Config) =>
  Object.values(cfg.repos)
    .filter((r) => !r.feedbackAuthors.length)
    .map((r) => `${r.key}: feedbackAuthors is empty: questions are posted but ${cfg.node || !cfg.sources.length ? "" : "answers, "}operator messages and PR comments are never delivered`);
export const TOP_KEYS = ["host", "defaultHost", "pollIntervalMs", "workspaceRoot", "reposRoot", "tmuxSession", "maxConcurrent", "maxInReview", "stallMinutes", "profile", "defaults", "repos", "sources", "intake", "judge", "prs", "hub", "node", "notify", "sshAliases"];
export const REPO_KEYS = ["path", "baseBranch", "sandbox", "maxConcurrent", "maxInReview", "autoMerge", "criticalPaths", "feedbackAuthors", "stallMinutes", "feedback", "profile"];
export const AUTO_MERGE = ["off", "shadow", "intelligent", "all"] as const;
export const SHARES: readonly Share[] = ["ticket-branch", "explicit"];
export const validGlob = (v: unknown): v is string => typeof v === "string" && v.trim() === v && /[^/]/.test(v) && !/^!|[{}\\]|\/\/|(^|\/)\.\.?(\/|$)/.test(v);
export const GLOB_RULES = 'no surrounding spaces, "!", "{}", "\\", "." or ".." segments, or "//"';

const expand = (p: string, base: string) => resolve(base, p.replace(/^~(?=$|\/)/, homedir()));
// Missing segments resolve as written; any other error (EACCES, ENOTDIR) throws.
const real = (p: string): string => (lstatSync(p, { throwIfNoEntry: false }) || dirname(p) === p ? realpathSync(p) : join(real(dirname(p)), basename(p)));
const within = (p: string, dir: string) => [p, real(p)].some((a) => [dir, real(dir)].some((d) => !/^\.\.(\/|$)/.test(relative(d, a))));

// Inert, so a plugin's make runs at load without commands or network.
const PROBE_IO: Io = { run: () => Promise.reject(new Error("no commands at config load")), fetch: (() => Promise.reject(new Error("no network at config load"))) as unknown as typeof fetch, dry: true, log: () => {}, home: homedir() };

/** Reads and validates the tender.json at `path`; `plugins` only for a config the user named, never one found in the cwd. */
export async function loadConfig(path: string, plugins = false): Promise<Config> {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  await loadPlugins(plugins ? join(dirname(path), "trackers") : undefined, Array.isArray(raw?.sources) ? raw.sources.map((s: any) => s?.tracker) : []);
  const cfg = parseConfig(raw, dirname(path));
  for (const s of cfg.sources) {
    const p = loadedPlugins().find((x) => x.system === s.tracker);
    if (!p) continue;
    let why: string | undefined;
    try {
      why = invalidTracker(makeTracker(s, cfg.host, PROBE_IO, cfg.defaultHost, Object.keys(cfg.repos)));
    } catch (e) {
      why = said(e);
    }
    if (why) throw new Error(`${p.file}: source ${s.name}: ${why}`);
  }
  return cfg;
}

export function parseConfig(raw: any, base: string): Config {
  const errs: string[] = [];
  const check = (ok: unknown, msg: string) => ok || errs.push(msg);
  const str = (v: unknown) => typeof v === "string" && v.length > 0;
  const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
  const posInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  const rounds = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10;
  check(obj(raw), "config must be a JSON object");
  raw = obj(raw) ? raw : {};
  for (const k of Object.keys(raw)) check(TOP_KEYS.includes(k), `${k}: unknown key`);
  check(str(raw.host) && /^[A-Za-z0-9._-]+$/.test(raw.host), "host: required, [A-Za-z0-9._-]");
  check(raw.defaultHost === undefined || raw.node === undefined, "defaultHost: removed on a node host; the hub lease decides who starts a ticket and host:<host> labels only route it, so delete the key");
  const defaultHost = raw.defaultHost ?? obj(raw.node);
  check(typeof defaultHost === "boolean", "defaultHost: boolean");
  const pollIntervalMs = raw.pollIntervalMs ?? 60000;
  check(Number.isInteger(pollIntervalMs) && pollIntervalMs >= 5000, "pollIntervalMs: integer >= 5000");
  const tmuxSession = raw.tmuxSession ?? "tender";
  check(typeof tmuxSession === "string" && NAME.test(tmuxSession), "tmuxSession: [a-z0-9-]");
  const maxConcurrent = raw.maxConcurrent ?? 2;
  check(posInt(maxConcurrent), "maxConcurrent: positive integer");
  check(raw.maxInReview === undefined || posInt(raw.maxInReview), "maxInReview: positive integer");
  const stallMinutes = raw.stallMinutes ?? 30;
  check(posInt(stallMinutes), "stallMinutes: positive integer");
  for (const k of ["workspaceRoot", "reposRoot"]) check(raw[k] === undefined || str(raw[k]), `${k}: non-empty string`);
  const reposRoot = expand(str(raw.reposRoot) ? raw.reposRoot : "~/agent-repos", base);
  const workspaceRoot = expand(str(raw.workspaceRoot) ? raw.workspaceRoot : "~/agent-ws", base);
  const profiles = new Map<string, Profile>();
  const profile = (p: unknown, at: string): Profile | undefined => {
    if (p === undefined) return defaultProfile();
    if (!str(p)) return void check(false, `${at}: non-empty string, a profile directory`);
    const dir = expand(p as string, base);
    try {
      return profiles.get(dir) ?? profiles.set(dir, loadProfile(dir)).get(dir);
    } catch (e) {
      check(false, `${at}: ${(e as Error).message}`);
    }
  };
  const nodeOnly = obj(raw.node) && (raw.repos === undefined || (Array.isArray(raw.repos) && !raw.repos.length));
  // A node-only machine may have only the binary, without the checkout's profile/.
  const top = nodeOnly && raw.profile === undefined ? { dir: "", types: [] } : profile(raw.profile, "profile");
  const defaults = raw.defaults ?? {};
  check(obj(defaults) && defaults.path === undefined, "defaults: object without path");
  if (obj(defaults)) for (const k of Object.keys(defaults)) check(k === "path" || REPO_KEYS.includes(k), `defaults.${k}: unknown key`);

  const shape = `array of "owner/name" or { "name": "owner/name", …overrides }`;
  check(nodeOnly || (Array.isArray(raw.repos) && raw.repos.length > 0), `repos: non-empty ${shape}, or empty with a "node" section`);
  const repos: Record<string, Repo> = {};
  const keys: string[] = [];
  const ats: Record<string, string> = {};
  for (const [i, e] of (Array.isArray(raw.repos) ? raw.repos : []).entries()) {
    const { name: key, ...o } = typeof e === "string" ? { name: e } : obj(e) ? e : { name: undefined };
    check(typeof e === "string" || obj(e), `repos[${i}]: ${shape}`);
    check(validRepo(key), `repos[${i}]${typeof e === "string" ? "" : ".name"}: must be "owner/name"`);
    if (!validRepo(key)) continue;
    const at = `repos[${i}] (${key})`;
    const v = { ...(obj(defaults) ? defaults : {}), ...o };
    for (const k of Object.keys(o)) check(REPO_KEYS.includes(k), `${at}.${k}: unknown key`);
    for (const k of ["path", "baseBranch"]) check(v[k] === undefined || str(v[k]), `${at}.${k}: non-empty string`);
    const own = v.profile === undefined ? top : profile(v.profile, `${at}.profile`);
    const r: Repo = {
      key,
      path: str(v.path) ? expand(v.path, base) : join(reposRoot, key),
      baseBranch: str(v.baseBranch) ? v.baseBranch : undefined,
      sandbox: v.sandbox,
      maxConcurrent: v.maxConcurrent,
      maxInReview: v.maxInReview,
      autoMerge: v.autoMerge === undefined ? "off" : v.autoMerge,
      criticalPaths: v.criticalPaths === undefined ? [] : v.criticalPaths,
      feedbackAuthors: v.feedbackAuthors === undefined ? [] : v.feedbackAuthors,
      stallMinutes: v.stallMinutes ?? stallMinutes,
      feedbackRounds: v.feedback === undefined ? 3 : v.feedback?.maxRounds,
      profile: own!,
    };
    check(r.baseBranch === undefined || validBranch(r.baseBranch), `${at}.baseBranch: invalid`);
    check(["nono", "none"].includes(r.sandbox), `${at}.sandbox: "nono" | "none" (here or in defaults)`);
    check(r.maxConcurrent === undefined || posInt(r.maxConcurrent), `${at}.maxConcurrent: positive integer`);
    check(r.maxInReview === undefined || posInt(r.maxInReview), `${at}.maxInReview: positive integer`);
    check(AUTO_MERGE.includes(r.autoMerge), `${at}.autoMerge: ${AUTO_MERGE.map((m) => `"${m}"`).join(" | ")}`);
    check(Array.isArray(r.criticalPaths) && r.criticalPaths.every(validGlob), `${at}.criticalPaths: array of non-empty glob strings (${GLOB_RULES})`);
    check(Array.isArray(r.feedbackAuthors) && r.feedbackAuthors.every(str), `${at}.feedbackAuthors: array of non-empty strings (comment author names, e.g. GitHub logins or emails)`);
    check(v.stallMinutes === undefined || posInt(r.stallMinutes), `${at}.stallMinutes: positive integer`);
    check(v.feedback === undefined || (obj(v.feedback) && Object.keys(v.feedback).every((k) => k === "maxRounds") && rounds(r.feedbackRounds)), `${at}.feedback: { maxRounds: integer 1-10 }`);
    repos[key] = r;
    keys.push(key);
    ats[key] = at;
  }
  check(new Set(keys.map((k) => k.toLowerCase())).size === keys.length, "repos: names must be unique ignoring case");
  check(new Set(Object.values(repos).map((r) => r.path)).size === keys.length, "repos: paths must be unique");
  // Cleanup deletes `<ID>.*` in a repo's workspace dir, so no base clone may sit there.
  for (const r of Object.values(repos)) {
    try {
      check(!keys.some((k) => within(r.path, join(workspaceRoot, k))), `${ats[r.key]}.path: must be outside every repo's <workspaceRoot>/<owner>/<name>`);
    } catch (e) {
      check(false, `${ats[r.key]}.path: cannot resolve: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }

  // A node host runs hub tasks with no ticket from its hub, and a host with repos and no node from a local hub, so neither needs a tracker source.
  check(raw.sources === undefined || Array.isArray(raw.sources), "sources: array");
  check(obj(raw.node) || keys.length > 0 || (Array.isArray(raw.sources) && raw.sources.length > 0), "sources: non-empty array required, or repos to run hub tasks on a local hub");
  check(obj(raw.node) || (Array.isArray(raw.sources) && raw.sources.length > 0) || AGENT_NAME.test(raw.host), "host: on a local hub it names the run's agent: 1-64 letters, digits, '_', '.' or '-', starting with a letter or digit");
  const sources: Source[] = (Array.isArray(raw.sources) ? raw.sources : []).map((r: any, i: number) => {
    const at = `sources[${i}]${str(r?.name) ? ` (${r.name})` : ""}`;
    r = obj(r) ? r : {};
    const common = { name: r.name, tracker: r.tracker, readyLabel: r.readyLabel ?? "agent", needsHumanLabel: r.needsHumanLabel ?? "needs-human" };
    check(typeof common.name === "string" && NAME.test(common.name), `${at}.name: required, [a-z0-9-]`);
    check(common.name !== NATIVE.name, `${at}.name: "${NATIVE.name}" is the built-in source of hub tasks with no ticket`);
    for (const k of ["readyLabel", "needsHumanLabel"] as const) check(str(common[k]), `${at}.${k}: non-empty string`);
    const a = typeof common.tracker === "string" && sourceSystems().includes(common.tracker) ? adapter(common.tracker) : undefined;
    check(a, `${at}.tracker: ${sourceSystems().map((k) => `"${k}"`).join(" | ")}`);
    let parsed: object | undefined;
    try {
      parsed = a?.parse!(r, at, check);
    } catch (e) {
      const p = loadedPlugins().find((x) => x.system === common.tracker);
      throw p ? new Error(`${p.file}: ${said(e)}`) : e;
    }
    const s = { ...common, ...parsed } as Source;
    if (a) for (const k of Object.keys(r)) check(Object.hasOwn(s, k), `${at}.${k}: not a ${s.tracker} source key`);
    return s;
  });
  const names = sources.map((s) => s.name);
  check(new Set(names).size === names.length, "source names must be unique");
  // Hub refs and their store carry no site, so one ticket key on two sites would collide.
  for (const system of sourceSystems().filter((x) => adapter(x)!.site)) {
    const on = sources.filter((s) => s.tracker === system);
    const sites = new Set(on.map((s) => adapter(system)!.site!(s)).filter((x) => typeof x === "string").map((x) => (URL.canParse(x) ? new URL(x).origin : x)));
    check(sites.size <= 1, `sources: ${on.map((s) => s.name).join(", ")} are on different ${system} sites (${[...sites].join(", ")}); hub refs carry no site yet, so use one`);
  }
  for (const system of sourceSystems().filter((x) => adapter(x)!.keyPrefix)) {
    const by = Map.groupBy(sources.filter((s) => s.tracker === system), (s) => adapter(system)!.keyPrefix!(s));
    for (const [key, on] of by) check(on.length === 1, `sources: ${on.map((s) => s.name).join(", ")} all own ${system} key ${key}; hub refs carry no workspace, so give each a project of its own key`);
  }
  const intake = raw.intake;
  check(intake === undefined || (obj(intake) && Object.keys(intake).every((k) => ["enabled", "host"].includes(k))), "intake: object with enabled and host");
  if (obj(intake)) {
    check(str(intake.host) && /^[A-Za-z0-9._-]+$/.test(intake.host), "intake.host: required, the one host that runs intake");
    check(Array.isArray(intake.enabled) && intake.enabled.every((e: unknown) => typeof e === "string" && keys.includes(e.slice(0, e.lastIndexOf(":"))) && INTAKE_NAME.test(e.slice(e.lastIndexOf(":") + 1))), `intake.enabled: array of "owner/name:rule" for repos in repos`);
  }
  const judge = raw.judge === undefined ? undefined : { agent: raw.judge?.agent, model: raw.judge?.model, maxPerRun: raw.judge?.maxPerRun ?? 10, ...(raw.judge?.guardrails === true && { guardrails: true as const }) };
  check(raw.judge === undefined || (obj(raw.judge) && Object.keys(raw.judge).every((k) => ["agent", "model", "maxPerRun", "guardrails"].includes(k))), "judge: object with agent, model, maxPerRun and guardrails");
  if (judge) {
    check(obj(intake), "judge: needs intake, as it runs during `tender intake` on the intake host");
    check(AGENT_NAMES.includes(judge.agent), `judge.agent: ${AGENT_NAMES.map((n) => `"${n}"`).join(" | ")}`);
    check(typeof judge.model === "string" && MODEL.test(judge.model), "judge.model: required, the model name, e.g. sonnet");
    check(Number.isInteger(judge.maxPerRun) && judge.maxPerRun > 0 && judge.maxPerRun <= 100, "judge.maxPerRun: integer 1-100");
    check(raw.judge.guardrails === undefined || typeof raw.judge.guardrails === "boolean", "judge.guardrails: true or false");
  }
  const prs = { staleDays: raw.prs?.staleDays ?? 14, digestIssue: raw.prs?.digestIssue };
  check(raw.prs === undefined || (obj(raw.prs) && Object.keys(raw.prs).every((k) => ["staleDays", "digestIssue"].includes(k))), "prs: object with staleDays and digestIssue");
  check(Number.isInteger(prs.staleDays) && prs.staleDays > 0 && prs.staleDays <= 365, "prs.staleDays: integer 1-365");
  const digest = /^([^#]+)#([1-9]\d{0,9})$/.exec(typeof prs.digestIssue === "string" ? prs.digestIssue : "");
  check(prs.digestIssue === undefined || (digest && keys.includes(digest[1]!)), `prs.digestIssue: "owner/name#<issue number>" for a repo in repos`);
  const hub = raw.hub;
  check(hub === undefined || (obj(hub) && Object.keys(hub).every((k) => ["listen", "db", "limits", "mention", "githubApp"].includes(k))), "hub: object with listen, db, limits and mention, and an optional githubApp");
  const listen = obj(hub) ? /^(?:\[([0-9A-Fa-f:]+)\]|([A-Za-z0-9.-]+)):([1-9]\d{0,4})$/.exec(hub.listen === undefined ? "127.0.0.1:7420" : typeof hub.listen === "string" ? hub.listen : "") : null;
  if (obj(hub)) {
    check(listen && Number(listen[3]) <= 65535, `hub.listen: "host:port"`);
    check(hub.db === undefined || str(hub.db), "hub.db: non-empty string, a path");
    const between = (v: unknown, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max);
    check(hub.limits === undefined || (obj(hub.limits) && Object.keys(hub.limits).every((k) => ["hopLimit", "staggerSeconds"].includes(k)) && between(hub.limits.hopLimit, 100) && between(hub.limits.staggerSeconds, 3600)), "hub.limits: object with hopLimit, an integer 1-100, and staggerSeconds, an integer 1-3600");
    check(hub.mention === undefined || (obj(hub.mention) && Object.entries(hub.mention).every(([k, v]) => sourceSystems().includes(k) && typeof v === "string" && /^\S.{0,199}$/.test(v))), `hub.mention: object of ${sourceSystems().join(", ")} to the text that mentions you there, 1-200 characters on one line`);
  }
  const app = obj(hub) ? hub.githubApp : undefined;
  check(app === undefined || (obj(app) && Object.keys(app).every((k) => ["id", "key"].includes(k)) && Number.isSafeInteger(app.id) && app.id > 0 && typeof app.key === "string" && /^file:./.test(app.key)), `hub.githubApp: object with id, the App's id, and key, "file:<path>" of its PEM private key`);
  const node = raw.node;
  check(node === undefined || (obj(node) && Object.keys(node).every((k) => ["hub", "token", "share", "trackerWrites"].includes(k))), "node: object with hub and token, and an optional share and trackerWrites");
  if (obj(node)) {
    check(node.share === undefined || (obj(node.share) && Object.entries(node.share).every(([k, v]) => validRepo(k) && SHARES.includes(v as Share))), `node.share: object of "owner/repo" to ${SHARES.map((m) => `"${m}"`).join(" or ")}`);
    check(typeof node.hub === "string" && /^https?:\/\/[^/?#\s]+\/?$/.test(node.hub) && URL.canParse(node.hub), `node.hub: required, the hub's URL, "http(s)://host:port"`);
    check(typeof node.token === "string" && /^file:./.test(node.token), `node.token: required, "file:<path>" of the file that holds this machine's hub token`);
    check(node.trackerWrites === undefined || node.trackerWrites === "hub" || node.trackerWrites === "direct", `node.trackerWrites: "hub" or "direct"`);
  }
  check(raw.notify === undefined || (Array.isArray(raw.notify) && raw.notify.length > 0 && raw.notify.every(str)), "notify: non-empty array of non-empty strings, the command's argv");
  check(raw.sshAliases === undefined || (Array.isArray(raw.sshAliases) && raw.sshAliases.every((a: unknown) => typeof a === "string" && /^[A-Za-z0-9._-]{1,253}$/.test(a))), "sshAliases: array of SSH host aliases, each [A-Za-z0-9._-]");
  if (errs.length) throw new Error(`invalid config:\n  ${errs.join("\n  ")}`);
  return { host: raw.host, defaultHost, pollIntervalMs, workspaceRoot, reposRoot, tmuxSession, maxConcurrent, maxInReview: raw.maxInReview, stallMinutes, profile: top!, repos, sources, ...(obj(intake) && { intake: { enabled: intake.enabled, host: intake.host } }), ...(judge && { judge }), prs: { staleDays: prs.staleDays, ...(prs.digestIssue && { digestIssue: prs.digestIssue }) },
    ...(obj(hub) && { hub: { hostname: listen![1] ?? listen![2]!, port: Number(listen![3]), db: str(hub.db) ? expand(hub.db, base) : join(workspaceRoot, DB_FILE), ...(hub.limits?.hopLimit !== undefined && { hopLimit: hub.limits.hopLimit }), ...(hub.limits?.staggerSeconds !== undefined && { staggerMs: hub.limits.staggerSeconds * 1000 }), ...(hub.mention !== undefined && { mention: hub.mention }), ...(obj(app) && { githubApp: { id: app.id, keyFile: expand(app.key.slice(5), base) } }) } }),
    ...(obj(node) && { node: { hub: node.hub.replace(/\/$/, ""), tokenFile: expand(node.token.slice(5), base), ...(node.share && { share: node.share }), ...(node.trackerWrites === "hub" && { trackerWrites: "hub" as const }) } }),
    ...(raw.notify && { notify: raw.notify }),
    ...(raw.sshAliases && { sshAliases: raw.sshAliases }),
  };
}

export const repoDir = (cfg: Config, key: string) => join(cfg.workspaceRoot, key);
