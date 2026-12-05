import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE } from "../trackers/tender";
import { PHASES, type Io, type Ticket, type Tracker } from "../types";
import { can, put, readRun } from "../util";

export type PhaseStatus = "todo" | "in-progress" | "done";
export interface Phase {
  key: string;
  title: string;
  body: string;
  status: PhaseStatus;
}
export const RANK: Record<PhaseStatus, number> = { todo: 0, "in-progress": 1, done: 2 };
export const MAX_PHASES = 20;
const KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PHASE_MARK = "tender-phase: ";
export const footer = (body: string) => body.trimEnd().split("\n").at(-1)!.trim();

/** Validates the agent-written phases file; it is untrusted, so anything off throws. */
export function parsePhases(raw: string): Phase[] {
  const a = JSON.parse(raw);
  if (!Array.isArray(a) || a.length > MAX_PHASES) throw new Error(`phases: must be an array of at most ${MAX_PHASES}`);
  const keys = new Set<string>();
  return a.map((p, i) => {
    const ok =
      p && typeof p === "object" && Object.keys(p).every((k) => ["key", "title", "body", "status"].includes(k)) &&
      typeof p.key === "string" && KEY.test(p.key) && !keys.has(p.key) &&
      typeof p.title === "string" && p.title.trim().length > 0 && p.title.length <= 120 && !/[\x00-\x1f\x7f]/.test(p.title) &&
      typeof (p.body ?? "") === "string" && (p.body ?? "").length <= 4000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(p.body ?? "") &&
      typeof p.status === "string" && Object.hasOwn(RANK, p.status);
    if (!ok) throw new Error(`phases[${i}]: invalid`);
    keys.add(p.key);
    return { key: p.key, title: p.title.trim(), body: p.body ?? "", status: p.status };
  });
}

const MAX_PHASES_BYTES = 64 * 1024;

export function readPhases(wt: string): Phase[] | undefined {
  const raw = readRun(wt, "phases.json", MAX_PHASES_BYTES);
  return raw === undefined ? undefined : parsePhases(raw);
}

type Sidecar = Record<string, { ref: string; status: PhaseStatus }>;

function readSidecar(file: string): Sidecar | undefined {
  if (!existsSync(file)) return undefined;
  const o = JSON.parse(readFileSync(file, "utf8"));
  const ok = o && typeof o === "object" && !Array.isArray(o) &&
    Object.entries(o).every(([k, v]: [string, any]) => KEY.test(k) && v && typeof v.ref === "string" && typeof v.status === "string" && Object.hasOwn(RANK, v.status));
  if (!ok) throw new Error(`${file}: invalid`);
  return o;
}

/** Phase progress for `<dir>/<id>`: the agent's file, else the sidecar titled by key; null if none or invalid. */
export function phaseProgress(dir: string, id: string) {
  try {
    const live = readPhases(join(dir, id));
    const synced = live ? undefined : readSidecar(join(dir, `${id}.phases.json`));
    const all = live ?? (synced && Object.entries(synced).map(([key, s]) => ({ key, title: key, status: s.status })));
    if (!all) return null;
    const items = all.slice(0, MAX_PHASES).map(({ key, title, status }) => ({ key, title, status }));
    return { done: all.filter((p) => p.status === "done").length, total: all.length, items };
  } catch {
    return null;
  }
}

// `done` is held at in-progress until `final` (PR exists) so a tracker's parent auto-close can't end the session mid-work.
export async function syncPhases(t: Ticket, tr: Tracker, io: Io, dir: string, final: boolean, source = tr.describe()) {
  // Sub-tickets are progress, not state changes, so the hub does not write them.
  if (source === NATIVE.name || !can(io, tr, source, "phase mirroring", ...PHASES) || tr.outbox) return;
  const phases = readPhases(join(dir, t.id));
  if (!phases) return;
  const sidecar = join(dir, `${t.id}.phases.json`);
  const synced = readSidecar(sidecar) ?? {};
  const save = () => put(io, sidecar, JSON.stringify(synced, null, 2));
  for (const p of phases) {
    let s = Object.hasOwn(synced, p.key) ? synced[p.key] : undefined;
    if (!s) {
      if (Object.keys(synced).length >= MAX_PHASES) throw new Error(`phases: more than ${MAX_PHASES} created for ${t.id}`);
      const title = `${t.id}: ${p.title}`;
      const known = new Set(Object.values(synced).map((x) => x.ref));
      // Adopt a sub-ticket left by a lost sidecar write, by its footer key.
      const marked = (await tr.listPhases(t)).filter((x) => !known.has(x.ref) && footer(x.body) === PHASE_MARK + p.key);
      if (marked.length > 1) io.log(`phase ${t.id}/${p.key}: ${marked.length} sub-tickets claim it, adopting none`);
      const orphan = marked.length === 1 ? marked[0] : undefined;
      const body = p.body ? `${p.body}\n\n${PHASE_MARK}${p.key}` : PHASE_MARK + p.key;
      s = synced[p.key] = { ref: orphan?.ref ?? (await tr.createPhase(t, title, body)), status: "todo" };
      save();
    }
    const want = !final && p.status === "done" ? "in-progress" : p.status;
    if (RANK[want] < RANK[s.status]) io.log(`phase ${t.id}/${p.key}: ignoring ${s.status} -> ${want}`);
    if (RANK[want] <= RANK[s.status]) continue;
    await tr.setPhase(t, s.ref, want as "in-progress" | "done");
    s.status = want;
    save();
  }
}
