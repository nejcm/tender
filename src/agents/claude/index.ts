import { existsSync, mkdirSync, opendirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, argSummary, jsonl, nodeHooks, textOf, tmpHome, UUID, withOpenTool } from "../agent";
import { CLAUDE_TOKEN, claudeConfig, claudeToken, CREDENTIALS } from "./auth";
import { apiKey } from "../api-key";
import { type Failure, resetAt, SAFEGUARDS, USAGE_LIMIT, usageWait } from "../failure";
import { codexHome } from "../codex";
import type { Live, State } from "../../session/state";
import type { Io } from "../../types";
import { redact } from "../../redact";
import { BadReply, clean, inDir, procStat, quote, readIn, truncate } from "../../util";

const CLAUDE = new Map<unknown, State>([["busy", "working"], ["waiting", "waiting"], ["idle", "idle"]]);
const MAX_SESSION = 64 * 1024;
// A setup-token has no profile scope, so Claude cannot pick a model from the plan.
const DEFAULT_MODEL = "opus";

export const claudeHome = (wt: string) => `${wt}.claude`;
/** Claude Code's project dir name for a cwd: every non-alphanumeric char becomes "-". */
export const claudeDir = (wt: string) => join(claudeHome(wt), "projects", wt.replace(/[^A-Za-z0-9]/g, "-"));

export function parseAgents(list: unknown[]): Map<string, Live> {
  const m = new Map<string, Live & { at: number }>();
  for (const a of list as any[]) {
    if (!a || typeof a !== "object" || typeof a.cwd !== "string" || a.cwd.length > 4096) continue;
    const at = typeof a.startedAt === "number" && Number.isFinite(a.startedAt) ? a.startedAt : 0;
    if ((m.get(a.cwd)?.at ?? -1) > at) continue;
    const state = CLAUDE.get(a.status) ?? "unknown";
    const waitingFor = state === "waiting" && typeof a.waitingFor === "string" ? clean(a.waitingFor, 60) || null : null;
    m.set(a.cwd, { state, since: null, waitingFor, at });
  }
  return new Map([...m].map(([cwd, { at, ...l }]) => [cwd, l]));
}

/** `<dir>/sessions/<pid>.json` records whose process is still running, the files `claude agents` reads; never runs the agent-writable config. */
export function claudeSessions(dir: string): unknown[] {
  const sessions = join(dir, "sessions");
  let names: string[];
  try {
    names = inDir(sessions, (d) => {
      const it = opendirSync(d);
      try {
        const out: string[] = [];
        // The session can flood its own dir; inspect a bounded number of entries.
        for (let e, n = 0; n < 1000 && (e = it.readSync()); n++) out.push(e.name);
        return out;
      } finally {
        it.closeSync();
      }
    });
  } catch {
    return [];
  }
  return names.filter((f) => /^[1-9]\d{0,9}\.json$/.test(f)).slice(0, 100).flatMap((f) => {
    try {
      const s = JSON.parse(readIn(sessions, f, MAX_SESSION) ?? "null");
      // The recorded start time tells a live session from a recycled pid; on macOS Claude records `ps`'s, in UTC.
      return s?.pid === Number.parseInt(f) && typeof s.procStart === "string" && s.procStart.replace(/\s+/g, " ") === procStat(s.pid).start ? [s] : [];
    } catch {
      return [];
    }
  });
}

// nudge()'s reader: asyncRewake wakes even an idle prompt on exit 2, and the newest waiter retires older ones. Timeout just under 2^31 ms.
export const INBOX_HOOK = 'head -c 1048576 >/dev/null; cd "$CLAUDE_PROJECT_DIR" && echo $$ > .tender/run/inbox.pid || exit 0; while [ "$(cat .tender/run/inbox.pid 2>/dev/null)" = $$ ]; do mv .tender/run/inbox .tender/run/inbox.$$ 2>/dev/null && { head -c 4096 .tender/run/inbox.$$ >&2; rm -f .tender/run/inbox.$$; exit 2; }; sleep 2; done';
/** pgrep -f pattern for a running waiter; anchored, as Claude's own argv carries the hook text too. */
export const INBOX_WAITER = "^[^ ]*sh -c head -c 1048576 .*inbox\\.pid";
// Claude drops its credential env from the shells it starts but keeps other names: nono's phantom equals NONO_PROXY_TOKEN, and an unsandboxed launch script copies the credential to SHELL_CREDENTIAL, so a nested `claude` gets it back by name, never by value.
const SHELL_CREDENTIAL = "TENDER_CLAUDE_CREDENTIAL";
const credentialHook = (env: string, from: string) => `head -c 1048576 >/dev/null; [ -n "$${from}" ] && [ -n "$CLAUDE_ENV_FILE" ] && echo 'if [ -n "\${${from}:-}" ]; then export ${env}="$${from}"; fi' >> "$CLAUDE_ENV_FILE"; exit 0`;
const sessionSettings = (start: string, attribution = false) => JSON.stringify({ skipDangerousModePermissionPrompt: true, promptSuggestionEnabled: false, enableArtifact: false, ...(!attribution && { attribution: { commit: "", pr: "" } }), permissions: { denyInsteadOfPrompting: true }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: start }] }], Stop: [{ hooks: [{ type: "command", command: INBOX_HOOK, asyncRewake: true, timeout: 2147483 }] }] } });

