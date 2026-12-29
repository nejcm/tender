import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AGENTS, authName, authSource, type AgentName, MODEL } from "../agents";
import { authCommand, type AuthResolution, writeAuthFiles } from "../agents/agent";
import { allowedRepo } from "../config/config";
import { loadSession } from "../config/repo-config";
import { jsonBytes, LIMITS, MAX_RESULT, MAX_STATE, MAX_VERDICT, parseCollect, parseRecheck, type Spec, SPECS } from "../intake-protocol";
import type { IntakeResult, IntakeRun, JudgeResult, JudgeRun } from "../protocol";
import { dropNonoBanner, redact } from "../redact";
import type { Config, IntakeRule, Io, OperatorIntakeRule, Repo } from "../types";
import { BadReply, clean, findExe, GIT, read, removeScratch, strip } from "../util";
import { hostCli, isolated, nonoAuthProfile, nonoRun, refuseLoginGrants } from "./grants";

const JUDGE_SECS = 180;
/** The longest one intake command (clone, fetch, script, judge) runs, `timeout`'s 5 s kill grace included: a run stopped this long before its claim's requeue never overlaps the next attempt. */
export const INTAKE_CMD_MS = (Math.max(LIMITS.secs, JUDGE_SECS) + 5) * 1000;

type Script = (args: string[], extra?: Record<string, string>) => Promise<string>;

class Timeout extends Error {}
// The command's wall-clock kill, as `spawnRun` reports it, not a script or agent that exits 124 by itself.
const ranOut = (res: { code: number; err: string }) => (res.code === 124 || res.code === 137) && / timed out after \d+s/.test(res.err);

// nono reports on its own after the command's output: a program it could not start, what it blocked.
const NONO_REPORT = /^(?:Command (?:exited with|killed by) |Failed to execute command|Permission denied \(exit code )/gm;

function split(err: string) {
  const text = redact(dropNonoBanner(err));
  const at = [...text.matchAll(NONO_REPORT)].at(-1)?.index ?? text.length;
  return { own: text.slice(0, at), nono: text.slice(at).replace(/^Command .*\n?/, "").replace(/^No path denials [^]*/m, "") };
}

// The line that names the failure: Bun prints source lines before an uncaught error and its stack after it. Without one, the end of the output.
function failure(text: string) {
  const lines = text.split("\n").map(strip);
  const at = lines.findLastIndex((l) => /^\s*(\w*Error|error|E[A-Z0-9_]+|nono):/.test(l));
  if (at < 0) return clean(lines.join("\n"), Infinity).slice(-300).replace(/^[\udc00-\udfff]/, "");
  const end = lines.findIndex((l, i) => i > at && /^\s*(at .*)?$/.test(l));
  return clean(lines.slice(at, end < 0 ? undefined : end).join("\n"), 300);
}

function reason(res: { code: number; err: string }, out = "") {
  // `spawnRun` puts its own word on a time limit first, on the line of the banner it trimmed.
  const late = ranOut(res) && /^[^]*? timed out after \d+s/.exec(res.err)![0];
  if (late) return clean(`${redact(late)} ${split(`  ${res.err.slice(late.length).trim()}`).own}`, 300);
  const { own, nono } = split(res.err);
  return clean(`${failure(own.trim() ? own : redact(out))} ${clean(nono, 300)}`, 600);
}

async function runBoxed({ io, dir, cwd, exe, sandbox, id, rule, tenderDir, rechecksAsked, prior, extraGrants, vars, rechecks }: {
  io: Io;
  dir: string;
  cwd: string;
  exe: string;
  sandbox: Repo["sandbox"];
  id: string;
  rule: IntakeRule;
  tenderDir: string;
  rechecksAsked: IntakeRun["rechecks"];
  prior: string;
  extraGrants: [string, string][];
  vars: Record<string, string>;
  rechecks: IntakeResult["rechecks"];
}): Promise<IntakeResult> {
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const state = join(dir, "state");
  writeFileSync(state, Buffer.from(prior, "base64"));
  let box: string[] = [];
  if (sandbox !== "none") {
    const profile = JSON.parse(readFileSync(join(tenderDir, "nono", "tender-intake.json"), "utf8"));
    profile.environment.allow_vars.push(...Object.keys(vars));
    profile.network = rule.network.length ? { allow_domain: rule.network } : { block: true };
    if (rule.loopback) profile.linux.isolate = { network: true, loopback: true };
    mkdirSync(join(dir, "nono"));
    writeFileSync(join(dir, "nono", "tender-intake.json"), JSON.stringify(profile));
    box = nonoRun("tender-intake", dir, [["--allow", cwd], ["--allow", tmp], ["--allow-file", state], ...extraGrants]);
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, LANG: "C.UTF-8", TMPDIR: tmp, TENDER_STATE: state, TENDER_RULE: id, ...vars };
  const script: Script = async (args, extra) => {
    const res = await io.run([...box, exe, ...rule.args, ...args], cwd, LIMITS.secs, { env: { ...env, ...extra }, max: LIMITS.bytes });
    const why = `${[rule.run, ...args].join(" ")} exited ${res.code}: ${reason(res)}`;
    if (res.code !== 0) throw ranOut(res) ? new Timeout(why) : new Error(why);
    const { own } = split(res.err);
    if (own.trim()) io.log(`intake ${id}: ${[rule.run, ...args].join(" ")}: ${clean(own, 1000)}`);
    return res.out;
  };
  for (const { key, done_at } of rechecksAsked)
    try {
      rechecks.push({ key, ...parseRecheck(await script(["--recheck", key], { TENDER_DONE_AT: done_at })) });
    } catch (e) {
      if (e instanceof Timeout) throw e;
      rechecks.push({ key, error: clean(redact((e as Error).message), 500) });
    }
  const findings = parseCollect(await script([]));
  const n = statSync(state).size;
  if (n > MAX_STATE) throw new Error(`state: ${n} bytes, at most ${MAX_STATE}`);
  const result = { findings, state: readFileSync(state).toString("base64"), rechecks };
  if (jsonBytes(result) > MAX_RESULT) throw new Error(`result: ${jsonBytes(result)} bytes of JSON, at most ${MAX_RESULT}`);
  return result;
}

const secretsOf = (rule: IntakeRule, whose: string) => {
  const missing = rule.secrets.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`secrets not set in ${whose} environment (.env): ${missing.join(", ")}`);
  return Object.fromEntries(rule.secrets.map((k) => [k, process.env[k]!]));
};

