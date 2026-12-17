import { forgeOf } from "../forges";
import type { Watch } from "../hub/intake";
import { redact } from "../redact";
import type { Config, Io, Source, Ticket, Tracker } from "../types";
import type { Context } from "./adapter";
import { adapter, adapters } from "./registry";

export type { Adapter, Context, SourceBase } from "./adapter";
export type { ClickUpSource } from "./clickup";
export type { GitHubSource } from "./github";
export type { JiraSource } from "./jira";
export type { LinearSource } from "./linear";
export type { PlaneSource } from "./plane";
export { adapter, adapters, branchTicket, register, secretEnv, sourceSystems, ticketArg, ticketRefs, withoutTrackerSecrets } from "./registry";

/** Builds `s`'s tracker; `repoTargets` lists each repo's `tracker.<system>` block for adapters that route by it. */
export function makeTracker(s: Source, io: Io, repos: string[], repoTargets: Context["repoTargets"] = async () => [], bases: Record<string, string> = {}): Tracker {
  const a = adapter(s.tracker);
  if (!a?.make) throw new Error(`source ${s.name}: tracker ${s.tracker} is not registered`);
  return redacting(a.make(s, { io, repos, bases, repoTargets }));
}

const PUBLISHED_ARGS: Partial<Record<keyof Tracker, number[]>> = { comment: [1], toReview: [1], toReadyToMerge: [1], createPhase: [1, 2], createTicket: [1, 2], fileTicket: [1, 2] };

// A new object reading the real one on each use, not a proxy: a frozen plugin or one with #private fields breaks under a proxy.
const redacting = (t: Tracker): Tracker => {
  if (!t || typeof t !== "object") return t;
  const keys = new Set<string>();
  for (let o: object | null = t; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (k !== "constructor") keys.add(k);
  const call = (k: string, f: Function) => {
    const at = PUBLISHED_ARGS[k as keyof Tracker] ?? [];
    return (...args: unknown[]) => f.apply(t, args.map((x, i) => (at.includes(i) && typeof x === "string" ? redact(x) : x)));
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

/** Why a made tracker would break the core's calls, if it would. */
export function invalidTracker(t: any) {
  if (!t || typeof t !== "object") return "make must return a tracker object";
  const missing = CORE.find((f) => typeof t[f] !== "function");
  if (missing) return `the tracker's ${missing} must be a function`;
  const bad = ["changes", "webhook", "verifyWebhook"].find((f) => t[f] !== undefined && typeof t[f] !== "function");
  if (bad) return `the tracker's ${bad} must be a function`;
  if (!t.webhook !== !t.verifyWebhook) return "the tracker's webhook and verifyWebhook must both be set or both be absent";
}

/** The sources `hub serve` feeds from, by polling `changes` or taking webhooks, and, with no GitHub source (whose watch carries the forge's PRs), the forge's PR feed `<forge>.prs`. Throws for a source with neither, as the hub would never make a task for its tickets. */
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
    return { adapter: s.name, system: s.tracker, tracker, forge: s.tracker === "github", ...(tracker.removeLabels && { stateLabels: [s.needsHumanLabel, ...(adapter(s.tracker)?.ownLabels?.(s) ?? [])].filter(Boolean) }), ...(adapter(s.tracker)?.stableAuthor && { authors }) };
  });
  if (ws.some((w) => w.forge) || !repos.length) return ws;
  const f = forgeOf();
  return [...ws, { adapter: `${f.name}.prs`, system: f.name, tracker: f.prFeed(io, repos, bases), forge: true }];
}

/** Maps a hub ref `system:externalId` to a tracker of `cfg` and its ticket: the first source of that system whose adapter takes the id, on `site` when given, for an allowlisted repo when the id names one. */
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

/** `user` as `system` stores it for trust: looked up (a login to its immutable id) and normalized. */
export async function linkUser(io: Io, system: string, user: string) {
  const a = adapter(system);
  if (!a?.user) throw new Error(`tracker must be one of ${adapters().filter((x) => x.user).map((x) => x.system).join(", ")}`);
  return a.user.normalize(a.user.lookup ? await a.user.lookup(io, user) : user);
}

/** An external user id as `system` compares it. */
export const userKey = (system: string, id: string) => adapter(system)?.user?.normalize(id) ?? id;
