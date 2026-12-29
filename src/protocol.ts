export const STATES = ["open", "claimed", "working", "in_review", "verifying", "done", "blocked", "failed", "canceled", "orphaned", "requeued"] as const;
export type State = (typeof STATES)[number];
export type BlockCause = "awaiting_human" | "scope" | "retries_exhausted" | "agent_model" | "possible_duplicate" | "pr_unmergeable" | "tracker";
/** Starts the line of a stall's note that says why the runner took no PR file; `why` reads it back. */
export const PR_REFUSED = "tender refused its PR file: ";
export const CLOSED: State[] = ["done", "failed", "canceled"];
export const PLANNER = "plan";
/** Only a runner that opts in to intake claims it. */
export const INTAKE_KIND = "intake";
/** An intake task's body: the rule `owner/name:rule`, the keys whose Done tickets the script rechecks, each with its `TENDER_DONE_AT`, and whether it was scheduled as `private`. */
export type IntakeRun = { rule: string; rechecks: { key: string; done_at: string }[]; private?: true };
/** `candidates` and a triage's outbox `rows` are the hub's own, read back when it files the verdict. */
export type JudgeRun = { ask: "verdict" | "proposal" | "triage"; agent: string; model: string; prompt: string; candidates?: { ref: string; url: string; externalId?: string; open?: boolean }[]; rows?: number[] };
/** `answered`: the agent did reply, with nothing usable. */
export type JudgeResult = { reply: unknown } | { error: string; timeout?: true; answered?: true };
export type Finding = { key: string; title: string; body: string; facts: Record<string, string | number>; fixes?: string; happened?: string };
export type IntakeResult = ({ findings: Finding[]; state?: string } | { error: string; timeout?: true }) & { rechecks: ({ key: string; state: "gone" | "still"; detail: string } | { key: string; error: string })[] };
export const minorOf = (version: string) => /^(\d+\.\d+)\.\d+/.exec(version)?.[1];
export const MAX_REQUEST = 1 << 20;
export const REQUEST_TOO_LARGE = `request body is over ${MAX_REQUEST} bytes; shorten the payload`;
export const MAX_NOTES_ARTIFACT = 64 * 1024;
export const MAX_ARTIFACT = 16_000;
/** Tickets filed from one ticket's findings unless `maxFindings` says otherwise, and the most a comment lists. */
export const MAX_FINDINGS = 5;
/** The highest `maxFindings`: findings share a task's artifact quota with its phases and notes. */
export const FINDINGS_CAP = 20;
export const NATIVE_ID = /^T-\d+$/;
/** How the hub takes a task; any other name is looked up first. */
export const TASK_REF = /^(T-\d+|[a-z][a-z0-9_-]{0,31}:.+)$/;
/** One word a person means as a task, so a status without its text; a URL is text. */
export const LONE_TASK = /^(T-\d+|[a-z][a-z0-9_-]{0,31}:[^\s/]\S*)$/i;
export const MESSAGE_KINDS = ["question", "finding", "handoff", "status"] as const;

export const COMMENTS_PAGE = 500;
/** How much lease a `holds` answer leaves a node to open its window in; the node refuses an answer slower than this. */
export const LAUNCH_MARGIN = 60_000;
/** A runner's lease from its claim until it reports `working`: room for a missed renewal, so a grant nobody starts still goes back soon. */
export const START_LEASE = 210_000;
/** A runner silent this long (a lease and its orphan grace) has stopped its sessions and lost its claims, so a full pool gives its slot to a new one. */
export const GONE = 15 * 60_000;
export const MAX_OBSERVED_SESSIONS = 100;
export const MAX_AREA_PATHS = 100;
export const AREA_PATH = /^[^/\0][^\0]{0,1023}$/;
/** The whole repo when there are more than `most`, or over `chars` characters together. */
export const topLevel = (paths: string[], most = MAX_AREA_PATHS, chars = Infinity) => {
  const top = [...new Set(paths.map((p) => p.replace(/\/.*/s, "/")))];
  return top.length <= most && top.join("").length <= chars ? top : ["**"];
};
/** The most characters the globs matched as one list may add up to: matching a path costs time in proportion. */
export const MAX_AREA_CHARS = 4096;
// More events than a hub writes between two backups: ids handed out after the backup are never given out again.
export const ID_GAP = 1_000_000_000;

export type FeedEvent = { id: number; at: string; kind: string; actor_id: number | null; subject_type: string; subject_id: number; payload: unknown };

export const FAILURE_CAUSES = ["auth", "quota", "rate_limit", "context", "model", "network", "refused"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];
/** The longest a runner pauses an agent after a provider error: its transcript, which says until when, is agent-writable. */
export const MAX_PAUSE = 6 * 3_600_000;
/** What a runner sends in `claim-next` and `/v1/renew` to narrow what it takes: `routed_only` takes only tasks routed to it, `from: "owner"` only tasks by its owner. */
export type Accept = { routed_only?: true; from?: "owner" };
/** A runner's report of one agent's credential: `expires_at` (ms) only with `expiry`, `reason` with `broken` and `paused`, `until` (ms) only with `paused` (the runner starts none of that agent's sessions until then). */
export type AuthState = { source: string; status: "ok" | "expiry" | "broken" | "paused"; expires_at?: number; reason?: string; until?: number };
export type LoginBroker = { due(login: string, now: number): boolean; refresh(login: string, io: { fetch: typeof fetch }, now: number): Promise<string>; serve(login: string, now: number): { login: string; expires_at: number } };
export type HubLoginState = { status: "ok" } | { status: "broken"; reason: string };
/** `repos` it may ask for: every repo, for findings triage. */
export type HubJudge = { agent: string; repos: string[] };
/** `id` is its ticket's, as its clone folder is named; `finished_at` is null until it ends. */
export type BoardTask = {
  task: string;
  id: string;
  repo: string;
  title: string;
  state: State;
  paused: boolean;
  url: string | null;
  pr: string | null;
  pr_state: "open" | "closed" | "merged" | null;
  cli: string | null;
  model: string | null;
  attempts: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};
/** `finished_total` counts past the listed ones. */
export type Board = { queued: BoardTask[]; finished: BoardTask[]; finished_total: number };
export type HubStatus = {
  /** The hub's clock, which every other time here is by. */
  at: number;
  nodes: { name: string; owner: string | null; pool: string | null; last_seen_at: number | null; silent?: true; sessions: number; following: boolean | null; last_pull_at?: number; auth?: Record<string, AuthState>; accept?: Accept; token_expires_at?: number }[];
  areas: { repo: string; task: string | null; holder: string | null; paths: string[]; mode: string; source: string; expires_at: number | null }[];
  asks: { id: number; task: string; kind: string; from: string; question: string; created_at: number }[];
  outbox: number;
  /** Tracker writes tried and not sent yet, with the newest one's error. */
  outbox_failing?: { count: number; error: string };
  /** `ready`: open tasks a runner could take now; `unclaimed`: those a pool's scopes and the routing allow it. */
  queue?: { repos: Record<string, { ready: number; oldest_ready_ms: number }>; pools: Record<string, { unclaimed: number; running: number }> };
  overlaps?: { session: string; repo: string; task: string | null; other: string | null; by: string | null; files: string | null; dirs: string[] }[];
  logins?: Record<string, HubLoginState>;
  judge?: HubJudge;
  /** Whether a `tender node` follows the feed as the caller. */
  following?: boolean;
  token_expires_at?: number;
};
