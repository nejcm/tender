import { join } from "node:path";
import { type Agent, argSummary, jsonl, textOf, tmpHome, UUID, withOpenTool } from "../agent";
import { claudeHome } from "../claude";
import { writeFileSync } from "node:fs";
import { codexHooksWarning, codexHubSource, codexRepoMcp, codexSource, codexTemplateMcp, seedCodex } from "./login";
import { apiKey } from "../api-key";
import type { Deliverer } from "../../node/deliver";
import type { FailureCause } from "../../protocol";
import type { Session } from "../../node/registry";
import type { Live } from "../../session/state";
import { withoutTrackerSecrets } from "../../trackers/registry";
import type { Io } from "../../types";
import { clean, quote, readRun } from "../../util";

const HOOK_STATES = new Set<unknown>(["working", "waiting", "idle", "ended"]);
const MAX_FILE = 4096;
const QUEUE_SECS = 30;
const API_KEY_FILE = ".codex-tender/api-key";
const API_KEY_SETUP = String.raw`(umask 077; set -C; printf '{"auth_mode":"apikey","OPENAI_API_KEY":"%s"}\n' "$OPENAI_API_KEY" > "$CODEX_HOME/auth.json") || exit 1`;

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
  binary: "codex",
  // Hook trust is keyed on the config file's path, so every fresh CODEX_HOME would skip the hooks tender seeds from the template.
  launch: (wt, prompt, nono, a = {}) => {
    const repoMcp = a.clone && codexRepoMcp(a.clone, codexHome(a.clone));
    return [`export CODEX_HOME=${codexHome(wt)} CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}`, ["codex", ...(nono ? ["--no-daemon"] : []), "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access", "--ask-for-approval", "never", ...(a.model ? ["-m", quote(a.model)] : []), ...(a.effort ? ["-c", quote(`model_reasoning_effort="${a.effort}"`)] : []), ...(repoMcp ? ["-c", quote(repoMcp)] : []), "-C", wt, prompt]];
  },
  store: (wt) => [codexHome(wt), "sessions"],
  transcripts: (wt) => jsonl(join(codexHome(wt), "sessions"), true),
  cwd: (o) => o?.type === "session_meta" && o.payload?.cwd,
  live: async () => (wt, since, now) => withOpenTool(codex, codexState(wt, since, now), wt, since),
  efforts: ["minimal", "low", "medium", "high", "xhigh"],
  home: codexHome,
  envPrefixes: ["CODEX", "OPENAI"],
  sessionHosts: ["chatgpt.com", "auth.openai.com"],
  seed: (io, wt, root, { primary, mcp }) => {
    const warning = primary && codexHooksWarning(io.home);
    if (warning) io.log(warning);
    seedCodex(io, codexHome(wt), root, mcp);
  },
  auth: {
    login: codexSource(codexHome),
    hub: codexHubSource(codexHome),
    "api-key": apiKey("openai", API_KEY_FILE, { upstream: "https://api.openai.com/v1", env_var: "OPENAI_API_KEY", credential_format: "Bearer {}" }, { session: API_KEY_SETUP, judge: API_KEY_SETUP }),
  },
  events: (o) => {
    const p = o?.type === "response_item" ? o.payload : undefined;
    if (p?.type === "message" && p.role === "assistant") {
      const t = clean(textOf(p.content));
      return t ? [["say", t]] : [];
    }
    return (p?.type === "function_call" || p?.type === "custom_tool_call") && typeof p.name === "string" ? [[p.name, argSummary(p.arguments ?? p.input)]] : [];
  },
  toolEvents: (o) => {
    const p = o?.type === "response_item" || o?.type === "event_msg" ? o.payload : undefined;
    if (!p || typeof p !== "object") return [];
    if (o.type === "event_msg") return p.type === "task_complete" || p.type === "turn_aborted" || p.type === "user_message" ? [{ kind: "clear" }] : [];
    if ((p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
      const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
      return [{ kind: "open", id: typeof p.call_id === "string" ? p.call_id : "", name: p.name, at: Number.isFinite(at) ? at : null }];
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") return [{ kind: "close", id: typeof p.call_id === "string" ? p.call_id : undefined }];
    if (p.type === "message" && (p.role === "user" || p.role === "assistant")) return [{ kind: "clear" }];
    return [];
  },
  say: (o) => (o?.type === "response_item" && o.payload?.type === "message" && o.payload.role === "assistant" ? textOf(o.payload.content) : ""),
  failure: (o, since, earlier) => {
    const info = o?.type === "event_msg" && o.payload?.type === "task_complete" ? o.payload.error?.codex_error_info : undefined;
    const tag = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
    const cause = tag !== undefined && Object.hasOwn(CODEX_ERRORS, tag) ? CODEX_ERRORS[tag]! : undefined;
    if (!cause || !(Date.parse(o.timestamp) >= since)) return undefined;
    return cause === "quota" ? { cause, until: rateLimitReset(earlier()) } : { cause };
  },
  transcriptId: new RegExp(`^\\d{4}/\\d{2}/\\d{2}/rollout-[\\dT-]+-(${UUID})\\.jsonl$`),
  resume: (session, prompt) => (session ? ["codex", "resume", session] : ["codex", prompt]),
  interrupt: "Escape",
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
    off: async (io, exe, env) => {
      const r = await io.run([exe, "--no-daemon", "features", "list"], undefined, QUEUE_SECS, { env });
      if (r.code) throw new Error(`codex features list exited ${r.code}: ${clean(r.err || r.out, 300)}`);
      return judgeOff(parseFeatures(r.out));
    },
    argv: (exe, model, prompt, dir, _spec, off) => [exe, "--no-daemon", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "--color", "never", "-C", join(dir, "cwd"), "-m", model, "--output-schema", join(dir, "home", "schema.json"), "-c", 'web_search="disabled"', ...off.flatMap((f) => ["--disable", f]), "--", prompt],
    env: (home, _dir, spec) => {
      writeFileSync(join(home, "schema.json"), JSON.stringify(spec.schema));
      return { CODEX_HOME: home };
    },
    reply: (out) => {
      try {
        return JSON.parse(out);
      } catch {
        throw new Error(`codex answered no JSON: ${clean(out)}`);
      }
    },
  },
  doctor: (home, primary, source) => {
    const domains = source === "api-key" ? ["api.openai.com"] : ["chatgpt.com", "auth.openai.com"];
    return {
      deny: { probe: "reads of the Codex API-key file are denied", write: [], read: [join(home, API_KEY_FILE)] },
      ...(primary && { reach: { probe: `Codex reaches ${domains.join(" and ")}`, domains }, note: codexTemplateMcp(home) }),
    };
  },
  manual: [["a Codex session is in the app history", false]],
};

