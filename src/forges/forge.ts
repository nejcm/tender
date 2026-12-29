import type { Database } from "bun:sqlite";
import type { Task } from "../hub/tasks";
import type { Changes, Io } from "../types";
import { Kept } from "../util";
import type { GithubApp } from "./github/app";

/** Written to a claim's token file when the host's own login is meant, so a missing or empty file never means it. */
export const HOST_LOGIN = "host";
/** The token or `HOST_LOGIN` a claim's token file holds; the capture commands in `nono/` follow the same rules. */
export const tokenIn = (text: string) => (/^\S+\n*$/.test(text) ? text.trimEnd() : undefined);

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
  files?: PrFile[];
  /** From the diff, read once the file gates pass: why it holds back, or "" if nothing does; undefined skips the gate. */
  hatch?: string;
  /** Failed checks the hub judged as passed because the base fails them too. */
  noise?: string[];
  /** The base's checks, or the config that asks for them, could not be read, so its failed checks may be `noise`. */
  noiseUnread?: boolean;
  /** Why auto-merge holds it, as the Ready to merge note says it. */
  held?: string;
  /** Reviews with something to say, then comments; `changes` marks a review requesting changes, `own` a comment by the CLI's own login. */
  talk?: { id: string; body: string; createdAt: string; author?: string; changes?: boolean; own?: boolean; edited?: boolean }[];
};
export type OpenPr = Pick<Pr, "number" | "title" | "url" | "author" | "head" | "fork" | "draft" | "mergeable" | "mergeState" | "checks" | "createdAt" | "updatedAt">;
export type SincePr = Pick<Pr, "number" | "url" | "state" | "head" | "headSha" | "fork" | "createdAt" | "mergedAt" | "body" | "files">;
/** A PR seen open with its head branch in its own (base) repo, never a fork's, or seen closed or merged (then with no branch). */
export type SeenPr = { repo: string; url: string; state: "open" | "closed" | "merged"; branch?: string; draft?: boolean; onBase?: boolean };

export interface PrFeed {
  /** Same-repo PRs (open, merged or closed unmerged) changed since `cursor` (opaque; unset on the first poll; `at` is the caller's clock), with no tickets or comments, and the cursor for the next call; a repo that failed keeps its old place. */
  changes(cursor?: string, at?: number): Promise<Changes & { prs: SeenPr[]; cursor: string; failed?: boolean }>;
  pr(url: string): Promise<SeenPr | undefined>;
  /** Reads a clone, so the request's body stays unread. */
  verifyWebhook(req: Request): Promise<boolean>;
  webhook(req: Request): Promise<{ delivery: string; changes(): Promise<Changes & { prs: SeenPr[] }> }>;
}

