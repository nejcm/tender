export const STATES = ["open", "claimed", "working", "in_review", "verifying", "done", "blocked", "failed", "canceled", "orphaned"] as const;
export type State = (typeof STATES)[number];
export const CLOSED: State[] = ["done", "failed", "canceled"];
/** The kind of a planner task: it ends by proposing child tasks (see `plan`), never a PR. */
export const PLANNER = "plan";
/** The kind of the hub's runner-only work: a scheduled intake rule run (an `IntakeRun` body, reporting an `IntakeResult`) or a judge, guardrail or triage call (a `JudgeRun` body, reporting a `JudgeResult`), never a PR. Only a runner that opts in to intake claims it. */
export const INTAKE_KIND = "intake";
/** An intake task's body: the rule `owner/name:rule`, the keys whose Done tickets the script rechecks, each with its `TENDER_DONE_AT`, and whether it was scheduled as `private`. */
export type IntakeRun = { rule: string; rechecks: { key: string; done_at: string }[]; private?: true };
/** A judge, guardrail or triage task's body, also of kind `intake`: the prompt the hub built, the reply it `ask`s for and the agent and model to ask; `candidates` and a triage's outbox `rows` are the hub's own, read back when it files the verdict. */
export type JudgeRun = { ask: "verdict" | "proposal" | "triage"; agent: string; model: string; prompt: string; candidates?: { ref: string; url: string; externalId?: string; open?: boolean }[]; rows?: number[] };
/** A judge task's `verdict` artifact: the agent's raw `reply`, which the hub parses, or `error` (`timeout` when the agent ran out of time). */
export type JudgeResult = { reply: unknown } | { error: string; timeout?: true };
/** A finding as the rule's script printed it; `happened`: when its problem last happened, as `toISOString` writes it. */
export type Finding = { key: string; title: string; body: string; facts: Record<string, string | number>; fixes?: string; happened?: string };
/** An intake run's `result` artifact: `findings` from collect with the rule's next `state` (base64), or `error` when the run failed (`timeout` when a script ran out of time); with findings, one answer per asked recheck. */
export type IntakeResult = ({ findings: Finding[]; state?: string } | { error: string; timeout?: true }) & { rechecks: ({ key: string; state: "gone" | "still"; detail: string } | { key: string; error: string })[] };
/** The `major.minor` of a tender version such as `0.28.0` or `0.28.0-3-g6d5472a`, which a hub and its machines must share; undefined for anything else. */
export const minorOf = (version: string) => /^(\d+\.\d+)\.\d+/.exec(version)?.[1];
/** The most bytes of request body the hub accepts. */
export const MAX_REQUEST = 1 << 20;
export const REQUEST_TOO_LARGE = `request body is over ${MAX_REQUEST} bytes; shorten the payload`;
/** The most characters of JSON a `notes` artifact (the agent's hand-off file) may hold. */
export const MAX_NOTES_ARTIFACT = 64 * 1024;
/** The most characters of JSON any other artifact but `phases` may hold. */
export const MAX_ARTIFACT = 16_000;
/** A hub task's id when it has no ticket. */
export const NATIVE_ID = /^T-\d+$/;

export const COMMENTS_PAGE = 500;
/** How much lease a `holds` answer leaves a node to open its window in; the node refuses an answer slower than this. */
export const LAUNCH_MARGIN = 60_000;
/** A runner's lease from its claim until it reports `working`: room for a missed renewal, so a grant nobody starts still goes back soon. */
export const START_LEASE = 210_000;
export const MAX_OBSERVED_SESSIONS = 100;
export const MAX_AREA_PATHS = 100;
/** A changed path a node may report. */
export const AREA_PATH = /^[^/\0][^\0]{0,1023}$/;
/** The top-level directories (and files) of changed `paths`, or the whole repo when those are more than `most` or over `chars` characters together. */
export const topLevel = (paths: string[], most = MAX_AREA_PATHS, chars = Infinity) => {
  const top = [...new Set(paths.map((p) => p.replace(/\/.*/s, "/")))];
  return top.length <= most && top.join("").length <= chars ? top : ["**"];
};
/** The most characters the globs matched as one list may add up to: matching a path costs time in proportion. */
export const MAX_AREA_CHARS = 4096;
// More events than a hub writes between two backups: ids handed out after the backup are never given out again.
export const ID_GAP = 1_000_000_000;

export type FeedEvent = { id: number; at: string; kind: string; actor_id: number | null; subject_type: string; subject_id: number; payload: unknown };

/** Why a runner stopped an agent session on a provider error. */
export const FAILURE_CAUSES = ["auth", "quota", "rate_limit", "context", "model", "network", "refused"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];
/** The longest a runner pauses an agent after a provider error: its transcript, which says until when, is agent-writable. */
export const MAX_PAUSE = 6 * 3_600_000;
/** A runner's report of one agent's credential: `expires_at` (ms) only with `expiry`, `reason` with `broken` and `paused`, `until` (ms) only with `paused` (the runner starts none of that agent's sessions until then). */
/** What a runner sends in `claim-next` and `/v1/renew` to narrow what it takes: `routed_only` takes only tasks routed to it, `from: "owner"` only tasks by its owner. */
export type Accept = { routed_only?: true; from?: "owner" };
export type AuthState = { source: string; status: "ok" | "expiry" | "broken" | "paused"; expires_at?: number; reason?: string; until?: number };
/** The hub's half of an agent login it holds for its runners: whether a stored login is due a refresh, the refresh, and what a claim is served (`expires_at` in ms). */
export type LoginBroker = { due(login: string, now: number): boolean; refresh(login: string, io: { fetch: typeof fetch }, now: number): Promise<string>; serve(login: string, now: number): { login: string; expires_at: number } };
/** The state of an agent login the hub holds, as every `POST /v1/renew` answers it. */
export type HubLoginState = { status: "ok" } | { status: "broken"; reason: string };
/** The hub's judge: its agent and the repos it may ask for (every repo, for findings triage). */
export type HubJudge = { agent: string; repos: string[] };
/** A task in `GET /v1/board`: `id` is its ticket's, as its clone folder is named; `finished_at` is null until it ends. */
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
/** `GET /v1/board`: `finished_total` counts past the listed ones. */
export type Board = { queued: BoardTask[]; finished: BoardTask[]; finished_total: number };
/** `GET /v1/status`. */
export type HubStatus = {
  nodes: { name: string; owner: string | null; pool: string | null; last_seen_at: number | null; sessions: number; following: boolean | null; auth?: Record<string, AuthState>; accept?: Accept; token_expires_at?: number }[];
  areas: { repo: string; task: string | null; holder: string | null; paths: string[]; mode: string; source: string; expires_at: number | null }[];
  asks: { id: number; task: string; kind: string; from: string; question: string; created_at: number }[];
  outbox: number;
  overlaps?: { session: string; repo: string; task: string | null; other: string | null; by: string | null; files: string | null; dirs: string[] }[];
  logins?: Record<string, HubLoginState>;
  judge?: HubJudge;
  token_expires_at?: number;
};
