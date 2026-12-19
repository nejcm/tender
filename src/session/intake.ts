import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AGENTS, authName, authSource, type AgentName, MODEL } from "../agents";
import { authCommand, type AuthResolution, writeAuthFiles } from "../agents/agent";
import { allowedRepo } from "../config/config";
import { loadSession } from "../config/repo-config";
import { isOperatorRule, jsonBytes, LIMITS, MAX_RESULT, MAX_STATE, MAX_VERDICT, OPERATOR_PREFIX, parseCollect, parseRecheck, type Spec, SPECS } from "../intake-protocol";
import type { IntakeResult, IntakeRun, JudgeResult, JudgeRun } from "../protocol";
import type { Config, IntakeRule, Io, Repo, Session } from "../types";
import { clean, findExe, GIT, read, strip } from "../util";
import { isolated, nonoAuthProfile, nonoRun, refuseLoginGrants } from "./launcher";

const JUDGE_SECS = 180;
/** The longest one intake command (clone, fetch, script, judge) runs, `timeout`'s 5 s kill grace included: a run stopped this long before its claim's requeue never overlaps the next attempt. */
export const INTAKE_CMD_MS = (Math.max(LIMITS.secs, JUDGE_SECS) + 5) * 1000;

type Script = (args: string[], extra?: Record<string, string>) => Promise<string>;

class Timeout extends Error {}
// The command's wall-clock kill, as `spawnRun` reports it, not a script or agent that exits 124 by itself.
const ranOut = (res: { code: number; err: string }) => (res.code === 124 || res.code === 137) && / timed out after \d+s/.test(res.err);

// A fresh --shared clone of the commit its rule was read at (`baseSha`) in `dir`, the run's own; under nono, unless the repo runs with no sandbox, the script can write only it, its temp dir and a scratch copy of the hub's state.
async function sandbox(io: Io, dir: string, r: Session, id: string, rule: IntakeRule, tenderDir: string, secrets: Record<string, string>, prior: string, operator = false) {
  const clone = join(dir, "clone");
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const state = join(dir, "state");
  writeFileSync(state, Buffer.from(prior, "base64"));
  await read(io, [...GIT, "-c", "protocol.file.allow=always", "-c", "advice.detachedHead=false", "clone", "-q", "--shared", "--revision", r.baseSha!, "--", r.path, clone], undefined, LIMITS.secs);
  let exe = join(clone, rule.run);
  const extraGrants: [string, string][] = [];
  if (operator) {
    const st = statSync(rule.run, { throwIfNoEntry: false });
    if (!st?.isFile()) throw new Error(`${rule.run}: script file missing or not a regular file`);
    // Bun's module loader reads the script's parent dir, so `--read-file` alone fails EACCES; a private read-only dir keeps sibling host files invisible.
    const scriptDir = join(dir, "script");
    mkdirSync(scriptDir, { mode: 0o700 });
    exe = join(scriptDir, basename(rule.run));
    copyFileSync(rule.run, exe);
    chmodSync(exe, st.mode & 0o555);
    extraGrants.push(["--read", scriptDir]);
  }
  let box: string[] = [];
  if (r.sandbox !== "none") {
    const profile = JSON.parse(readFileSync(join(tenderDir, "nono", "tender-intake.json"), "utf8"));
    profile.environment.allow_vars.push(...Object.keys(secrets));
    profile.network = rule.network.length ? { allow_domain: rule.network } : { block: true };
    if (rule.loopback) profile.linux.isolate = { network: true, loopback: true };
    mkdirSync(join(dir, "nono"));
    writeFileSync(join(dir, "nono", "tender-intake.json"), JSON.stringify(profile));
    box = nonoRun("tender-intake", dir, [["--allow", clone], ["--allow", tmp], ["--allow-file", state], ["--read", join(r.path, ".git", "objects")], ...extraGrants]);
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, LANG: "C.UTF-8", TMPDIR: tmp, TENDER_STATE: state, TENDER_RULE: id, ...secrets };
  const script: Script = async (args, extra) => {
    const res = await io.run([...box, exe, ...rule.args, ...args], clone, LIMITS.secs, { env: { ...env, ...extra }, max: LIMITS.bytes });
    const why = `${[rule.run, ...args].join(" ")} exited ${res.code}: ${clean(res.err, 300)}`;
    if (res.code !== 0) throw ranOut(res) ? new Timeout(why) : new Error(why);
    return res.out;
  };
  return { script, state: () => {
      const n = statSync(state).size;
      if (n > MAX_STATE) throw new Error(`state: ${n} bytes, at most ${MAX_STATE}`);
      return readFileSync(state);
    } };
}