/** Never throws: a failure is the result's `error`. */
export async function runIntake(cfg: Config, io: Io, tenderDir: string, run: IntakeRun, state = "", root = join(cfg.workspaceRoot, ".intake")): Promise<IntakeResult> {
  const rechecks: IntakeResult["rechecks"] = [];
  // A dry run gets its own clones, so it cannot disturb a live run.
  const work = io.dry ? mkdtempSync(join(tmpdir(), "tender-intake-dry-")) : root;
  try {
    const repo = cfg.repos[allowedRepo(cfg, run.rule.slice(0, run.rule.lastIndexOf(":"))) ?? ""];
    if (!repo) throw new Error(`${run.rule}: not a repo of this runner`);
    const name = run.rule.slice(run.rule.lastIndexOf(":") + 1);
    const r = await loadSession(io, repo, LIMITS.secs);
    const rule = r?.intake.find((x) => x.name === name);
    if (!r || !rule) throw new Error(`no rule ${name} in .tender/config.yaml`);
    const id = `${repo.key}:${rule.name}`;
    const listed = cfg.intakeSecrets && Object.hasOwn(cfg.intakeSecrets, id) ? cfg.intakeSecrets[id]! : [];
    const refused = rule.secrets.filter((k) => !listed.includes(k));
    // Never says which of them are set: the error goes to the hub, whose readers are not this host's operator.
    if (refused.length) throw new Error(`secrets not allowed by runner.intakeSecrets["${id}"] in the runner's tender.json: ${refused.join(", ")}`);
    const secrets = secretsOf(rule, "the runner's");
    mkdirSync(work, { recursive: true });
    const dir = mkdtempSync(join(work, `${rule.name}-`));
    try {
      const clone = join(dir, "clone");
      await read(io, [...GIT, "-c", "protocol.file.allow=always", "-c", "advice.detachedHead=false", "clone", "-q", "--shared", "--revision", r.baseSha!, "--", r.path, clone], undefined, LIMITS.secs);
      return await runBoxed({ io, dir, cwd: clone, exe: join(clone, rule.run), sandbox: r.sandbox, id: run.rule, rule, tenderDir, rechecksAsked: run.rechecks, prior: state, extraGrants: [["--read", join(r.path, ".git", "objects")]], vars: secrets, rechecks });
    } finally {
      await scrap(io, dir);
    }
  } catch (e) {
    return { error: clean(redact((e as Error).message), 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }), rechecks };
  } finally {
    if (io.dry) await scrap(io, work);
  }
}

