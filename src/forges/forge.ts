import type { Database } from "bun:sqlite";
import type { Task } from "../hub/tasks";
import type { Io } from "../types";
import { Kept } from "../util";
import type { PrFacts, PrView } from "./github";
import type { GithubApp } from "./github/app";

/** A problem with the agent's PR file or branch, so no PR will come of it until the agent acts. */
export class BadPr extends Kept {}

type Files = NonNullable<PrFacts["files"]>;

/** The code host: clone, PRs, checks, merge. PR data is GitHub's shape until it is normalised. */
export interface Forge {
  /** The repo's resolved name, caching its default branch; undefined, logged, when the lookup fails. */
  canonical(io: Io, key: string, fresh?: boolean): Promise<string | undefined>;
  /** Whether two repo names (or PR URLs) name the same thing on this host. */
  sameRepo(a: string, b: string): boolean;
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
  viewPr(io: Io, repo: string, n: string, extra?: ("talk" | "branch")[]): Promise<PrView>;
  /** The PR view with only its state. */
  prState(io: Io, repo: string, n: string): Promise<Pick<PrView, "state">>;
  /** Who a PR belongs to: its URL, state, fork flag and head branch. */
  prOwner(io: Io, repo: string, n: string): Promise<Pick<PrView, "url" | "state" | "isCrossRepository" | "headRefName">>;
  /** A closed PR's state, merge time, branch, files, reviews and comments. */
  prHistory(io: Io, repo: string, n: string): Promise<any>;
  prFiles(io: Io, repo: string, n: string): Promise<Files>;
  /** The `base...head` compare diff, cut at `max` + 1 bytes so an oversized one shows; a failed read under that throws. */
  diff(io: Io, repo: string, base: string, head: string, max: number): Promise<string>;
  /** The stable patch-id of the `base...head` compare, undefined when unread. */
  patchId(io: Io, repo: string, base: string, head: string): Promise<string | undefined>;
  /** Names of the failed checks on `branch`'s head. */
  baseFailures(io: Io, repo: string, branch: string): Promise<Set<string>>;
  /** Squash-merges PR `n`, only while its head is `head`. */
  merge(io: Io, repo: string, n: string, head: string, deleteBranch: boolean): Promise<string>;
  /** What `merge` runs, for logs. */
  mergeCmd: string;
  /** A merge error meaning the branch cannot be deleted with the merge (a merge queue); the merge is retried without. */
  queueNoDelete?: RegExp;
  listOpenPrs(io: Io, repo: string, limit: number): Promise<any[]>;
  /** PRs created on or after `day` (YYYY-MM-DD), newest first. */
  listPrsSince(io: Io, repo: string, day: string, limit: number): Promise<any[]>;
  mergedPrs(io: Io, repo: string, branch: string): Promise<any[]>;
  closePr(io: Io, repo: string, n: number, comment: string, secs: number): Promise<string>;
  deleteBranch(io: Io, repo: string, branch: string, secs: number): Promise<string>;
  editIssueBody(io: Io, repo: string, n: string, body: string): Promise<string>;
  /** `PRIVATE`, `INTERNAL` or `PUBLIC`. */
  visibility(io: Io, repo: string): Promise<string>;
  lineComments(io: Io, repo: string, n: string): Promise<any[]>;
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
  /** The env assignment a sandboxed session's script exports. */
  sessionEnv(wt: string): string;
  /** CLIs the service job needs on its PATH. */
  tools: string[];
  /** What the sandbox check expects of the host's CLI. */
  sandboxProbe: string;
  /** Where a worker host keeps its claim's hub-minted token. */
  tokenFile(dir: string, id: string): string;
  /** The hub's per-claim token for `repo`, and the co-author trailer for the task's human. */
  repoToken?(db: Database, app: GithubApp, at: number, repo: string, t: Task): Promise<{ token: string; expires_at: string; co_author?: string }>;
}
