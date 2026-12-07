import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSession } from "../config/repo-config";
import { jsonBytes, LIMITS, MAX_RESULT, MAX_STATE, parseCollect, parseRecheck } from "../intake-protocol";
import type { IntakeResult, IntakeRun } from "../protocol";
import type { Config, IntakeRule, Io, Session } from "../types";
import { clean, GIT, read, SLOW_SECS } from "../util";
import { nonoRun } from "./launcher";

type Script = (args: string[], extra?: Record<string, string>) => Promise<string>;

class Timeout extends Error {}

// A fresh --shared clone of origin/<base> per run, always under nono: the script can write only it, its temp dir and a scratch copy of the hub's state.
async function sandbox(io: Io, work: string, r: Session, id: string, rule: IntakeRule, tenderDir: string, secrets: Record<string, string>, prior: string) {
  const dir = join(work, r.key, rule.name);
  const clone = join(dir, "clone");
  const tmp = join(dir, "tmp");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const state = join(dir, "state");
  writeFileSync(state, Buffer.from(prior, "base64"));
  await read(io, [...GIT, "-c", "protocol.file.allow=always", "-c", "advice.detachedHead=false", "clone", "-q", "--shared", "--revision", `refs/remotes/origin/${r.baseBranch}`, "--", r.path, clone], undefined, SLOW_SECS);
  const profile = JSON.parse(readFileSync(join(tenderDir, "nono", "tender-intake.json"), "utf8"));
  profile.environment.allow_vars.push(...Object.keys(secrets));
  profile.network = rule.network.length ? { allow_domain: rule.network } : { block: true };
  if (rule.loopback) profile.linux.isolate = { network: true, loopback: true };
  mkdirSync(join(dir, "nono"));
  writeFileSync(join(dir, "nono", "tender-intake.json"), JSON.stringify(profile));
  const box = nonoRun("tender-intake", dir, [["--allow", clone], ["--allow", tmp], ["--allow-file", state], ["--read", join(r.path, ".git", "objects")]]);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: io.home, LANG: "C.UTF-8", TMPDIR: tmp, TENDER_STATE: state, TENDER_RULE: id, ...secrets };
  const script: Script = async (args, extra) => {
    const res = await io.run([...box, join(clone, rule.run), ...rule.args, ...args], clone, LIMITS.secs, { env: { ...env, ...extra }, max: LIMITS.bytes });
    const why = `${[rule.run, ...args].join(" ")} exited ${res.code}: ${clean(res.err, 300)}`;
    if (res.code !== 0) throw (res.code === 124 || res.code === 137) && / timed out after \d+s/.test(res.err) ? new Timeout(why) : new Error(why);
    return res.out;
  };
  return { script, state: () => {
      const n = statSync(state).size;
      if (n > MAX_STATE) throw new Error(`state: ${n} bytes, at most ${MAX_STATE}`);
      return readFileSync(state);
    }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Runs an intake task's rule in its sandbox on the rule's `state` (base64) from its claim: each asked recheck, then collect. Never throws; a failure, or a result over `MAX_RESULT`, is the result's `error`. */
export async function runIntake(cfg: Config, io: Io, tenderDir: string, run: IntakeRun, state = ""): Promise<IntakeResult> {
  const rechecks: IntakeResult["rechecks"] = [];
  // A dry run gets its own clones, so it cannot disturb a live run.
  const work = io.dry ? mkdtempSync(join(tmpdir(), "tender-intake-dry-")) : join(cfg.workspaceRoot, ".intake");
  try {
    const repo = cfg.repos[run.rule.slice(0, run.rule.lastIndexOf(":"))];
    if (!repo) throw new Error(`${run.rule}: not a repo of this runner`);
    const name = run.rule.slice(run.rule.lastIndexOf(":") + 1);
    const r = await loadSession(io, repo, SLOW_SECS);
    const rule = r?.intake.find((x) => x.name === name);
    if (!r || !rule) throw new Error(`no rule ${name} in .tender/config.yaml`);
    const missing = rule.secrets.filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`secrets not set in the runner's environment (.env): ${missing.join(", ")}`);
    const box = await sandbox(io, work, r, run.rule, rule, tenderDir, Object.fromEntries(rule.secrets.map((k) => [k, process.env[k]!])), state);
    try {
      for (const { key, done_at } of run.rechecks)
        try {
          rechecks.push({ key, ...parseRecheck(await box.script(["--recheck", key], { TENDER_DONE_AT: done_at })) });
        } catch (e) {
          rechecks.push({ key, error: clean((e as Error).message, 500) });
        }
      const findings = parseCollect(await box.script([]));
      const next = box.state();
      const result = { findings, state: next.toString("base64"), rechecks };
      if (jsonBytes(result) > MAX_RESULT) throw new Error(`result: ${jsonBytes(result)} bytes of JSON, at most ${MAX_RESULT}`);
      return result;
    } finally {
      box.done();
    }
  } catch (e) {
    return { error: clean((e as Error).message, 500) || "failed", ...(e instanceof Timeout && { timeout: true as const }), rechecks };
  } finally {
    if (io.dry) rmSync(work, { recursive: true, force: true });
  }
}
