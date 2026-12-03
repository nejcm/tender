import { forgeOf } from "../forges";
import type { Watch } from "../hub/intake";
import type { Config, Io, Source, Ticket, Tracker } from "../types";
import type { Adapter, Context, SourceBase } from "./adapter";
import { clickupAdapter } from "./clickup";
import { githubAdapter } from "./github";
import { jiraAdapter } from "./jira";
import { linearAdapter } from "./linear";
import { planeAdapter } from "./plane";
import { tenderAdapter } from "./tender";

export type { Adapter, Context, SourceBase } from "./adapter";
export type { ClickUpSource } from "./clickup";
export type { GitHubSource } from "./github";
export type { JiraSource } from "./jira";
export type { LinearSource } from "./linear";
export type { PlaneSource } from "./plane";

// Built on first use: the built-ins import modules that import this one.
let registry: Map<string, Adapter<any>> | undefined;
const reg = () => (registry ??= new Map([tenderAdapter, githubAdapter, linearAdapter, jiraAdapter, planeAdapter, clickupAdapter].map((a) => [a.system, a as Adapter<any>])));

export const adapter = (system: string): Adapter | undefined => reg().get(system);
export const adapters = (): Adapter[] => [...reg().values()];
/** The systems a source may name as `tracker`. */
export const sourceSystems = () => adapters().filter((a) => a.parse && a.make).map((a) => a.system);

/** Adds `a` to the registry until the returned function removes it. */
export function register<S extends Source>(a: Adapter<S>) {
  if (a.apiVersion !== 1 || !/^[a-z0-9-]+$/.test(a.system) || reg().has(a.system)) throw new Error(`tracker ${JSON.stringify(a.system)}: bad apiVersion or name, or already registered`);
  reg().set(a.system, a);
  return () => void reg().delete(a.system);
}

/** Every registered adapter's secret environment names: kept from session launchers, the tmux server, an agent CLI's message queue and `open --exec`; probed by doctor. */
export const secretEnv = () => [...new Set(adapters().flatMap((a) => a.secretEnv))];
export const withoutTrackerSecrets = (env: Record<string, string | undefined> = process.env) => {
  const secrets = secretEnv();
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !secrets.includes(e[0])));
};

/** Builds `s`'s tracker; `repoTargets` lists each repo's `tracker.<system>` block for adapters that route by it. */
export function makeTracker(s: Source, host: string, io: Io, defaultHost: boolean, repos: string[], repoTargets: Context["repoTargets"] = async () => [], bases: Record<string, string> = {}): Tracker {
  const a = adapter(s.tracker);
  if (!a?.make) throw new Error(`source ${s.name}: tracker ${s.tracker} is not registered`);
  return a.make(s, { host, io, defaultHost, repos, bases, repoTargets });
}

const CORE = ["restartHint", "describe", "listReady", "listInProgress", "listInReview", "closed", "claim", "toReview", "done", "park", "parked", "comment", "comments", "view"] as const;

/** Why a made tracker would break the core's calls, if it would. */
export function invalidTracker(t: any) {
  if (!t || typeof t !== "object") return "make must return a tracker object";
  if (typeof t.globalIds !== "boolean") return "the tracker's globalIds must be a boolean";
  const missing = CORE.find((f) => typeof t[f] !== "function");
  if (missing) return `the tracker's ${missing} must be a function`;
  const bad = ["changes", "webhook", "verifyWebhook"].find((f) => t[f] !== undefined && typeof t[f] !== "function");
  if (bad) return `the tracker's ${bad} must be a function`;
  if (!t.webhook !== !t.verifyWebhook) return "the tracker's webhook and verifyWebhook must both be set or both be absent";
}

/** The sources `hub serve` feeds from, by polling `changes` or taking webhooks, and each forge's PR feed over its repos, `<forge>.prs`, right after the last GitHub source when it is GitHub's, else last; the GitHub sources and the feed share the first one's queue. Throws for a source with neither, as the hub would never make a task for its tickets. */
export function watches(cfg: Config, io: Io): Watch[] {
  const repos = Object.keys(cfg.repos);
  const bases = Object.fromEntries(Object.entries(cfg.repos).flatMap(([k, r]) => (r.baseBranch ? [[k, r.baseBranch]] : [])));
  const ws = cfg.sources.map((s): Watch => {
    const tracker = makeTracker(s, cfg.host, io, cfg.defaultHost, repos, undefined, bases);
    const why = invalidTracker(tracker);
    if (why) throw new Error(`source ${s.name}: ${why}`);
    if (!tracker.changes && !tracker.webhook) throw new Error(`source ${s.name}: tracker ${s.tracker} has neither changes nor webhook, so the hub would never make a task for its tickets`);
    return { adapter: s.name, system: s.tracker, tracker };
  });
  const out: Watch[] = [...ws];
  for (const [f, keys] of Map.groupBy(repos, (k) => forgeOf(k))) {
    // Before its own feed, each GitHub tracker read PRs in its source's poll, queue and cursor: one poll round keeps their order.
    const legacy = f.name === "github" ? ws.filter((w) => w.system === "github") : [];
    for (const w of legacy.slice(1)) w.queue = legacy[0];
    const feed: Watch = { adapter: `${f.name}.prs`, system: f.name, tracker: f.prFeed(io, keys, bases), forge: { cursorFrom: legacy.map((w) => w.adapter) }, queue: legacy[0] };
    out.splice(legacy.length ? out.indexOf(legacy.at(-1)!) + 1 : out.length, 0, feed);
  }
  return out;
}

