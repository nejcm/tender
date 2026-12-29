import { forgeOf } from "../forges";
import type { Watch } from "../hub/intake";
import { redact } from "../redact";
import type { Config, Io, Source, Ticket, Tracker } from "../types";
import type { Context } from "./adapter";
import { within } from "../util";
import { asError, plugins } from "./plugins";
import { adapter, adapters } from "./registry";

export type { Adapter, Context, SourceBase } from "./adapter";
export type { ClickUpSource } from "./clickup";
export type { GitHubSource } from "./github";
export type { JiraSource } from "./jira";
export type { LinearSource } from "./linear";
export type { PlaneSource } from "./plane";
export { adapter, adapters, branchTicket, issueArg, register, secretEnv, sourceSystems, ticketArg, ticketRefs, withoutTrackerSecrets } from "./registry";

export function makeTracker(s: Source, io: Io, repos: string[], repoTargets: Context["repoTargets"] = async () => [], bases: Record<string, string> = {}): Tracker {
  const a = adapter(s.tracker);
  if (!a?.make) throw new Error(`source ${s.name}: tracker ${s.tracker} is not registered`);
  return guarded(a.make(s, { io, repos, bases, repoTargets }), plugins().some((p) => p.system === s.tracker));
}

const PLUGIN_MS = 2 * 60_000;
// These may read a whole tracker, page by page.
const PLUGIN_SCANS = ["changes", "findMarker", "markerTickets", "listRecent"];
const PLUGIN_SCAN_MS = 15 * 60_000;

const PUBLISHED_ARGS: Partial<Record<keyof Tracker, number[]>> = { comment: [1], toReview: [1], toReadyToMerge: [1], createPhase: [1, 2], createTicket: [1, 2], fileTicket: [1, 2] };

// A new object reading the real one on each use, not a proxy: a frozen plugin or one with #private fields breaks under a proxy.
const guarded = (t: Tracker, plugin: boolean): Tracker => {
  if (!t || typeof t !== "object") return t;
  const keys = new Set<string>();
  for (let o: object | null = t; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (k !== "constructor") keys.add(k);
  const call = (k: string, f: Function) => {
    const at = PUBLISHED_ARGS[k as keyof Tracker] ?? [];
    const safe = (args: unknown[]) => args.map((x, i) => (at.includes(i) && typeof x === "string" ? redact(x) : x));
    if (!plugin) return (...args: unknown[]) => f.apply(t, safe(args));
    return (...args: unknown[]) => {
      let over = false;
      const fail = (e: unknown) => {
        over = true;
        throw asError(e);
      };
      // A call given up on must not write once its slow read ends: the write may have been sent again by then.
      const still = (v?: unknown) => (over ? fail(`${k} already timed out or failed`) : v);
      const back = (v: any) => (typeof v?.then === "function" ? v.then(still) : v);
      const live = safe(args).map((x) => (typeof x === "function" ? (...a: unknown[]) => (still(), back(x(...a))) : x));
      try {
        const out = f.apply(t, live);
        return typeof out?.then === "function" ? within(PLUGIN_SCANS.includes(k) ? PLUGIN_SCAN_MS : PLUGIN_MS, Promise.resolve(out)).catch(fail) : out;
      } catch (e) {
        fail(e);
      }
    };
  };
  const wrapper = {};
  for (const k of keys)
    Object.defineProperty(wrapper, k, {
      enumerable: true,
      get: () => {
        const v = (t as any)[k];
        return typeof v === "function" ? call(k, v) : v;
      },
    });
  return wrapper as Tracker;
};

const CORE = ["describe", "closed", "claim", "toReview", "done", "park", "parked", "comment", "comments", "view"] as const;

export function invalidTracker(t: any) {
  if (!t || typeof t !== "object") return "make must return a tracker object";
  const missing = CORE.find((f) => typeof t[f] !== "function");
  if (missing) return `the tracker's ${missing} must be a function`;
  const bad = ["changes", "webhook", "verifyWebhook"].find((f) => t[f] !== undefined && typeof t[f] !== "function");
  if (bad) return `the tracker's ${bad} must be a function`;
  if (!t.webhook !== !t.verifyWebhook) return "the tracker's webhook and verifyWebhook must both be set or both be absent";
}

/** Throws for a source with neither feed, as the hub would never make a task for its tickets. */
export function watches(cfg: Config, io: Io, repoTargets?: (system: string) => Context["repoTargets"]): Watch[] {
  const repos = Object.keys(cfg.repos);
  const bases = Object.fromEntries(Object.entries(cfg.repos).flatMap(([k, r]) => (r.baseBranch ? [[k, r.baseBranch]] : [])));
  const byRepo = new Map(Object.entries(cfg.repos).map(([k, r]) => [k.toLowerCase(), r.feedbackAuthors]));
  const authors = (repo: string) => byRepo.get(repo.toLowerCase()) ?? [];
  const ws = cfg.sources.map((s): Watch => {
    const tracker = makeTracker(s, io, repos, repoTargets?.(s.tracker), bases);
    const why = invalidTracker(tracker);
    if (why) throw new Error(`source ${s.name}: ${why}`);
    if (!tracker.changes && !tracker.webhook) throw new Error(`source ${s.name}: tracker ${s.tracker} has neither changes nor webhook, so the hub would never make a task for its tickets`);
    return { adapter: s.name, system: s.tracker, tracker, forge: s.tracker === "github", ...(tracker.removeLabels && { stateLabels: adapter(s.tracker)?.ownLabels?.(s) }), ...(adapter(s.tracker)?.stableAuthor && { authors }) };
  });
  if (ws.some((w) => w.forge) || !repos.length) return ws;
  const f = forgeOf();
  return [...ws, { adapter: `${f.name}.prs`, system: f.name, tracker: f.prFeed(io, repos, bases), forge: true }];
}

export function refRouter(cfg: Config, io: Io) {
  const repos = Object.keys(cfg.repos);
  const made = new Map<Source, Tracker>();
  const tracker = (s: Source) => made.get(s) ?? made.set(s, makeTracker(s, io, repos)).get(s)!;
  const route = (system: string, externalId: string, site?: string): { tracker: Tracker; ticket: Ticket; label: string; readyLabel: string; site?: string } | undefined => {
    const a = adapter(system);
    for (const s of a ? cfg.sources.filter((x) => x.tracker === system) : []) {
      const ticket = a!.ticket(s, externalId);
      if (!ticket || (site !== undefined && a!.site?.(s) !== site) || (ticket.repo !== undefined && !repos.includes(ticket.repo))) continue;
      return { tracker: tracker(s), label: s.needsHumanLabel, readyLabel: s.readyLabel, site: a!.site?.(s), ticket };
    }
  };
  return Object.assign(route, { sources: cfg.sources });
}

export async function linkUser(io: Io, system: string, user: string) {
  const a = adapter(system);
  if (!a?.user) throw new Error(`tracker must be one of ${adapters().filter((x) => x.user).map((x) => x.system).join(", ")}`);
  return a.user.normalize(a.user.lookup ? await a.user.lookup(io, user) : user);
}

export const userKey = (system: string, id: string) => adapter(system)?.user?.normalize(id) ?? id;