/** Never throws: a failure is the result's `error`. */
export async function runOperatorRule(cfg: Config, io: Io, tenderDir: string, rule: OperatorIntakeRule, id: string, rechecksAsked: IntakeRun["rechecks"], state = "", warnings?: string, root = join(cfg.workspaceRoot, ".intake")): Promise<IntakeResult> {
  const rechecks: IntakeResult["rechecks"] = [];
  try {
    const repo = cfg.repos[rule.repo];
    if (!repo) throw new Error(`${id}: repo ${rule.repo} is not in repos`);
    const st = statSync(rule.run, { throwIfNoEntry: false });
    if (!st?.isFile()) throw new Error(`${rule.run}: script file missing or not a regular file`);
    const secrets = secretsOf(rule, "tender intake's");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, `op-${rule.name}-`));
    try {
      const cwd = join(dir, "work");
      mkdirSync(cwd);
      // Bun's module loader reads the script's parent dir, so `--read-file` alone fails EACCES; a private read-only dir keeps sibling host files invisible outside profile grants.
      const scriptDir = join(dir, "script");
      mkdirSync(scriptDir, { mode: 0o700 });
      const exe = join(scriptDir, basename(rule.run));
      copyFileSync(rule.run, exe);
      chmodSync(exe, st.mode & 0o555);
      const grants: [string, string][] = [["--read", scriptDir]];
      const vars = { ...secrets };
      if (warnings !== undefined) {
        const file = join(dir, "warnings.json");
        writeFileSync(file, warnings, { mode: 0o600 });
        grants.push(["--read-file", file]);
        vars.TENDER_WARNINGS = file;
      }
      return await runBoxed({ io, dir, cwd, exe, sandbox: repo.sandbox, id, rule, tenderDir, rechecksAsked, prior: state, extraGrants: grants, vars, rechecks });
    } finally {
      await scrap(io, dir);
    }
  } catch (e) {
    return { error: clean(redact((e as Error).message), 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }), rechecks };
  }
}

// A scratch dir left is the attempt dir's to remove, so it never replaces the run's own answer.
const scrap = async (io: Io, dir: string) => {
  try {
    await removeScratch(dir);
  } catch (e) {
    io.log(`intake: ${dir} not removed: ${(e as Error).message}`);
  }
};

export const agentReply = (agent: AgentName, out: string): unknown => AGENTS[agent].judge.reply(out);

// No MCP, settings, hooks, skills or session files; tools off, or limited with a denied call failing the reply; the reply is schema-checked by the CLI where it can, and again by the hub.
export const judgeArgv = (agent: AgentName, exe: string, model: string, prompt: string, dir: string, spec: Spec = SPECS.verdict, off: string[], source?: string) => AGENTS[agent].judge.argv(exe, model, prompt, dir, spec, off, source);

function judgeBox(cfg: Config, io: Io, tenderDir: string, dir: string, exe: string, agent: AgentName, auth: AuthResolution) {
  const profile = isolated(nonoAuthProfile(tenderDir, "tender-judge", [auth]), agent);
  if (!Array.isArray(profile.network?.allow_domain) || !profile.network.allow_domain.length) throw new Error("judge profile requires a provider domain");
  const grants: [string, string][] = [["--allow", join(dir, "home")], ["--allow", join(dir, "tmp")], ["--allow", join(dir, "cwd")], ["--read", dirname(exe)]];
  refuseLoginGrants(io.home, grants, cfg);
  writeFileSync(join(dir, "nono", "tender-judge.json"), JSON.stringify(profile));
  return nonoRun("tender-judge", dir, grants);
}

// A reply's decode error quotes its text, so it is checked like the reply; stdout parsed, and any string in it that is JSON, too, before a decode error cuts a token short.
function decoded(agent: AgentName, out: string): string[] {
  const texts: string[] = [];
  const parsed = (s: string, depth: number) => {
    try {
      walk(JSON.parse(s), depth + 1);
    } catch {}
  };
  const walk = (v: unknown, depth = 0): void => {
    if (typeof v === "string") {
      texts.push(v);
      if (depth < 4) parsed(v, depth);
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) texts.push(k), walk(x, depth);
  };
  for (const text of [out, ...out.split("\n")]) parsed(text, 0);
  try {
    walk(agentReply(agent, out));
  } catch (e) {
    texts.push((e as Error).message);
  }
  return texts;
}

// Escapes and invisible characters inside a token would evade a plain search, then `clean` would rebuild it downstream.
const squashed = (s: string) => strip(s).replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "");