/** Maps a hub ref `system:externalId` to a tracker of `cfg` and its ticket: the first source of that system whose adapter takes the id, on `site` when given, for an allowlisted repo when the id names one. */
export function refRouter(cfg: Config, io: Io) {
  const repos = Object.keys(cfg.repos);
  const made = new Map<Source, Tracker>();
  const tracker = (s: Source) => made.get(s) ?? made.set(s, makeTracker(s, cfg.host, io, cfg.defaultHost, repos)).get(s)!;
  const route = (system: string, externalId: string, site?: string): { tracker: Tracker; ticket: Ticket; label: string; site?: string } | undefined => {
    const a = adapter(system);
    for (const s of a ? cfg.sources.filter((x) => x.tracker === system) : []) {
      const ticket = a!.ticket(s, externalId);
      if (!ticket || (site !== undefined && a!.site?.(s) !== site) || (ticket.repo !== undefined && !repos.includes(ticket.repo))) continue;
      return { tracker: tracker(s), label: s.needsHumanLabel, site: a!.site?.(s), ticket };
    }
  };
  return Object.assign(route, { sources: cfg.sources });
}

/** The ticket a branch names: `#<n>` for tender's `gh-<n>` or GitHub's `<n>-<slug>`, else an upper-cased `<KEY>-<n>` (Linear's `eng-123-slug`, a Jira key), in its first or a later `/` segment. */
export function branchTicket(branch: string) {
  const gh = /(?:^|\/)(?:gh-(\d+)|(\d+)-)/.exec(branch);
  if (gh) return `#${gh[1] ?? gh[2]}`;
  return /(?:^|\/)([a-z][a-z0-9]*-\d+)(?![a-z0-9])/i.exec(branch)?.[1]!.toUpperCase();
}

/** A `--ticket` value as `propose` takes it: a bare issue number gets its `#`. */
export const ticketArg = (t: string) => (/^\d+$/.test(t) ? `#${t}` : t);

/** The refs `ticket` (from `branchTicket`) may stand for in `repo`, in the order to try: `#<n>` is a repo-native issue, anything else a key of every other registered tracker whose `ownsId` takes it, ordered by the first of `sources` that owns it, then registry order. */
export const ticketRefs = (repo: string, ticket: string, sources: Source[] = []): [system: string, externalId: string][] => {
  if (/^#\d+$/.test(ticket)) return adapters().flatMap((a) => (a.repoNative ? [[a.system, `${repo}${ticket}`] as [string, string]] : []));
  const rank = (a: Adapter) => {
    const i = sources.findIndex((s) => s.tracker === a.system && a.ownsId(ticket, s));
    return i < 0 ? sources.length : i;
  };
  return adapters()
    .filter((a) => !a.repoNative && a.ownsId(ticket))
    .sort((a, b) => rank(a) - rank(b))
    .map((a) => [a.system, ticket]);
};

/** The adapter of `s`, the source a ticket came from; without one, the first registered adapter whose id shape takes `id`. */
export const adapterOf = (id: string, s?: SourceBase) => (s ? adapter(s.tracker) : adapters().find((a) => a.ownsId(id)));

/** `user` as `system` stores it for trust: looked up (a login to its immutable id) and normalized. */
export async function linkUser(io: Io, system: string, user: string) {
  const a = adapter(system);
  if (!a?.user) throw new Error(`tracker must be one of ${adapters().filter((x) => x.user).map((x) => x.system).join(", ")}`);
  return a.user.normalize(a.user.lookup ? await a.user.lookup(io, user) : user);
}

/** An external user id as `system` compares it. */
export const userKey = (system: string, id: string) => adapter(system)?.user?.normalize(id) ?? id;
