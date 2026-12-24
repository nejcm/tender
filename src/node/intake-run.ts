import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { INTAKE_CMD_MS } from "../session/intake";
import { INTAKE_ATTEMPT, INTAKE_OWNER, intakeRoot, intakeRootOk } from "../session/launcher";
import { redact, redactLeaves } from "../redact";
import type { Config, Io } from "../types";
import { fault, warn } from "../warnings";
import { type Sent, stamp, type Wire } from "./cli";
import type { Grant } from "./tender";

// An attempt dir, running or finished (`.done`), whose removal failed.
const LEFT = /^T-\d+\.\d+(\.done|\.tmp)?$/;
type IntakeRun = { stop: AbortController; wall: number; mono: number; timer?: ReturnType<typeof setTimeout>; ended?: Promise<unknown> };

// Whether the hub's token check takes the names in `r`, which it refuses rather than redacts; never throws, as `r` may be malformed.
const tokenless = (r: any) => {
  try {
    redactLeaves(r);
  } catch {
    return false;
  }
  return [r?.findings, r?.rechecks].flat().flatMap((x) => [x?.key, x?.fixes]).every((v) => typeof v !== "string" || redact(v) === v);
};

/** The intake and judge grants this runner works in the background, each in its own attempt dir, and the answers it owes the hub. */
export function intakeRunner(
  cfg: Config,
  io: Io,
  { post, renew, grantOf, refused, serial, giveBack, granted }: { post: (path: string, body?: object, key?: string) => Promise<Wire>; renew: (holds: object[]) => Promise<Wire>[]; grantOf: (g: Grant) => object; refused: (e: unknown) => boolean; serial: <T>(f: () => Promise<T>) => Promise<T>; giveBack: (g: Grant, reason: string) => Promise<void>; granted: Map<string, Grant> },
) {
  // Intake grants running here, by attempt, each with its stop and the hub's requeue deadline: an answer outlives its lost lease, so its task may be granted again meanwhile.
  const intakes = new Map<Grant, IntakeRun>();
  const intakeLeft = (run: IntakeRun) => Math.min(run.wall - Date.now(), run.mono - performance.now()) - INTAKE_CMD_MS;
  // Stopped INTAKE_CMD_MS before the hub may requeue the claim, so no command of the run outlives it, even when this runner dies first.
  const intakeArm = (run: IntakeRun) => {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => (intakeLeft(run) > 0 ? intakeArm(run) : run.stop.abort(new Error("lease ran out unrenewed"))), Math.max(0, intakeLeft(run))).unref();
  };
  // Checked at each launch as well, since a suspend can hold the stop timer past the cutoff; 10 s cover the kill grace and the drain.
  const intakeSecs = (run: IntakeRun) => (secs: number) => {
    if (intakeLeft(run) <= 0) run.stop.abort(new Error("lease ran out unrenewed"));
    run.stop.signal.throwIfAborted();
    return Math.min(secs, Math.floor((intakeLeft(run) + INTAKE_CMD_MS) / 1000) - 10);
  };
  // A malformed renew answer leaves the last cutoff in place.
  const intakeLease = (g: Grant, sent: Sent, got: Wire) => {
    const run = intakes.get(g);
    // A `claimed` lease has no grace, and the run starts only once the hub has it `working`.
    if (!run || unsent.has(g) || !lease(got) || got.state !== "working") return;
    run.wall = sent.wall + (got.requeue_ms as number);
    run.mono = sent.mono + (got.requeue_ms as number);
    intakeArm(run);
  };
  const lease = (w: unknown): w is { state: string; requeue_ms: number } => typeof (w as Wire | null)?.state === "string" && Number.isFinite((w as Wire).requeue_ms);
  // Out of the counted names first, so a removal that fails frees the slot all the same; the owner record goes last, so the sweep can try again.
  const removeAttempt = async (dir: string) => {
    const done = INTAKE_ATTEMPT.test(basename(dir)) ? `${dir}.done` : dir;
    if (done !== dir) renameSync(dir, done);
    for (const e of readdirSync(done)) if (e !== INTAKE_OWNER) await rm(join(done, e), { recursive: true, force: true });
    rmSync(done, { recursive: true, force: true });
  };
  const attemptDir = (g: Grant) => join(intakeRoot(cfg), `${g.task.id}.${g.attempt_id}`);
  // Answers not yet recorded by the hub, sent again by the tick until it records them or no longer lets this host hold the task.
  const unsent = new Map<Grant, { answer: object; key: string; fallback?: true }>();
  const intakeReport = (g: Grant, body: object, key?: string) => post(`/v1/tasks/${g.task.id}/report`, { attempt_id: g.attempt_id, fence: g.fence, ...body }, key);
  // The hub stores no answer for a typed timeout: it requeues the task or fails it.
  const reported = (answer: object) => {
    const kind = "verdict" in answer ? "verdict" : "result";
    return (answer as Record<string, { timeout?: boolean }>)[kind]?.timeout ? "intake run timed out" : `intake ${kind} recorded`;
  };
  const finish = (g: Grant) => {
    unsent.delete(g);
    clearTimeout(intakes.get(g)?.timer);
    intakes.delete(g);
    if (granted.get(g.task.id) === g) granted.delete(g.task.id);
    void removeAttempt(attemptDir(g)).catch((e: Error) => io.log(`intake ${g.task.id}: its run dir not removed: ${e.message}`));
  };
  // An unsure send goes again under its key, so a report the hub recorded is answered, not redone; a refused one goes once more after a renew, under a new key, since the hub keeps the refusal under the old.
  const deliver = async (g: Grant, again = true): Promise<void> => {
    const p = unsent.get(g);
    if (!p) return;
    const e = await intakeReport(g, p.answer, p.key).then(() => undefined, (x: Wire) => x);
    if (!e) return io.log(`reported ${g.task.id}: ${reported(p.answer)}${p.fallback ? " in place of the refused answer" : ""}`), finish(g);
    if (e.status === 400 && !p.fallback) {
      // A verdict is the agent's own reply; a result was checked here before it was sent, but for a token in a name its script chose.
      if ("result" in p.answer && tokenless(p.answer.result)) warn(io, "intake_result.refused", g.task.repo, g.task.id, { by: "hub" });
      const error = `the hub refused the answer: ${e.message}`.slice(0, 500);
      unsent.set(g, { answer: "verdict" in p.answer ? { verdict: { error } } : { result: { error, rechecks: [] } }, key: `${p.key}:refused`, fallback: true });
      return deliver(g, again);
    }
    if (!refused(e) || !again) return io.log(`intake ${g.task.id}: answer not recorded yet, sent again: ${e.message}`), fault(io, "intake_result", g.task.repo, g.task.id, e);
    const back = await renew([grantOf(g)])[0]!.then(() => true, (x: Error) => (refused(x) ? false : (io.log(`intake ${g.task.id}: answer not recorded yet, renew failed: ${x.message}`), fault(io, "intake_result", g.task.repo, g.task.id, x), undefined)));
    if (back === false) return io.log(`intake ${g.task.id}: answer lost, the hub took the task back: ${e.message}`), finish(g);
    if (back) return (p.key = crypto.randomUUID()), deliver(g, false);
  };
  // The attempt dirs a crashed run or a failed removal left, once any command a crashed run started has run out; only real dirs this runner marked, never through a symlink.
  const sweepIntake = async () => {
    const root = intakeRoot(cfg);
    if (!intakeRootOk(cfg)) return io.log(`intake: ${root} is not a dir, so its attempts were left alone`);
    if (!existsSync(root)) return;
    const live = new Set([...intakes.keys()].map((g) => `${g.task.id}.${g.attempt_id}`));
    const left = readdirSync(root).filter((a) => LEFT.test(a) && !live.has(a) && lstatSync(join(root, a)).isDirectory() && lstatSync(join(root, a, INTAKE_OWNER), { throwIfNoEntry: false })?.isFile());
    await Promise.all(left.map((a) => removeAttempt(join(root, a)).catch((e: Error) => io.log(`intake: ${join(root, a)} not removed: ${e.message}`))));
  };
  const intake = (g: Grant, work: (root: string, signal: AbortSignal, secs: (secs: number) => number) => Promise<{ result: object } | { verdict: object }>) => {
    const root = attemptDir(g);
    // Counted only once it holds the owner record, so the sweep can always take a dir a crash left.
    const tmp = `${root}.tmp`;
    let made = false;
    try {
      mkdirSync(intakeRoot(cfg), { recursive: true });
      if (!intakeRootOk(cfg)) throw new Error(`${intakeRoot(cfg)} is not a dir`);
      mkdirSync(tmp);
      made = true;
      writeFileSync(join(tmp, INTAKE_OWNER), "");
      renameSync(tmp, root);
    } catch (e) {
      try {
        if (made) rmSync(tmp, { recursive: true, force: true });
      } catch {} // A `.tmp` left holds no slot, and the sweep takes it once marked.
      return `its run dir: ${(e as Error).message}`;
    }
    const run: IntakeRun = { stop: new AbortController(), wall: Infinity, mono: Infinity };
    intakes.set(g, run);
    io.log(`claimed ${g.task.id}: intake run, attempt ${g.attempt_id}`);
    void (async () => {
      // A run starts only once the hub has it `working`, whose requeue waits out the grace its commands need.
      const usable = (w: unknown) => lease(w) && w.state === "working" && w.requeue_ms > INTAKE_CMD_MS;
      let sent = stamp();
      let got: unknown = await serial(() => intakeReport(g, { outcome: "working" })).catch((e: Error) => e);
      // A report the hub may have committed (a lost or malformed reply) is settled by one renew, so it charges no retry.
      if (!usable(got) && !(got instanceof Error && refused(got))) (sent = stamp()), (got = await serial(() => renew([grantOf(g)])[0]!).catch((e: Error) => e));
      const why = got instanceof Error ? got.message : !usable(got) ? `the hub answered ${String(JSON.stringify(got)).slice(0, 200)}, not a working lease` : undefined;
      if (why) {
        io.log(`intake ${g.task.id}: not run: ${why}`);
        finish(g);
        return void ((got instanceof Error && refused(got)) || (await giveBack(g, `its working report failed: ${why}`)));
      }
      intakeLease(g, sent, got as Wire);
      const answer = await (run.ended = work(root, run.stop.signal, intakeSecs(run)).catch((e: Error) => e));
      clearTimeout(run.timer);
      if (run.stop.signal.aborted) {
        const why = `stopped: ${(run.stop.signal.reason as Error).message}`;
        return io.log(`intake ${g.task.id}: ${why}`), finish(g), void (await giveBack(g, why));
      }
      if (answer instanceof Error) return io.log(`intake ${g.task.id}: failed: ${answer.message}`), finish(g), void (await giveBack(g, `intake run failed: ${answer.message}`));
      unsent.set(g, { answer, key: `intake:${g.task.id}:${g.attempt_id}` });
      await serial(() => deliver(g));
    })().catch((e: Error) => (io.log(`intake ${g.task.id}: ${e.message}`), fault(io, "intake_result", g.task.repo, g.task.id, e)));
  };
  return { deliver, intake, intakeLease, intakeLeft, intakeReport, intakes, sweepIntake, unsent };
}