// `task_complete.error.codex_error_info`, a string or a one-key object; any other value is not classified.
const CODEX_ERRORS: Record<string, FailureCause> = { http_connection_failed: "network", model_not_found: "model", usage_limit_exceeded: "quota", rate_limit_exceeded: "rate_limit", context_window_exceeded: "context" };

// A usage limit's reset is on the turn's last `token_count` line, written before its `task_complete`.
function rateLimitReset(earlier: any[]) {
  for (const o of earlier) {
    const p = o?.type === "event_msg" ? o.payload : undefined;
    if (p?.type === "task_complete") return undefined;
    if (p?.type !== "token_count" || !p.rate_limits || typeof p.rate_limits !== "object") continue;
    const windows = [p.rate_limits.primary, p.rate_limits.secondary].filter((w) => typeof w?.resets_at === "number" && Number.isFinite(w.resets_at));
    const full = windows.filter((w) => typeof w.used_percent === "number" && w.used_percent >= 100);
    const at = Math.max(...(full.length ? full : windows).map((w) => w.resets_at * 1000));
    return Number.isFinite(at) ? at : undefined;
  }
}

// Plain transport and model features; every other enabled one is off, so a feature a new Codex adds starts disabled.
const JUDGE_KEEP = new Set(["enable_request_compression", "unbounded_connection_retries", "system_proxy_fallback", "api_key_model_discovery", "reasoning_effort_override", "concurrent_reasoning_summaries"]);

/** `codex features list` rows: name, stage (may be two words), enabled. */
export function parseFeatures(out: string) {
  const rows = out.split("\n").filter((l) => l.trim()).map((l) => {
    const m = /^(\w[\w.-]*)\s+(\S.*?)\s+(true|false)\s*$/.exec(l);
    if (!m) throw new Error(`codex features list: cannot read "${clean(l, 80)}"`);
    return { name: m[1]!, stage: m[2]!, enabled: m[3] === "true" };
  });
  if (!rows.length) throw new Error("codex features list: no features");
  return rows;
}

/** The features the judge disables: every enabled one Codex still has that is not kept. */
export const judgeOff = (rows: ReturnType<typeof parseFeatures>) => rows.filter((r) => r.enabled && r.stage !== "removed" && !JUDGE_KEEP.has(r.name)).map((r) => r.name);

/** Codex's `codex queue`; `--resume` loads an idle thread. */
export const codexQueue = (io: Pick<Io, "run">): Deliverer => {
  const queue = async (s: Session, text: string, extra: string[]) => {
    const r = await io.run(["codex", "queue", "--thread", s.id, "--message", text, ...extra], undefined, QUEUE_SECS, { env: withoutTrackerSecrets() });
    if (r.code) throw new Error(r.err.trim() || `codex queue exited ${r.code}`);
  };
  return { inject: (s, text) => queue(s, text, []), wake: (s, text) => queue(s, text, ["--resume"]) };
};
