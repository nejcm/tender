import type { Adapter } from "./adapter";
import { NATIVE_ID } from "../protocol";
import type { Source } from "../types";

/** Reserves `tender` and the `T-<n>` shape; the core builds its tracker with `tenderTracker`, so no source names it. */
const tenderAdapter: Adapter = {
  apiVersion: 1,
  system: "tender",
  ticket: () => undefined,
  ownsId: (id) => NATIVE_ID.test(id),
  label: (t) => t.id,
  secretEnv: [],
};

// Required on first use: the built-ins import modules (config, agents) that import this one.
const builtIns = (): Adapter<any>[] => [
  tenderAdapter,
  (require("./github") as typeof import("./github")).githubAdapter,
  (require("./linear") as typeof import("./linear")).linearAdapter,
  (require("./jira") as typeof import("./jira")).jiraAdapter,
  (require("./plane") as typeof import("./plane")).planeAdapter,
  (require("./clickup") as typeof import("./clickup")).clickupAdapter,
];
let registry: Map<string, Adapter<any>> | undefined;
const reg = () => (registry ??= new Map(builtIns().map((a) => [a.system, a])));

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

/** Every registered adapter's secret environment names: kept from session launchers, the tmux server, an agent CLI's message queue, `open --exec` and git reads of a session's clone; probed by doctor. */
export const secretEnv = () => [...new Set(adapters().flatMap((a) => a.secretEnv))];
export const withoutTrackerSecrets = (env: Record<string, string | undefined> = process.env) => {
  const secrets = secretEnv();
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !secrets.includes(e[0])));
};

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
