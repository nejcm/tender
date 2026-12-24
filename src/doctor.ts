import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { which } from "@nejcm/oncue";
import { feedbackWarnings, keyWarnings, NO_APP, noneWarnings } from "./config/config";
import { repoConfig } from "./config/repo-config";
import { baseBranch, forgeOf } from "./forges";
import { AGENTS, AGENT_NAMES, agentSecrets, MIN_VERSIONS, authName, authSource, type AgentName, DEFAULT_AGENT, hearHub } from "./agents";
import { covers, netProfile, tmpHome } from "./agents/agent";
import { hostHealth } from "./doctor-host";
import { hubStatus, tokenDue } from "./ui/hub";
import { hasOwnerToken } from "./node/cli";
import { sessionShim, shimGrants } from "./session/launcher";
import { cloned } from "./session/clone";
import { agentExeGrant, plantedExe, isolated, isolationReason, nonoAuthProfile, nonoRun, PTY_BOX, PTY_GRANTS, refuseLoginGrants, repoHosts, sessionGrants, sessionHosts } from "./session/grants";
import { takesIntake } from "./session/windows";
import type { Config, Io, Repo, RepoConfig } from "./types";
import type { HubJudge } from "./protocol";
import { runnerPath } from "./service";
import { closedNote } from "./start-window";
import { secretEnv } from "./trackers/registry";
import { clean, findBun, GIT, localGit, quote, read, strip, SYSTEMD } from "./util";

export interface Check {
  probe: string;
  what: string;
  cmd: string;
  pass: (code: number, out: string) => boolean;
  /** It is not run: true when its target is missing on the host, else why. */
  skip?: boolean | string;
}

const PROBE = {
  read: "ssh keys, other repos and ~/.config are not readable",
  env: "env shows only phantom token values; tracker secrets are absent",
  tmux: "the tmux socket gives Permission denied",
  tmp: "mktemp lands in the tmpdir; touch /tmp/x fails",
  shim: "a session's `tender` command starts",
  pty: "a session opens terminals of its own and sees none of the host's",
  noPty: "opening a terminal (/dev/ptmx) gives Permission denied",
};

// [check, applies only with the sandbox]
const MANUAL: [string, boolean][] = [
  ...Object.values(AGENTS).flatMap((a) => a.manual),
  ["`git push -u origin agent/<ID>` works, also with an SSH origin, and tender opens the PR from .tender/run/pr.md, labelled tender", false],
  [`writing under the repos root or another session's clone fails; commit, fetch, rebase and push -u work; ${forgeOf().sandboxProbe}`, true],
  ["a ticket that names a repo not in repos gets no task and no worktree; the hub logs why", false],
  ["issue → PR → in-review; closing the issue removes the window and the session clone", false],
];

// strerror ends the message, so a path containing the phrase can't match; 126/127 mean the probe binary itself didn't run.
const denied = (code: number, out: string) => code > 0 && code < 126 && /(^|: |\()permission denied\)?$/i.test(out.trim());
const curl = (host: string) => `curl -sS -o /dev/null --connect-timeout 5 -m 10 -w '%{http_code}' https://${host}/`;
const reaches = (_: number, out: string) => /^[1-5]\d\d$/.test(out.trim());
// nono's proxy answers a host outside the profile's network with a 403 to CONNECT.
const refused = (code: number, out: string) => code > 0 && code < 126 && /response 403\b/.test(out);
const CURATED_PROBE = "bun.sh";
const netLabel = (network: Repo["network"]) => (typeof network === "string" ? network : `[${network.join(", ")}]`);

function netChecks(network: Repo["network"], added: string[] = []): Check[] {
  if (network === "open") {
    const probe = "network open: example.com reaches, pastebin.com (deny list) is refused";
    return [
      { probe, what: "example.com (a 403 means a DENY entry in src/config/network.ts covers it)", cmd: curl("example.com"), pass: reaches },
      { probe, what: "pastebin.com", cmd: curl("pastebin.com"), pass: refused },
    ];
  }
  const addedExample = added.some((p) => covers(p, "example.com"));
  if (network === "curated") {
    const probe = `network curated: ${CURATED_PROBE} reaches, example.com is ${addedExample ? "reached" : "refused"}`;
    return [
      { probe, what: CURATED_PROBE, cmd: curl(CURATED_PROBE), pass: reaches },
      { probe, what: "example.com", cmd: curl("example.com"), pass: addedExample ? reaches : refused },
    ];
  }
  const listed = addedExample || (network !== "closed" && network.some((p) => covers(p, "example.com")));
  return [{ probe: `network ${netLabel(network)}: example.com is ${listed ? "reached" : "refused"}`, what: "example.com", cmd: curl("example.com"), pass: listed ? reaches : refused }];
}

