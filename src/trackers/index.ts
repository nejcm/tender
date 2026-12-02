import type { Watch } from "../hub/intake";
import type { Check, Config, GitHubSource, Io, Source, Ticket, Tracker } from "../types";
import { github, parseGitHub } from "./github";
import { jira, parseJira } from "./jira";
import { linear, parseLinear, type ProjectClaim } from "./linear";

export type Adapter<S extends Source> = {
  make(s: S, host: string, io: Io, defaultHost: boolean, repos: string[], claims: () => Promise<ProjectClaim[]>): Tracker;
  /** The source's tracker-specific fields with defaults; every returned key is one the source may set. */
  parse(raw: Record<string, any>, at: string, check: Check): Omit<S, "name" | "tracker" | "readyLabel" | "needsHumanLabel">;
};

export const TRACKERS: { [K in Source["tracker"]]: Adapter<Extract<Source, { tracker: K }>> } = {
  github: { make: (s, host, io, defaultHost, repos) => github(s, host, io, defaultHost, repos), parse: parseGitHub },
  linear: { make: linear, parse: parseLinear },
  jira: { make: jira, parse: parseJira },
};

const make = (cfg: Config, io: Io, s: Source) => (TRACKERS[s.tracker] as Adapter<Source>).make(s, cfg.host, io, cfg.defaultHost, Object.keys(cfg.repos), async () => []);

/** The sources `hub serve` polls: those whose tracker lists its changes, and, with no GitHub source, `github.prs`, which reads the repos' PRs alone. */
export function watches(cfg: Config, io: Io): Watch[] {
  const bases = Object.fromEntries(Object.entries(cfg.repos).flatMap(([k, r]) => (r.baseBranch ? [[k, r.baseBranch]] : [])));
  const ws = cfg.sources.flatMap((s) => {
    const tracker = s.tracker === "github" ? github(s, cfg.host, io, cfg.defaultHost, Object.keys(cfg.repos), false, bases) : make(cfg, io, s);
    return tracker.changes ? [{ adapter: s.name, system: s.tracker, tracker: tracker as Watch["tracker"] }] : [];
  });
  if (cfg.sources.some((s) => s.tracker === "github") || !Object.keys(cfg.repos).length) return ws;
  const prs: GitHubSource = { name: "github.prs", tracker: "github", readyLabel: "-", needsHumanLabel: "-", ...parseGitHub({}, "github.prs", () => {}) };
  return [...ws, { adapter: prs.name, system: "github", tracker: github(prs, cfg.host, io, cfg.defaultHost, Object.keys(cfg.repos), true, bases) as Watch["tracker"] }];
}

/** Maps a hub ref `system:externalId` to a tracker of `cfg` and its ticket: `github` in an allowlisted repo, `linear` in a configured team, `jira` in a configured project. */
export function refRouter(cfg: Config, io: Io) {
  const repos = Object.keys(cfg.repos);
  const made = new Map<Source, Tracker>();
  const tracker = (s: Source) => made.get(s) ?? made.set(s, make(cfg, io, s)).get(s)!;
  return (system: string, externalId: string, site?: string): { tracker: Tracker; ticket: Ticket; label: string; site?: string } | undefined => {
    const gh = system === "github" ? /^([^/#\s]+\/[^/#\s]+)#(\d+)$/.exec(externalId) : null;
    const team = system === "linear" ? /^([A-Z0-9]+)-\d+$/.exec(externalId)?.[1] : undefined;
    const project = system === "jira" ? /^([A-Z][A-Z0-9]+)-\d+$/.exec(externalId)?.[1] : undefined;
    const s = gh
      ? cfg.sources.find((x) => x.tracker === "github")
      : team
        ? cfg.sources.find((x) => x.tracker === "linear" && x.team === team)
        : project
          ? cfg.sources.find((x) => x.tracker === "jira" && x.project === project && (site === undefined || x.site === site))
          : undefined;
    if (!s || (gh && !repos.includes(gh[1]!))) return;
    // Linear and Jira take an identifier or key wherever they take an issue id.
    return { tracker: tracker(s), label: s.needsHumanLabel, site: s.tracker === "jira" ? s.site : undefined, ticket: { id: gh ? `gh-${gh[2]}` : externalId, ref: gh ? gh[2]! : externalId, repo: gh?.[1], externalId, title: "", body: "", url: "" } };
  };
}

/** The ticket a branch names: `#<n>` for tender's `gh-<n>` or GitHub's `<n>-<slug>`, else an upper-cased `<KEY>-<n>` (Linear's `eng-123-slug`, a Jira key), in its first or a later `/` segment. */
export function branchTicket(branch: string) {
  const gh = /(?:^|\/)(?:gh-(\d+)|(\d+)-)/.exec(branch);
  if (gh) return `#${gh[1] ?? gh[2]}`;
  return /(?:^|\/)([a-z][a-z0-9]*-\d+)(?![a-z0-9])/i.exec(branch)?.[1]!.toUpperCase();
}

/** The refs `ticket` (from `branchTicket`) may stand for in `repo`, in the order to try. */
export const ticketRefs = (repo: string, ticket: string): [system: string, externalId: string][] => (ticket.startsWith("#") ? [["github", `${repo}${ticket}`]] : [["linear", ticket], ["jira", ticket]]);
