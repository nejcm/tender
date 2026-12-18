import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker } from "../node/worker";
import { findingLabels } from "../config/profile";
import type { Io, TaskType, Ticket } from "../types";
import { withFile } from "../agents/agent";
import { clean, put, readRun } from "../util";
import { invalidRunFile } from "../warnings";

export type PhaseStatus = "todo" | "in-progress" | "done";
export interface Step {
  title: string;
  status: PhaseStatus;
}
export interface Phase {
  key: string;
  title: string;
  body: string;
  status: PhaseStatus;
  steps?: Step[];
}
export const RANK: Record<PhaseStatus, number> = { todo: 0, "in-progress": 1, done: 2 };
export const MAX_PHASES = 20;
/** The keys every feedback round records (prompts/protocol.md); the hub does not count them toward `MAX_PHASES`. */
export const ROUND_KEYS = ["feedback", "review"];
export const PHASE_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PHASE_MARK = "tender-phase: ";
export const footer = (body: string) => body.trimEnd().split("\n").at(-1)!.trim();
export const MAX_STEPS = 8;

const validStatus = (v: unknown): v is PhaseStatus => typeof v === "string" && Object.hasOwn(RANK, v);
const validStep = (x: any) =>
  x && typeof x === "object" && Object.keys(x).every((k) => ["title", "status"].includes(k)) &&
  typeof x.title === "string" && clean(x.title).length > 0 && x.title.length <= 80 && !/[\x00-\x1f\x7f]/.test(x.title) && validStatus(x.status);

// Steps are display-only, so a bad list is dropped rather than failing the file that pushes and mirrors run on.
function parseSteps(v: unknown): Step[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_STEPS || !v.every(validStep)) return undefined;
  return v.map((x) => ({ title: x.title.trim(), status: x.status }));
}

/** Validates the agent-written phases file; it is untrusted, so anything off throws. */
export function parsePhases(raw: string): Phase[] {
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > MAX_PHASES) throw new Error(`phases: must be an array of at most ${MAX_PHASES}`);
  const keys = new Set<string>();
  return a.map((p, i) => {
    const ok =
      p && typeof p === "object" && Object.keys(p).every((k) => ["key", "title", "body", "status", "steps"].includes(k)) &&
      typeof p.key === "string" && PHASE_KEY.test(p.key) && !keys.has(p.key) &&
      typeof p.title === "string" && clean(p.title).length > 0 && p.title.length <= 120 && !/[\x00-\x1f\x7f]/.test(p.title) &&
      typeof (p.body ?? "") === "string" && (p.body ?? "").length <= 4000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(p.body ?? "") &&
      validStatus(p.status);
    if (!ok) throw new Error(`phases[${i}]: invalid`);
    keys.add(p.key);
    const steps = parseSteps(p.steps);
    return { key: p.key, title: p.title.trim(), body: p.body ?? "", status: p.status, ...(steps && { steps }) };
  });
}

const MAX_PHASES_BYTES = 64 * 1024;

export function readPhases(wt: string): Phase[] | undefined {
  const raw = readRun(wt, "phases.json", MAX_PHASES_BYTES);
  return raw === undefined ? undefined : parsePhases(raw);
}

/** A hub 400 is final: logged, and the caller records the write as sent so it is not retried every pass. */
export function refused(io: Io, what: string, e: unknown) {
  if ((e as { status?: number }).status !== 400) throw e;
  io.log(`${what}: the hub refused it, not sent again: ${(e as Error).message}`);
}

// What the hub was last sent per phase key, `done` held as in-progress until final.
type Sidecar = Record<string, PhaseStatus>;
export interface PhaseTime {
  startedAt: number | null;
  endedAt?: number;
}
type PhaseTimes = Record<string, PhaseTime>;

const timesFile = (dir: string, id: string) => join(dir, `${id}.phase-times.json`);