/** Runs an intake task's rule in its sandbox on the rule's `state` (base64) from its claim: each asked recheck, then collect. Never throws; a failure, or a result over `MAX_RESULT`, is the result's `error`. */
export async function runIntake(cfg: Config, io: Io, tenderDir: string, run: IntakeRun, state = "", root = join(cfg.workspaceRoot, ".intake")): Promise<IntakeResult> {
  const rechecks: IntakeResult["rechecks"] = [];
  // A dry run gets its own clones, so it cannot disturb a live run.
  const work = io.dry ? mkdtempSync(join(tmpdir(), "tender-intake-dry-")) : root;
  try {
    const operator = isOperatorRule(run.rule);
    let r: Session | undefined;
    let rule: IntakeRule | undefined;
    if (operator) {
      const name = run.rule.slice(OPERATOR_PREFIX.length);
      const op = cfg.intake?.rules?.find((x) => x.name === name);
      if (!op) throw new Error(`no operator rule ${name} in tender.json`);
      if (run.host !== cfg.host) throw new Error(`${run.rule}: scheduled for host ${run.host ?? "?"}, not ${cfg.host}`);
      const repo = cfg.repos[allowedRepo(cfg, op.repo) ?? ""];
      if (!repo) throw new Error(`${run.rule}: not a repo of this runner`);
      r = await loadSession(io, repo, LIMITS.secs);
      if (!r) throw new Error(`${repo.key}: .tender/ is invalid`);
      rule = op;
    } else {
      const repo = cfg.repos[allowedRepo(cfg, run.rule.slice(0, run.rule.lastIndexOf(":"))) ?? ""];
      if (!repo) throw new Error(`${run.rule}: not a repo of this runner`);
      const name = run.rule.slice(run.rule.lastIndexOf(":") + 1);
      r = await loadSession(io, repo, LIMITS.secs);
      rule = r?.intake.find((x) => x.name === name);
      if (!r || !rule) throw new Error(`no rule ${name} in .tender/config.yaml`);
    }
    const missing = rule.secrets.filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`secrets not set in the runner's environment (.env): ${missing.join(", ")}`);
    mkdirSync(work, { recursive: true });
    const dir = mkdtempSync(join(work, `${rule.name}-`));
    try {
      const box = await sandbox(io, dir, r, run.rule, rule, tenderDir, Object.fromEntries(rule.secrets.map((k) => [k, process.env[k]!])), state, operator);
      for (const { key, done_at } of run.rechecks)
        try {
          rechecks.push({ key, ...parseRecheck(await box.script(["--recheck", key], { TENDER_DONE_AT: done_at })) });
        } catch (e) {
          if (e instanceof Timeout) throw e;
          rechecks.push({ key, error: clean((e as Error).message, 500) });
        }
      const findings = parseCollect(await box.script([]));
      const next = box.state();
      const result = { findings, state: next.toString("base64"), rechecks };
      if (jsonBytes(result) > MAX_RESULT) throw new Error(`result: ${jsonBytes(result)} bytes of JSON, at most ${MAX_RESULT}`);
      return result;
    } finally {
      scrap(io, dir);
    }
  } catch (e) {
    return { error: clean((e as Error).message, 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }), rechecks };
  } finally {
    if (io.dry) scrap(io, work);
  }
}

// A scratch dir left is the attempt dir's to remove, so it never replaces the run's own answer.
const scrap = (io: Io, dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    io.log(`intake: ${dir} not removed: ${(e as Error).message}`);
  }
};

