import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AGENT_CLIS, AGENT_NAMES, AGENTS, agentLabel, agentSecrets, authName, authSource, authState, BrokenAuth, exeHelperGrants, nestedSandboxNote, type AgentName, recordedAgentConfig } from "../agents";
import { type AllowDomain, authCommand, authProfile, type AuthResolution, netProfile, pick, tmpHome, writeAuthFiles } from "../agents/agent";
import { apiKey } from "../agents/api-key";
import { repoDir, validRepo } from "../config/config";
import { forgeOf } from "../forges";
import type { Forge } from "../forges/forge";
import { findingLabels, labelAgent, labelSkills, typeFor } from "../config/profile";
import { configCache, loadSession, promptFor } from "../config/repo-config";
import { type AgentConfig, type Config, type Io, type Repo, type Session, type Source, type TaskType, type RunnerTracker, type Ticket } from "../types";
import { globRe } from "../review/merge";
import { saveType } from "../review/phases";
import { agentBranch, findBun, GIT, inDir, inRun, notOurs, ours, passLocked, put, quote, read, readIn, remove, SLOW_SECS, SYSTEMD, writableBy, write, writeRun } from "../util";
import { secretEnv, withoutTrackerSecrets } from "../trackers/registry";
import { clearParked } from "./parked";
import { checkFeedbackClone } from "./dispose";
import { historyFrame } from "./question";
import { allocatePorts, type ComposeJob, composeProject, portGrants, requireLandlock } from "./needs";

export const render = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);

/** What a claim's PR must keep to, as the claim answered it: its declared area's globs, and the other tasks' active exclusive ones; `coAuthor`, the trailer its commits carry with `commitAuthor: agent`. */
export type Bounds = { area?: string[]; taken: { task: string; paths: string[] }[]; coAuthor?: string };

/** A session clone's pre-push hook that gives the gate's `trespass` answer before the push, from the areas known at claim time; advice only, since the session controls its `.git`. */
export function prePush(base: string, { area, taken: others }: Bounds) {
  const grep = (flags: string, globs: string[]) => `grep -${flags} ${globs.map((g) => `-e ${quote(globRe(g).source.replaceAll("(?:", "(").replaceAll("\\/", "/"))}`).join(" ")}`;
  const say = (cmd: string, what: string) => `  hit=$(printf '%s\\n' "$files" | ${cmd}) && { echo ${quote(`tender: ${what}:`)} "$hit" >&2; bad=1; }`;
  return [
    "#!/bin/sh",
    "bad=0",
    "while read -r _ sha _ _; do",
    '  case $sha in *[!0]*) ;; *) continue ;; esac',
    `  files=$(git -c core.quotePath=false diff --no-renames --name-only ${quote(`refs/remotes/origin/${base}`)}..."$sha" --) && [ -n "$files" ] || continue`,
    ...(area ? [say(grep("Eiv", area), "outside this task's declared area")] : []),
    ...others.map((o) => say(grep("Ei", o.paths), `inside ${o.task}'s area`)),
    "done",
    "[ $bad = 0 ] || echo 'tender: the gate will send this PR back; push only paths in your area' >&2",
    "exit $bad",
    "",
  ].join("\n");
}

/** A session clone's prepare-commit-msg hook adding the `Co-authored-by` trailer once; advice only, like the pre-push hook. */
export const coAuthorHook = (trailer: string) => `#!/bin/sh\nexec git interpret-trailers --in-place --if-exists addIfDifferent --trailer ${quote(trailer)} "$1"\n`;

const [HOOK_HEAD, HOOK_TAIL] = coAuthorHook("").split(quote("")) as [string, string];
const isCoAuthorHook = (text: string) => text.startsWith(HOOK_HEAD) && text.endsWith(HOOK_TAIL) && /^'Co-authored-by: (?:[^'\n]|'\\'')+'$/.test(text.slice(HOOK_HEAD.length, -HOOK_TAIL.length));

function dropCoAuthorHook(wt: string, log: (s: string) => void) {
  try {
    inDir(join(wt, ".git"), (g) => {
      const text = readIn(`${g}/hooks`, "prepare-commit-msg", 4096);
      if (text !== undefined && isCoAuthorHook(text)) inDir(`${g}/hooks`, (d) => unlinkSync(`${d}/prepare-commit-msg`));
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log(`${wt}: co-author hook left in place: ${(e as Error).message}`);
  }
}

const MAX_BODY = 24_000;
// The prompt is one argv string, which Linux caps at 128 KiB.
const MAX_PROMPT_KIB = 120;

export const nonoRun = (profile: string, tenderDir: string, grants: [string, string][], quote = (s: string) => s) =>
  ["nono", "run", "--no-rollback-prompt", "--profile", quote(isAbsolute(profile) ? profile : join(tenderDir, "nono", `${profile}.json`)), ...grants.flatMap(([flag, path]) => [flag, quote(path)]), "--"];

export const nonoAuthProfile = (tenderDir: string, profile: string, auth: AuthResolution[], hosts: AllowDomain[] = []) => {
  const p = JSON.parse(readFileSync(join(tenderDir, "nono", `${profile}.json`), "utf8"));
  if (hosts.length) p.network = { ...p.network, allow_domain: [...hosts, ...(p.network?.allow_domain ?? [])] };
  return authProfile(p, auth);
};

/** `p` in a network namespace of its own with a usable loopback when `agent`, or a helper CLI in `clis`, listens on one; nono then takes no port grant. */
export const isolated = <T extends { linux?: object }>(p: T, agent: AgentName, clis: string[] = []): T => (isolationReason(agent, clis) ? { ...p, linux: { ...p.linux, isolate: { network: true, loopback: true } } } : p);
export function isolationReason(agent: AgentName, clis: string[]) {
  if (AGENTS[agent].isolate) return agent;
  const helper = clis.find((c) => AGENT_CLIS[c]?.isolate);
  return helper && `its agentClis helper ${helper}`;
}

/** Runs a command with a pty namespace of its own: the CLI of an `isolate` agent runs every shell command on a pty, and the host's `/dev/pts` would show a session your other terminals. */
export const PTY_BOX = ["unshare", "--user", "--map-current-user", "--keep-caps", "--mount", "bash", "-c", 'mount -t devpts -o newinstance,ptmxmode=0666,mode=620 devpts /dev/pts && mount --bind /dev/pts/ptmx /dev/ptmx && exec setpriv --inh-caps=-all --ambient-caps=-all "$@"', "tender-pty"];
/** Only ever inside `PTY_BOX`. */
export const PTY_GRANTS: [string, string][] = [["--allow", "/dev/pts"], ["--allow-file", "/dev/ptmx"]];

const realPath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return dirname(p) === p ? p : join(realPath(dirname(p)), basename(p));
  }
};
const nested = (a: string, b: string) => a === b || a === "/" || b === "/" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
function refuseGrants(grants: [string, string][], roots: string[], reason: string) {
  const paths = grants.filter(([, path]) => isAbsolute(path)).map(([flag, path]) => ({ flag, path, targets: [resolve(path), realPath(path)] }));
  for (const root of roots) {
    const real = realPath(root);
    for (const { flag, path, targets } of paths)
      if (targets.some((p) => nested(p, root) || nested(p, real))) throw new Error(`${flag} ${path} reaches ${root}, ${reason}`);
  }
}

