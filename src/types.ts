import type { AgentName } from "./agents";
import type { SourceBase } from "./trackers/adapter";
import type { StartWindow } from "./start-window";

export interface AgentConfig {
  name: AgentName;
  model?: string;
  effort?: string;
}

/** Host-side settings for one allowlisted repo, from tender.json. */
export interface Repo {
  key: string;
  path: string;
  /** Unset: the remote's default branch. */
  baseBranch?: string;
  sandbox: "nono" | "none";
  maxConcurrent?: number;
  maxInReview?: number;
  /** The ceiling for the repo's own request. */
  autoMerge: AutoMerge;
  /** A floor: added to the built-in and the repo's critical paths. */
  criticalPaths: string[];
  /** Skill names that `skill:<name>` ticket labels may ask sessions to load. */
  skills: string[];
  feedbackAuthors: string[];
  stallMinutes: number;
  /** PR feedback rounds before the ticket is parked; the repo's `feedback.maxRounds` overrides it. */
  feedbackRounds: number;
  /** Who session commits name as author: the host's git identity, or tender's agent identity with the agent and model. */
  commitAuthor: "host" | "agent";
  attribution: boolean;
  /** Session egress: `closed` the forge's and agent CLIs' `sessionHosts` plus provider, hub and credential routes; `curated` those plus `CURATED` and the forge's `contentHosts`, read-only; a list, curated plus these hosts, read-only; `open` any host but `DENY`. */
  network: "curated" | "open" | "closed" | string[];
  /** API keys by env var: under nono a phantom that the proxy swaps for the file's value on requests to `url`; under none the launch script exports the file's value. */
  secrets: Record<string, Secret>;
  /** Names in `Config.mcpServers` that the repo's sessions get. */
  mcp: string[];
  /** Names in `AGENT_CLIS` whose exe and real login dirs, if any, the repo's nono sessions get. */
  agentClis: string[];
  profile: Profile;
}

/** `file` is absolute; `header` and `format` unset take nono's defaults, and only nono reads them. */
export interface Secret {
  file: string;
  url: string;
  header?: string;
  format?: string;
}

/** A stdio (`command`) or remote (`url`) MCP server, plus the hosts it needs and its extra sandbox paths, absolute. */
export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  domains?: string[];
  read?: string[];
  allow?: string[];
}

/** `instructions` is the resolved file inside the profile; only `default` has no `match`. */
export interface TaskType {
  name: string;
  match?: { labels: string[] };
  instructions: string;
  agent?: AgentConfig;
  needs?: Needs;
  /** `tasks` for a planner type (`ends: tasks`), which ends in child tasks instead of a PR. */
  output: "pr" | "tasks";
  /** The hub mirrors the session's phases as sub-tickets; absent is false. */
  mirrorPhases?: boolean;
}
/** `ports` loopback TCP ports tender assigns and grants in nono; `compose` a file in the repo tender starts outside the sandbox, from the base commit. */
export interface Needs {
  ports: number;
  compose?: string;
}
/** A profile's types end with `default`. */
export interface Profile {
  dir: string;
  types: TaskType[];
}

/** A repo's `.tender/` at one base commit. */
export interface RepoConfig {
  agent: AgentName;
  model?: string;
  effort?: string;
  autoMerge?: AutoMerge;
  criticalPaths: string[];
  testPaths: string[];
  /** The first rule whose globs match a file sets its mode; capped by the host's `autoMerge`. */
  trust: { paths: string[]; autoMerge: AutoMerge }[];
  /** Regexes for added lines that hold a merge back, on top of the built-in ones. */
  escapeHatches: string[];
  /** The profile's types with the repo's `types` over them by name; the first that matches a ticket is its type. */
  types: TaskType[];
  /** Each `tracker.<system>` block, as that adapter's `parseRepo` returned it: where the repo's intake tickets are filed. */
  tracker?: Record<string, unknown>;
  intake: IntakeRule[];
  feedbackRounds?: number;
  /** The `scopes:` key: named areas, each a list of globs, that a claim may declare by name. */
  areas?: Record<string, string[]>;
  /** Unset: `ticket-branch`; a developer's `dev.share` or `tender share`/`private` wins over it. */
  share?: Share;
}