/** The judge agent's stdout as the reply object. */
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
  parsed(out, 0);
  try {
    walk(agentReply(agent, out));
  } catch (e) {
    texts.push((e as Error).message);
  }
  return texts;
}

// Escapes and invisible characters inside a token would evade a plain search, then `clean` would rebuild it downstream.
const squashed = (s: string) => strip(s).replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "");

/** Runs the judge agent in a fresh dir of its own under `root`, with no repo, under nono with only its provider's network unless `sandbox` is `none`, and returns its raw stdout. */
export async function callJudge(cfg: Config, io: Io, root: string, tenderDir: string, prompt: string, { agent, model }: { agent: AgentName; model: string }, spec: Spec, sandbox: Repo["sandbox"] = "nono") {
  const nono = sandbox === "nono";
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "run-"));
  try {
    for (const d of ["home", "tmp", "cwd", ...(nono ? ["nono"] : [])]) mkdirSync(join(dir, d), { mode: 0o700 });
    const exe = await findExe(AGENTS[agent].binary, io.run, [cfg.workspaceRoot]);
    const home = join(dir, "home");
    const base = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, LANG: "C.UTF-8", TMPDIR: join(dir, "tmp") };
    const auth = await authSource(cfg, agent).resolve(io, { dir: home, nono, purpose: "judge" });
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
    const said = nono ? res.err || res.out : (res.err || res.out).replaceAll(argv.slice(0, 3).join(" "), agent);
    const why = `${agent} exited ${res.code}: ${clean(said, 300)}`;
    if (res.code !== 0) throw ranOut(res) ? new Timeout(why) : new Error(why);
    return res.out;
  } finally {
    scrap(io, dir);
  }
}

/** Asks a judge task's agent for its reply on this runner's own login of that agent. Never throws; a failure, or a reply over `MAX_VERDICT`, is the result's `error`. */
export async function runJudge(cfg: Config, io: Io, tenderDir: string, run: JudgeRun, call = callJudge, root = join(cfg.workspaceRoot, ".intake"), sandbox: Repo["sandbox"] = "nono"): Promise<JudgeResult> {
  try {
    if (!Object.hasOwn(AGENTS, run.agent) || !MODEL.test(run.model) || !Object.hasOwn(SPECS, run.ask) || typeof run.prompt !== "string") throw new Error("not a judge task this runner can run");
    const agent = run.agent as AgentName;
    const reply = agentReply(agent, await call(cfg, io, root, tenderDir, run.prompt, { agent, model: run.model }, SPECS[run.ask], sandbox));
    if (reply === undefined) throw new Error(`${agent} answered no structured reply`);
    if (jsonBytes({ reply }) > MAX_VERDICT) throw new Error(`reply: ${jsonBytes({ reply })} bytes of JSON, at most ${MAX_VERDICT}`);
    return { reply };
  } catch (e) {
    return { error: clean((e as Error).message, 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }) };
  }
}

/** What a runner reports for an intake-kind task: an intake run's `result`, or a judge task's `verdict`, sandboxed as the task's repo is. */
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
  if (isOperatorRule(rule)) {
    const name = rule.slice(OPERATOR_PREFIX.length);
    const op = cfg.intake?.rules?.find((x) => x.name === name);
    if (!op) return { result: { error: clean(`no operator rule ${name} in tender.json`, 500), rechecks: [] } };
    if (allowedRepo(cfg, op.repo) !== key) return { result: { error: clean(`${task.id}: its rule is not one of ${task.repo}'s`, 500), rechecks: [] } };
  } else {
    const ruleKey = allowedRepo(cfg, rule.slice(0, rule.lastIndexOf(":")));
    if (ruleKey && ruleKey !== key) return { result: { error: clean(`${task.id}: its rule is not one of ${task.repo}'s`, 500), rechecks: [] } };
  }
  return { result: await runIntake(cfg, io, tenderDir, body as IntakeRun, state, root) };
}
