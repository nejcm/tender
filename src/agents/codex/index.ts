import { join } from "node:path";
import { type Agent, argSummary, jsonl, textOf, tmpHome, UUID } from "../agent";
import { claudeHome } from "../claude";
import { writeFileSync } from "node:fs";
import { codexHooksWarning, codexLogin, refreshCodexCopies, seedCodex } from "./login";
import type { Deliverer } from "../../node/deliver";
import type { Session } from "../../node/registry";
import type { Live } from "../../session/state";
import type { Io } from "../../types";
import { clean, quote, readRun } from "../../util";

const HOOK_STATES = new Set<unknown>(["working", "waiting", "idle", "ended"]);
const MAX_FILE = 4096;
const QUEUE_SECS = 30;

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
  userHome: (env, home) => env.CODEX_HOME || join(home, ".codex"),
  hooks: {
    file: "hooks.json",
    print: (command) => command,
    address: (_env, id) => id,
    // Codex documents no additionalContext on Stop; a block reason becomes its continuation prompt.
    reply: (event, text) => (event === "Stop" ? { decision: "block", reason: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
  },
  deliverer: (io) => codexQueue(io),
  judge: {
    argv: (exe, model, prompt, dir) => {
      // shortcut: Codex has no all-tools switch; this denylist matches codex 0.169, extend it when `codex features list` grows.
      const off = ["shell_tool", "unified_exec", "unified_exec_tty", "shell_snapshot", "apps", "plugins", "multi_agent", "image_generation", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "computer_use", "in_app_browser", "view_image", "hooks", "goals", "sleep_tool", "tool_suggest", "skill_search"];
      return [exe, "--no-daemon", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "--color", "never", "-C", join(dir, "cwd"), "-m", model, "--output-schema", join(dir, "home", "schema.json"), "-c", 'web_search="disabled"', ...off.flatMap((f) => ["--disable", f]), "--", prompt];
    },
    env: async (_cfg, io, base, home, _dir, profile, spec) => {
      profile.network = { allow_domain: ["chatgpt.com"] };
      delete profile.credential_capture;
      writeFileSync(join(home, "auth.json"), await codexLogin(io), { mode: 0o600 });
      writeFileSync(join(home, "schema.json"), JSON.stringify(spec.schema));
      return { ...base, CODEX_HOME: home };
    },
    reply: (out) => JSON.parse(out),
  },
  doctor: (_home, primary) => (primary ? { reach: { probe: "Codex reaches chatgpt.com and auth.openai.com", domains: ["chatgpt.com", "auth.openai.com"] } } : {}),
  manual: [["a Codex session is in the app history", false]],
};

/** Codex's `codex queue`; `--resume` loads an idle thread. */
export const codexQueue = (io: Pick<Io, "run">): Deliverer => {
  const queue = async (s: Session, text: string, extra: string[]) => {
    // Loaded late: the trackers import config, which imports the agent registry.
    const { withoutTrackerSecrets } = await import("../../trackers");
    const r = await io.run(["codex", "queue", "--thread", s.id, "--message", text, ...extra], undefined, QUEUE_SECS, { env: withoutTrackerSecrets() });
    if (r.code) throw new Error(r.err.trim() || `codex queue exited ${r.code}`);
  };
  return { inject: (s, text) => queue(s, text, []), wake: (s, text) => queue(s, text, ["--resume"]) };
};