/** One `intake` entry of a repo's `.tender/config.yaml`; durations are `<n>m|h|d`. */
export interface IntakeRule {
  name: string;
  run: string;
  /** Passed to `run` as argv on collect and `--recheck`, never through a shell. */
  args: string[];
  every: string;
  maxPerRun: number;
  secrets: string[];
  network: string[];
  /** A rule matches when every condition holds: `min<Fact>` is `facts.<fact> >= n`, any other key is equality. */
  autoLabel: Record<string, string | number>[];
  /** Added to every ticket the rule files, shadow or not. */
  labels: string[];
  recheck: boolean;
  recheckAfter: string;
  /** What a problem that happens again `recheckAfter` past Done gets: its ticket reopened, or a new one. Unset: nothing. */
  onReturn?: "reopen" | "new";
  /** Files only into a private tracker: never a public GitHub repo. */
  private: boolean;
  /** The script gets its own network namespace with a usable loopback; egress still only through the `network` proxy. */
  loopback: boolean;
  /** Unset: the judge only scores and comments; set: a verdict meeting both floors adds the ready label. */
  judge?: { minWorth: number; minFixable: number };
  /** Operator rules only: `warnings` hands the script `TENDER_WARNINGS`, a snapshot of the store's warnings. */
  inputs?: "warnings"[];
}

/** An operator-declared intake rule in `tender.json` (`hub.intake.rules`), targeting `repo` with an absolute host `run` path. */
export interface OperatorIntakeRule extends IntakeRule {
  repo: string;
}

/** Host and repo settings combined for one start or merge decision; `baseSha` is the origin/<base> commit `.tender/` was read at. */
export type Session = Omit<Repo, "baseBranch"> & Omit<RepoConfig, "autoMerge"> & { baseBranch: string; ceiling: AutoMerge; baseSha?: string };

export type AutoMerge = "off" | "shadow" | "intelligent" | "all";
/** Whether a session on a ticket-named branch takes that ticket's task (`ticket-branch`) or only what it claims itself (`explicit`). */
export type Share = "ticket-branch" | "explicit";

export type { GitHubSource, JiraSource, LinearSource } from "./trackers";
export type { SourceBase };
/** A configured source: the common fields and its tracker's own. */
export type Source = SourceBase & Record<string, unknown>;
export type Check = (ok: unknown, msg: string) => unknown;