const privateClis = (cfg: Config) => AGENT_NAMES.filter((n) => authSource(cfg, n).helperEnv).map((n) => AGENTS[n].binary);

/** Nono's deny misses grants inside a login directory. Check both the grant and its link target. */
export function refuseLoginGrants(home: string, grants: [string, string][], cfg: Config) {
  refuseGrants(grants, [...Object.values(AGENTS).flatMap((a) => a.loginStore?.(home) ?? []), ...cliDirs(home, privateClis(cfg))], "which no sandbox may read");
}

/** Removes the agents' login copies from `wt`'s sidecars, once its session no longer runs. */
export function dropLogins(io: Io, wt: string) {
  if (io.dry) return;
  for (const a of Object.values(AGENTS))
    try {
      a.dropLogin?.(wt);
    } catch (e) {
      io.log(`${wt}: login copy not removed: ${(e as Error).message}`);
    }
}

/** What every session profile allows before its auth, network and MCP hosts: the forge's and each agent CLI's. */
export const sessionHosts = (forge: Pick<Forge, "sessionHosts">): AllowDomain[] => [...forge.sessionHosts, ...Object.values(AGENTS).flatMap((a) => a.sessionHosts ?? [])];

/** Each repo secret's credential route; apiKey reads its file under home, and a relative path reaches any absolute one. */
export const repoSecrets = (io: Io, r: Pick<Repo, "secrets">, wt: string, nono: boolean, purpose: "primary" | "probe") =>
  Promise.all(Object.entries(r.secrets).map(([env, s]) => apiKey(env.toLowerCase(), relative(io.home, s.file), { upstream: s.url, env_var: env, ...(s.header && { inject_header: s.header }), ...(s.format && { credential_format: s.format }), endpoint_rules: [{ method: "*", path: "/**" }] }).resolve(io, { dir: wt, nono, purpose })));

/** The hosts a repo's sessions reach with any method beyond the profile's, by source: each MCP server's `domains` and `url` host, then its `agentClis`'. */
export const repoHosts = (mcpServers: Config["mcpServers"], r: Pick<Repo, "mcp" | "agentClis">): [source: string, hosts: string[]][] => [
  ...[...new Set(r.mcp)].map((n): [string, string[]] => {
    const s = mcpServers[n]!;
    return [`mcp server ${n}`, [...(s.domains ?? []), ...(s.url ? [new URL(s.url).hostname] : [])]];
  }),
  ["agentClis", r.agentClis.flatMap((c) => AGENT_CLIS[c]!.hosts)],
];

export const scopePrefix = (cfg: Config) => `tender-${createHash("sha256").update(cfg.workspaceRoot).digest("hex").slice(0, 8)}`;

/** The session's systemd user scope, prefixed per workspace; ':' is in no repo key or ticket id, so names never collide. */
export const scopeUnit = (cfg: Config, key: string, id: string) => `${scopePrefix(cfg)}:${key.replace("/", ":")}:${id}.scope`;

/** SIGKILLs the session's scope, setsid'd children included (kill-window leaves them); throws if systemd --user is unreachable. */
export const stopScope = (cfg: Config, io: Io, key: string, id: string) => (!SYSTEMD ? Promise.resolve() : killScope(io, scopeUnit(cfg, key, id)));

const killScope = (io: Io, unit: string) =>
  write(io, ["systemctl", "--user", "kill", "--signal=KILL", unit]).catch((e) => {
    if (!/ not loaded\.$/.test(e.message)) throw e;
  });

const cgroupOf = (pid: string) => {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return "";
  }
};

/** Stops this workspace's scopes that hold no pane of its tmux session; must run before any start this pass. */
export async function sweepScopes(cfg: Config, io: Io, cgroup = cgroupOf) {
  if (!SYSTEMD) return;
  // Units first: a scope listed already holds its pane's pid, so a session starting meanwhile is never taken for an orphan.
  const out = await read(io, ["systemctl", "--user", "list-units", "--type=scope", "--plain", "--no-legend", `${scopePrefix(cfg)}:*`]);
  const pids = await read(io, ["tmux", "list-panes", "-s", "-t", `=${cfg.tmuxSession}`, "-F", "#{pane_pid}"]);
  const live = new Set(pids.split("\n").filter(Boolean).map((pid) => /\/(tender-[^/]+\.scope)$/m.exec(cgroup(pid))?.[1]));
  for (const unit of out.split("\n").map((l) => l.trim().split(/\s+/)[0])) if (unit && !live.has(unit)) await killScope(io, unit);
}

// Room for tsx's `/tsx-<uid>/<pid>.pipe`, the longest socket suffix seen under a session's TMPDIR.
const SOCKET_SUFFIX = 22;

/** A warning when a socket made in `tmp` would overflow sun_path (108 bytes with its NUL). */
export const socketWarning = (tmp: string) => {
  const n = Buffer.byteLength(tmp);
  if (n + SOCKET_SUFFIX > 107) return `${tmp} is ${n} bytes, so a Unix socket a tool makes there (tsx adds ~${SOCKET_SUFFIX}) can exceed the 108-byte sun_path limit: shorten workspaceRoot`;
};

/** A session's nono grants: its clone, tmpdir and config dirs read-write, the `base` clone's objects read-only. */
export function sessionGrants(wt: string, base: string, ports: number[] = []): [string, string][] {
  const own = Object.values(AGENTS).map((a): [string, string] => ["--allow", a.home(wt)]);
  const tmp = tmpHome(wt);
  return [["--allow", wt], ["--allow-unix-socket-subtree-bind", wt], ["--allow", tmp], ["--allow-unix-socket-subtree-bind", tmp], ...own, ["--read", join(base, ".git", "objects")], ...portGrants(ports)];
}

/** Every repo's `secrets` names, which no session or tmux server may inherit from the runner's env. */
export const secretNames = (cfg: Partial<Pick<Config, "repos">>) => [...new Set(Object.values(cfg.repos ?? {}).flatMap((r) => Object.keys(r.secrets)))];
/** The runner's env without tracker, agent or `secrets` names: the tmux server's, and git reads' of a session clone. */
export const withoutSessionSecrets = (secrets: string[], env: Record<string, string | undefined> = process.env) => {
  const dropped = new Set([...agentSecrets(), ...secrets]);
  return Object.fromEntries(Object.entries(withoutTrackerSecrets(env)).filter(([k]) => !dropped.has(k)));
};

const cliDirs = (home: string, clis: string[]) => clis.flatMap((c) => AGENT_CLIS[c]!.dirs.map((d) => join(home, d)));
const pathDirs = (path = process.env.PATH ?? "") => path.split(":").filter(isAbsolute);

/** Whether the copy `exe` in PATH dir `dir`, resolving to `target`, sits where a session can write: no session is granted it. */
export function plantedExe(cfg: Config, home: string) {
  const writable = [intakeRoot(cfg)];
  for (const r of Object.values(cfg.repos)) {
    writable.push(repoDir(cfg, r.key));
    if (r.sandbox === "nono") writable.push(...cliDirs(home, r.agentClis), ...r.mcp.flatMap((n) => cfg.mcpServers[n]!.allow ?? []));
  }
  return (dir: string, exe: string, target: string) => writableBy([resolve(exe), realpathSync(dir), target], writable);
}