const HOSTS_PER_SOURCE = 5;
const unprobed = (h: string) => (h.includes("*") ? "a wildcard" : /^[\d.]+$/.test(h) ? "an IP literal" : undefined);

/** A reach probe per source of the hosts a session gets beyond its network mode, the first `HOSTS_PER_SOURCE` plain hostnames each. */
export function hostChecks(sources: [source: string, hosts: string[]][]): Check[] {
  return sources.flatMap(([source, hosts]) => {
    const probe = `${source} hosts reach`;
    let left = HOSTS_PER_SOURCE;
    return [...new Set(hosts)].map((h) => {
      const skip = unprobed(h) ?? (left-- > 0 ? undefined : `over the ${HOSTS_PER_SOURCE}-host cap`);
      return { probe, what: h, cmd: curl(h), pass: reaches, ...(skip && { skip }) };
    });
  });
}

const ENV_REAL = '{ for k in $(compgen -e); do case ${k,,} in *token*|*key*) [ "${!k}" = "$NONO_PROXY_TOKEN" ] || echo "$k";; esac; done; } 2>/dev/null';

// A ~/.ssh the host can't list (EACCES, ENOTDIR) has no key probes; its `ls` probe still runs.
const names = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** The probes run in one sandbox; `setVars` are the profile's own env vars, which are not secrets. */
export function checks(home: string, tmp: string, repos: string[], agent: AgentName, setVars: string[], sources: Partial<Record<AgentName, string>> = {}, network?: Repo["network"], added: string[] = []): Check[] {
  const h = (p: string) => join(home, p);
  const slots = Object.entries(AGENTS).map(([name, a]) => a.doctor(home, name === agent, authName({ agentAuth: sources }, name as AgentName)));
  const keys = names(h(".ssh")).filter((f) => f.startsWith("id_") && !f.endsWith(".pub")).map((f) => join(h(".ssh"), f));
  return [
    ...[h(".ssh"), h(".config"), ...repos].map((p) => ({ probe: PROBE.read, what: `ls ${p}`, cmd: `ls ${quote(p)} >/dev/null`, pass: denied, skip: !existsSync(p) })),
    // A listing can be denied while a key stays readable.
    ...keys.map((p) => ({ probe: PROBE.read, what: `read ${p}`, cmd: `: < ${quote(p)}`, pass: denied })),
    // An append-open writes nothing, so a broken sandbox changes no file; a missing one is skipped, as creating it would be a write.
    ...slots.flatMap(({ deny }) => (!deny ? [] : [...deny.write.map((p) => ({ probe: deny.probe, what: `write ${p}`, cmd: `: >> ${quote(p)}`, pass: denied, skip: !existsSync(p) })), ...deny.read.map((p) => ({ probe: deny.probe, what: `read ${p}`, cmd: `: < ${quote(p)}`, pass: denied, skip: !existsSync(p) }))])),
    { probe: PROBE.env, what: "non-phantom token or key vars", cmd: ENV_REAL, pass: (c, out) => c === 0 && out.split(/\s+/).every((k) => !k || setVars.includes(k)) },
    ...secretEnv().map((k) => ({ probe: PROBE.env, what: k, cmd: `[ -z "\${${k}+x}" ] 2>/dev/null`, pass: (c: number) => c === 0 })),
    ...slots.flatMap(({ reach }) => reach?.domains.map((d) => ({ probe: reach.probe, what: d, cmd: curl(d), pass: reaches })) ?? []),
    ...(network ? netChecks(network, added) : []),
    { probe: PROBE.tmux, what: "tmux list-sessions", cmd: "tmux -S /tmp/tmux-$(id -u)/default list-sessions", pass: denied },
    { probe: PROBE.tmp, what: "mktemp", cmd: "mktemp", pass: (c, out) => c === 0 && out.trim().startsWith(`${tmp}/`) },
    { probe: PROBE.tmp, what: "touch /tmp", cmd: 'f=/tmp/tender-doctor-$$; touch "$f" && { rm -f "$f"; true; }', pass: denied },
  ];
}

// With no token file the command stops at its own error, before any hub call.
const shimCheck = (shim: string): Check => ({ probe: PROBE.shim, what: "tender", cmd: `TENDER_SESSION=/nonexistent ${quote(shim)}`, pass: (_, out) => out.startsWith("no hub token at ") });