export interface Config {
  host: string;
  pollIntervalMs: number;
  workspaceRoot: string;
  reposRoot: string;
  tmuxSession: string;
  maxConcurrent: number;
  maxInReview?: number;
  /** `defaults.profile`, or tender's `profile/`. */
  profile: Profile;
  repos: Record<string, Repo>;
  sources: Source[];
  /** Repo rules enabled as `owner/name:rule`, operator rules (`host:owner/name:rule`). */
  intake?: { enabled: string[]; rules?: OperatorIntakeRule[] };
  /** Scores shadow intake tickets; off when unset. `guardrails` also proposes guardrail tickets from merged PRs' feedback. */
  judge?: { agent: AgentName; model: string; maxPerRun: number; guardrails?: true };
  /** `tender prs`; `digestIssue` is `owner/name#<n>` in a repo in `repos`. */
  prs: { staleDays: number; digestIssue?: string };
  /** The `hub` section, which `hub serve` and a runner's in-process hub use: `hub serve` listens on `hostname:port`, keeps the hub in `db`, runs the merge gate every `gateMs`, caps reply chains at `hopLimit`, starts a planner's children `staggerMs` apart and starts owner alerts on a ticket with `mention[tracker]`. */
  hub?: { hostname: string; port: number; db: string; gateMs: number; hopLimit?: number; staggerMs?: number; mention?: Record<string, string>; githubApp?: { id: number; keyFile: string } };
  /** The config has a `runner` section, so `run`, `open` and `resume` work here. */
  runner?: true;
  /** `runner.accept`, set only when it narrows what this runner takes: `routedOnly` takes only tickets routed to it, `from: "owner"` only tickets its owner wrote, and either takes no intake work. */
  accept?: { routedOnly?: true; from?: "owner" };
  /** The env var names this runner gives each repo rule (`owner/name:rule`, the repo as in `repos`); a rule with no entry gets none. */
  intakeSecrets?: Record<string, string[]>;
  agentAuth?: Partial<Record<AgentName, string>>;
  /** Set where the CLI talks to a hub over HTTP (`runner.hub`, else `dev.hub`); `share` is `dev.share` per repo, over the repo's own; `local` marks the in-process `localHub`, never set by config. */
  node?: { hub: string; tokenFile: string; share?: Record<string, Share>; local?: true };
  /** Run once per event of a `notifyOn` kind on this host, the event's JSON on stdin. */
  notify?: string[];
  /** The kinds `notify` runs for; unset, the default ones. */
  notifyOn?: EventKind[];
  /** Whether a question's alert shows its first line. */
  notifyQuestion?: true;
  /** The hours in which new tickets' sessions start; unset, any. */
  startWindow?: StartWindow;
  /** Minutes an unanswered question may wait before its session is stopped and its slot freed; unset, it never is. */
  releaseWaitingAfter?: number;
  /** SSH host aliases (`Host` entries in ~/.ssh/config) that stand for the code host in a remote. */
  sshAliases?: string[];
  /** The host's MCP servers, which a repo's `mcp` picks by name. */
  mcpServers: Record<string, McpServer>;
}

/** What a notification says about the event's ticket: untrusted tracker text, cleaned by `notify`; `question` is agent text its sender redacted. */
export type NotifyAbout = { title?: string; url?: string; pr?: string; question?: string };

export interface Ticket {
  id: string;
  ref: string;
  title: string;
  body: string;
  url: string;
  /** The id hub refs use, e.g. GitHub `owner/name#<n>`; set on the tickets intake reads. */
  externalId?: string;
  labels?: string[];
  /** Repo-native trackers: the allowlisted repo it was listed from. Others: the untrusted resolved string, if any. */
  repo?: string;
  /** 1 (urgent) to 4 (low); undefined = no priority, started last. */
  priority?: number;
  /** The immutable tracker user id of who created it, in the form `hub link` stores; unset when unknown. */
  authorId?: string;
  /** Who it is assigned to when that is not the tender user; unset when unassigned or assigned to it. */
  otherAssignee?: string;
  /** The hub holds the task Ready to merge (`ready_head`); `toReview` moves the ticket back from that status. */
  readyToMerge?: boolean;
  /** An earlier attempt claimed its hub task. */
  attempted?: boolean;
  /** Its hub task is a PR feedback round, so its PR exists and a new one is never opened. */
  round?: boolean;
  /** A hub task's ticket: its tracker, whether the hub mirrors phases to it and files findings on it, and the PR body line that closes it on merge. */
  hub?: { system: string; phases: boolean; filing: boolean; closes?: string };
}

export interface TicketComment {
  id: string;
  body: string;
  createdAt: string;
  author?: string;
  /** The author's immutable tracker user id; trust is looked up by it, never by `author`. */
  authorId?: string;
  /** Someone other than its author last edited it, so its text is not taken as the author's. */
  altered?: boolean;
  /** The hub's trust in its author (`owner`, `allowlisted`, `other`), or `hub` for a comment the hub posted, as its comments route marks it. */
  trust?: string;
  /** The hub event that took it in, which orders a hub task's comments. */
  seq?: number;
  /** The hub took it as the answer to the task's open question. */
  answer?: boolean;
}

