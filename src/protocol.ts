export const STATES = ["open", "claimed", "working", "in_review", "verifying", "done", "blocked", "failed", "canceled", "orphaned"] as const;
export type State = (typeof STATES)[number];
export const CLOSED: State[] = ["done", "failed", "canceled"];
/** The kind of a planner task: it ends by proposing child tasks (see `plan`), never a PR. */
export const PLANNER = "plan";
/** A hub task's id when it has no ticket. */
export const NATIVE_ID = /^T-\d+$/;

export const COMMENTS_PAGE = 500;
/** How much lease a `holds` answer leaves a node to open its window in; the node refuses an answer slower than this. */
export const LAUNCH_MARGIN = 60_000;
/** A runner's lease from its claim until it reports `working`: room for a missed renewal, so a grant nobody starts still goes back soon. */
export const START_LEASE = 210_000;
export const MAX_AREA_PATHS = 100;
// More events than a hub writes between two backups: ids handed out after the backup are never given out again.
export const ID_GAP = 1_000_000_000;

export type FeedEvent = { id: number; at: string; kind: string; actor_id: number | null; subject_type: string; subject_id: number; payload: unknown };

/** `GET /v1/status`. */
export type HubStatus = {
  nodes: { name: string; owner: string | null; pool: string | null; last_seen_at: number | null; sessions: number; following: boolean | null }[];
  areas: { repo: string; task: string | null; holder: string | null; paths: string[]; mode: string; source: string; expires_at: number | null }[];
  asks: { id: number; task: string; kind: string; from: string; question: string; created_at: number }[];
  outbox: number;
  overlaps?: { session: string; repo: string; task: string | null; other: string | null; by: string | null; files: string | null; dirs: string[] }[];
};
