import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AGENT_CLIS, AGENT_NAMES, AGENTS, agentSecrets, authSource, exeHelperGrants, type AgentName } from "../agents";
import { type AllowDomain, authProfile, type AuthResolution, tmpHome } from "../agents/agent";
import { apiKey } from "../agents/api-key";
import { repoDir } from "../config/config";
import type { Forge } from "../forges/forge";
import { type Config, type Io, type Repo } from "../types";
import { writableBy } from "../util";
import { withoutTrackerSecrets } from "../trackers/registry";
import { portGrants } from "./needs";
import { intakeRoot } from "./windows";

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
export function refuseGrants(grants: [string, string][], roots: string[], reason: string) {
  const paths = grants.filter(([, path]) => isAbsolute(path)).map(([flag, path]) => ({ flag, path, targets: [resolve(path), realPath(path)] }));
  for (const root of roots) {
    const real = realPath(root);
    for (const { flag, path, targets } of paths)
      if (targets.some((p) => nested(p, root) || nested(p, real))) throw new Error(`${flag} ${path} reaches ${root}, ${reason}`);
  }
}

export const privateClis = (cfg: Config) => AGENT_NAMES.filter((n) => authSource(cfg, n).helperEnv).map((n) => AGENTS[n].binary);

/** Nono's deny misses grants inside a login directory. Check both the grant and its link target. */
export function refuseLoginGrants(home: string, grants: [string, string][], cfg: Config) {
  refuseGrants(grants, [...Object.values(AGENTS).flatMap((a) => a.loginStore?.(home) ?? []), ...cliDirs(home, privateClis(cfg))], "which no sandbox may read");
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

export const cliDirs = (home: string, clis: string[]) => clis.flatMap((c) => AGENT_CLIS[c]!.dirs.map((d) => join(home, d)));
export const pathDirs = (path = process.env.PATH ?? "") => path.split(":").filter(isAbsolute);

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
