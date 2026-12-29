import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Io, RunnerTracker, Ticket } from "../types";
import { withFile } from "../agents/agent";
import { mtime, put, remove, step } from "../util";
import { invalidRunFile } from "../warnings";

const marker = (dir: string, id: string) => join(dir, `${id}.parked`);

export const readParked = (dir: string, id: string, invalid?: () => void) =>
  withFile(marker(dir, id), (fd, st) => {
    try {
      const p = st.size <= 1024 ? JSON.parse(readFileSync(fd, "utf8")) : undefined;
      if (typeof p?.reason === "string" && Number.isFinite(p.since)) return { reason: p.reason as string, since: p.since as number };
    } catch {}
    invalid?.();
  }) ?? null;

export const clearParked = (io: Io, dir: string, id: string) => remove(io, marker(dir, id));
export const setParked = (io: Io, dir: string, id: string, reason: string) => put(io, marker(dir, id), JSON.stringify({ reason, since: Date.now() }));

export const stallOf = (dir: string, id: string) => (existsSync(join(dir, `${id}.stall`)) ? readFileSync(join(dir, `${id}.stall`), "utf8").trim() : undefined);

// The newest park sidecar names the reason: a stall that was acted on (`unparked`) is over. None: a hand-added label.
function markParked(io: Io, key: string, dir: string, id: string, labeled: boolean) {
  if (!labeled || !existsSync(join(dir, id))) return clearParked(io, dir, id);
  if (readParked(dir, id, invalidRunFile(io, key, id, "parked"))) return;
  const at = (ext: string) => mtime(join(dir, `${id}.${ext}`)) ?? 0;
  const why: [string, number][] = [["stall", stallOf(dir, id) === "unparked" ? 0 : at("stall")], ["handoff", at("handoff")], ["unposted question", at("unposted")]];
  const reason = why.filter(([, t]) => t).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "label";
  put(io, marker(dir, id), JSON.stringify({ reason, since: Date.now() }));
}

export function parkPoll() {
  // Tickets whose marker cleanup removed this poll: a listing that lags it must not write the marker back.
  const unparked = new Set<string>();
  // Marked open tickets no listing reported this poll: they get a fresh label read after reconcile.
  const recheck = new Map<string, () => Promise<void>>();
  return {
    listed(io: Io, key: string, dir: string, id: string, labeled: boolean) {
      recheck.delete(marker(dir, id));
      markParked(io, key, dir, id, labeled && !unparked.has(marker(dir, id)));
    },
    ended(io: Io, dir: string, id: string) {
      unparked.add(marker(dir, id));
      clearParked(io, dir, id);
    },
    // An open ticket whose labels a human removed is in neither listing, so they never clear its marker.
    unlisted(io: Io, tr: RunnerTracker, key: string, dir: string, id: string) {
      if (readParked(dir, id, invalidRunFile(io, key, id, "parked"))) recheck.set(marker(dir, id), () => step(io, `parked ${key}/${id}`, async () => void (readParked(dir, id) && !(await tr.parked({ id, ref: id, repo: key } as Ticket)) && clearParked(io, dir, id))));
    },
    async reread() {
      for (const read of recheck.values()) await read();
    },
  };
}

export type ParkPoll = ReturnType<typeof parkPoll>;
