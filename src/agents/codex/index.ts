import { join } from "node:path";
import { type Agent, jsonl, tmpHome } from "../agent";
import { claudeHome } from "../claude";
import type { Live } from "../../session/state";
import { quote, readRun } from "../../util";

const HOOK_STATES = new Set<unknown>(["working", "waiting", "idle", "ended"]);
const MAX_FILE = 4096;

/** The ticket's own CODEX_HOME, a sidecar of its worktree; Claude sessions get one too, to run Codex. */
export const codexHome = (wt: string) => `${wt}.codex`;

/** `<wt>/.tender/run/codex-state.json` as written by tender's Codex hooks, if well-formed and recorded since `since` (ms). */
export function codexState(wt: string, since: number, now: number): Live | undefined {
  let o: any;
  try {
    o = JSON.parse(readRun(wt, "codex-state.json", MAX_FILE) ?? "");
  } catch {
    return undefined;
  }
  // The hook stamps whole seconds, so a state written in the launch second can predate the launcher's mtime.
  const ok = o && typeof o === "object" && HOOK_STATES.has(o.state) && typeof o.ts === "number" && o.ts >= since - 1000 && o.ts <= now + 60_000;
  return ok ? { state: o.state, since: o.ts, waitingFor: o.state === "waiting" ? "permission" : null } : undefined;
}

export const codex: Agent = {
  // Hook trust is keyed on the config file's path, so every fresh CODEX_HOME would skip the hooks tender seeds from the template.
  launch: (wt, prompt, nono, a = {}) => [`export CODEX_HOME=${codexHome(wt)}${nono ? ` CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}` : ""}`, ["codex", ...(nono ? ["--no-daemon"] : []), "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access", "--ask-for-approval", "never", ...(a.model ? ["-m", quote(a.model)] : []), ...(a.effort ? ["-c", quote(`model_reasoning_effort="${a.effort}"`)] : []), "-C", wt, prompt]],
  store: (wt) => [codexHome(wt), "sessions"],
  transcripts: (wt) => jsonl(join(codexHome(wt), "sessions"), true),
  cwd: (o) => o?.type === "session_meta" && o.payload?.cwd,
  live: async () => codexState,
  efforts: ["minimal", "low", "medium", "high", "xhigh"],
};