/** A ticket a poll saw change: `ready` is open and handed to tender, `open` is open but not; `completed` is set on a closed one that `closed` answers "done" for. */
export type Seen = Ticket & { externalId: string; state: "ready" | "open" | "closed"; completed?: boolean };
export type Changes = { tickets: Seen[]; comments: (TicketComment & { externalId: string })[] };

export interface Tracker {
  /** One-line summary for `tender status`. */
  describe(): string;
  /** Done or deleted (cleanup), canceled (stop, keep data) or still open. */
  closed(id: string, repo: string): Promise<"done" | "canceled" | "deleted" | undefined>;
  /** The "picked up" write-back after a session starts, naming host `by` when given; the hub lease, not this, is the claim. */
  claim(t: Ticket, by?: string): Promise<void>;
  /** Moves to In Review from In Progress or Ready to merge, then posts `note` best-effort; `go`, when given, runs right before the move is sent and throws to stop it. */
  toReview(t: Ticket, note: string, go?: () => void): Promise<void>;
  /** Unset when the tracker has no Ready to merge status; `note` and `go` as for toReview. */
  toReadyToMerge?(t: Ticket, note: string, go?: () => void): Promise<void>;
  done(t: Ticket): Promise<void>;
  /** Adds the needs-human label (or `label`), which pauses start, feedback, auto-merge and the ended comment until a human removes it; `go` as for toReview. */
  park(t: Ticket, go?: () => void | Promise<void>, label?: string): Promise<void>;
  /** Whether the ticket has the needs-human label now, read fresh rather than from a listing. */
  parked(t: Ticket): Promise<boolean>;
  comment(t: Ticket, body: string): Promise<void>;
  /** Comments created after `since` (ms epoch); a tracker may return older ones too. */
  comments(t: Ticket, since: number): Promise<TicketComment[]>;
  /** `comments`, only those tender's own tracker user wrote. */
  ownComments?(t: Ticket, since: number): Promise<TicketComment[]>;
  /** Creates a sub-ticket of `parent` with no labels; returns its ref ("" in dry-run). `go`, when given, runs after the adapter's own reads, right before the create is sent. */
  createPhase?(parent: Ticket, title: string, body: string, go?: () => void): Promise<string>;
  /** Creates a standalone ticket in `from`'s repo or team, with `label` when given and the tracker can set it (one it cannot is logged and left off); returns its URL ("" in dry-run); `go` as for createPhase. */
  createTicket?(from: Ticket, title: string, body: string, go?: () => void, label?: string): Promise<string>;
  /** Creates a ticket for a repo, where its target `config` says when set; returns its URL ("" in dry-run). `go`, when given, runs after the labels are ensured, right before the create is sent. */
  fileTicket?(target: Target, title: string, body: string, labels: string[], go?: () => void): Promise<string>;
  /** The URL of a ticket in any state with `marker` on a line of its body, if any. */
  findMarker?(target: Target, marker: string): Promise<string | undefined>;
  /** Every ticket in any state with `marker` on a line of its body, `own` when tender's tracker user wrote it. */
  markerTickets?(target: Target, marker: string): Promise<{ url: string; body: string; own: boolean }[]>;
  /** Reopens a closed ticket (to its tracker's todo state) and removes the ready label. */
  reopen?(t: Ticket): Promise<void>;
  /** The ticket's current title, body, labels, whether it is open and its creator (`Ticket.authorId`), read fresh. */
  view(t: Ticket): Promise<{ title: string; body: string; labels: string[]; open: boolean; authorId?: string }>;
  /** Open tickets blocking `t`, as ids or URLs; throws when they cannot all be read. */
  blockers?(t: Ticket): Promise<string[]>;
  addLabels?(t: Ticket, labels: string[]): Promise<void>;
  /** Open issues and issues closed in the last 30 days in `from`'s repo, minus `from` itself and pull requests; at most 150. */
  listRecent?(from: Ticket): Promise<{ ref: string; externalId: string; url: string; title: string; body: string; labels: string[]; open: boolean; reason?: "completed" | "not_planned" }[]>;
  /** Removes `labels` and nothing else; the hub calls it to clear tender's state labels off a ticket closed outside its merge. */
  removeLabels?(t: Ticket, labels: string[]): Promise<void>;
  listPhases?(parent: Ticket): Promise<{ ref: string; title: string; body: string }[]>;
  setPhase?(parent: Ticket, ref: string, status: "in-progress" | "done"): Promise<void>;
  /** Whether a webhook request carries this tracker's signature; it reads a clone, so the body stays unread. */
  verifyWebhook?(req: Request): Promise<boolean>;
  /** Links a PR in the tracker's own field, where it has one; linking the same URL again changes nothing. */
  linkPr?(t: Ticket, url: string): Promise<void>;
  /** Tickets and comments changed since `cursor` (opaque; unset on the first poll; `at` is the caller's clock), and the cursor for the next call; a source that failed keeps its old place. */
  changes?(cursor?: string, at?: number): Promise<Changes & { cursor: string }>;
  /** A verified webhook request's delivery id, and a read of the changes it names: tickets read fresh, new comments from the body. */
  webhook?(req: Request): Promise<{ delivery: string; changes(): Promise<Changes> }>;
}

