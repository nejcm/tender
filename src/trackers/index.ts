import type { Check, Config, Io, Source, Ticket, Tracker } from "../types";
import { github, parseGitHub } from "./github";
import { linear, parseLinear, type ProjectClaim } from "./linear";

export type Adapter<S extends Source> = {
  make(s: S, host: string, io: Io, defaultHost: boolean, repos: string[], claims: () => Promise<ProjectClaim[]>): Tracker;
  /** The source's tracker-specific fields with defaults; every returned key is one the source may set. */
  parse(raw: Record<string, any>, at: string, check: Check): Omit<S, "name" | "tracker" | "readyLabel" | "needsHumanLabel">;
};

export const TRACKERS: { [K in Source["tracker"]]: Adapter<Extract<Source, { tracker: K }>> } = {
  github: { make: github, parse: parseGitHub },
  linear: { make: linear, parse: parseLinear },
};

/** Maps a hub ref `system:externalId` to a tracker of `cfg` and its ticket: `github` in an allowlisted repo, `linear` in a configured team. */
export function refRouter(cfg: Config, io: Io) {
  const repos = Object.keys(cfg.repos);
  const made = new Map<Source, Tracker>();
  const tracker = (s: Source) => made.get(s) ?? made.set(s, (TRACKERS[s.tracker] as Adapter<Source>).make(s, cfg.host, io, cfg.defaultHost, repos, async () => [])).get(s)!;
  return (system: string, externalId: string): { tracker: Tracker; ticket: Ticket } | undefined => {
    const gh = system === "github" ? /^([^/#\s]+\/[^/#\s]+)#(\d+)$/.exec(externalId) : null;
    const team = system === "linear" ? /^([A-Z0-9]+)-\d+$/.exec(externalId)?.[1] : undefined;
    const s = gh ? cfg.sources.find((x) => x.tracker === "github") : team ? cfg.sources.find((x) => x.tracker === "linear" && x.team === team) : undefined;
    if (!s || (gh && !repos.includes(gh[1]!))) return;
    // Linear takes an identifier wherever it takes an issue id.
    return { tracker: tracker(s), ticket: { id: gh ? `gh-${gh[2]}` : externalId, ref: gh ? gh[2]! : externalId, repo: gh?.[1], externalId, title: "", body: "", url: "" } };
  };
}
