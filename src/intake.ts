import { adapter, adapters } from "./trackers";
import { securityFact } from "./config/repo-config";
import type { Finding } from "./protocol";
import { INTAKE, type Config, type Io, type Session, type Source, type Target, type Ticket, type Tracker, type With } from "./types";
import { can, clean, lacks } from "./util";

export type Facts = Finding["facts"];

export const ownLabels = (s: Source) => [s.readyLabel, s.needsHumanLabel, ...(adapter(s.tracker)?.ownLabels?.(s) ?? [])];

/** No key holds a space, so it is no other key's. */
export const filingKey = (rule: string, key: string, seq: number) => `${rule}:${key}${seq > 1 ? ` ${seq}` : ""}`;
export const marker = (rule: string, key: string, seq = 1) => `tender-intake: ${filingKey(rule, key, seq)}`;

export function autoLabels(rules: Facts[], facts: Facts) {
  if (securityFact(facts.categories)) return false;
  return rules.some((r) =>
    Object.entries(r).every(([k, v]) => {
      const min = /^min([A-Z])(\w*)$/.exec(k);
      if (!min) return facts[k] === v;
      const f = facts[min[1]!.toLowerCase() + min[2]];
      return typeof f === "number" && typeof v === "number" && f >= v;
    }),
  );
}

export function changed(old: Facts, now: Facts) {
  const keys = new Set([...Object.keys(old), ...Object.keys(now)]);
  return [...keys].some((k) => {
    const [a, b] = [old[k], now[k]];
    if (typeof a === "number" && typeof b === "number") return Math.abs(b - a) >= Math.max(1, Math.abs(a) / 2);
    return a !== b;
  });
}

export function ticketAt(url: string, repo: string, sources?: Source[]): Ticket | undefined {
  const by = sources ?? adapters().map((a) => ({ name: a.system, tracker: a.system, readyLabel: "", needsHumanLabel: "" }));
  for (const s of by) {
    const t = adapter(s.tracker)?.fromUrl?.(s, url, repo);
    if (t) return t;
  }
}

export function intakeSource(cfg: Config, r: Session): Source {
  const named = Object.keys(r.tracker ?? {});
  const fits = cfg.sources.filter((s) => {
    const a = adapter(s.tracker);
    return named.length ? named.includes(s.tracker) && (a?.files?.(s, r.tracker![s.tracker]) ?? true) : !!a?.repoNative;
  });
  if (fits.length !== 1) throw new Error(`${fits.length} ${named.length ? `${named.join(" or ")} sources for the repo's tracker block` : `${adapters().filter((a) => a.repoNative).map((a) => a.system).join(" or ")} sources`} to file into, need exactly one`);
  return fits[0]!;
}

export function canFile(io: Io, tr: Tracker, s: Source, feature: string): tr is With<(typeof INTAKE)[number]> {
  if (adapter(s.tracker)?.fromUrl) return can(io, tr, s.name, feature, ...INTAKE);
  lacks(io, s.name, feature, "its adapter has no fromUrl");
  return false;
}

export const intakeTarget = (r: Session, s: Source): Target => ({ repo: r.key, config: r.tracker?.[s.tracker] });

export const fixesMarker = (shortId: string) => `tender-intake-fixes: ${shortId}`;
export const recheckMarker = (rule: string, key: string) => `tender-intake-recheck: ${rule}:${key}`;
export const returnMarker = (rule: string, key: string, doneAt: string) => `tender-intake-return: ${rule}:${key} ${doneAt}`;

export type MarkerTicket = { url: string; body: string; own?: boolean };

/** Author-checked when the tracker has `markerTickets`, else a URL-only hit with unknown author. */
export async function markerLookup(tr: With<"findMarker">, target: Target, m: string): Promise<MarkerTicket[]> {
  if (tr.markerTickets) return tr.markerTickets(target, m);
  const url = await tr.findMarker(target, m);
  return url ? [{ url, body: "", own: undefined }] : [];
}

export function markerMatch(found: MarkerTicket[], repo: string, s: Source): { hit: MarkerTicket; ticket: Ticket } | { why: string } {
  if (!found.length) return { why: "no issue carries its marker yet" };
  if (found.length > 1) return { why: `${found.length} issues carry its marker` };
  const hit = found[0]!;
  if (hit.own !== true) return { why: hit.own === false ? `${clean(hit.url)} carries its marker but tender's tracker user did not file it` : `${clean(hit.url)} carries its marker but its author is unknown` };
  const ticket = ticketAt(hit.url, repo, [s]);
  if (!ticket) return { why: `unexpected ticket URL ${clean(hit.url)}` };
  return { hit, ticket };
}
