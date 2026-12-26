export type State = "working" | "waiting" | "idle" | "question" | "ended" | "unknown";
/** `awaiting` and `answered` are a session stopped until its question's answer, `orphan` a clone with no window and no marker. */
export type CloneState = "running" | "handoff" | "awaiting" | "answered" | "ended" | "orphan";
export interface ToolCall {
  name: string;
  since: number | null;
}
export interface Live {
  state: State;
  /** ms epoch the state was recorded; null when the feed does not say. */
  since: number | null;
  waitingFor: string | null;
  tool?: ToolCall | null;
}

export const UNKNOWN: Live = { state: "unknown", since: null, waitingFor: null };
const ENDED: Live = { state: "ended", since: null, waitingFor: null };
export const STALE_MS = 10 * 60_000;

/** A stale "working" (no open tool call or transcript write) is unknown. */
export function resolve(session: CloneState, live: Live | undefined, idleMs: number | null, now: number): Live {
  if (session !== "running") return ENDED;
  if (!live) return UNKNOWN;
  const stale = live.state === "working" && !live.tool && live.since !== null && now - live.since > STALE_MS && (idleMs === null || idleMs > STALE_MS);
  return stale ? UNKNOWN : live;
}
