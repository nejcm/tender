import type { Database } from "bun:sqlite";
import type { Task } from "../hub/tasks";
import type { Changes, Io } from "../types";
import { Kept } from "../util";
import type { GithubApp } from "./github/app";

/** A problem with the agent's PR file or branch, so no PR will come of it until the agent acts. */
export class BadPr extends Kept {}

export type Check = { name: string; state: "success" | "neutral" | "pending" | "failed"; run?: string; url?: string };
export type PrFile = { filename: string; previous?: string; status: string; additions: number; deletions: number };
/** A PR in the forge's terms; each read fills only the fields it fetches. */
export type Pr = {
  number: number;
  url: string;
  /** "unknown" for a state the forge did not send or does not name. */
  state: "open" | "merged" | "closed" | "unknown";
  draft: boolean;
  fork: boolean;
  title?: string;
  author?: string;
  body?: string;
  base: string;
  baseSha: string;
  head?: string;
  headSha: string;
  mergeable: "yes" | "no" | "unknown";
  mergeState?: "clean" | "blocked" | "dirty" | "other";
  review?: "changes" | "required";
  /** Undefined when the forge sent none, which the gate refuses; [] is zero checks. */
  checks?: Check[];
  labels?: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt?: string;
  updatedAt?: string;
  mergedAt?: string;
  /** Fetched only when everything else would merge. */
  files?: PrFile[];
  /** From the diff, read once the file gates pass: why it holds back, or "" if nothing does; undefined skips the gate. */
  hatch?: string;
  /** Failed checks the hub judged as passed because the base fails them too. */
  noise?: string[];
  /** What auto-merge waits for before it merges this otherwise mergeable PR. */
  waits?: string;
  /** Reviews with something to say, then comments; `changes` marks a review requesting changes, `own` a comment by the CLI's own login. */
  talk?: { id: string; body: string; createdAt: string; author?: string; changes?: boolean; own?: boolean; edited?: boolean }[];
};
export type OpenPr = Pick<Pr, "number" | "title" | "url" | "author" | "head" | "fork" | "draft" | "mergeable" | "mergeState" | "checks" | "createdAt" | "updatedAt">;
export type SincePr = Pick<Pr, "number" | "url" | "state" | "head" | "headSha" | "fork" | "createdAt" | "mergedAt" | "body" | "files">;
/** A PR seen open with its head branch in its own (base) repo, never a fork's, or seen closed or merged (then with no branch). */
export type SeenPr = { repo: string; url: string; state: "open" | "closed" | "merged"; branch?: string; draft?: boolean; onBase?: boolean };

/** The hub's PR intake over a set of repos, for a hub with no tracker source that carries them. */
export interface PrFeed {
  /** Same-repo PRs (open, merged or closed unmerged) changed since `cursor` (opaque; unset on the first poll; `at` is the caller's clock), with no tickets or comments, and the cursor for the next call; a repo that failed keeps its old place. */
  changes(cursor?: string, at?: number): Promise<Changes & { prs: SeenPr[]; cursor: string }>;
  /** The PR at `url` read fresh, when it is one of the feed's repos and counts (see `changes`). */
  pr(url: string): Promise<SeenPr | undefined>;
  /** Whether a webhook request carries the forge's signature; it reads a clone, so the body stays unread. */
  verifyWebhook(req: Request): Promise<boolean>;
  /** A verified webhook request's delivery id, and a fresh read of the PR it names. */
  webhook(req: Request): Promise<{ delivery: string; changes(): Promise<Changes & { prs: SeenPr[] }> }>;
}