/** A dispatcher can run the next CLI on PATH. Never follow one planted in a session-writable directory. */
export function agentExeGrant(cfg: Config, home: string, commands: string[], path?: string) {
  const first = new Map<string, string>();
  const planted = plantedExe(cfg, home);
  const files = new Set<string>();
  const helpers = new Map<string, [string, string]>();
  const dirs = new Set(pathDirs(path));
  for (const cmd of new Set(commands)) {
    for (const dir of dirs) {
      const exe = Bun.which(cmd, { PATH: dir });
      if (!exe) continue;
      const target = realpathSync(exe);
      if (planted(dir, exe, target)) continue;
      if (!first.has(cmd)) first.set(cmd, exe);
      files.add(exe);
      files.add(target);
      for (const g of exeHelperGrants(cmd, target)) helpers.set(g.join("\0"), g);
    }
  }
  return { first, grants: [...[...files].map((f): [string, string] => ["--read-file", f]), ...helpers.values()] };
}

/** A claim's hub session token for its session's `tender` command, written by the runner: `{hub, task, token}`, empty once refused. */
export const hubTokenFile = (dir: string, id: string) => join(dir, `${id}.hubtoken`);

/** The `tender` the session runs instead of the host's: the hub commands of `src/node/session.ts` with the claim's session token. */
export const sessionShim = (bun: string, tenderDir: string) => `#!/bin/sh\nexec ${quote(bun)} --no-env-file ${quote(join(tenderDir, "src/node/session.ts"))} "$@"\n`;

/** The nono grants `sessionShim` needs: its bun, and only tender's sources, as its directory may hold the runner's token, config and .env. */
export const shimGrants = (bun: string, tenderDir: string): [string, string][] => [["--read-file", bun], ["--read", join(tenderDir, "src")]];

// nono enforces this path for https but not the port, nor any path over plain http.
const hubRule = (url: string) => {
  const u = new URL(url);
  return `${u.protocol}//${u.hostname}/v1/**`;
};

// A session that dies before its transcript leaves why: its pane's joined history, raw for the runner's `exitLines` (the blank line the script prints is the first it drops), bounded to 500 lines, room for 20 past blank rows and a key block; then status `$s`.
// From `/`, so a relative PATH entry cannot run a `tmux` the session wrote in its clone.
const exitWrite = (wt: string) => `(cd / && umask 077 && { [ -n "$TMUX_PANE" ] && tmux capture-pane -J -p -t "$TMUX_PANE" -S - | tail -n 500; echo "exit status $s"; } > ${quote(`${wt}.exit`)}) 2>/dev/null`;

/** `services`: the `<ID>.compose` dir whose project the script starts, on the host, before the agent; `hub`: the claim's session token file and the hub URL it reaches. */
export function launcher(l: Pick<Session, "agent" | "sandbox" | "path" | "model" | "effort" | "commitAuthor" | "attribution" | "mcp" | "agentClis">, wt: string, promptFile: string, unit: string, tenderDir: string, bun: string, ports: number[] = [], services?: string, systemd = SYSTEMD, hub?: { file: string; url: string }, auth?: { profile?: string; shellEnv?: string; sources?: AuthResolution[]; secrets?: string[]; source?: string; bin?: boolean }, exeGrant: [string, string][] = []) {
  const prompt = `"$(cat ${quote(promptFile)})"`;
  const nono = l.sandbox === "nono";
  const tmp = tmpHome(wt);
  const hubGrants: [string, string][] = hub ? [...shimGrants(bun, tenderDir), ["--read-file", hub.file], ["--allow-domain", hubRule(hub.url)]] : [];
  const wrap = nono ? nonoRun(auth?.profile ?? `tender-${l.agent}`, tenderDir, [...exeGrant, ...sessionGrants(wt, l.path, ports), ...hubGrants], quote) : [];
  const ownPty = nono && !!isolationReason(l.agent, l.agentClis);
  // Both or neither, so a host that cannot make the namespace never grants its own terminals.
  const pty = ownPty ? `pty=(${PTY_BOX.map(quote).join(" ")}) ptys=(${PTY_GRANTS.flat().map(quote).join(" ")})\n"\${pty[@]}" true 2>/dev/null || pty=() ptys=()\n` : "";
  const boxed = ownPty ? ['"${pty[@]}"', ...wrap.slice(0, -1), '"${ptys[@]}"', "--"] : wrap;
  const [env, cmd] = AGENTS[l.agent].launch(quote(wt), prompt, nono, { ...l, clone: wt, source: auth?.source });
  // A private XDG cache by default: the host's ~/.cache stays out of the sandbox unless a repo's agentClis grants a dir in it.
  const forgeEnv = Object.entries(forgeOf().sessionEnv(wt, nono)).map(([k, v]) => `${k}=${quote(v)}`).join(" ");
  // Without it nono asks which denied paths to grant once the agent exits, so the window of a dead session never closes.
  const quiet = nono ? "NONO_NO_SAVE_PROMPT=1 " : "";
  const box = `unset ${agentSecrets().join(" ")}\nexport ${quiet}${forgeEnv && `${forgeEnv} `}XDG_CACHE_HOME=${quote(join(tmp, "cache"))} NPM_CONFIG_CACHE=${quote(join(tmp, "cache", "npm"))}\n`;
  // systemd 258+ expands $$ and ${VAR} in a scope's argv (prompt, Stop hook); the flag exists only since 254. Dropped only when help works and lacks it.
  const expand = !systemd ? "" : `expand=--expand-environment=no; if help=$(systemd-run --help 2>/dev/null) && [[ $help != *--expand-environment=* ]]; then expand=; fi\n`;
  const scope = !systemd ? [] : ["systemd-run", "--user", "--scope", "--quiet", "--collect", "$expand", "--unit", quote(unit), "--"];
  const vars = ports.length ? `export ${ports.map((p, i) => `TENDER_PORT_${i}=${p}`).join(" ")}\n` : "";
  // Set inside the sandbox only: the outer script must never run a `nono` or `systemd-run` the agent left in its writable bin.
  const shim = hub || auth?.bin ? ["env", ...(hub ? [quote(`TENDER_SESSION=${hub.file}`)] : []), `${quote(`PATH=${join(tmp, "bin")}:`)}"$PATH"`] : [];
  const name = quote(`Tender ${agentLabel(l.agent, l.model)}`);
  // The host's identity is read from `/` outside the sandbox so the clone's own config cannot set it; a host with none commits as tender.
  const hostIdentity = (role: "AUTHOR" | "COMMITTER") => `GIT_${role}_NAME="\${GIT_${role}_NAME:-$(cd / && git config user.name || echo ${name})}" GIT_${role}_EMAIL="\${GIT_${role}_EMAIL:-$(cd / && git config user.email || echo tender@tender.invalid)}"`;
  const author = `export ${l.commitAuthor === "agent" ? `GIT_AUTHOR_NAME=${name} GIT_AUTHOR_EMAIL=tender@tender.invalid` : hostIdentity("AUTHOR")} ${hostIdentity("COMMITTER")}\n`;
  // From `/`, so bun reads no bunfig.toml or .env the agent wrote in the clone.
  const up = services ? `(cd / && exec ${quote(bun)} --no-env-file ${quote(join(tenderDir, "src/session/needs.ts"))} ${quote(services)}) || exit 1\n` : "";
  const command = authCommand(auth?.sources ?? [], cmd, quote);
  // A bash inside the scope writes it once the agent returns, so the pane's process stays the scope's and a hang-up writes nothing; the trap covers failures before the `exec`, which a hang-up's status 0 is not.
  const exitWriter = ["bash", "-c", quote(`"$@"; s=$?; ${exitWrite(wt)}; exit $s`), "tender-session"];
  return `#!/usr/bin/env bash\ntrap ${quote(`s=$?; ((s)) && ${exitWrite(wt)}`)} EXIT\necho\ncd ${quote(wt)} || exit 1\nunset ${[...secretEnv(), ...(auth?.secrets ?? [])].join(" ")}\n${up}export TMPDIR=${quote(tmp)} TMP=${quote(tmp)} TEMP=${quote(tmp)}\n${vars}${box}${auth?.shellEnv ?? ""}${env}\n${author}${expand}${pty}exec ${[...scope, ...exitWriter, ...boxed, ...shim, ...command].join(" ")}\n`;
}