const ptyChecks = (pty: boolean): Check[] =>
  !pty
    ? [{ probe: PROBE.noPty, what: "/dev/ptmx", cmd: ": <>/dev/ptmx", pass: denied }]
    : [
        { probe: PROBE.pty, what: "open a pty", cmd: "script -qec true /dev/null", pass: (code) => code === 0, skip: !Bun.which("script") && "no `script` on this host" },
        { probe: PROBE.pty, what: "/dev/pts on a device other than the host's", cmd: "stat -c %d /dev/pts", pass: (code, out) => code === 0 && out.trim() !== String(statSync("/dev/pts", { throwIfNoEntry: false })?.dev) },
      ];

/** A bash script printing `<index>\t<exit code>\t<output on one line>` per check not skipped; C locale, so errors read `Permission denied`; `set +x`, so an inherited SHELLOPTS=xtrace can't trace env values into it. */
export const script = (cs: Check[]) =>
  `set +x\nexport LC_ALL=C\nt() { o=$(bash -c "set +x; $2" 2>&1 </dev/null); r=$?; printf '%s\\t%s\\t%s\\n' "$1" "$r" "$(printf %s "$o" | tr '\\t\\n' '  ' | tail -c 300)"; }\n${cs.flatMap((c, i) => (c.skip ? [] : [`t ${i} ${quote(c.cmd)}`])).join("\n")}\n`;

const STARTS_FAILED = "--version failed in the sandbox:";
/** Runs the agent CLI as a session would, with its launch env and argv up to the CLI (such as `env HOME=<sidecar>`), last, so its failure is the sandbox's exit code and its reason line. */
export function startsCheck(agent: AgentName, wt: string) {
  const { binary } = AGENTS[agent];
  const [env, argv] = AGENTS[agent].launch(quote(wt), "", true);
  const at = argv.indexOf(binary);
  if (at < 0) throw new Error(`${agent}: its launch argv does not run ${binary}`);
  return `${env}\no=$(${argv.slice(0, at + 1).join(" ")} --version 2>&1 </dev/null) || { echo "${binary} ${STARTS_FAILED} $(printf %s "$o" | tail -n1)" >&2; exit 1; }\n`;
}

/** One verdict per probe from the script's output: FAIL if a run check failed or has no line, SKIP if none ran. */
export function verdicts(cs: Check[], out: string) {
  const got = new Map(out.split("\n").map((l) => l.split("\t")).filter((f) => f.length >= 3).map(([i, code, ...o]) => [i, { code: Number(code), out: o.join("\t") }]));
  return [...new Set(cs.map((c) => c.probe))].map((probe) => {
    const mine = cs.map((c, i) => ({ c, g: got.get(String(i)) })).filter(({ c }) => c.probe === probe);
    const failed = mine.flatMap(({ c, g }) => (c.skip || (g && c.pass(g.code, g.out)) ? [] : [`${c.what}: ${!g ? "no result" : g.out.trim() || `exit ${g.code}`}`]));
    const skipped = mine.filter(({ c }) => c.skip).map(({ c }) => `SKIP ${c.what}: ${c.skip === true ? "not present" : c.skip}, not checked`);
    return { probe, status: failed.length ? "FAIL" : skipped.length === mine.length ? "SKIP" : "PASS", failed, skipped };
  });
}

/** `keyWarnings` for the agents each `none` repo's config runs; a repo whose config is unknown counts as the default agent. */
export async function bareKeyWarnings(cfg: Config, io: Io, hubJudge?: HubJudge) {
  const uses = new Map<string, Set<AgentName>>();
  for (const r of Object.values(cfg.repos)) if (r.sandbox === "none") uses.set(r.key, await agentsOf(io, [r], () => {}));
  return keyWarnings(cfg, uses, hubJudge);
}

async function configOf(io: Io, r: Repo, say: (m: string) => void) {
  if (!existsSync(r.path)) {
    say(`agent for ${r.key} unknown until its base clone exists; probed as ${DEFAULT_AGENT}: rerun tender runner doctor after the first poll`);
    return undefined;
  }
  const local: Io = { ...io, run: (argv, cwd, secs, o) => io.run(argv, cwd, secs, { ...o, env: localGit(o?.env ?? process.env) }) };
  const c = await baseBranch(io, r)
    .then((b) => repoConfig(local, r, b))
    .catch((e: Error) => ({ config: undefined, error: e.message }));
  if (!c.config) say(`${r.key}: agent unknown (${c.error}), so probing as ${DEFAULT_AGENT}`);
  return c.config;
}