export interface Forge {
  /** Names its PR feed's watch (`<name>.prs`) and webhook route (`/v1/hooks/<name>`). */
  name: string;
  canonical(io: Io, key: string, fresh?: boolean): Promise<string | undefined>;
  sameRepo(a: string, b: string): boolean;
  remoteRepo(url: string): string | undefined;
  remoteRepo(url: string, cfg: { sshAliases?: string[] }): string | undefined;
  defaultBranch(io: Io, key: string): Promise<string | undefined>;
  clone(io: Io, repo: string, dest: string): Promise<string>;
  findPr(repo: string, id: string, io: Io, dir: string): Promise<string | undefined>;
  /** Undefined in a dry run; throws `BadPr` when the host refuses its content. */
  openPr(io: Io, dir: string, p: { repo: string; id: string; base: string; title: string; body: string }): Promise<string | undefined>;
  label(io: Io, repo: string, url: string): Promise<void>;
  viewPr(io: Io, repo: string, n: string, extra?: ("talk" | "branch")[]): Promise<Pr>;
  prState(io: Io, repo: string, n: string): Promise<Pick<Pr, "state">>;
  /** The immutable user id `tender hub link` stores, not a login. */
  prAuthor(io: Io, repo: string, n: string): Promise<string>;
  prText(io: Io, repo: string, url: string): Promise<{ title: string; body: string }>;
  prOwner(io: Io, repo: string, n: string): Promise<Pick<Pr, "url" | "state" | "fork" | "head" | "base">>;
  prHistory(io: Io, repo: string, n: string): Promise<Pick<Pr, "state" | "mergedAt" | "head" | "fork" | "files" | "talk">>;
  /** The heads force-pushes replaced on PR `n`, so each was on the remote once; none unless the PR merged. */
  replacedHeads(io: Io, repo: string, n: string): Promise<string[]>;
  /** The files of whatever head PR `n` has when read; a gate on one head reads `compareFiles`. */
  prFiles(io: Io, repo: string, n: string): Promise<PrFile[]>;
  /** The files of the `base...head` compare; GitHub cuts the list at 300, so check it against the PR's `changedFiles`. */
  compareFiles(io: Io, repo: string, base: string, head: string): Promise<PrFile[]>;
  /** The `base...head` compare diff, cut at `max` + 1 bytes so an oversized one shows; a failed read under that throws. */
  diff(io: Io, repo: string, base: string, head: string, max: number): Promise<string>;
  patchId(io: Io, repo: string, base: string, head: string): Promise<string | undefined>;
  baseFailures(io: Io, repo: string, branch: string): Promise<Set<string>>;
  /** Merges only while the PR's head is `head`. */
  merge(io: Io, repo: string, n: string, head: string, deleteBranch: boolean): Promise<string>;
  noSuchPr: RegExp;
  mergeCmd: string;
  /** A merge error meaning the branch cannot be deleted with the merge (a merge queue); the merge is retried without. */
  queueNoDelete?: RegExp;
  listOpenPrs(io: Io, repo: string, limit: number): Promise<OpenPr[]>;
  /** `to` is an ISO time, inclusive; none means now. Newest first. */
  listPrsSince(io: Io, repo: string, from: string, to: string | undefined, limit: number): Promise<SincePr[]>;
  mergedPrs(io: Io, repo: string, branch: string): Promise<Pick<Pr, "mergedAt">[]>;
  closePr(io: Io, repo: string, n: number, comment: string, secs: number): Promise<string>;
  comment(io: Io, repo: string, n: string, body: string): Promise<string>;
  deleteBranch(io: Io, repo: string, branch: string, secs: number): Promise<string>;
  editIssueBody(io: Io, repo: string, n: string, body: string): Promise<string>;
  /** The command a tracker on this host needs, and its oldest version that works. */
  cli: { bin: string; min: number[]; url: string };
  loggedIn(io: Io): Promise<void>;
  visibility(io: Io, repo: string): Promise<string>;
  lineComments(io: Io, repo: string, n: string): Promise<any[]>;
  /** Throws when the host does not know one of `ids`. */
  editedByOther(io: Io, ids: string[]): Promise<Set<string>>;
  failedLog(io: Io, repo: string, run: string, lines: number): Promise<string>;
  failedLogNote(lines: number): string;
  prNumber(repo: string, url: string): string | undefined;
  numberOf(url: string): string | undefined;
  parsePr(url: string): { repo: string; n: string } | undefined;
  prKey(url: string): string;
  isPrUrl(url: string): boolean;
  headRef(n: string): string;
  revertOf?(body: string): { repo: string; n: number } | undefined;
  prLookup: string;
  noPrCreate: string;
  sessionEnv(wt: string, nono: boolean): Record<string, string>;
  /** Config args for tender's own git calls to the remote: any host credential helper dropped, the host CLI's login used instead. */
  gitAuth: string[];
  tools: string[];
  sandboxProbe: string;
  contentHosts: string[];
  sessionHosts: (string | { domain: string; endpoints: { method: string; path: string }[] })[];
  prFeed(io: Io, repos: string[], bases: Record<string, string>): PrFeed;
  tokenFile(dir: string, id: string): string;
  revokeToken?(io: Io, token: string): Promise<void>;
  repoToken?(db: Database, app: GithubApp, at: number, repo: string, t: Task): Promise<{ token: string; expires_at: string; co_author?: string }>;
}