/** The code host: clone, PRs, checks, merge. */
export interface Forge {
  /** Names its PR feed's watch (`<name>.prs`) and webhook route (`/v1/hooks/<name>`). */
  name: string;
  /** The repo's resolved name, caching its default branch; undefined, logged, when the lookup fails. */
  canonical(io: Io, key: string, fresh?: boolean): Promise<string | undefined>;
  /** Whether two repo names (or PR URLs) name the same thing on this host. */
  sameRepo(a: string, b: string): boolean;
  /** `owner/name` of a git remote URL on this host, or on one of `sshAliases` over SSH; undefined for any other host. */
  remoteRepo(url: string): string | undefined;
  remoteRepo(url: string, cfg: { sshAliases?: string[] }): string | undefined;
  /** The remote's default branch, cached with the repo's name. */
  defaultBranch(io: Io, key: string): Promise<string | undefined>;
  clone(io: Io, repo: string, dest: string): Promise<string>;
  /** The ticket's open, or merged-this-run, same-repo PR URL, recorded in `<dir>/<ID>.pr`. */
  findPr(repo: string, id: string, io: Io, dir: string): Promise<string | undefined>;
  /** Opens the PR from the ticket's branch, or finds the one that exists; undefined in a dry run. Throws `BadPr` when the host refuses its content. */
  openPr(io: Io, dir: string, p: { repo: string; id: string; base: string; title: string; body: string }): Promise<string | undefined>;
  /** Adds the `tender` label to the PR at `url`. */
  label(io: Io, repo: string, url: string): Promise<void>;
  /** `talk` adds reviews and comments, `branch` the head branch and merge time. */
  viewPr(io: Io, repo: string, n: string, extra?: ("talk" | "branch")[]): Promise<Pr>;
  prState(io: Io, repo: string, n: string): Promise<Pick<Pr, "state">>;
  /** Who opened PR `n`, as the immutable user id `tender hub link` stores. */
  prAuthor(io: Io, repo: string, n: string): Promise<string>;
  prOwner(io: Io, repo: string, n: string): Promise<Pick<Pr, "url" | "state" | "fork" | "head">>;
  prHistory(io: Io, repo: string, n: string): Promise<Pick<Pr, "state" | "mergedAt" | "head" | "fork" | "files" | "talk">>;
  /** The heads force-pushes replaced on PR `n`, so each was on the remote once; none unless the PR merged. */
  replacedHeads(io: Io, repo: string, n: string): Promise<string[]>;
  /** The files of whatever head PR `n` has when read; a gate on one head reads `compareFiles`. */
  prFiles(io: Io, repo: string, n: string): Promise<PrFile[]>;
  /** The files of the `base...head` compare; GitHub cuts the list at 300, so check it against the PR's `changedFiles`. */
  compareFiles(io: Io, repo: string, base: string, head: string): Promise<PrFile[]>;
  /** The `base...head` compare diff, cut at `max` + 1 bytes so an oversized one shows; a failed read under that throws. */
  diff(io: Io, repo: string, base: string, head: string, max: number): Promise<string>;
  /** The stable patch-id of the `base...head` compare, undefined when unread. */
  patchId(io: Io, repo: string, base: string, head: string): Promise<string | undefined>;
  /** Names of the failed checks on `branch`'s head. */
  baseFailures(io: Io, repo: string, branch: string): Promise<Set<string>>;
  /** Squash-merges PR `n`, only while its head is `head`. */
  merge(io: Io, repo: string, n: string, head: string, deleteBranch: boolean): Promise<string>;
  /** A read error meaning the repo has no PR of that number. */
  noSuchPr: RegExp;
  /** What `merge` runs, for logs. */
  mergeCmd: string;
  /** A merge error meaning the branch cannot be deleted with the merge (a merge queue); the merge is retried without. */
  queueNoDelete?: RegExp;
  listOpenPrs(io: Io, repo: string, limit: number): Promise<OpenPr[]>;
  /** PRs created from `from` (YYYY-MM-DD) through `to` (an ISO time, inclusive; none for now), newest first. */
  listPrsSince(io: Io, repo: string, from: string, to: string | undefined, limit: number): Promise<SincePr[]>;
  mergedPrs(io: Io, repo: string, branch: string): Promise<Pick<Pr, "mergedAt">[]>;
  closePr(io: Io, repo: string, n: number, comment: string, secs: number): Promise<string>;
  comment(io: Io, repo: string, n: string, body: string): Promise<string>;
  deleteBranch(io: Io, repo: string, branch: string, secs: number): Promise<string>;
  editIssueBody(io: Io, repo: string, n: string, body: string): Promise<string>;
  /** Throws unless the host's CLI is logged in. */
  loggedIn(io: Io): Promise<void>;
  /** `PRIVATE`, `INTERNAL` or `PUBLIC`. */
  visibility(io: Io, repo: string): Promise<string>;
  lineComments(io: Io, repo: string, n: string): Promise<any[]>;
  /** Those of the PR comments and reviews `ids` that someone other than their author last edited; one the host does not answer for counts. */
  editedByOther(io: Io, ids: string[]): Promise<Set<string>>;
  failedLog(io: Io, repo: string, run: string, lines: number): Promise<string>;
  /** Where a `failedLog` excerpt came from. */
  failedLogNote(lines: number): string;
  /** The number of `url` when it is a PR of `repo`. */
  prNumber(repo: string, url: string): string | undefined;
  /** The number a PR URL ends with, whatever its repo. */
  numberOf(url: string): string | undefined;
  /** The repo and number of a PR URL in `prKey` form. */
  parsePr(url: string): { repo: string; n: string } | undefined;
  /** A PR URL in one spelling; any other string as given. */
  prKey(url: string): string;
  isPrUrl(url: string): boolean;
  /** The git ref a PR's head is advertised under. */
  headRef(n: string): string;
  /** The PR a PR body says it reverts. */
  revertOf?(body: string): { repo: string; n: number } | undefined;
  /** How a session finds its PR, with `{{repo}}`, `{{owner}}` and `{{branch}}` left for the prompt to fill. */
  prLookup: string;
  noPrCreate: string;
  /** The forge env a session and its WIP push run with: nono's capture dir, or on a `none` lane a git credential from the claim's App token file; throws when the hub refused the claim a token. */
  sessionEnv(wt: string, nono: boolean): Record<string, string>;
  /** Config args for tender's own git calls to the remote: any host credential helper dropped, the host CLI's login used instead. */
  gitAuth: string[];
  /** CLIs the service job needs on its PATH. */
  tools: string[];
  /** What the sandbox check expects of the host's CLI. */
  sandboxProbe: string;
  /** Hosts serving its repos' raw files, archives and release assets, which a `"curated"` session reaches. */
  contentHosts: string[];
  /** Hosts every nono session reaches for its git remote and API, as nono `allow_domain` entries; the session profiles' credential routes point at them. */
  sessionHosts: (string | { domain: string; endpoints: { method: string; path: string }[] })[];
  /** The PR feed over `repos`, each held to its `bases` entry, else its default branch. */
  prFeed(io: Io, repos: string[], bases: Record<string, string>): PrFeed;
  /** Where a worker host keeps its claim's hub-minted token. */
  tokenFile(dir: string, id: string): string;
  /** Revokes a hub-minted token before its expiry. */
  revokeToken?(io: Io, token: string): Promise<void>;
  /** The hub's per-claim token for `repo`, and the co-author trailer for the task's human. */
  repoToken?(db: Database, app: GithubApp, at: number, repo: string, t: Task): Promise<{ token: string; expires_at: string; co_author?: string }>;
}