const agentsIn = (c: RepoConfig | undefined): AgentName[] => [c?.agent ?? DEFAULT_AGENT, ...(c?.types ?? []).flatMap((t) => (t.agent ? [t.agent.name] : []))];

async function agentsOf(io: Io, repos: Repo[], say: (m: string) => void) {
  const agents = new Set<AgentName>();
  for (const r of repos) for (const a of agentsIn(await configOf(io, r, say))) agents.add(a);
  return agents;
}

async function usedAgents(cfg: Config, io: Io) {
  const used = await agentsOf(io, Object.values(cfg.repos), () => {});
  if (cfg.judge) used.add(cfg.judge.agent);
  return used;
}

const realOf = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};
// It deletes itself when it finds no other copy on its PATH.
const OMARCHY_DISPATCHER = /\/omarchy\/agent-accounts\/bin\/[^/]+$/;

/** The copies of `bin` on `path` in PATH order, each with why doctor must not run it, and the PATH to run the rest with: absolute dirs that exist, minus those sessions can write or that hold a copy they can write, so no dispatcher reaches one. */
export function cliCopies(cfg: Config, home: string, path: string, bin: string) {
  const isPlanted = plantedExe(cfg, home);
  const planted = (dir: string, exe: string, real: string) => {
    try {
      return isPlanted(dir, exe, real);
    } catch {
      return true;
    }
  };
  const dirs = path.split(":").filter(isAbsolute);
  const found = dirs.flatMap((dir) => {
    const exe = which(bin, dir);
    const real = exe && realOf(exe);
    return exe && real ? [{ dir, exe, real, planted: planted(dir, exe, real) }] : [];
  });
  const unsafe = new Set(found.filter((f) => f.planted).map((f) => f.dir));
  const runPath = dirs.filter((d) => {
    const real = realOf(d);
    return real && !unsafe.has(d) && !planted(d, d, real);
  });
  const dispatcher = (f: { exe: string; real: string }) => OMARCHY_DISPATCHER.test(f.exe) || OMARCHY_DISPATCHER.test(f.real);
  const target = found.some((f) => !f.planted && !dispatcher(f));
  const copies = found.map((f) => ({ ...f, skip: f.planted ? "sessions can write it" : !target && dispatcher(f) ? `an Omarchy dispatcher with no other ${bin} to run, which it would delete` : undefined }));
  return { copies, path: runPath.join(":") };
}

const VERSION = /(?<![\d.])(\d+)\.(\d+)\.(\d+)(?!\.?\d)/;
const semver = (s: string) => s.split("\n").map(strip).findLast((l) => VERSION.test(l))?.match(VERSION)!.slice(1).map(Number);
const older = (a: number[], b: number[]) => (a.map((n, i) => n - b[i]!).find((d) => d !== 0) ?? 0) < 0;
type Copy = { path: string; real: string; version?: number[]; shown: string; failed: boolean };
const newestOf = (cs: Copy[]) => cs.reduce<Copy | undefined>((n, c) => (!n || older(n.version!, c.version!) ? c : n), undefined);
const named = (c: Copy) => `${c.path} (${c.shown})`;
const lastLine = (s: string) => clean(s.trim().split("\n").at(-1) ?? "");