export async function callJudge(cfg: Config, io: Io, root: string, tenderDir: string, prompt: string, { agent, model }: { agent: AgentName; model: string }, spec: Spec, sandbox: Repo["sandbox"] = "nono") {
  const nono = sandbox === "nono";
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "run-"));
  try {
    for (const d of ["home", "tmp", "cwd", ...(nono ? ["nono"] : [])]) mkdirSync(join(dir, d), { mode: 0o700 });
    const exe = await findExe(AGENTS[agent].binary, io.run, [cfg.workspaceRoot]);
    const home = join(dir, "home");
    const base = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, LANG: "C.UTF-8", TMPDIR: join(dir, "tmp") };
    const auth = await authSource(cfg, agent).resolve(io, { dir: home, nono, purpose: "judge", cli: () => hostCli(cfg, io.home, AGENTS[agent].binary) });
    const box = nono ? judgeBox(cfg, io, tenderDir, dir, exe, agent, auth) : [];
    const env = { ...base, ...AGENTS[agent].judge.env(home, dir, spec) };
    const off = (await AGENTS[agent].judge.off?.(io, exe, env)) ?? [];
    writeAuthFiles(auth);
    const held = auth.tokens?.() ?? [];
    const argv = [...box, ...authCommand([auth], judgeArgv(agent, exe, model, prompt, dir, spec, off, authName(cfg, agent)), undefined, !nono)];
    const res = await io.run(argv, join(dir, "cwd"), JUDGE_SECS, { env, max: 1024 * 1024 });
    try {
      held.push(...(auth.tokens?.() ?? []));
    } catch (e) {
      io.log(`intake: ${agent}'s login copy was not re-read after its run, so only the tokens written before it are checked: ${(e as Error).message}`);
    }
    const texts = [res.out, res.err, ...decoded(agent, res.out)].flatMap((t) => [t, squashed(t)]);
    if (held.some((x) => texts.some((t) => t.includes(x)))) throw new Error(`${agent}'s output holds a token of its login copy, so it is not passed on`);
    // `spawnRun` names a failed command by its first three words, which unboxed are the wrapper script with the key file's path.
    const named = (s: string) => (nono ? s : s.replaceAll(argv.slice(0, 3).join(" "), agent));
    if (res.code === 0) return res.out;
    const why = `${agent} exited ${res.code}: ${reason({ ...res, err: named(res.err) }, named(res.out))}`;
    throw ranOut(res) ? new Timeout(why) : new Error(why);
  } finally {
    await scrap(io, dir);
  }
}

/** Never throws: a failure is the result's `error`. */
export async function runJudge(cfg: Config, io: Io, tenderDir: string, run: JudgeRun, call = callJudge, root = join(cfg.workspaceRoot, ".intake"), sandbox: Repo["sandbox"] = "nono"): Promise<JudgeResult> {
  try {
    if (!Object.hasOwn(AGENTS, run.agent) || !MODEL.test(run.model) || !Object.hasOwn(SPECS, run.ask) || typeof run.prompt !== "string") throw new Error("not a judge task this runner can run");
    const agent = run.agent as AgentName;
    const out = await call(cfg, io, root, tenderDir, run.prompt, { agent, model: run.model }, SPECS[run.ask], sandbox);
    if (!out.trim()) throw new Error(`${agent} answered nothing`);
    const reply = agentReply(agent, out);
    if (reply === undefined) throw new BadReply(`${agent} answered no structured reply`);
    if (jsonBytes({ reply }) > MAX_VERDICT) throw new BadReply(`reply: ${jsonBytes({ reply })} bytes of JSON, at most ${MAX_VERDICT}`);
    return { reply };
  } catch (e) {
    return { error: clean(redact((e as Error).message), 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }), ...(e instanceof BadReply && { answered: true as const }) };
  }
}

export async function runTask(cfg: Config, io: Io, tenderDir: string, task: { id: string; body: string; repo: string }, state = "", call = callJudge, root?: string): Promise<{ result: IntakeResult } | { verdict: JudgeResult }> {
  let body: unknown;
  try {
    body = JSON.parse(task.body);
  } catch {}
  if (!body || typeof body !== "object" || Array.isArray(body)) return { result: { error: `${task.id}: its body is not a JSON object`, rechecks: [] } };
  const key = allowedRepo(cfg, task.repo);
  const unknown = clean(`${task.repo}: not a repo of this runner`, 500);
  if ("ask" in body) return { verdict: key ? await runJudge(cfg, io, tenderDir, body as JudgeRun, call, root, cfg.repos[key]!.sandbox) : { error: unknown } };
  if (!key) return { result: { error: unknown, rechecks: [] } };
  const rule = String((body as IntakeRun).rule);
  const ruleKey = allowedRepo(cfg, rule.slice(0, rule.lastIndexOf(":")));
  if (ruleKey && ruleKey !== key) return { result: { error: clean(`${task.id}: its rule is not one of ${task.repo}'s`, 500), rechecks: [] } };
  return { result: await runIntake(cfg, io, tenderDir, body as IntakeRun, state, root) };
}