function readSidecar(file: string): Sidecar | undefined {
  if (!existsSync(file)) return undefined;
  const o = JSON.parse(readFileSync(file, "utf8"));
  const ok = o && typeof o === "object" && !Array.isArray(o) && Object.entries(o).every(([k, v]) => PHASE_KEY.test(k) && typeof v === "string" && Object.hasOwn(RANK, v));
  if (!ok) throw new Error(`${file}: invalid`);
  return o;
}

function parsePhaseTimes(fd: number, size: number): PhaseTimes | undefined {
  try {
    if (size > MAX_PHASES_BYTES) return undefined;
    const o = JSON.parse(readFileSync(fd, "utf8"));
    if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
    const out: PhaseTimes = Object.create(null);
    for (const [k, v] of Object.entries(o)) {
      if (!PHASE_KEY.test(k) || !v || typeof v !== "object" || Array.isArray(v)) return undefined;
      const { startedAt, endedAt, ...extra } = v as Record<string, unknown>;
      if (Object.keys(extra).length) return undefined;
      const start = startedAt === undefined ? null : startedAt;
      if (start !== null && (typeof start !== "number" || !Number.isFinite(start))) return undefined;
      if (endedAt !== undefined && (typeof endedAt !== "number" || !Number.isFinite(endedAt))) return undefined;
      if (start === null && endedAt === undefined) return undefined;
      if (start !== null && endedAt !== undefined && endedAt < start) return undefined;
      out[k] = endedAt === undefined ? { startedAt: start } : { startedAt: start, endedAt };
    }
    return out;
  } catch {}
}

export function readPhaseTimes(dir: string, id: string, invalid?: () => void): PhaseTimes {
  return (
    withFile(timesFile(dir, id), (fd, st) => {
      const times = parsePhaseTimes(fd, st.size);
      if (!times) invalid?.();
      return times;
    }) ?? Object.create(null)
  );
}

export function recordPhaseTimes(t: { id: string; repo: string }, io: Io, dir: string, phases: Phase[], now = Date.now()) {
  const times = readPhaseTimes(dir, t.id, invalidRunFile(io, t.repo, t.id, "phase-times"));
  let nonRound = Object.keys(times).filter((k) => !ROUND_KEYS.includes(k)).length;
  let changed = false;
  const finished: { key: string; startedAt: number; endedAt: number }[] = [];
  for (const p of phases) {
    if (p.status === "todo") continue;
    const cur = Object.hasOwn(times, p.key) ? times[p.key] : undefined;
    if (!cur) {
      const isRound = ROUND_KEYS.includes(p.key);
      if (!isRound && nonRound >= MAX_PHASES) continue;
      times[p.key] = p.status === "in-progress" ? { startedAt: now } : { startedAt: null, endedAt: now };
      if (!isRound) nonRound++;
      changed = true;
    } else if (p.status === "done" && cur.endedAt === undefined && cur.startedAt !== null) {
      const endedAt = Math.max(cur.startedAt, now);
      times[p.key] = { startedAt: cur.startedAt, endedAt };
      changed = true;
      finished.push({ key: p.key, startedAt: cur.startedAt, endedAt });
    }
  }
  if (!changed) return;
  put(io, timesFile(dir, t.id), JSON.stringify(times, null, 2));
  const type = savedType(dir, t.id, invalidRunFile(io, t.repo, t.id, "type"))?.name;
  for (const f of finished) {
    io.event?.("phase", t.repo, t.id, { key: f.key, startedAt: f.startedAt, endedAt: f.endedAt, durationMs: f.endedAt - f.startedAt, ...(type && { type }) }, `${f.key}:${f.startedAt}`);
  }
}