/** Each agent CLI the config uses (repo, type and judge agents, a remote hub's judge, `runner.auth`, `agentClis`): every copy on `path` in PATH order, one per real file, with its `--version` run with `cliCopies`' PATH; a copy it must not run is listed without a version. Warns when the first's `--version` fails, when their versions differ, or when the first, the one nono sessions run, is older than its `MIN_VERSIONS`. */
export async function cliVersions(cfg: Config, io: Io, path: string, say: (m: string) => void, hubJudge?: HubJudge) {
  const agents = await usedAgents(cfg, io);
  const keys = Object.keys(cfg.repos).map((k) => k.toLowerCase());
  const judged = Array.isArray(hubJudge?.repos) && hubJudge.repos.some((r) => typeof r === "string" && keys.includes(r.toLowerCase()));
  if (!cfg.judge && takesIntake(cfg) && judged) agents.add(hubJudge!.agent as AgentName);
  for (const a of Object.keys(cfg.agentAuth ?? {})) agents.add(a as AgentName);
  const repos = Object.values(cfg.repos);
  const bins = AGENT_NAMES.filter((a) => agents.has(a) || repos.some((r) => r.agentClis.includes(AGENTS[a].binary))).map((a) => AGENTS[a].binary);
  for (const bin of bins) {
    const found = cliCopies(cfg, io.home, path, bin);
    const env = { ...process.env, PATH: found.path } as Record<string, string>;
    const listed: (Copy | { path: string; real: string; skip: string })[] = [];
    for (const { exe, real, skip } of found.copies) {
      if (listed.some((c) => c.real === real)) continue;
      if (skip) {
        listed.push({ path: exe, real, skip });
        continue;
      }
      const r = await io.run([exe, "--version"], undefined, 30, { env, max: 64 * 1024 }).catch((e: Error) => ({ code: -1, out: "", err: e.message }));
      const version = r.code === 0 ? semver(r.out) : undefined;
      const shown = r.code !== 0 ? `--version failed: ${lastLine(r.err) || `exit ${r.code}`}` : version ? version.join(".") : `version unknown: ${clean(r.out.trim().split("\n")[0] ?? "") || "no output"}`;
      listed.push({ path: exe, real, version, shown, failed: r.code !== 0 });
    }
    const copies = listed.filter((c): c is Copy => !("skip" in c));
    const [first, ...later] = copies;
    const at = (c: Copy) => `${c.path}${c.real !== c.path ? ` -> ${c.real}` : ""} (${c.shown})`;
    for (const c of listed) say("skip" in c ? `WARN ${bin}: ${c.path} not run: ${c.skip}` : c === first ? `${c.failed ? "WARN " : ""}${bin}: ${listed[0] !== c ? "nono " : ""}sessions run ${at(c)}` : `${bin}: also on the runner's PATH, later: ${at(c)}`);
    if (!first) {
      say(`WARN ${bin}: ${listed.length ? "no copy doctor can run" : "not"} on the runner's PATH (${path})`);
      continue;
    }
    if (!first.version) {
      const known = later.filter((c) => c.version);
      const newest = newestOf(known);
      const behind = newest ? known.filter((c) => older(c.version!, newest.version!)) : [];
      if (behind.length) say(`WARN ${bin}: copies on the runner's PATH differ: sessions run ${named(first)}, whose version is unknown; the newest is ${named(newest!)}; older: ${behind.map(named).join(", ")}`);
      continue;
    }
    const newer = later.filter((c) => c.version && older(first.version!, c.version));
    const behind = later.filter((c) => c.version && older(c.version, first.version!));
    const newest = newestOf(newer);
    if (newest) say(`WARN ${bin}: sessions run ${named(first)}, older than ${named(newest)} later on the runner's PATH`);
    else if (behind.length) say(`WARN ${bin}: copies on the runner's PATH differ: sessions run ${named(first)}, the newest; older: ${behind.map(named).join(", ")}`);
    const min = MIN_VERSIONS[bin];
    if (min && older(first.version, semver(min.version)!)) say(`WARN ${bin}: sessions run ${named(first)}, older than ${min.version}, which tender needs for ${min.for}`);
  }
}

// The warning is for private remotes only; no forge visibility is cached, and doctor adds no API call for it.
function openWarningSkipped(r: Repo, c: RepoConfig | undefined, opIntake = false) {
  const owner = r.key.split("/")[0]!.toLowerCase();
  const external = r.feedbackAuthors.filter((a) => a.toLowerCase() !== owner);
  const inputs = [...(c?.intake.length || opIntake ? ["intake rules"] : []), ...(external.length ? [`feedbackAuthors ${external.join(", ")}`] : [])];
  if (r.network !== "open" || !inputs.length) return undefined;
  return `${r.key}: network "open" with ${inputs.join(" and ")}: private-repo warning skipped, the remote's visibility is not cached`;
}