/** A tracker as a runner sees it: the hub, never the runner, moves a ticket to review. */
export type RunnerTracker = Omit<Tracker, "toReview" | "closed"> & {
  /** As a tracker's, and `completed` for a canceled or failed hub task whose ticket was completed: cleaned up like done. */
  closed(id: string, repo: string): Promise<"done" | "completed" | "canceled" | "deleted" | undefined>;
};
/** The hub's tasks as the runner's pass lists them (`tenderTracker`); tracker adapters list nothing, the hub reads them through `changes` and `webhook`. */
export type HubTracker = RunnerTracker & {
  listInProgress(): Promise<Ticket[]>;
  /** In Review and Ready to merge tasks. */
  listInReview(): Promise<Ticket[]>;
};

/** Optional capability groups: a tracker has all of a group's members or none. */
export const PHASES = ["createPhase", "listPhases", "setPhase"] as const;
export const INTAKE = ["fileTicket", "findMarker", "reopen", "addLabels"] as const;
export type With<K extends keyof Tracker> = Tracker & Required<Pick<Tracker, K>>;
/** A tracker with the phases and intake groups, `ownComments`, `createTicket`, `blockers` and `removeLabels`, as the built-ins are. */
export type FullTracker = With<(typeof PHASES)[number] | (typeof INTAKE)[number] | "ownComments" | "createTicket" | "blockers" | "removeLabels">;

/** Where intake files: the repo, and its `tracker.<system>` block for the filing source, if any. */
export type Target = { repo: string; config?: unknown };

/** `env` replaces the inherited environment; output past `max` bytes on either stream kills the command. */
export type Run = (argv: string[], cwd?: string, secs?: number, opts?: { env?: Record<string, string>; max?: number; signal?: AbortSignal; detached?: boolean }) => Promise<{ code: number; out: string; err: string }>;

export const EVENT_KINDS = ["start", "claim", "review", "ready-to-merge", "merged", "done", "park", "stall", "feedback-round", "gate", "handoff", "intake-filed", "judge", "recheck", "pr-closed", "guardrail", "triage", "question", "phase", "warning", "agent-paused"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface Io {
  run: Run;
  fetch: typeof fetch;
  dry: boolean;
  log: (msg: string) => void;
  home: string;
  sleep?: (ms: number) => Promise<unknown>;
  /** Appends to `tender.db`'s events (the hub's, on a host with `node`), once per `once` key when given; unset in dry runs. Never throws. `about` reaches only `runner.notify`, never the store. */
  event?: (kind: EventKind, repo: string, ticket: string, data?: object, once?: string, about?: NotifyAbout) => void;
}