/** Kills the session's scope, then its window, as for a canceled ticket; drops it from `wins`. */
export async function stopSession(cfg: Config, io: Io, key: string, id: string, wins: Map<string, string>) {
  await stopScope(cfg, io, key, id);
  const w = wins.get(winName(key, id));
  // Killing the scope usually closes the window first.
  if (w)
    await write(io, ["tmux", "kill-window", "-t", w]).catch((e) => {
      if (!/can't find window/.test(e.message)) throw e;
    });
  wins.delete(winName(key, id));
  dropLogins(io, join(repoDir(cfg, key), id));
}

// Only tmux's own "no server" or "no session" answer proves there is no window; a timeout or any other error does not.
export const NO_SESSION = /^(can't find session|no server running on |error connecting to .* \(No such file or directory\))/;

// Live session windows in one repo, or in any repo, configured or not (one dropped from repos still runs): read from `wins` each time, so a start or stop counts at once.
export const running = (wins: Map<string, string>, key?: string) => [...wins.keys()].map((n) => n.slice(0, n.lastIndexOf("/"))).filter((k) => (key === undefined ? validRepo(k) : k === key)).length;
/** Where a runner keeps one dir per intake attempt in flight, `T-<n>.<attempt>`, with its sandboxes; a `resume` beside it counts them too. */
export const intakeRoot = (cfg: Config) => join(cfg.workspaceRoot, ".intake");
export const INTAKE_ATTEMPT = /^T-\d+\.\d+$/;
/** The record a runner writes into each attempt dir it makes; its sweep removes only dirs that hold one. */
export const INTAKE_OWNER = ".tender-attempt";
/** Whether the intake root is a real dir or absent: no attempt is made, counted or swept through a symlink. */
export const intakeRootOk = (cfg: Config) => lstatSync(intakeRoot(cfg), { throwIfNoEntry: false })?.isDirectory() ?? true;
/** Whether this runner takes intake work: not with `runner.accept`, as intake runs and judge tasks are unrouted and have no human author, nor with an agent source whose login the hub holds, which serves no judge (judge and intake tasks are claimed alike). */
export const takesIntake = (cfg: Config) => !cfg.accept && !AGENT_NAMES.some((n) => authSource(cfg, n).broker);
/** Intake runs in flight on this host, each holding one of its `maxConcurrent` slots. */
export const intakeRuns = (cfg: Config) => {
  if (!takesIntake(cfg)) return 0;
  if (!intakeRootOk(cfg)) return 0;
  try {
    return readdirSync(intakeRoot(cfg)).filter((f) => INTAKE_ATTEMPT.test(f)).length;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
};
export const hasRoom = (cfg: Config, wins: Map<string, string>, key: string, inFlight = intakeRuns(cfg)) => running(wins) + inFlight < cfg.maxConcurrent && running(wins, key) < (cfg.repos[key]!.maxConcurrent ?? Infinity);

/** Window ids by name; `activity` is each window's last pane output in epoch seconds, as the tmux server saw it; `listed` only if every row parsed; `absent` when tmux confirmed there is no session. */
export async function windows(cfg: Config, io: Io, secs?: number) {
  const r = await io.run(["tmux", "list-windows", "-t", `=${cfg.tmuxSession}`, "-F", "#{window_id} #{window_activity} #{window_name}"], undefined, secs);
  const m = new Map<string, string>();
  const activity = new Map<string, number>();
  let listed = r.code === 0;
  for (const l of listed ? r.out.split("\n").filter(Boolean) : []) {
    const [, id, at, name] = /^(@\d+) (\S*) (.*)$/.exec(l) ?? [];
    if (name === undefined) {
      listed = false;
      continue;
    }
    m.set(name, id!);
    activity.set(name, /^\d+$/.test(at!) ? Number(at) : NaN);
  }
  return Object.assign(m, { listed, activity, absent: r.code !== 0 && NO_SESSION.test(r.err.trim()) });
}

export const winName = (key: string, id: string) => `${key}/${id}`;

/** Clones every allowlisted repo that has no clone yet and still resolves to itself; a failure is logged and retried at its next start. */
export async function cloneAll(cfg: Config, io: Io) {
  for (const r of Object.values(cfg.repos)) await cloned(cfg, io, r).catch((e) => io.log(`clone ${r.key} failed: ${e.message}`));
}

/** Clones `r` if it has no clone yet; false, not cloned, if GitHub now resolves it to another repo (logged by `canonical`). */
export async function cloned(cfg: Config, io: Io, r: Repo) {
  const name = existsSync(r.path) ? r.key : await forgeOf(r.key).canonical(io, r.key, true);
  if (!name) throw new Error(`${r.key}: GitHub lookup failed`);
  if (!forgeOf(r.key).sameRepo(name, r.key)) return false;
  await ensureClone(cfg, io, r);
  return true;
}

// Clone beside the target and rename, so an interrupted clone never looks finished; never deletes anything.
async function ensureClone(cfg: Config, io: Io, r: Repo) {
  if (existsSync(r.path)) {
    const real = realpathSync(r.path);
    const git = await io.run([...GIT, "-C", r.path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    // Also rejects a subdirectory or linked worktree of another clone, which would share its .git.
    if (git.code !== 0 || git.out.trim() !== join(real, ".git")) throw new Error(`${r.path} is not the top of its own git clone (interrupted clone, subdirectory or worktree?); fix or remove it by hand`);
    const twin = Object.values(cfg.repos).find((o) => o !== r && existsSync(o.path) && realpathSync(o.path) === real);
    if (twin) throw new Error(`${r.path} is the same clone as ${twin.key}'s path`);
    return;
  }
  const tmp = `${r.path}.tmp-${process.pid}-${Date.now()}`;
  await forgeOf(r.key).clone(io, r.key, tmp);
  io.log(`${io.dry ? "dry: " : ""}mv ${tmp} ${r.path}`);
  if (!io.dry) renameSync(tmp, r.path);
}

async function fetchBranch(io: Io, r: Pick<Session, "key" | "path">, branch: string) {
  const tip = `refs/remotes/origin/${branch}`;
  await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "fetch", "-q", "origin", `+refs/heads/${branch}:${tip}`], undefined, SLOW_SECS);
  return io.dry ? undefined : (await ours("git", read(io, [...GIT, "-C", r.path, "rev-parse", "--verify", tip]))).trim();
}

const NO_LFS = ["-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];

// Shares the base clone's objects (--shared): the session never writes the base, and tender never prunes it (maintenance.auto=false, gc.pruneExpire=never).
export async function cloneSession(io: Io, r: Session, wt: string, branch: string, pushed = false, fetched?: string) {
  const url = (await ours("git", read(io, [...GIT, "-C", r.path, "remote", "get-url", "origin"]))).trim();
  const base = `refs/remotes/origin/${r.baseBranch}`;
  await ours("git", write(io, [...GIT, "-C", r.path, "config", "gc.pruneExpire", "never"]));
  // A feedback round on a runner without the clone goes on from the branch its PR was pushed with.
  const tip = `refs/remotes/origin/${branch}`;
  const from = pushed ? (fetched ?? (await fetchBranch(io, r, branch))) : undefined;
  // Built beside wt and renamed, so a failed step never leaves a half-made clone to reuse; nothing else writes <ID>.tmp.
  const tmp = `${wt}.tmp`;
  if (!io.dry) rmSync(tmp, { recursive: true, force: true });
  try {
    // file:// only for this copy of tender's own clone; the session clone then pushes to the real origin.
    await write(io, [...GIT, "-c", "protocol.file.allow=always", "-c", "advice.detachedHead=false", "clone", "-q", "--shared", "--revision", base, "--", r.path, tmp], undefined, SLOW_SECS);
    for (const a of [["remote", "set-url", "origin", url], ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], ["config", "remote.origin.tagOpt", "--no-tags"], ["update-ref", base, "HEAD"]]) await ours("git", write(io, [...GIT, "-C", tmp, ...a]));
    if (from) await ours("git", write(io, [...GIT, "-C", tmp, "update-ref", tip, from]));
    // The pushed branch's own .lfsconfig names the server a git-lfs filter would call from this host.
    await write(io, [...GIT, ...(from ? NO_LFS : []), "-C", tmp, "switch", "-q", "-c", branch, ...(from ? [from] : [])], undefined, SLOW_SECS);
  } catch (e) {
    if (!io.dry) rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  io.log(`${io.dry ? "dry: " : ""}mv ${tmp} ${wt}`);
  if (!io.dry) renameSync(tmp, wt);
}

// The whole config, so a type that switches provider never inherits the repo's model or effort.
const withAgent = (r: Session, a?: AgentConfig): Session => (a ? { ...r, agent: a.name, model: a.model, effort: a.effort } : r);

/** Starts a session for `t`; false, with one comment per commit, when the repo's config on its base branch is invalid; throws `BrokenAuth` when its agent's credential is broken or paused here. */
export async function start(cfg: Config, s: Source, host: Repo, t: Ticket, tr: RunnerTracker, io: Io, tenderDir: string, bounds: Bounds | undefined, held: Held, feedback?: string, notes?: string, after?: number) {
  const dir = repoDir(cfg, host.key);
  await ensureClone(cfg, io, host);
  // Can be slow after downtime; per-poll fetches keep the 60 s default so one hang cannot stall a pass.
  const r = await loadSession(io, host, SLOW_SECS);
  if (!r) {
    const { sha } = configCache.get(host.key)!;
    const marker = join(cfg.workspaceRoot, ".invalid-config", host.key);
    if (existsSync(marker) && readFileSync(marker, "utf8") === sha) return false;
    // Marked before posting: a crash loses the comment rather than repeating it; a failed post is retried.
    put(io, marker, sha);
    try {
      await tr.comment(t, `not started: ${host.key}'s .tender/ at ${sha.slice(0, 12)} is invalid; run \`bun tender.ts check <repo> --config <tender.json>\` for details`);
    } catch (e) {
      remove(io, marker);
      throw e;
    }
    return false;
  }
  const body = t.body.length > MAX_BODY ? `${t.body.slice(0, MAX_BODY)}\n[truncated: read the full ticket at its URL]` : t.body;
  const type = typeFor(r.types, t.labels);
  const typed = withAgent(r, type.agent);
  const picked = labelAgent({ name: typed.agent, model: typed.model, effort: typed.effort }, t.labels);
  const { skills, ignored: ignoredSkills } = labelSkills(t.labels, r.skills);
  const ses = withAgent(r, picked.agent);
  const auth = authState(cfg, io, ses.agent, host.sandbox === "nono");
  if (auth.status === "broken" || auth.status === "paused") throw new BrokenAuth(ses.agent, auth.reason!, auth.until);
  const cs = await tr.comments(t, 0);
  const rerun = existsSync(join(dir, t.id)) || !!t.attempted;
  const history = rerun ? historyFrame(cs, t.id) : undefined;
  // Past every comment read here, so none is re-sent as a message; a round's start past those it carries, so one made while it waited still is.
  const seen = after ?? cs.reduce((m, c) => Math.max(m, c.seq ?? 0), 0);
  const note = feedback !== undefined ? RELAUNCH : history ? RESTART : "";
  await launch(cfg, io, ses, t.id, ({ sandbox = "", ...vars }) => render(note, vars) + render(promptFor(type, { mirror: t.hub?.phases && type.mirrorPhases ? MIRROR : NO_MIRROR, filing: t.hub?.filing ? filing(r.types) : NO_FILING, skills: skillNote(skills), sandbox }, { attribution: ses.attribution }), { ...vars, title: t.title, body, url: t.url }), tenderDir, held, s.name, type, history, seen, feedback, bounds, notes);
  io.event?.("start", host.key, t.id, { agent: ses.agent, model: ses.model, effort: ses.effort, source: s.name, type: type.name });
  const ignored = `agent-model/agent-effort label ignored (${picked.error}); started with the ${type.name} type's agent`;
  // A feedback round's ticket stays In Review.
  if (feedback === undefined) await claim(io, tr, join(dir, `${t.id}.claim`), t).catch((e) => io.log(`${t.id}: claim failed, session left running and the claim retried next poll: ${e.message}`));
  if (picked.error) await tr.comment(t, ignored).catch((e) => io.log(`${t.id}: label comment failed: ${e.message}`));
  if (ignoredSkills.length) {
    const detail = ignoredSkills.map((x) => `${x.name.replace(/[\r\n\p{Cc}]+/gu, " ").trim() || "(empty)"}: ${x.reason}`).join("; ");
    await tr.comment(t, `skill label ignored (${detail})`).catch((e) => io.log(`${t.id}: skill label comment failed: ${e.message}`));
  }
  return true;
}

const skillNote = (skills: string[]) => (skills.length ? `The ticket's labels ask you to load these skills before you start: ${skills.join(", ")}. If one is not available, say so in the PR body and carry on.` : "");

const MIRROR = "A tool outside this session mirrors each phase as a sub-ticket of {{id}}, as history only.\nIt is not a gate: never wait for it, and do not touch the tracker yourself. ";
const NO_MIRROR = "It is progress only: nothing mirrors it to the tracker; do not touch the tracker yourself. ";
const filing = (types: TaskType[]) => {
  const names = Object.keys(findingLabels(types)).map((n) => `\`${n}\``);
  const typed = names.length ? `Set an entry's optional \`type\` to the kind of problem it is, one of ${names.join(", ")},\nand its ticket gets that type's label where the tracker supports it; leave \`type\` out when none fits. ` : "";
  return `A tool outside this session files each one once as a new ticket\nand links them from {{id}}; nobody works on them automatically. ${typed}`;
};
const NO_FILING = "Nothing files them as tickets; the file is the record a human reads. ";
const HUB = "The `tender` command in this session reaches the coordination hub for {{id}} only, while this claim holds: `tender task show`, `tender task status <text>`, `tender msg <kind> <body>`, `tender msg ls`, `tender asks`, `tender ask <question>` (the same as writing `.tender/run/question.md`), `tender artifact <kind> <json>`, and `tender task new <repo> <title> --body <text>` to propose a follow-up task under {{id}} (refused when {{id}} is itself a follow-up or a planning task). The `.tender/run/` files below stay the way to report phases and findings and open the PR.\n\n";

const RESTART = "You are restarting ticket {{id}}: an earlier session worked on it. Before changing anything, read `.tender/run/history.md` and the rest of `.tender/run/`, `git status`, `git log origin/{{base}}..HEAD`, `origin/{{branch}}` after `git fetch origin` (continue from it if it holds earlier work) and the PR for branch {{branch}} (" + forgeOf().prLookup + ") if there is one, then do the task below from where it stands.\n\n";

const CONTINUE = "You are taking ticket {{id}} back after a human worked on it outside tender. Before changing anything, read `git status`, `git log origin/{{base}}..HEAD`, the PR for branch {{branch}} (" + forgeOf().prLookup + ") if there is one, and `.tender/run/`, then finish the task below from where it stands. Open the PR by writing `.tender/run/pr.md` (first line the title, the rest the body); " + forgeOf().noPrCreate + ".\n\n";

const RELAUNCH = "Your PR for ticket {{id}} has new feedback. Before changing anything, read `.tender/run/feedback.md`, `.tender/run/notes.md` if present, `git status`, `git log origin/{{base}}..HEAD` and the PR for branch {{branch}} (" + forgeOf().prLookup + "), then address the feedback, push, update `.tender/run/handoff.md`, and as your last step write `.tender/run/pr.md` again (the PR keeps its title and body): that ends this round. The original task follows.\n\n";

const ANSWERED = "You are continuing ticket {{id}}. An earlier session asked a question and was stopped while it waited. Its question is now answered: before changing anything, read `.tender/run/answer.md` (the question, then the operator's answer), the rest of `.tender/run/`, `git status` and `git log origin/{{base}}..HEAD`. The clone is as that session left it, with its uncommitted work. The answer is to the question asked before the stop, so do not ask it again: where the task below says to ask or to wait for an answer or an approval, this is that answer. If it answers a plan you asked to have approved, the plan is in `.tender/run/plan.md`; go on with the step that acts on the answer. Then finish the task from where it stands.\n\n";

/** Starts a new session in `<ID>`'s existing clone after a hand-off, with the original prompt behind a continue note; `mint` runs once the checks pass, `held` opens its window, as at a start. With `reviewing` true (its PR is in review) it only ends the hand-off. */
export const resume = (cfg: Config, io: Io, target: { key: string; id: string }, tenderDir: string, held: Held, mint?: () => Promise<unknown>, reviewing?: () => Promise<boolean>) => passLocked(cfg, io.log, () => resumeLocked(cfg, io, target, tenderDir, held, mint, reviewing));

async function resumeLocked(cfg: Config, io: Io, { key, id }: { key: string; id: string }, tenderDir: string, held: Held, mint?: () => Promise<unknown>, reviewing?: () => Promise<boolean>) {
  const dir = repoDir(cfg, key);
  const host = Object.hasOwn(cfg.repos, key) ? cfg.repos[key]! : undefined;
  if (!host) throw new Error(`${key} is not in tender.json`);
  if (!handedOff(dir, id)) throw new Error(setAside(dir, id) ? `${key}/${id} waits for the answer to its question: reply on the ticket or run \`tender asks answer <n> <answer>\`, and it starts again by itself` : `${key}/${id} is not handed off`);
  if (existsSync(join(dir, `${id}.ended`))) throw new Error(`${key}/${id} ended (canceled or reassigned) while handed off; not resumed`);
  const wins = await windows(cfg, io);
  if (!wins.listed) throw new Error("tmux windows unknown; not resumed");
  if (wins.has(winName(key, id))) throw new Error(`${key}/${id} already has a tmux window`);
  if (await reviewing?.()) return remove(io, join(dir, `${id}.handoff`));
  if (!hasRoom(cfg, wins, key)) throw new Error(`${key}/${id}: no free session slot (runner.maxConcurrent, or the repo's maxConcurrent); not resumed`);
  await again(cfg, io, host, id, CONTINUE, tenderDir, held, mint);
  remove(io, join(dir, `${id}.handoff`));
}

/** Starts a new session in the clone of one stopped while its question waited, its answer already in answer.md; the caller holds the pass lock and has a free slot. */
export const restart = (cfg: Config, io: Io, host: Repo, id: string, tenderDir: string, held: Held, mint: () => Promise<unknown>) => again(cfg, io, host, id, ANSWERED, tenderDir, held, mint);

async function again(cfg: Config, io: Io, host: Repo, id: string, note: string, tenderDir: string, held: Held, mint?: () => Promise<unknown>) {
  const r = await loadSession(io, host, SLOW_SECS);
  if (!r) throw new Error(`${host.key}'s .tender/ on its base branch is invalid; run \`bun tender.ts check <repo> --config <tender.json>\` for details`);
  await mint?.();
  const dir = repoDir(cfg, r.key);
  const old = readFileSync(join(dir, `${id}.prompt.md`), "utf8");
  await launch(cfg, io, withAgent(r, recordedAgentConfig(dir, id)), id, (vars) => {
    const notes = [CONTINUE, RELAUNCH, ANSWERED, HUB].map((n) => render(n, vars));
    let task = old;
    let head: string | undefined;
    while ((head = notes.find((n) => task.startsWith(n)))) task = task.slice(head.length);
    return render(note, vars) + task;
  }, tenderDir, held);
}

export const handedOff = (dir: string, id: string) => existsSync(join(dir, `${id}.handoff`));
export const waitingFile = (dir: string, id: string) => join(dir, `${id}.waiting`);
/** No window, but the claim is still this node's: handed off, or stopped while its question waits. */
export const setAside = (dir: string, id: string) => handedOff(dir, id) || existsSync(waitingFile(dir, id));

/** Opens the session's window through `open` only while its hub claim still holds; false when it no longer does. */
export type Held = (open: () => Promise<unknown>) => Promise<boolean>;

// A start that fails at any step leaves no login copy in the sidecar.
async function launch(...a: Parameters<typeof seedAndOpen>) {
  const [cfg, io, r, id] = a;
  try {
    await seedAndOpen(...a);
  } catch (e) {
    dropLogins(io, join(repoDir(cfg, r.key), id));
    throw e;
  }
}

// `source` marks a fresh start (owner, end markers, message cursor, `history`, `notes`, `<ID>.claim`); `bounds` become the pre-push hook; `held` opens the window.
async function seedAndOpen(cfg: Config, io: Io, r: Session, id: string, prompt: (vars: Record<string, string>) => string, tenderDir: string, held: Held, source?: string, type?: TaskType, history?: string, seen = 0, feedback?: string, bounds?: Bounds, notes?: string) {
  const dir = repoDir(cfg, r.key);
  const wt = join(dir, id);
  const branch = agentBranch(id);
  const promptFile = join(dir, `${id}.prompt.md`);
  const script = join(dir, `${id}.sh`);
  const nono = r.sandbox === "nono";
  const { grants, first } = nono ? agentExeGrant(cfg, io.home, [...AGENT_NAMES.map((a) => AGENTS[a].binary), ...r.agentClis]) : { grants: [], first: new Map<string, string>() };
  const told = prompt({ id, branch, base: r.baseBranch, verify: "the project's checks (find how they run: README, CI config, package or build files)", repo: r.key, owner: r.key.slice(0, r.key.indexOf("/")), sandbox: nestedSandboxNote(first) });
  const kib = Buffer.byteLength(told) / 1024;
  if (kib > MAX_PROMPT_KIB) throw new Error(`${id}: prompt is ${Math.ceil(kib)} KiB, over ${MAX_PROMPT_KIB} KiB`);
  const auth: Partial<Record<AgentName, AuthResolution>> = {};
  const helpers = new Map<string, Record<string, string>>();
  for (const n of AGENT_NAMES) {
    const source = authSource(cfg, n);
    const { binary, home } = AGENTS[n];
    const dir = home(wt);
    const listed = r.agentClis.includes(binary);
    auth[n] = await notOurs(source.resolve(io, { dir, nono, purpose: n === r.agent ? "primary" : "helper", listed }));
    if (nono && listed && source.helperEnv) helpers.set(binary, source.helperEnv(dir));
  }
  const secrets = await notOurs(repoSecrets(io, r, wt, nono, "primary"));
  const needsFile = join(dir, `${id}.needs`);
  // A fresh start gets new ports; a resume keeps the ones its session already had.
  if (source !== undefined) remove(io, needsFile);
  const want = type?.needs;
  const needs: { ports: number[]; compose?: string } | undefined = source === undefined ? (existsSync(needsFile) ? JSON.parse(readFileSync(needsFile, "utf8")) : undefined) : want && { ports: allocatePorts(cfg, want.ports), ...(want.compose && { compose: want.compose }) };
  if (needs?.compose && !r.types.some((t) => t.needs?.compose === needs.compose)) {
    io.log(`${id}: services not started from ${needs.compose}: no task type declares it any more`);
    delete needs.compose;
  }
  const ports = needs?.ports ?? [];
  if (ports.length && nono) {
    const reason = isolationReason(r.agent, r.agentClis);
    if (reason) throw new Error(`${id}: ${reason} runs in a network namespace of its own, where nono grants no ports, so its task type cannot take needs.ports`);
    requireLandlock();
  }
  if (needs?.compose && !r.baseSha) throw new Error(`${id}: no base commit to read ${needs.compose} from`);
  const mcp = Object.fromEntries(r.mcp.map((n) => [n, cfg.mcpServers[n]!]));
  const servers = Object.values(mcp);
  const mcpFile = `${wt}.mcp.json`;
  if (nono) {
    for (const path of new Set(cliDirs(io.home, r.agentClis.filter((c) => !helpers.has(c))))) {
      if (existsSync(path) && statSync(path).isDirectory()) grants.push(["--allow", path]);
    }
    if (servers.length) grants.push(["--read-file", mcpFile]);
    for (const s of servers) {
      const exe = s.command && Bun.which(s.command, { PATH: pathDirs().join(":") });
      if (exe) grants.push(["--read-file", exe]);
      for (const p of s.read ?? []) grants.push(["--read", p]);
      for (const p of s.allow ?? []) grants.push(["--allow", p]);
    }
    if (privateClis(cfg).length) refuseGrants(grants.filter(([, path]) => path !== mcpFile), [...Object.keys(cfg.repos).map((key) => repoDir(cfg, key)), intakeRoot(cfg)], "which holds private sessions");
    refuseLoginGrants(io.home, [...grants, ...sessionGrants(wt, r.path, ports)], cfg);
  }
  let bun = needs?.compose ? findBun([cfg.workspaceRoot]) : "";
  // No window means any scope left under this name is a stale session, still writing the clone it is about to share.
  await stopScope(cfg, io, r.key, id);
  const long = socketWarning(tmpHome(wt));
  if (long) io.log(long);
  io.log(`${io.dry ? "dry: " : ""}mkdir ${tmpHome(wt)}`);
  if (!io.dry) {
    await rm(tmpHome(wt), { recursive: true, force: true });
    mkdirSync(join(tmpHome(wt), "cache"), { recursive: true, mode: 0o700 });
  }
  helpers.delete(AGENTS[r.agent].binary);
  for (const [name, env] of helpers) {
    const bin = join(tmpHome(wt), "bin");
    if (bin.includes(":")) throw new Error(`${bin}: a PATH directory cannot contain ':'`);
    if (!io.dry) mkdirSync(bin, { recursive: true, mode: 0o700 });
    const exe = first.get(name);
    const vars = Object.entries(env).map(([k, v]) => quote(`${k}=${v}`)).join(" ");
    const run = exe ? `export ${vars}\nexec ${quote(exe)} "$@"` : `echo '${name}: not found on PATH' >&2\nexit 127`;
    put(io, join(bin, name), `#!/bin/sh\n${run}\n`, 0o700);
  }
  let hub: { file: string; url: string } | undefined;
  const hubFile = hubTokenFile(dir, id);
  if (cfg.node && !cfg.node.local)
    try {
      const st = statSync(hubFile, { throwIfNoEntry: false });
      if (st?.isFile() && st.size) {
        if (Buffer.byteLength(render(HUB, { id }) + told) / 1024 > MAX_PROMPT_KIB) throw new Error(`its note would take the prompt over ${MAX_PROMPT_KIB} KiB`);
        bun ||= findBun([cfg.workspaceRoot]);
        put(io, join(tmpHome(wt), "bin", "tender"), sessionShim(bun, tenderDir), 0o755);
        hub = { file: hubFile, url: cfg.node!.hub };
      }
    } catch (e) {
      io.log(`${id}: no session \`tender\` command, so it uses the run files: ${(e as Error).message}`);
    }
  const text = (hub ? render(HUB, { id }) : "") + told;
  // A round starts from the pushed branch the reviewer saw; before replacing a kept clone, check it read-only for commits never pushed.
  let from: string | undefined;
  if (feedback !== undefined && existsSync(wt)) {
    from = await fetchBranch(io, r, branch);
    await checkFeedbackClone(io, r, wt, branch, tenderDir, secretNames(cfg), [r.baseSha, from]);
    io.log(`${io.dry ? "dry: " : ""}rm -rf ${wt}`);
    if (!io.dry) await rm(wt, { recursive: true, force: true });
  }
  const fresh = !existsSync(wt);
  if (!fresh) io.log(`reuse ${wt}`);
  else {
    remove(io, join(dir, `${id}.pushed`));
    remove(io, join(dir, `${id}.phases.json`));
    remove(io, join(dir, `${id}.phase-times.json`));
    await cloneSession(io, r, wt, branch, feedback !== undefined, from);
  }
  // After the clone: a lone `<ID>.source` would route a non-repo-native ticket to this repo with nothing to clean it up.
  if (source !== undefined) {
    put(io, join(dir, `${id}.source`), source);
    remove(io, join(dir, `${id}.ended`));
    remove(io, join(dir, `${id}.kept`));
    remove(io, join(dir, `${id}.closed`));
    remove(io, join(dir, `${id}.question`));
    remove(io, join(dir, `${id}.unposted`));
    remove(io, join(dir, `${id}.resumed`));
    remove(io, waitingFile(dir, id));
    clearParked(io, dir, id);
    remove(io, join(dir, `${id}.prfile`));
    put(io, join(dir, `${id}.steer`), JSON.stringify({ seq: seen }));
  }
  put(io, join(dir, `${id}.agent`), r.model || r.effort ? JSON.stringify({ name: r.agent, model: r.model, effort: r.effort }) : r.agent);
  if (type) saveType(io, join(dir, `${id}.type`), type, r.types);
  if (needs) put(io, needsFile, JSON.stringify(needs));
  const services = needs?.compose ? join(dir, `${id}.compose`) : undefined;
  if (services) put(io, join(services, "job.json"), JSON.stringify({ project: composeProject(cfg, r.key, id), repo: r.path, sha: r.baseSha!, file: needs!.compose!, ports, critical: r.criticalPaths } satisfies ComposeJob));
  const root = existsSync(wt) ? realpathSync(wt) : wt;
  // Reverse registry order keeps the seed order that dry runs print and a failed seed leaves behind.
  for (const n of [...AGENT_NAMES].reverse()) {
    // Off the event loop, as the last session filled it; the seed's own delete then finds nothing.
    if (!io.dry && (nono || n === r.agent)) await rm(AGENTS[n].home(wt), { recursive: true, force: true });
    AGENTS[n].seed(io, wt, root, { primary: n === r.agent, nono, mcp });
    if (!io.dry) writeAuthFiles(auth[n]!, root);
  }
  io.log(`${io.dry ? "dry: " : ""}write ${join(wt, ".tender", "run", ".gitignore")}`);
  if (source !== undefined && history) io.log(`${io.dry ? "dry: " : ""}write ${join(wt, ".tender", "run", "history.md")}`);
  if (source !== undefined && notes) io.log(`${io.dry ? "dry: " : ""}write ${join(wt, ".tender", "run", "notes.md")}`);
  if (feedback !== undefined) io.log(`${io.dry ? "dry: " : ""}write ${join(wt, ".tender", "run", "feedback.md")}`);
  if (!io.dry) {
    mkdirSync(join(wt, ".tender"), { recursive: true });
    inDir(join(wt, ".tender"), (d) => mkdirSync(`${d}/run`, { recursive: true }));
    // Unlink + exclusive create: never write through a symlink or hardlink the agent left there.
    inRun(wt, (d) => (rmSync(`${d}/.gitignore`, { force: true }), writeFileSync(`${d}/.gitignore`, "*\n", { flag: "wx" })));
    // The last run's question was never asked by this session; its answer would be delivered to it.
    if (source !== undefined) inRun(wt, (d) => ["question.md", "answer.md", "message.md", "history.md", "notes.md", "handoff.md", "pr.md", "feedback.md"].forEach((f) => rmSync(`${d}/${f}`, { recursive: true, force: true })));
    if (source !== undefined && history) writeRun(wt, "history.md", history);
    if (source !== undefined && notes) writeRun(wt, "notes.md", notes);
    if (feedback !== undefined) writeRun(wt, "feedback.md", feedback);
  }
  if (bounds) {
    io.log(`${io.dry ? "dry: " : ""}write ${join(wt, ".git", "hooks", "pre-push")}`);
    try {
      // A reused clone's .git is the last session's, so pinned like .tender/run.
      const hooks: [string, string | undefined][] = [["pre-push", prePush(r.baseBranch, bounds)], ["prepare-commit-msg", r.commitAuthor === "agent" && bounds.coAuthor ? coAuthorHook(bounds.coAuthor) : undefined]];
      if (!io.dry) inDir(join(wt, ".git"), (g) => (mkdirSync(`${g}/hooks`, { recursive: true }), inDir(`${g}/hooks`, (d) => hooks.forEach(([name, text]) => (rmSync(`${d}/${name}`, { recursive: true, force: true }), text && writeFileSync(`${d}/${name}`, text, { flag: "wx", mode: 0o755 }))))));
    } catch (e) {
      io.log(`${id}: pre-push hook not written, so only the gate checks its areas: ${(e as Error).message}`);
    }
  } else if (r.commitAuthor === "host" && !io.dry) dropCoAuthorHook(wt, io.log);
  put(io, promptFile, text);
  const profile = nono ? `${wt}.nono.json` : undefined;
  const sources = [...Object.values(auth), ...secrets];
  if (servers.length) put(io, mcpFile, JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(mcp).map(([n, s]) => [n, { ...(s.url && { type: "http" }), ...pick(s, ["command", "args", "env", "url", "headers"]) }])) }), 0o600);
  else remove(io, mcpFile);
  if (profile) {
    const writeHosts = repoHosts(cfg.mcpServers, r).flatMap(([, hosts]) => hosts);
    const p = isolated(netProfile(nonoAuthProfile(tenderDir, `tender-${r.agent}`, sources, sessionHosts(forgeOf(r.key))), r.network, forgeOf(r.key).contentHosts, writeHosts), r.agent, r.agentClis);
    // nono refuses to start when a grant covers a denied file, so a key under a readable dir fails closed.
    p.filesystem.deny = [...new Set([...(p.filesystem.deny ?? []), ...Object.values(cfg.repos).flatMap((x) => Object.values(x.secrets).map((s) => s.file))])];
    put(io, profile, JSON.stringify(p), 0o600);
  }
  remove(io, `${wt}.exit`);
  put(io, script, launcher(r, wt, promptFile, scopeUnit(cfg, r.key, id), tenderDir, bun, ports, services, SYSTEMD, hub, { profile, shellEnv: [auth[r.agent], ...secrets].map((a) => a?.shellEnv ?? "").join(""), sources, secrets: secretNames(cfg), source: authName(cfg, r.agent), bin: helpers.size > 0 }, grants), 0o755);
  // Claimed last, so a failed start leaves the ticket ready; `<ID>.claim` goes first, so a claim lost to an error or a crash is retried while the window lives. A round's ticket is never claimed.
  if (source !== undefined) feedback === undefined ? put(io, join(dir, `${id}.claim`), new Date().toISOString()) : remove(io, join(dir, `${id}.claim`));
  const open = () => ours("tmux", write(io, ["tmux", "new-window", "-d", "-t", `=${cfg.tmuxSession}:`, "-n", winName(r.key, id), script]));
  if (await held(open)) return;
  if (source !== undefined) remove(io, join(dir, `${id}.claim`));
  // A clone made for this start goes too, so the next one is not taken for a rerun.
  if (fresh && !io.dry) rmSync(wt, { recursive: true, force: true });
  if (fresh) remove(io, join(dir, `${id}.source`));
  throw new Error(`${id}: its hub claim no longer holds or is unconfirmed, so no session started`);
}

/** Claims a started session's ticket; `<ID>.claim` marks it unclaimed until the claim succeeds. */
export async function claim(io: Io, tr: RunnerTracker, file: string, t: Ticket) {
  await tr.claim(t);
  io.event?.("claim", t.repo!, t.id);
  remove(io, file);
}