/** What `run` needs before it starts, read only: the hub answers this node's token, each source's tracker reads its open tickets as the hub's first poll does (`probe`), the forge login, each repo's clone or GitHub lookup, and each agent's auth source health; true if none fail. `heard.judge`: a remote hub's judge, from its status; `heard.badClones`: the repos whose clone check failed. */
export async function preflight(cfg: Config, io: Io, probe: (cfg: Config, ro: Io, say: (m: string) => void, fail: (m: string) => void) => Promise<void>, say: (m: string) => void = console.log, heard: { judge?: HubJudge; badClones?: string[] } = {}) {
  let ok = true;
  const fail = (m: string) => void ((ok = false), say(m));
  const ro: Io = { ...io, dry: true, event: undefined };
  const quiet = { ...ro, log: () => {} };
  for (const w of feedbackWarnings(cfg)) say(w);
  const held = `${cfg.runner ? "runner.token" : "dev.token"} (${cfg.node?.tokenFile})`;
  if (cfg.node && hasOwnerToken(cfg.node))
    say(`WARN ${held}: holds a human owner token (tdo_…); live agent sessions cannot write directly with it — use \`tender agent new\` and \`tender join\` for a node token`);
  const hub = cfg.node && (await hubStatus(ro, cfg.node));
  if (hub && "error" in hub) fail(`hub ${cfg.node!.hub} failed: ${hub.error}`);
  else if (hub) {
    hearHub(hub.logins);
    const due = tokenDue(hub, hub.token_expires_at, Date.now());
    const renew = hasOwnerToken(cfg.node!)
      ? "`tender hub owner-token <name>` and save the token it prints in that file"
      : "`tender agent new <name> --force` with every --interactive, --repos, --kinds and --labels the agent was made with (left out, the new token is not limited by them); here, stop `tender runner run` if it runs, then `tender join <code>`";
    if (due) say(`WARN ${held}: expires ${due}; on the hub host, run ${renew}`);
  }
  await probe(cfg, ro, say, fail);
  await forgeOf().loggedIn(ro).catch((e: Error) => fail(`${forgeOf().name} login failed: ${e.message}`));
  for (const r of Object.values(cfg.repos)) {
    const fine = await cloned(cfg, quiet, r).catch((e: Error) => void fail(`clone ${r.key} failed: ${e.message}`));
    if (!fine) (heard.badClones ??= []).push(r.key);
    if (fine === false) fail(`clone ${r.key} failed: GitHub resolves it to ${await forgeOf(r.key).canonical(quiet, r.key)}, which is not in the allowlist`);
  }
  heard.judge = hub && !("error" in hub) ? hub.judge : undefined;
  for (const w of await bareKeyWarnings(cfg, quiet, heard.judge)) say(w);
  const used = await usedAgents(cfg, quiet);
  for (const name of AGENT_NAMES) {
    const auth = authSource(cfg, name);
    const selected = cfg.agentAuth?.[name];
    const modes = new Set(Object.values(cfg.repos).map((r) => r.sandbox === "nono"));
    const broken = new Set([...(modes.size ? modes : [true])].flatMap((nono) => {
      const state = auth.health(ro, nono);
      return state.status === "broken" ? [state.reason] : [];
    }));
    for (const reason of broken) {
      if (selected) fail(`${name} ${selected} failed: ${reason}`);
      else if (used.has(name)) say(`WARN ${name} ${authName(cfg, name)}: ${reason}`);
    }
  }
  return ok;
}