const API_KEY_FILE = ".claude-tender/api-key";
// Claude's interactive key approval records the last 20 characters of the phantom.
const API_KEY_SETUP = `config="$CLAUDE_CONFIG_DIR/.claude.json"
json=$(<"$config") && printf '%s,"customApiKeyResponses":{"approved":["%s"],"rejected":[]}}\\n' "\${json%?}" "\${ANTHROPIC_API_KEY: -20}" > "$config" || exit 1`;

export const claude: Agent = {
  binary: "claude",
  launch: (wt, prompt, nono, a = {}) => {
    const env = a.source === "api-key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
    return [`export CLAUDE_CONFIG_DIR=${claudeHome(wt)} CODEX_HOME=${codexHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}${nono ? "" : ` ${SHELL_CREDENTIAL}="\${${env}:-}"`}`, ["claude", "--permission-mode", "bypassPermissions", "--settings", quote(sessionSettings(credentialHook(env, nono ? "NONO_PROXY_TOKEN" : SHELL_CREDENTIAL), a.attribution)), ...(a.mcp?.length ? ["--mcp-config", `${wt}.mcp.json`, "--strict-mcp-config"] : []), "--model", quote(a.model ?? DEFAULT_MODEL), ...(a.effort ? ["--effort", quote(a.effort)] : []), prompt]];
  },
  store: (wt) => [claudeHome(wt), "projects"],
  transcripts: (wt) => jsonl(claudeDir(wt)),
  cwd: (o) => o?.cwd,
  nested: (o) => typeof o?.entrypoint === "string" && o.entrypoint.startsWith("sdk-"),
  live: async (_home, wts) => {
    const ms = wts.map((wt) => parseAgents(claudeSessions(claudeHome(wt))));
    return (wt, since) => {
      const i = wts.indexOf(wt);
      return i < 0 ? undefined : withOpenTool(claude, ms[i]?.get(wt), wt, since);
    };
  },
  efforts: ["low", "medium", "high", "xhigh", "max"],
  home: claudeHome,
  envPrefixes: ["CLAUDE", "ANTHROPIC"],
  auth: {
    token: claudeToken,
    "api-key": apiKey("anthropic", API_KEY_FILE, { upstream: "https://api.anthropic.com", env_var: "ANTHROPIC_API_KEY", inject_header: "x-api-key", credential_format: "{}" }, { session: API_KEY_SETUP }),
  },
  seed: (io, wt, root, { primary, nono }) => {
    if (primary || nono) seedClaude(io, claudeHome(wt), root);
  },
  events: (o) => {
    const out: [string, string][] = [];
    const content = o?.message?.content;
    if ((o?.type === "assistant" || o?.type === "user") && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "text" && o.type === "assistant" && typeof b.text === "string") out.push(["say", clean(b.text)]);
        else if (b?.type === "tool_use" && typeof b.name === "string") out.push([b.name, argSummary(b.input)]);
        else if (b?.type === "tool_result" && b.is_error === true) out.push(["ERROR", clean(textOf(b.content))]);
      }
    }
    return out;
  },
  toolEvents: (o) => {
    if (o?.type === "system" && o.subtype === "turn_duration") return [{ kind: "clear" }];
    if (o?.type === "assistant") {
      if (o.isApiErrorMessage === true) return [{ kind: "clear" }];
      const content = o.message?.content;
      if (!Array.isArray(content)) return [];
      const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
      const msgId = typeof o.message?.id === "string" ? o.message.id : undefined;
      const uses = content.filter((b: any) => b?.type === "tool_use" && typeof b.name === "string");
      if (uses.length) return uses.map((b: any) => ({ kind: "open" as const, id: typeof b.id === "string" ? b.id : "", name: b.name, at: Number.isFinite(at) ? at : null, msgId }));
      if (content.some((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.trim())) return [{ kind: "clear", exceptMsgId: msgId }];
      return [];
    }
    if (o?.type === "user") {
      const content = o.message?.content;
      if (typeof content === "string") return [{ kind: "clear" }];
      if (!Array.isArray(content)) return [];
      const results = content.filter((b: any) => b?.type === "tool_result");
      if (results.length) return results.map((b: any) => ({ kind: "close" as const, id: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined }));
      if (content.some((b: any) => b?.type === "text")) return [{ kind: "clear" }];
    }
    return [];
  },
  say: (o) => (o?.type === "assistant" ? textOf(o.message?.content) : ""),
  failure: (o, since) => {
    const at = Date.parse(o?.timestamp);
    if (!(at >= since)) return undefined;
    if (o.isApiErrorMessage === true) return apiError(o.error, o.apiError, truncate(textOf(o.message?.content), 2000), at);
    if (o.type === "system" && o.subtype === "informational" && typeof o.content === "string" && at <= Date.now()) return usageWait(o.content, at);
  },
  transcriptId: new RegExp(`^[^/]+/(${UUID})\\.jsonl$`),
  resume: (session, prompt) => (session ? ["claude", "--resume", session] : ["claude", prompt]),
  inboxWaiter: INBOX_WAITER,
  interrupt: "Escape",
  userHome: (env, home) => env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
  hooks: {
    file: "settings.json",
    print: (command) => JSON.stringify({ hooks: nodeHooks(command) }, null, 2),
    reply: (event, text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
  },
  judge: {
    argv: (exe, model, prompt, _dir, spec) => [exe, "-p", prompt, "--model", model, "--system-prompt", spec.system, "--tools", "", "--strict-mcp-config", "--safe-mode", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json", "--json-schema", JSON.stringify(spec.schema)],
    env: (home, dir) => ({ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_TMPDIR: join(dir, "tmp"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }),
    reply: (out) => {
      let o;
      try {
        o = JSON.parse(out);
      } catch {
        throw new BadReply(`claude answered no JSON: ${clean(redact(out), 200)}`);
      }
      if (o?.is_error) throw new Error(`claude: ${clean(redact(String(o.result ?? o.subtype)), 200)}`);
      return o?.structured_output;
    },
  },
  doctor: (home) => ({ deny: { probe: "writes to ~/.claude* and reads of Claude credential files are denied", write: [".claude/CLAUDE.md", ".claude/settings.json", ".claude-tender/settings.json", ".claude-tender/CLAUDE.md"].map((p) => join(home, p)), read: [CREDENTIALS, CLAUDE_TOKEN, API_KEY_FILE].map((p) => join(home, p)) } }),
  manual: [["your CLAUDE.md, AGENTS.md and skills load in a sandboxed session", true]],
};

// Claude records an API error as an assistant message and waits at the prompt; its `error` names the class (`apiError` names a refused connection), its text tells a usage limit from a rate limit. A dropped connection is retried silently first, in `system` records that are no failure.
function apiError(error: unknown, kind: unknown, text: string, at: number): Failure | undefined {
  if (error === "server_error" && kind === "connection_failed") return { cause: "network" };
  if (error === "authentication_failed") return { cause: "auth" };
  if (error === "model_not_found") return { cause: "model" };
  if (error === "rate_limit") return USAGE_LIMIT.test(text) ? { cause: "quota", until: resetAt(text, at) } : { cause: "rate_limit" };
  if (error === "invalid_request" && SAFEGUARDS.test(text)) return { cause: "refused" };
}

const TEMPLATE = ["settings.json", "CLAUDE.md", "AGENTS.md", "skills", "plugins"];
export function seedClaude(io: Io, dir: string, root: string) {
  const tpl = join(io.home, ".claude-tender");
  io.log(`${io.dry ? "dry: " : ""}seed ${dir} from ${tpl}`);
  if (io.dry) return;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of TEMPLATE) if (existsSync(join(tpl, f))) symlinkSync(realpathSync(join(tpl, f)), join(dir, f));
  writeFileSync(join(dir, ".claude.json"), claudeConfig(root), { mode: 0o600, flag: "wx" });
}
