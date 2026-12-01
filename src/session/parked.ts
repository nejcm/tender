import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../types";
import { withFile } from "../ui/tail";
import { mtime, put, remove } from "../util";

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
export function markParked(io: Io, dir: string, id: string, labeled: boolean) {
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
