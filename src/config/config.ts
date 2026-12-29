import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Config, Io, McpServer, OperatorIntakeRule, Profile, Repo, Share, Source } from "../types";
import { parseIntake, reserved, SECRET } from "./repo-config";
import { defaultProfile, loadProfile, SKILL_NAME } from "./profile";
import { AGENT_CLIS, AGENT_NAMES, AGENTS, authName, authSource, MODEL, type AgentName } from "../agents";
import { adapter, invalidTracker, makeTracker, sourceSystems } from "../trackers";
import { loadPlugins, plugins as loadedPlugins, said } from "../trackers/plugins";
import { NATIVE } from "../node/tender";
import { NOTIFY_KINDS } from "../notify";
import { parseWindow } from "../start-window";
import { GIT, localGit, parseJson, validBranch } from "../util";
import { DB_FILE } from "../db";
import { forgeOf } from "../forges";
import { NAME as AGENT_NAME } from "../hub/auth";
import { FINDINGS_CAP, type HubJudge, MAX_FINDINGS } from "../protocol";

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const INTAKE_NAME = NAME;

// Owner may not start with "-" (flag to gh/git) or "." (tender's own dirs in workspaceRoot); keys map 1:1 to <owner>/<name> dirs.
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;
export const validRepo = (s: unknown) => typeof s === "string" && REPO.test(s) && !s.includes("..") && !s.endsWith("/.") && !/\.git$/i.test(s);
export const allowedRepo = (cfg: Config, raw: unknown) => (validRepo(raw) ? Object.keys(cfg.repos).find((k) => k.toLowerCase() === (raw as string).toLowerCase()) : undefined);
export const attributionOf = (cfg: Config) => (repo: string) => {
  const key = allowedRepo(cfg, repo);
  return key ? cfg.repos[key]!.attribution : false;
};
export const maxFindingsOf = (cfg: Config) => (repo: string) => {
  const key = allowedRepo(cfg, repo);
  return key ? cfg.repos[key]!.maxFindings : MAX_FINDINGS;
};

export const originRepo = (dir: string, cfg: Pick<Config, "sshAliases"> = {}) => {
  try {
    return forgeOf().remoteRepo(Bun.spawnSync([...GIT, "-C", dir, "remote", "get-url", "origin"], { env: localGit(process.env), stderr: "ignore" }).stdout.toString().trim(), cfg);
  } catch {}
};
export function checkTarget(cfg: Config, dir: string) {
  const key = allowedRepo(cfg, originRepo(dir, cfg));
  const repo = key ? cfg.repos[key] : undefined;
  return { repo, profile: repo?.profile ?? (cfg.profile.types.length ? cfg.profile : defaultProfile()) };
}
export const feedbackWarnings = (cfg: Config) =>
  Object.values(cfg.repos)
    .filter((r) => !r.feedbackAuthors.length)
    .map((r) => `${r.key}: feedbackAuthors is empty: PR comments are never delivered, and ticket comments only from users \`tender hub link\` maps`);
export const judgeOf = (cfg: Config): HubJudge | undefined =>
  cfg.judge && { agent: cfg.judge.agent, repos: cfg.judge.guardrails || cfg.sources.some((s) => listsRecent(cfg, s)) ? Object.keys(cfg.repos) : intakeRepos(cfg) };
/** The repos an enabled repo or operator intake rule files into. */
export const intakeRepos = (cfg: Config) => [...new Set([...(cfg.intake?.enabled ?? []).map((e) => e.slice(0, e.lastIndexOf(":"))), ...(cfg.intake?.rules ?? []).map((r) => r.repo)])];
// A tracker that cannot be made here counts as listing, so the warnings err on the side of showing.
const listsRecent = (cfg: Config, s: Source) => {
  try {
    return !!makeTracker(s, PROBE_IO, Object.keys(cfg.repos)).listRecent;
  } catch {
    return true;
  }
};
// Mirrors `takesIntake`: a runner with a hub-held login or `runner.accept` takes no judge task.
const judgedHere = (cfg: Config, judge: HubJudge | undefined, a: AgentName, key: string) =>
  !!cfg.runner && judge?.agent === a && !cfg.accept && !AGENT_NAMES.some((n) => authSource(cfg, n).broker) && judge.repos.some((r) => r.toLowerCase() === key.toLowerCase());