/** Phase progress for `<dir>/<id>`: the agent's file, else the sidecar titled by key, with observed timestamps; null if none or invalid. */
export function phaseProgress(dir: string, id: string) {
  try {
    const live = readPhases(join(dir, id));
    const synced = live ? undefined : readSidecar(join(dir, `${id}.phases.json`));
    const all = live ?? (synced && Object.entries(synced).map(([key, status]) => ({ key, title: key, status })));
    if (!all) return null;
    const times = readPhaseTimes(dir, id);
    const items = all.slice(0, MAX_PHASES).map(({ key, title, status, steps }: { key: string; title: string; status: PhaseStatus; steps?: Step[] }) => {
      const t = Object.hasOwn(times, key) ? times[key] : undefined;
      return { key, title, status, startedAt: t?.startedAt ?? null, endedAt: t?.endedAt ?? null, ...(steps && { steps }) };
    });
    return { done: all.filter((p) => p.status === "done").length, total: all.length, items };
  } catch {
    return null;
  }
}

const MAX_TYPE_BYTES = 128 * 1024;

/** Records `type` in `file` with the label of each of `types` a finding may be filed as; labels that would not fit are logged and left out. */
export function saveType(io: Io, file: string, type: TaskType, types: TaskType[]) {
  const base = { name: type.name, instructions: type.instructions, ...(type.mirrorPhases && { mirrorPhases: true }) };
  const full = JSON.stringify({ ...base, labels: findingLabels(types) });
  if (Buffer.byteLength(full) <= MAX_TYPE_BYTES) return put(io, file, full);
  io.log(`${file}: the types' finding labels are over ${MAX_TYPE_BYTES} bytes, so findings are filed without a label`);
  put(io, file, JSON.stringify(base));
}

/** The task type recorded at start in `<dir>/<id>.type`, with the label of each type a finding may be filed as; null if none or invalid, and `invalid` is called for an invalid file or `labels`. */
export function savedType(dir: string, id: string, invalid?: () => void) {
  return (
    withFile(join(dir, `${id}.type`), (fd, st) => {
      let t;
      try {
        t = st.size <= MAX_TYPE_BYTES ? JSON.parse(readFileSync(fd, "utf8")) : undefined;
      } catch {}
      const labels: Record<string, string> | undefined = t?.labels && typeof t.labels === "object" && !Array.isArray(t.labels) && Object.values(t.labels).every((l) => typeof l === "string") ? t.labels : undefined;
      const named = typeof t?.name === "string" && typeof t.instructions === "string";
      // `saveType` leaves `labels` out when they are too large, so only a present one that is not a string map is invalid.
      if (!named || (t.labels !== undefined && !labels)) invalid?.();
      return named ? { name: t.name as string, instructions: t.instructions as string, mirrorPhases: t.mirrorPhases === true, labels: labels ?? {} } : undefined;
    }) ?? null
  );
}

// `done` is held at in-progress until `final` (PR exists) so a tracker's parent auto-close can't end the session mid-work.
/** Records phase timestamps for every session and, for a ticket whose tracker and type mirror phases, sends the agent's phases to the hub whenever a phase is new or moved forward. */
export async function syncPhases(t: Ticket & { repo: string }, io: Io, dir: string, final: boolean, worker: Pick<Worker, "attach">, now = Date.now()) {
  const phases = readPhases(join(dir, t.id));
  if (!phases) return;
  recordPhaseTimes(t, io, dir, phases, now);
  if (!t.hub?.phases || !savedType(dir, t.id, invalidRunFile(io, t.repo, t.id, "type"))?.mirrorPhases) return;
  const sidecar = join(dir, `${t.id}.phases.json`);
  const synced = readSidecar(sidecar) ?? {};
  const want = (p: Phase) => (!final && p.status === "done" ? "in-progress" : p.status);
  const ahead = phases.filter((p) => !Object.hasOwn(synced, p.key) || RANK[want(p)] > RANK[synced[p.key]!]);
  if (!ahead.length) return;
  const answer = await worker.attach(t.repo, t.id, "phases", { phases, final }).catch((e) => refused(io, `phases ${t.id}`, e));
  if (answer?.dropped?.length) io.log(`phases ${t.id}: the hub mirrors at most ${MAX_PHASES} phase keys a task, dropped: ${answer.dropped.join(", ")}`);
  for (const p of ahead) synced[p.key] = want(p);
  put(io, sidecar, JSON.stringify(synced, null, 2));
}
