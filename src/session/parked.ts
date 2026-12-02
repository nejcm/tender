import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Io, Source, Ticket, Tracker } from "../types";
import { adapterOf } from "../trackers";
import { withFile } from "../ui/tail";
import { mtime, put, remove, step } from "../util";

const marker = (dir: string, id: string) => join(dir, `${id}.parked`);

/** `<ID>.parked`: why the ticket carries needs-human and since when (ms); a missing, unsafe or invalid file is not parked. */
export const readParked = (dir: string, id: string) =>
  withFile(marker(dir, id), (fd, st) => {
    try {
      const p = st.size <= 1024 ? JSON.parse(readFileSync(fd, "utf8")) : undefined;
      return typeof p?.reason === "string" && Number.isFinite(p.since) ? { reason: p.reason as string, since: p.since as number } : undefined;
    } catch {}
  }) ?? null;

export const clearParked = (io: Io, dir: string, id: string) => remove(io, marker(dir, id));

// The newest park sidecar names the reason: `.stall` is never cleared, so a later park must outrank it. None: a hand-added label.
function markParked(io: Io, dir: string, id: string, labeled: boolean) {
  if (!labeled || !existsSync(join(dir, id))) return clearParked(io, dir, id);
  if (readParked(dir, id)) return;
  const at = (ext: string) => mtime(join(dir, `${id}.${ext}`)) ?? 0;
  let capped = false;
  try {
    capped = JSON.parse(readFileSync(join(dir, `${id}.feedback`), "utf8")).capped === true;
  } catch {}
  const why: [string, number][] = [["stall", at("stall")], ["feedback rounds", capped ? at("feedback") : 0], ["handoff", at("handoff")], ["unposted question", at("unposted")]];
  const reason = why.filter(([, t]) => t).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "label";
  put(io, marker(dir, id), JSON.stringify({ reason, since: Date.now() }));
}

/** One poll's marker guards; reread the unlisted tickets after all listings. */
export function parkPoll() {
  // Tickets whose marker cleanup removed this poll: a listing that lags it must not write the marker back.
  const unparked = new Set<string>();
  // Marked open tickets no listing reported this poll: they get a fresh label read after reconcile.
  const recheck = new Map<string, () => Promise<void>>();
  return {
    listed(io: Io, dir: string, id: string, labeled: boolean) {
      recheck.delete(marker(dir, id));
      markParked(io, dir, id, labeled && !unparked.has(marker(dir, id)));
    },
    ended(io: Io, dir: string, id: string) {
      unparked.add(marker(dir, id));
      clearParked(io, dir, id);
    },
    // An open ticket whose labels a human removed is in neither listing, so they never clear its marker.
    unlisted(io: Io, tr: Tracker, key: string, dir: string, id: string, s?: Source) {
      // No listing holds the ticket, so its ref is rebuilt from the id by its source's tracker.
      const ref = adapterOf(id, s)?.refOf?.(id) ?? id;
      if (readParked(dir, id)) recheck.set(marker(dir, id), () => step(io, `parked ${key}/${id}`, async () => void (readParked(dir, id) && !(await tr.parked({ id, ref, repo: key } as Ticket)) && clearParked(io, dir, id))));
    },
    async reread() {
      for (const read of recheck.values()) await read();
    },
  };
}

export type ParkPoll = ReturnType<typeof parkPoll>;