/** A runner's judge calls for a `none` repo run unboxed too. */
export const keyWarnings = (cfg: Config, uses: Map<string, Set<AgentName>>, hubJudge?: HubJudge) => {
  const judge = judgeOf(cfg) ?? hubJudge;
  return AGENT_NAMES.filter((a) => authName(cfg, a) === "api-key").flatMap((a) => {
    const bare = Object.values(cfg.repos).filter((r) => r.sandbox === "none").map((r) => r.key);
    const sessions = bare.filter((k) => uses.get(k)?.has(a));
    const judged = bare.filter((k) => !sessions.includes(k) && judgedHere(cfg, judge, a, k));
    return [
      ...(sessions.length ? [`WARN ${a} api-key: sandbox "none" sessions (${sessions.join(", ")}) see the real key`] : []),
      ...(judged.length ? [`WARN ${a} api-key: the judge's calls for sandbox "none" repos (${judged.join(", ")}) see the real key`] : []),
    ];
  });
};
export const NO_APP = `WARN no hub.githubApp: sessions push with the runner host's own GitHub login, so a session's git push can reach every repo and branch that login can write (sandbox "none": git's credential helper or SSH keys, which may be another account than your gh login, or none)`;
/** What `runner doctor` says once when any repo runs with `sandbox: "none"`; empty otherwise. */
export const noneWarnings = (cfg: Config) => {
  const repos = Object.values(cfg.repos);
  const bare = repos.filter((r) => r.sandbox === "none").map((r) => r.key);
  if (!bare.length) return [];
  const boxed = repos.filter((r) => r.sandbox === "nono").map((r) => r.key);
  const remote = cfg.node && !cfg.node.local;
  const held = [
    ...(cfg.hub ? [remote ? "the hub store" : "the hub store with owner.token and node.token"] : []),
    ...(cfg.hub?.githubApp ? ["the GitHub App key"] : []),
    ...(remote ? ["this runner's hub token file (runner.token)"] : []),
    "every .env key (intake rule secrets included)",
    "other sessions' <ID>.ghtoken",
    "your gh login",
  ];
  return [
    `WARN sandbox "none" (${bare.join(", ")}): sessions, intake scripts and the judge run as you with no sandbox: they can read and write what your user can, ${held.join(", ")} included`,
    'WARN sandbox "none": the PR gate and feedback trust are advisory there: with your gh login and any owner token this host holds, a session can comment, answer and act as owner as you; ticket, PR comment and feedback authors can steer it, so keep branch protection on and feedbackAuthors and ready labels to people you trust',
    'WARN sandbox "none": network, agentClis and intake rules\' network and loopback are ignored there',
    ...(boxed.length ? [`WARN sandbox "none": its sessions can read the clones and secrets files of this host's nono repos (${boxed.join(", ")})`] : []),
  ];
};
export const TOP_KEYS = ["host", "workspaceRoot", "reposRoot", "defaults", "repos", "hub", "runner", "dev", "mcpServers"];
export const HUB_KEYS = ["listen", "db", "gateSeconds", "limits", "mention", "githubApp", "sources", "intake", "judge", "prs", "heartbeat"];
export const RUNNER_KEYS = ["hub", "token", "pollIntervalMs", "tmuxSession", "maxConcurrent", "maxInReview", "sessionMemoryGb", "notify", "notifyOn", "notifyQuestion", "startWindow", "releaseWaitingAfter", "auth", "accept", "intakeSecrets"];
export const DEV_KEYS = ["hub", "token", "share", "sshAliases"];
export const REPO_KEYS = ["path", "baseBranch", "sandbox", "maxConcurrent", "maxInReview", "autoMerge", "criticalPaths", "skills", "feedbackAuthors", "stallMinutes", "feedback", "profile", "commitAuthor", "attribution", "maxFindings", "network", "secrets", "mcp", "agentClis"];
const MCP_KEYS = ["command", "args", "env", "url", "headers", "domains", "read", "allow"];
const SECRET_KEYS = ["file", "url", "header", "format"];
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// nono 0.81.0 refuses a leading "*." combined with another "*"; elsewhere "*" must be one whole label.
export const validHost = (h: unknown) => {
  if (typeof h !== "string" || h.length > 253) return false;
  const [first, ...rest] = h.split(".");
  return first === "*" ? rest.length > 0 && rest.every((l) => LABEL.test(l)) : LABEL.test(first!) && rest.every((l) => l === "*" || LABEL.test(l));
};
export const AUTO_MERGE = ["off", "shadow", "intelligent", "all"] as const;
export const SHARES: readonly Share[] = ["ticket-branch", "explicit"];
const MAX_GLOB_CHARS = 256;
export const validGlob = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_GLOB_CHARS && v.trim() === v && /[^/]/.test(v) && !/\p{Cc}/u.test(v) && !/^!|[{}\\]|\/\/|(^|\/)\.\.?(\/|$)/.test(v);
export const GLOB_RULES = `no surrounding spaces, control characters, "!", "{}", "\\", "." or ".." segments, or "//"; at most ${MAX_GLOB_CHARS} characters`;