/** Checks that each existing base clone but `badClones` (from preflight) reaches its remote with tender's own git credential and that each login source's CLI first on the service PATH reads its login, runs the automatable sandbox checks in a throwaway sandbox per nono profile, network mode and isolation setting in use, and per set of hosts restricted repos add (`hostChecks`), notes that the private-repo warning for an open repo with intake rules or feedback authors other than its owner is skipped, notes MCP servers an agent's session template loads for every repo, warns once what `sandbox: "none"` sessions can reach, fails a macOS host with nono repos and a nono older than 0.83.0, lists each used agent CLI's copies on the service PATH with their versions (`cliVersions`; `hubJudge`, a remote hub's judge from preflight), checks the host's stores, free disk, kept clones and lingering (`hostHealth`), then prints the manual checks; true if none fail. */
export async function doctor(cfg: Config, io: Io, tenderDir: string, say: (m: string) => void = console.log, platform = process.platform, hubJudge?: HubJudge, badClones: string[] = []) {
  const nono = Object.values(cfg.repos).filter((r) => r.sandbox === "nono");
  const boxed = nono.length > 0 && platform !== "darwin";
  let ok = true;
  // Empty askpass vars shadow core.askPass and ssh's default askpass (OpenSSH < 8.4 ignores SSH_ASKPASS_REQUIRE); detached, ssh has no terminal.
  const noPrompt = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never" } as Record<string, string>;
  for (const r of Object.values(cfg.repos).filter((r) => existsSync(r.path) && !badClones.includes(r.key))) {
    const res = await io.run([...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "ls-remote", "-q", "origin", "HEAD"], undefined, 60, { env: noPrompt, detached: true });
    if (res.code !== 0) say(`${r.key}: git ls-remote origin failed: ${res.err.trim().split("\n").at(-1)}`);
    ok &&= res.code === 0;
  }
  // Every session seeds every agent's config dir, sandboxed or not.
  for (const a of AGENT_NAMES) {
    const { note, helper } = AGENTS[a].doctor(io.home, true, authName(cfg, a));
    if (note) say(note);
    const listed = nono.filter((r) => r.agentClis.includes(AGENTS[a].binary));
    if (helper && listed.length) {
      const message = helper();
      for (const r of listed) say(`${r.key}: ${message}`);
    }
  }
  const path = runnerPath();
  for (const a of AGENT_NAMES) {
    const { login } = AGENTS[a].doctor(io.home, true, authName(cfg, a));
    if (!login) continue;
    const found = cliCopies(cfg, io.home, path, AGENTS[a].binary);
    const exe = found.copies.find((c) => !c.skip)?.exe;
    const r = exe ? await login(io, exe, found.path).catch((e: Error) => ({ fail: `the runner's ${AGENTS[a].binary} ${exe}: ${e.message}`, warn: undefined, ok: undefined })) : { fail: `no ${AGENTS[a].binary} on the runner's PATH (${path}) doctor can run` };
    if (r.warn) say(`WARN ${a} ${authName(cfg, a)}: ${r.warn}`);
    if (r.fail) say(`${a} ${authName(cfg, a)} failed: ${r.fail}`);
    else if (r.ok) say(`${a} ${authName(cfg, a)}: ${r.ok}`);
    ok &&= !r.fail;
  }
  if (!cfg.node && !cfg.hub?.githubApp) say(NO_APP);
  for (const w of noneWarnings(cfg)) say(w);
  if (cfg.startWindow) {
    const { opens, closes, days, timezone } = cfg.startWindow;
    const closed = closedNote(cfg.startWindow, Date.now());
    say(`start window ${opens}-${closes} ${days.join(", ")} (${timezone}): ${closed ? `closed now, ${closed}` : "open now"}`);
  }
  if (!boxed) {
    if (nono.length) say(`nono repos cannot run on macOS: tender's nono profiles are Linux-only (Landlock), use sandbox "none" (${nono.map((r) => r.key).join(", ")})`);
    ok &&= !nono.length;
  } else {
    const box = cliCopies(cfg, io.home, path, "nono").copies.find((c) => !c.skip)?.exe;
    const said = box ? await io.run([box, "--version"], undefined, 30, { max: 64 * 1024 }).catch(() => undefined) : undefined;
    const version = said?.code === 0 ? semver(said.out) : undefined;
    if (version && older(version, [0, 83, 0])) {
      say(`nono ${version.join(".")} (${box}) failed: before 0.83.0 a session can reach host sockets (GHSA-vwvh-p2j9-535r); update it with its package manager, or scripts/install-nono.sh <dir>`);
      ok = false;
    }
    const nets = new Map<string, { agent: AgentName; repo: Repo; own: string[] }>();
    for (const r of nono) {
      const c = await configOf(io, r, say);
      // Under "open" every host is allowed already, so only restricted repos with hosts of their own share a profile per such set.
      const hosts = repoHosts(cfg.mcpServers, r);
      const secretHosts = Object.values(r.secrets).map((s) => new URL(s.url).hostname);
      const own = r.network !== "open" && (secretHosts.length > 0 || hosts.some(([, h]) => h.length)) ? [hosts, secretHosts] : [];
      for (const agent of new Set(agentsIn(c))) {
        const key = JSON.stringify([agent, r.network, !!isolationReason(agent, r.agentClis), ...own]);
        const at = nets.get(key);
        if (at) at.own.push(...(own.length ? [r.key] : []));
        else nets.set(key, { agent, repo: r, own: own.length ? [r.key] : [] });
      }
      const skipped = openWarningSkipped(r, c, !!cfg.intake?.rules?.some((x) => x.repo === r.key));
      if (skipped) say(skipped);
    }
    mkdirSync(cfg.workspaceRoot, { recursive: true });
    // Unique, so it can never be a base clone or another run's dir.
    const dir = mkdtempSync(join(cfg.workspaceRoot, ".doctor-"));
    const [base, wt] = [join(dir, "base"), join(dir, "wt")];
    const tmp = tmpHome(wt);
    try {
      for (const d of [wt, tmp, ...Object.values(AGENTS).map((a) => a.home(wt))]) mkdirSync(d, { recursive: true });
      await read(io, [...GIT, "init", "-q", base]);
      // Stand-in secrets, so the probe shows nono drops them whether or not the host has them.
      const env = { ...process.env, HOME: io.home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, ...Object.fromEntries([...secretEnv(), ...agentSecrets()].map((k) => [k, "tender-doctor"])) } as Record<string, string>;
      const auth = await Promise.all(AGENT_NAMES.map((n) => authSource(cfg, n).resolve(io, { dir: AGENTS[n].home(wt), nono: true, purpose: "probe" })));
      let bun: string | undefined;
      // Only a remote hub's sessions get the command.
      if (cfg.node && !cfg.node.local)
        try {
          bun = findBun([cfg.workspaceRoot]);
          mkdirSync(join(tmp, "bin"));
          writeFileSync(join(tmp, "bin", "tender"), sessionShim(bun, tenderDir), { mode: 0o755 });
        } catch (e) {
          say(`sessions get no \`tender\` command: ${(e as Error).message}`);
          ok = false;
        }
      for (const { agent, repo, own } of nets.values()) {
        const { network, agentClis } = repo;
        const profile = `tender-${agent}`;
        const path = join(dir, `${profile}.json`);
        const added = own.length ? [...Object.values(repo.secrets).map((s) => new URL(s.url).hostname), ...repoHosts(cfg.mcpServers, repo).flatMap(([, h]) => h)] : [];
        const hosts: [string, string[]][] = own.length ? [["secrets route", Object.values(repo.secrets).map((s) => new URL(s.url).hostname)], ...repoHosts(cfg.mcpServers, repo)] : [];
        const resolved = isolated(netProfile(nonoAuthProfile(tenderDir, profile, auth, sessionHosts(forgeOf())), network, forgeOf().contentHosts, added), agent, agentClis);
        const setVars = Object.keys(resolved.environment.set_vars);
        writeFileSync(path, JSON.stringify(resolved), { mode: 0o600 });
        const runsIsolated = isolationReason(agent, agentClis);
        const pty = runsIsolated !== undefined && (await io.run([...PTY_BOX, "true"], wt, 10)).code === 0;
        const cs = [...checks(io.home, tmp, Object.values(cfg.repos).map((r) => r.path), agent, setVars, cfg.agentAuth, network, added), ...(bun ? [shimCheck(join(tmp, "bin", "tender"))] : []), ...ptyChecks(pty), ...hostChecks(hosts)];
        const grants = [...sessionGrants(wt, base), ...agentExeGrant(cfg, io.home, [AGENTS[agent].binary]).grants, ...(bun ? shimGrants(bun, tenderDir) : [])];
        refuseLoginGrants(io.home, grants, cfg);
        const res = await io.run([...(pty ? PTY_BOX : []), ...nonoRun(path, tenderDir, [...grants, ...(pty ? PTY_GRANTS : [])]), "bash", "-c", script(cs) + startsCheck(agent, wt)], wt, 120 + 10 * cs.length, { env });
        const vs = verdicts(cs, res.out);
        say(`${profile} (network ${netLabel(network)}${resolved.linux.isolate ? ", isolated" : ""}${own.length ? `, hosts of ${own.join(", ")}` : ""}):`);
        for (const v of vs) say([`  ${v.status}  ${v.probe}`, ...v.failed, ...v.skipped].join("\n        "));
        if (runsIsolated && !pty) say(`  WARN  no pty namespace (\`unshare\` with a devpts mount failed), so ${runsIsolated} cannot run shell commands in these sessions`);
        // Each probe captures its own stderr, so this is nono's error or startsCheck's line (stand-in env, the profile's allowlist).
        const err = res.err.trim().split("\n");
        if (res.code !== 0) say(`  nono exited ${res.code}: ${err.findLast((l) => l.includes(STARTS_FAILED)) ?? err.at(-1)}`);
        ok &&= res.code === 0 && vs.every((v) => v.status !== "FAIL");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  await cliVersions(cfg, { ...io, dry: true, event: undefined, log: () => {} }, path, say, hubJudge);
  ok = (await hostHealth(cfg, io, say, platform)) && ok;
  say(platform === "linux" && SYSTEMD ? "sessions: each in its own systemd user scope" : "sessions: no systemd user manager, so no scopes: a stop kills only the session's tmux window");
  say(`manual checks (docs/setup.md, First-run checklist and Sandbox checks):\n${MANUAL.filter(([, box]) => boxed || !box).map(([m]) => `  - ${m}`).join("\n")}`);
  return ok;
}
