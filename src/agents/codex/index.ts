import { join } from "node:path";
import { type Agent, argSummary, jsonl, textOf, tmpHome, UUID } from "../agent";
import { claudeHome } from "../claude";
import { codexHooksWarning, codexLogin, refreshCodexCopies, seedCodex } from "./login";
import type { Live } from "../../session/state";
import { clean, quote, readRun } from "../../util";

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
  home: codexHome,
  envPrefixes: ["CODEX", "OPENAI"],
  seed: (io, wt, root, { login }) => seedCodex(io, codexHome(wt), login, root),
  events: (o) => {
    const p = o?.type === "response_item" ? o.payload : undefined;
    if (p?.type === "message" && p.role === "assistant") {
      const t = clean(textOf(p.content));
      return t ? [["say", t]] : [];
    }
    return (p?.type === "function_call" || p?.type === "custom_tool_call") && typeof p.name === "string" ? [[p.name, argSummary(p.arguments ?? p.input)]] : [];
  },
  say: (o) => (o?.type === "response_item" && o.payload?.type === "message" && o.payload.role === "assistant" ? textOf(o.payload.content) : ""),
  transcriptId: new RegExp(`^\\d{4}/\\d{2}/\\d{2}/rollout-[\\dT-]+-(${UUID})\\.jsonl$`),
  resume: (session, prompt) => (session ? ["codex", "resume", session] : ["codex", prompt]),
  login: async (io, primary) => {
    // Only a helper in other agents' sessions, so a missing login does not stop them.
    if (!primary) return codexLogin(io).catch(() => undefined);
    const login = await codexLogin(io);
    const noHooks = codexHooksWarning(io.home);
    if (noHooks) io.log(noHooks);
    return login;
  },
  passRefresh: (io, live, windows) => refreshCodexCopies(io, () => live().map((s) => ({ ...s, dir: codexHome(s.wt) })), windows),
};