const expand = (p: string, base: string) => resolve(base, p.replace(/^~(?=$|\/)/, homedir()));
// Missing segments resolve as written; any other error (EACCES, ENOTDIR) throws.
const real = (p: string): string => (lstatSync(p, { throwIfNoEntry: false }) || dirname(p) === p ? realpathSync(p) : join(real(dirname(p)), basename(p)));
// A symlink on the path whose target cannot be resolved, which opening the path would follow wherever it leads.
const dangling = (p: string) => {
  try {
    return p.split("/").some((_, i, parts) => {
      const q = parts.slice(0, i + 1).join("/") || "/";
      return !!lstatSync(q, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(q);
    });
  } catch {
    return false;
  }
};
const within = (p: string, dir: string) => [p, real(p)].some((a) => [dir, real(dir)].some((d) => !/^\.\.(\/|$)/.test(relative(d, a))));
// `within`, but a path that cannot be resolved (a file as a parent) is judged by its spelling, so the store's open reports it.
const inside = (p: string, dir: string) => {
  try {
    return within(p, dir);
  } catch {
    return !/^\.\.(\/|$)/.test(relative(dir, p));
  }
};

// Inert, so a plugin's make runs at load without commands or network.
const PROBE_IO: Io = { run: () => Promise.reject(new Error("no commands at config load")), fetch: (() => Promise.reject(new Error("no network at config load"))) as unknown as typeof fetch, dry: true, log: () => {}, home: homedir() };

// Tender finds a ticket's step by these names, so one name in two groups makes a ticket ready again, or done, or never ready.
const NAME_GROUPS = [
  [["readyLabel"], ["needsHumanLabel"], ["inProgressLabel"], ["inReviewLabel"], ["readyToMergeLabel"]],
  [["todo"], ["inProgress", "inReview", "readyToMerge"], ["done"], ["canceled"]],
];
const clashes = (s: Record<string, any>) =>
  NAME_GROUPS.flatMap((groups) => {
    const names = groups.map((ks) => ks.flatMap((k) => [s[k]].flat().flatMap((v) => (typeof v === "string" ? [{ k, v }] : []))));
    return names.flatMap((g, i) => g.flatMap((x) => names.slice(i + 1).flat().filter((y) => y.v.toLowerCase() === x.v.toLowerCase()).map((y) => `${x.k} and ${y.k} are both ${JSON.stringify(y.v)}; each needs its own name`)));
  });

/** Reads and validates the tender.json at `path`; `plugins` only for a config named with --config or the user config, never one found in tender's checkout. */
export async function loadConfig(path: string, plugins = false): Promise<Config> {
  const raw = parseJson(readFileSync(path, "utf8")) as Record<string, any>;
  await loadPlugins(plugins ? join(dirname(path), "trackers") : undefined, Array.isArray(raw?.hub?.sources) ? raw.hub.sources.map((s: any) => s?.tracker) : []);
  const cfg = parseConfig(raw, dirname(path));
  for (const s of cfg.sources) {
    const p = loadedPlugins().find((x) => x.system === s.tracker);
    if (!p) continue;
    let why: string | undefined;
    try {
      why = invalidTracker(makeTracker(s, PROBE_IO, Object.keys(cfg.repos)));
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
  const or = (v: any, d: unknown) => (v === undefined ? d : v);
  const rounds = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10;
  check(obj(raw), "config must be a JSON object");
  raw = obj(raw) ? raw : {};
  const sections = { hub: HUB_KEYS, runner: RUNNER_KEYS, dev: DEV_KEYS, defaults: REPO_KEYS };
  const home = (k: string, not: string) => Object.entries(sections).filter(([s, ks]) => s !== not && ks.includes(k)).map(([s]) => s);
  const belongs = (k: string, not = "") => ((at) => (at.length ? `; it belongs in ${at.join(" or ")}` : TOP_KEYS.includes(k) && not ? "; it is a top-level key" : ""))(home(k, not));
  for (const k of Object.keys(raw)) check(TOP_KEYS.includes(k), `${k}: unknown top-level key${belongs(k)}`);
  const shaped = (v: unknown, at: string, ks: string[]) => {
    check(v === undefined || obj(v), `${at}: object with ${ks.join(", ")}`);
    if (!obj(v)) return;
    for (const k of Object.keys(v)) check(ks.includes(k), `${at}.${k}: not a ${at} key${belongs(k, at)}`);
    return v;
  };
  const hub = shaped(raw.hub, "hub", HUB_KEYS);
  const run = shaped(raw.runner, "runner", RUNNER_KEYS);
  const auth = run?.auth;
  check(auth === undefined || obj(auth), "runner.auth: object keyed by agent name");
  if (obj(auth)) for (const [name, source] of Object.entries(auth)) {
    const agent = AGENT_NAMES.includes(name as AgentName) ? AGENTS[name as AgentName] : undefined;
    check(agent && typeof source === "string" && Object.hasOwn(agent.auth, source), `runner.auth.${name}: ${agent ? Object.keys(agent.auth).join(" | ") : "unknown agent"}`);
  }
  const accept = shaped(run?.accept, "runner.accept", ["routedOnly", "from"]);
  check(accept?.routedOnly === undefined || typeof accept.routedOnly === "boolean", "runner.accept.routedOnly: true or false");
  check(accept?.from === undefined || accept.from === "anyone" || accept.from === "owner", 'runner.accept.from: "anyone" | "owner"');
  const dev = shaped(raw.dev, "dev", DEV_KEYS);
  check(hub || run || dev, `needs a "hub", "runner" or "dev" section`);
  check(str(raw.host) && /^[A-Za-z0-9._-]+$/.test(raw.host), "host: required, [A-Za-z0-9._-]");
  const pollIntervalMs = or(run?.pollIntervalMs, 60000);
  check(Number.isInteger(pollIntervalMs) && pollIntervalMs >= 5000, "runner.pollIntervalMs: integer >= 5000");
  const tmuxSession = or(run?.tmuxSession, "tender");
  check(typeof tmuxSession === "string" && NAME.test(tmuxSession), "runner.tmuxSession: [a-z0-9-]");
  const maxConcurrent = or(run?.maxConcurrent, 2);
  check(posInt(maxConcurrent), "runner.maxConcurrent: positive integer");
  const sessionMemoryGb = or(run?.sessionMemoryGb, 3);
  check(sessionMemoryGb === 0 || posInt(sessionMemoryGb), "runner.sessionMemoryGb: positive integer, or 0 for no limit");
  check(run?.maxInReview === undefined || posInt(run.maxInReview), "runner.maxInReview: positive integer");
  for (const k of ["workspaceRoot", "reposRoot"]) check(raw[k] === undefined || str(raw[k]), `${k}: non-empty string`);
  const reposRoot = expand(str(raw.reposRoot) ? raw.reposRoot : "~/.tender/repos", base);
  const workspaceRoot = expand(str(raw.workspaceRoot) ? raw.workspaceRoot : "~/.tender/ws", base);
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
  const devOnly = !hub && !run && (raw.repos === undefined || (Array.isArray(raw.repos) && !raw.repos.length));
  const defaults = or(raw.defaults, {});
  check(obj(defaults) && defaults.path === undefined, "defaults: object without path");
  if (obj(defaults)) for (const k of Object.keys(defaults)) check(k === "path" || REPO_KEYS.includes(k), `defaults.${k}: unknown key${belongs(k, "defaults")}`);
  // A developer's machine may have only the binary, without the checkout's profile/.
  const top = devOnly && defaults?.profile === undefined ? { dir: "", types: [] } : profile(defaults?.profile, "defaults.profile");

  const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(str));
  const stringMap = (v: unknown) => v === undefined || (obj(v) && Object.values(v).every((x) => typeof x === "string"));
  const https = (v: unknown) => typeof v === "string" && URL.canParse(v) && new URL(v).protocol === "https:" && validHost(new URL(v).hostname) && !new URL(v).hostname.includes("*");
  check(raw.mcpServers === undefined || obj(raw.mcpServers), "mcpServers: object of server name to its definition");
  const mcpServers: Record<string, McpServer> = Object.create(null);
  const paths = (v: unknown) => (Array.isArray(v) && v.every(str) ? v.map((p) => expand(p, base)) : v);
  for (const [name, def] of Object.entries(obj(raw.mcpServers) ? raw.mcpServers : {})) {
    const at = `mcpServers.${name}`;
    check(MCP_NAME.test(name), `${at}: name of 1-64 letters, digits, "_" or "-"`);
    const s = shaped(def, at, MCP_KEYS);
    if (!s) continue;
    check(str(s.command) ? s.url === undefined && s.headers === undefined && strings(s.args) && stringMap(s.env) : https(s.url) && s.command === undefined && s.args === undefined && s.env === undefined && stringMap(s.headers), `${at}: { command, args?, env? } or { url: "https://…", headers? }, args a string array, env and headers objects of strings`);
    const { env, headers, ...rest } = s;
    const refs = (v: unknown) => JSON.stringify(v ?? null).includes("${");
    // Some agents pass a server env vars only by their own name and expand nothing, so a reference must take a shape every agent can say.
    check(!refs(rest) && Object.entries(env ?? {}).every(([k, x]) => !refs(k) && (!refs(x) || x === `\${${k}}`)) && Object.entries(headers ?? {}).every(([h, x]) => !refs(h) && (!refs(x) || /^\$\{[^}]*\}$/.test(x as string) || (h.toLowerCase() === "authorization" && /^Bearer \$\{[^}]*\}$/.test(x as string)))), `${at}: "\${NAME}" only as the whole value of env.NAME or of a header, or as "Bearer \${NAME}" in headers.Authorization`);
    check(s.domains === undefined || (Array.isArray(s.domains) && s.domains.every(validHost)), `${at}.domains: array of lowercase hosts, as in network`);
    for (const k of ["read", "allow"]) check(strings(s[k]), `${at}.${k}: array of paths`);
    mcpServers[name] = { ...s, ...(s.read && { read: paths(s.read) }), ...(s.allow && { allow: paths(s.allow) }) };
  }

  const fields = (v: Record<string, any>, at: string, key = "") => {
    for (const k of ["path", "baseBranch"]) check(v[k] === undefined || str(v[k]), `${at}.${k}: non-empty string`);
    const r = {
      key,
      path: str(v.path) ? expand(v.path, base) : join(reposRoot, key),
      baseBranch: str(v.baseBranch) ? v.baseBranch : undefined,
      sandbox: v.sandbox,
      maxConcurrent: v.maxConcurrent,
      maxInReview: v.maxInReview,
      autoMerge: v.autoMerge === undefined ? "off" : v.autoMerge,
      criticalPaths: v.criticalPaths === undefined ? [] : v.criticalPaths,
      skills: v.skills === undefined ? [] : v.skills,
      feedbackAuthors: v.feedbackAuthors === undefined ? [] : v.feedbackAuthors,
      stallMinutes: or(v.stallMinutes, 30),
      feedbackRounds: v.feedback === undefined ? 3 : v.feedback?.maxRounds,
      commitAuthor: or(v.commitAuthor, "host"),
      attribution: or(v.attribution, false),
      maxFindings: or(v.maxFindings, MAX_FINDINGS),
      network: or(v.network, "curated"),
      secrets: obj(v.secrets) ? Object.fromEntries(Object.entries(v.secrets).map(([k, x]) => [k, obj(x) && str(x.file) ? { ...x, file: expand(x.file, base) } : x])) : or(v.secrets, {}),
      mcp: or(v.mcp, []),
      agentClis: or(v.agentClis, []),
    };
    check(r.baseBranch === undefined || validBranch(r.baseBranch), `${at}.baseBranch: invalid`);
    check(["nono", "none"].includes(r.sandbox), `${at}.sandbox: "nono" | "none" (here or in defaults)`);
    check(r.maxConcurrent === undefined || posInt(r.maxConcurrent), `${at}.maxConcurrent: positive integer`);
    check(r.maxInReview === undefined || posInt(r.maxInReview), `${at}.maxInReview: positive integer`);
    check(AUTO_MERGE.includes(r.autoMerge), `${at}.autoMerge: ${AUTO_MERGE.map((m) => `"${m}"`).join(" | ")}`);
    check(Array.isArray(r.criticalPaths) && r.criticalPaths.every(validGlob), `${at}.criticalPaths: array of non-empty glob strings (${GLOB_RULES})`);
    check(Array.isArray(r.skills) && r.skills.every((s: unknown) => typeof s === "string" && SKILL_NAME.test(s)), `${at}.skills: array of skill names ([a-z0-9][a-z0-9:_-]{0,63})`);
    check(Array.isArray(r.feedbackAuthors) && r.feedbackAuthors.every(str), `${at}.feedbackAuthors: array of non-empty strings (comment author names, e.g. GitHub logins or emails)`);
    check(v.stallMinutes === undefined || posInt(r.stallMinutes), `${at}.stallMinutes: positive integer`);
    check(["host", "agent"].includes(r.commitAuthor), `${at}.commitAuthor: "host" | "agent"`);
    check(typeof r.attribution === "boolean", `${at}.attribution: true or false`);
    check(Number.isInteger(r.maxFindings) && r.maxFindings >= 0 && r.maxFindings <= FINDINGS_CAP, `${at}.maxFindings: integer 0-${FINDINGS_CAP}`);
    check(["curated", "open", "closed"].includes(r.network) || (Array.isArray(r.network) && r.network.length > 0 && r.network.every(validHost)), `${at}.network: "curated" | "open" | "closed" | non-empty array of lowercase hosts: "host", "*.host" (subdomains, no other "*"), or "a.*.host" ("*" as one whole label after the first)`);
    check(obj(r.secrets), `${at}.secrets: object of env var name to { file, url, header?, format? }`);
    for (const [k, x] of Object.entries(obj(r.secrets) ? r.secrets : {})) {
      check(SECRET.test(k) && !reserved(k) && !reserved(`${k}_`), `${at}.secrets.${k}: an env var name, [A-Z][A-Z0-9_], not reserved (agent, tracker, GITHUB_, TENDER_, NONO_, LC_, GIT_, LD_, DYLD_ or BASH_ names, those prefixes bare, a name a session gets: PATH, HOME, USER, TERM, TMUX_PANE, XDG_CONFIG_HOME, HTTPS_PROXY, SSL_CERT_FILE, BROWSER, …, a runtime one: NODE_OPTIONS, PYTHONPATH, ENV, PS4, …, or a bash special variable: UID, SHELLOPTS, RANDOM, …)`);
      const route = k.replace(/_BASE_URL$/, "");
      check(!key || r.sandbox !== "nono" || route === k || !Object.hasOwn(r.secrets, route), `${at}.secrets.${k}: nono sets it to the local proxy URL of the ${route} secret's route: rename it`);
      check(obj(x) && Object.keys(x).every((y) => SECRET_KEYS.includes(y)) && str(x.file) && https(x.url) && (x.header === undefined || (typeof x.header === "string" && HEADER.test(x.header))) && (x.format === undefined || (typeof x.format === "string" && x.format.includes("{}"))), `${at}.secrets.${k}: { file, url: "https://…", header?: a header name, format?: a template with "{}" }`);
      const st = obj(x) && str(x.file) ? lstatSync(x.file, { throwIfNoEntry: false }) : undefined;
      check(!st || (st.isFile() && (st.mode & 0o7777) === 0o600), `${at}.secrets.${k}.file: ${x?.file} must be a regular file of mode 600 (chmod 600), not a link`);
      check(!obj(x) || !str(x.file) || st, `${at}.secrets.${k}.file: ${x?.file} does not exist`);
    }
    check(Array.isArray(r.mcp) && r.mcp.every((n: unknown) => typeof n === "string" && Object.hasOwn(mcpServers, n)), `${at}.mcp: array of names in mcpServers`);
    check(Array.isArray(r.agentClis) && r.agentClis.every((n: unknown) => typeof n === "string" && Object.hasOwn(AGENT_CLIS, n)), `${at}.agentClis: array of ${Object.keys(AGENT_CLIS).map((n) => `"${n}"`).join(", ")}`);
    // Checked on each merged repo entry only: defaults may pick a server whose keys each repo sets.
    for (const n of key && Array.isArray(r.mcp) ? r.mcp : []) {
      const s = mcpServers[n] ?? {};
      for (const [, x] of JSON.stringify(s).matchAll(/\$\{([^}]*)\}?/g)) check(obj(r.secrets) && Object.hasOwn(r.secrets, x!), `${at}.mcp: ${n} uses \${${x}}, which is not a name in ${at}.secrets ("\${NAME}" only, no default)`);
      for (const [k, x] of Object.entries(s.env ?? {})) check(!obj(r.secrets) || !Object.hasOwn(r.secrets, k) || /^\$\{[A-Z][A-Z0-9_]*\}$/.test(x), `${at}.mcp: ${n}'s env.${k} must be "\${<a secrets name>}", never the key itself`);
    }
    check(v.feedback === undefined || (obj(v.feedback) && Object.keys(v.feedback).every((k) => k === "maxRounds") && rounds(r.feedbackRounds)), `${at}.feedback: { maxRounds: integer 1-10 }`);
    return r;
  };
  if (obj(defaults)) fields({ sandbox: "nono", ...defaults }, "defaults");

  const shape = `array of "owner/name" or { "name": "owner/name", …overrides }`;
  check(devOnly || (Array.isArray(raw.repos) && raw.repos.length > 0), `repos: non-empty ${shape}, or empty with only a "dev" section`);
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
    for (const k of Object.keys(o)) check(REPO_KEYS.includes(k), `${at}.${k}: unknown key${belongs(k, "defaults")}`);
    const own = o.profile === undefined ? top : profile(o.profile, `${at}.profile`);
    repos[key] = { ...fields(v, at, key), profile: own! };
    keys.push(key);
    ats[key] = at;
  }
  check(new Set(keys.map((k) => k.toLowerCase())).size === keys.length, "repos: names must be unique ignoring case");
  check(new Set(Object.values(repos).map((r) => r.path)).size === keys.length, "repos: paths must be unique");
  // Cleanup deletes `<ID>.*` in a repo's workspace dir, and intake attempt dirs under `.intake`, so no base clone may sit there.
  for (const r of Object.values(repos)) {
    try {
      check(!keys.some((k) => within(r.path, join(workspaceRoot, k))), `${ats[r.key]}.path: must be outside every repo's <workspaceRoot>/<owner>/<name>`);
      check(!within(r.path, join(workspaceRoot, ".intake")), `${ats[r.key]}.path: must be outside <workspaceRoot>/.intake`);
    } catch (e) {
      check(false, `${ats[r.key]}.path: cannot resolve: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }

  // The runner's hub link serves the developer commands too, so a host has one.
  check(!run || !dev || (dev.hub === undefined && dev.token === undefined), "dev.hub and dev.token: this host's runner section names its hub; the developer commands use it");
  const link = run ? "runner" : "dev";
  const node = run ?? dev ?? {};
  const remote = node.hub !== undefined || node.token !== undefined;
  if (remote) {
    check(typeof node.hub === "string" && /^https?:\/\/[^/?#\s@]+\/?$/.test(node.hub) && URL.canParse(node.hub), `${link}.hub: the hub's URL, "http(s)://host:port" with no user or password, set with ${link}.token`);
    check(typeof node.token === "string" && /^file:./.test(node.token), `${link}.token: "file:<path>" of the file that holds this machine's hub token, set with ${link}.hub`);
  }
  check(remote || hub || !(run || dev), `${link}.hub: required without a "hub" section, whose in-process hub ${link} would otherwise use`);
  check(!run || remote || !obj(auth) || !Object.values(auth).includes("hub"), "runner.auth: hub needs runner.hub, the served hub that holds the login");
  check(dev?.share === undefined || remote, `dev.share: needs a hub URL in ${link}.hub`);
  check(dev?.share === undefined || (obj(dev.share) && Object.entries(dev.share).every(([k, v]) => validRepo(k) && SHARES.includes(v as Share))), `dev.share: object of "owner/repo" to ${SHARES.map((m) => `"${m}"`).join(" or ")}`);
  check(remote || AGENT_NAME.test(raw.host), "host: on a local hub it names the run's agent: 1-64 letters, digits, '_', '.' or '-', starting with a letter or digit");
  check(hub?.sources === undefined || Array.isArray(hub.sources), "hub.sources: array");
  const sources: Source[] = (Array.isArray(hub?.sources) ? hub.sources : []).map((r: any, i: number) => {
    const at = `hub.sources[${i}]${str(r?.name) ? ` (${r.name})` : ""}`;
    r = obj(r) ? r : {};
    const common = { name: r.name, tracker: r.tracker, readyLabel: or(r.readyLabel, "agent"), needsHumanLabel: or(r.needsHumanLabel, "needs-human") };
    check(typeof common.name === "string" && NAME.test(common.name), `${at}.name: required, [a-z0-9-]`);
    check(common.name !== NATIVE.name, `${at}.name: "${NATIVE.name}" names the hub's own tasks`);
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
    for (const why of clashes(s)) check(false, `${at}: ${why}`);
    if (a) for (const k of Object.keys(r)) check(Object.hasOwn(s, k), `${at}.${k}: not a ${s.tracker} source key`);
    return s;
  });
  const names = sources.map((s) => s.name);
  check(new Set(names).size === names.length, "hub.sources: names must be unique");
  for (const system of sourceSystems().filter((x) => adapter(x)!.site)) {
    const on = sources.filter((s) => s.tracker === system);
    const sites = new Set(on.map((s) => adapter(system)!.site!(s)).filter((x) => typeof x === "string").map((x) => (URL.canParse(x) ? new URL(x).origin : x)));
    check(sites.size <= 1, `hub.sources: ${on.map((s) => s.name).join(", ")} are on different ${system} sites (${[...sites].join(", ")}); hub refs carry no site yet, so use one`);
  }
  for (const system of sourceSystems().filter((x) => adapter(x)!.keyPrefix)) {
    const by = Map.groupBy(sources.filter((s) => s.tracker === system), (s) => adapter(system)!.keyPrefix!(s));
    for (const [key, on] of by) check(on.length === 1, `hub.sources: ${on.map((s) => s.name).join(", ")} all own ${system} key ${key}; hub refs carry no workspace, so give each a project of its own key`);
  }
  // Spelled as in repos, since a run looks its rule up by the canonical repo key.
  const repoRule = (e: unknown) => typeof e === "string" && keys.includes(e.slice(0, e.lastIndexOf(":"))) && INTAKE_NAME.test(e.slice(e.lastIndexOf(":") + 1));
  const intakeSecrets = run?.intakeSecrets;
  check(intakeSecrets === undefined || obj(intakeSecrets), 'runner.intakeSecrets: object of "owner/name:rule" to an array of env var names');
  for (const [k, names] of Object.entries(obj(intakeSecrets) ? intakeSecrets : {})) {
    check(repoRule(k), `runner.intakeSecrets.${k}: not "owner/name:rule" for a repo in repos, spelled as there`);
    check(Array.isArray(names) && names.every((x) => typeof x === "string" && SECRET.test(x) && !reserved(x)), `runner.intakeSecrets.${k}: array of env var names, [A-Z][A-Z0-9_], not reserved`);
  }
  const intake = shaped(hub?.intake, "hub.intake", ["enabled", "rules"]);
  const enabled = or(intake?.enabled, []);
  if (obj(intake)) {
    check(Array.isArray(enabled) && enabled.every(repoRule), `hub.intake.enabled: array of "owner/name:rule" for repos in repos`);
  }
  const rules: OperatorIntakeRule[] | undefined =
    intake?.rules === undefined
      ? undefined
      : parseIntake(intake.rules, check, {
          at: "hub.intake.rules",
          extraKeys: ["repo"],
          strictNull: true,
          inputs: true,
          checkRun: (run, at) => {
            const abs = typeof run === "string" && run.length > 0 && isAbsolute(run) && !/[\0\p{Cc}]/u.test(run);
            check(abs, `${at}: required, an absolute path on the host`);
            if (abs) check(statSync(run, { throwIfNoEntry: false })?.isFile(), `${at}: ${run} does not exist or is not a regular file`);
          },
          checkExtra: (o, at) => {
            check(typeof o.repo === "string" && keys.includes(o.repo), `${at}.repo: "owner/name" of a repo in repos`);
          },
        }).map((r, i) => ({ ...r, repo: (intake.rules as Record<string, any>[])[i]?.repo }));
  const rawJudge = shaped(hub?.judge, "hub.judge", ["agent", "model", "maxPerRun", "guardrails"]);
  const judge = rawJudge === undefined ? undefined : { agent: rawJudge.agent, model: rawJudge.model, maxPerRun: or(rawJudge.maxPerRun, 10), ...(rawJudge.guardrails === true && { guardrails: true as const }) };
  if (judge) {
    check(obj(intake), "hub.judge: needs hub.intake, as it scores intake tickets");
    check(AGENT_NAMES.includes(judge.agent), `hub.judge.agent: ${AGENT_NAMES.map((n) => `"${n}"`).join(" | ")}`);
    check(typeof judge.model === "string" && MODEL.test(judge.model), "hub.judge.model: required, the model name, e.g. sonnet");
    check(Number.isInteger(judge.maxPerRun) && judge.maxPerRun > 0 && judge.maxPerRun <= 100, "hub.judge.maxPerRun: integer 1-100");
    check(rawJudge!.guardrails === undefined || typeof rawJudge!.guardrails === "boolean", "hub.judge.guardrails: true or false");
  }
  const rawPrs = shaped(hub?.prs, "hub.prs", ["staleDays", "digestIssue"]);
  const prs = { staleDays: or(rawPrs?.staleDays, 14), digestIssue: rawPrs?.digestIssue };
  check(Number.isInteger(prs.staleDays) && prs.staleDays > 0 && prs.staleDays <= 365, "hub.prs.staleDays: integer 1-365");
  const digest = /^([^#]+)#([1-9]\d{0,9})$/.exec(typeof prs.digestIssue === "string" ? prs.digestIssue : "");
  check(prs.digestIssue === undefined || (digest && keys.includes(digest[1]!)), `hub.prs.digestIssue: "owner/name#<issue number>" for a repo in repos`);
  const gateSeconds = hub?.gateSeconds;
  const listen = hub ? /^(?:\[([0-9A-Fa-f:]+)\]|([A-Za-z0-9.-]+)):([1-9]\d{0,4})$/.exec(hub.listen === undefined ? "127.0.0.1:7420" : typeof hub.listen === "string" ? hub.listen : "") : null;
  if (hub) {
    check(listen && Number(listen[3]) <= 65535, `hub.listen: "host:port"`);
    check(hub.db === undefined || str(hub.db), "hub.db: non-empty string, a path");
  }
  const store = str(hub?.db) ? expand(hub!.db, base) : join(workspaceRoot, DB_FILE);
  const storeKey = str(hub?.db) ? "hub.db" : `<workspaceRoot>/${DB_FILE}`;
  check(!dangling(store), `${storeKey}: a symlink on its path has a missing target; create the target or use a real path`);
  check(!inside(store, join(workspaceRoot, ".intake")), `${storeKey}: must be outside <workspaceRoot>/.intake`);
  if (hub) {
    const between = (v: unknown, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max);
    const limits = shaped(hub.limits, "hub.limits", ["hopLimit", "staggerSeconds"]);
    check(between(limits?.hopLimit, 100), "hub.limits.hopLimit: integer 1-100");
    check(between(limits?.staggerSeconds, 3600), "hub.limits.staggerSeconds: integer 1-3600");
    check(gateSeconds === undefined || (Number.isInteger(gateSeconds) && gateSeconds >= 5 && gateSeconds <= 3600), "hub.gateSeconds: integer 5-3600");
    check(hub.mention === undefined || (obj(hub.mention) && Object.entries(hub.mention).every(([k, v]) => sourceSystems().includes(k) && typeof v === "string" && /^\S.{0,199}$/.test(v))), `hub.mention: object of ${sourceSystems().join(", ")} to the text that mentions you there, 1-200 characters on one line`);
  }
  const heartbeat = hub?.heartbeat;
  // The message never shows the value: the URL is a secret.
  check(heartbeat === undefined || (typeof heartbeat === "string" && /^https:\/\/\S+$/.test(heartbeat) && URL.canParse(heartbeat)), "hub.heartbeat: an https:// URL");
  const app = shaped(hub?.githubApp, "hub.githubApp", ["id", "key"]);
  if (app) {
    check(Number.isSafeInteger(app.id) && app.id > 0, "hub.githubApp.id: the App's id, a positive integer");
    check(typeof app.key === "string" && /^file:./.test(app.key), `hub.githubApp.key: "file:<path>" of the App's PEM private key`);
  }
  const notify = run?.notify;
  check(notify === undefined || (Array.isArray(notify) && notify.length > 0 && notify.every(str)), "runner.notify: non-empty array of non-empty strings, the command's argv");
  const notifyOn = run?.notifyOn;
  check(notifyOn === undefined || (Array.isArray(notifyOn) && notifyOn.every((k: unknown) => (NOTIFY_KINDS as readonly unknown[]).includes(k))), `runner.notifyOn: array of ${NOTIFY_KINDS.join(", ")}`);
  check(run?.notifyQuestion === undefined || typeof run.notifyQuestion === "boolean", "runner.notifyQuestion: true or false");
  const rawWindow = shaped(run?.startWindow, "runner.startWindow", ["hours", "days", "timezone"]);
  const startWindow = rawWindow && parseWindow(rawWindow, check);
  check(run?.releaseWaitingAfter === undefined || posInt(run.releaseWaitingAfter), "runner.releaseWaitingAfter: positive integer, in minutes");
  const sshAliases = dev?.sshAliases;
  check(sshAliases === undefined || (Array.isArray(sshAliases) && sshAliases.every((a: unknown) => typeof a === "string" && /^[A-Za-z0-9._-]{1,253}$/.test(a))), "dev.sshAliases: array of SSH host aliases, each [A-Za-z0-9._-]");
  if (errs.length) throw new Error(`invalid config:\n  ${errs.join("\n  ")}`);
  return { host: raw.host, pollIntervalMs, workspaceRoot, reposRoot, tmuxSession, maxConcurrent, maxInReview: run?.maxInReview, sessionMemoryGb, profile: top!, repos, sources, ...(obj(intake) && { intake: { enabled, ...(rules && { rules }) } }), ...(judge && { judge }), prs: { staleDays: prs.staleDays, ...(prs.digestIssue && { digestIssue: prs.digestIssue }) },
    ...(hub && { hub: { hostname: listen![1] ?? listen![2]!, port: Number(listen![3]), db: str(hub.db) ? expand(hub.db, base) : join(workspaceRoot, DB_FILE), gateMs: (gateSeconds ?? 60) * 1000, ...(hub.limits?.hopLimit !== undefined && { hopLimit: hub.limits.hopLimit }), ...(hub.limits?.staggerSeconds !== undefined && { staggerMs: hub.limits.staggerSeconds * 1000 }), ...(hub.mention !== undefined && { mention: hub.mention }), ...(heartbeat !== undefined && { heartbeat }), ...(obj(app) && { githubApp: { id: app.id, keyFile: expand(app.key.slice(5), base) } }) } }),
    ...(run && { runner: true as const }),
    ...((accept?.routedOnly === true || accept?.from === "owner") && { accept: { ...(accept.routedOnly === true && { routedOnly: true as const }), ...(accept.from === "owner" && { from: "owner" as const }) } }),
    ...(intakeSecrets && { intakeSecrets }),
    ...(obj(auth) && { agentAuth: auth }),
    ...(remote && { node: { hub: node.hub.replace(/\/$/, ""), tokenFile: expand(node.token.slice(5), base), ...(dev?.share && { share: dev.share }) } }),
    ...(notify && { notify }),
    ...(notifyOn && { notifyOn }),
    ...(run?.notifyQuestion && { notifyQuestion: true as const }),
    ...(startWindow && { startWindow }),
    ...(run?.releaseWaitingAfter && { releaseWaitingAfter: run.releaseWaitingAfter }),
    ...(sshAliases && { sshAliases }),
    mcpServers,
  };
}

export const repoDir = (cfg: Config, key: string) => join(cfg.workspaceRoot, key);
