import { lstatSync, opendirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Live, State } from "./state";
import type { AgentConfig, AgentName } from "../types";
import { clean, inDir, quote, readRun, readIn } from "../util";

export type Lookup = (wt: string, since: number, now: number) => Live | undefined;

export interface Agent {
  /** The script's env line and command; every argument is already a shell word, and `model` and `effort` are quoted here. */
  launch(wt: string, prompt: string, nono: boolean, a?: { model?: string; effort?: string }): [env: string, argv: string[]];
  /** The ticket's config dir and its subdir that holds every transcript of `wt`. */
  store(wt: string): [home: string, sub: string];
  /** Transcript files that may belong to `wt`; the caller matches them on the recorded cwd. */
  transcripts(wt: string, home: string): string[];
  /** The cwd a transcript line records, if any. */
  cwd(entry: any): unknown;
  /** Once per snapshot for the worktrees in `wts`; the lookup gives a worktree's live state. */
  live(home: string, wts: string[]): Promise<Lookup>;
}

const CLAUDE = new Map<unknown, State>([["busy", "working"], ["waiting", "waiting"], ["idle", "idle"]]);
const HOOK_STATES = new Set<unknown>(["working", "waiting", "idle", "ended"]);
const MAX_SESSION = 64 * 1024;
const MAX_FILE = 4096;

/** A `claude setup-token` token for `sandbox: "none"` lanes, relative to home; read by the launch script on the host. nono lanes get a phantom from nono's proxy instead. */
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";
export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]{0,99}$/;
export const EFFORTS: Record<AgentName, string[]> = { claude: ["low", "medium", "high", "xhigh", "max"], codex: ["minimal", "low", "medium", "high", "xhigh"] };

/** The agent config a session was started with, from `<ID>.agent` (a plain name or JSON); undefined if missing or invalid. */
export function recordedAgentConfig(dir: string, id: string): AgentConfig | undefined {
  try {
    const raw = readFileSync(join(dir, `${id}.agent`), "utf8").trim();
    const a = raw.startsWith("{") ? JSON.parse(raw) : { name: raw };
    const ok = (a.name === "claude" || a.name === "codex") && (a.model === undefined || (typeof a.model === "string" && MODEL.test(a.model))) && (a.effort === undefined || EFFORTS[a.name as AgentName].includes(a.effort));
    return ok ? { name: a.name, model: a.model, effort: a.effort } : undefined;
  } catch {
    return undefined;
  }
}
/** The agent a session was started with; undefined for one started before tender recorded it. */
export const recordedAgent = (dir: string, id: string) => recordedAgentConfig(dir, id)?.name;
export const agentOf = (dir: string, id: string) => recordedAgent(dir, id) ?? "claude";
/** "Claude (claude-opus-5-5)", or "Codex" with no model. */
export const agentLabel = (name: AgentName, model?: string) => `${name[0]!.toUpperCase()}${name.slice(1)}${model ? ` (${model})` : ""}`;

/** The ticket's own Claude config dir, a sidecar of its worktree. */
export const claudeHome = (wt: string) => `${wt}.claude`;
/** The ticket's own CODEX_HOME, a sidecar of its worktree; Claude sessions get one too, to run Codex. */
export const codexHome = (wt: string) => `${wt}.codex`;
/** The session's TMPDIR, made fresh on the host at each start; a sidecar, so nothing in it shows in the clone. */
export const tmpHome = (wt: string) => `${wt}.tmpdir`;

/** Claude Code's project dir name for a cwd: every non-alphanumeric char becomes "-". */
export const claudeDir = (wt: string) => join(claudeHome(wt), "projects", wt.replace(/[^A-Za-z0-9]/g, "-"));

// Hand-walked: Bun's recursive readdir follows symlinked dirs, so a planted link could loop or walk the whole disk.
function jsonl(dir: string, recursive = false): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      return recursive && e.isDirectory() ? jsonl(p, true) : e.isFile() && e.name.endsWith(".jsonl") ? [p] : [];
    });
  } catch {
    return [];
  }
}

/** Claude's session records as live state by exact cwd, newest session wins. */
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

const startTime = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  return s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
};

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
      // The recorded start time tells a live session from a recycled pid.
      return s?.pid === Number.parseInt(f) && typeof s.procStart === "string" && s.procStart === startTime(s.pid) ? [s] : [];
    } catch {
      return [];
    }
  });
}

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

// nudge()'s reader: asyncRewake wakes even an idle prompt on exit 2, and the newest waiter retires older ones. Timeout just under 2^31 ms.
export const INBOX_HOOK = 'head -c 1048576 >/dev/null; cd "$CLAUDE_PROJECT_DIR" && echo $$ > .tender/run/inbox.pid || exit 0; while [ "$(cat .tender/run/inbox.pid 2>/dev/null)" = $$ ]; do mv .tender/run/inbox .tender/run/inbox.$$ 2>/dev/null && { head -c 4096 .tender/run/inbox.$$ >&2; rm -f .tender/run/inbox.$$; exit 2; }; sleep 2; done';
/** pgrep -f pattern for a running waiter; anchored, as Claude's own argv carries the hook text too. */
export const INBOX_WAITER = "^[^ ]*sh -c head -c 1048576 .*inbox\\.pid";
/** Claude Code or Codex `hooks` settings that run the node hook `command` at each session start, end and turn boundary. */
// Codex caps a SessionEnd hook at 3 seconds and warns at anything longer.
export const nodeHooks = (command: string) => Object.fromEntries(["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop"].map((e) => [e, [{ hooks: [{ type: "command", command, timeout: e === "SessionEnd" ? 3 : 10 }] }]]));
const SESSION_SETTINGS = JSON.stringify({ skipDangerousModePermissionPrompt: true, promptSuggestionEnabled: false, hooks: { Stop: [{ hooks: [{ type: "command", command: INBOX_HOOK, asyncRewake: true, timeout: 2147483 }] }] } });

export const AGENTS: Record<AgentName, Agent> = {
  claude: {
    launch: (wt, prompt, nono, a = {}) => [`${nono ? "export" : `CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/${CLAUDE_TOKEN}")" || exit 1\nexport CLAUDE_CODE_OAUTH_TOKEN`} CLAUDE_CONFIG_DIR=${claudeHome(wt)} CODEX_HOME=${codexHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}`, ["claude", "--permission-mode", "bypassPermissions", "--settings", `'${SESSION_SETTINGS}'`, ...(a.model ? ["--model", quote(a.model)] : []), ...(a.effort ? ["--effort", quote(a.effort)] : []), prompt]],
    store: (wt) => [claudeHome(wt), "projects"],
    transcripts: (wt) => jsonl(claudeDir(wt)),
    cwd: (o) => o?.cwd,
    live: async (_home, wts) => {
      const ms = wts.map((wt) => parseAgents(claudeSessions(claudeHome(wt))));
      return (wt) => ms[wts.indexOf(wt)]?.get(wt);
    },
  },
  codex: {
    // Hook trust is keyed on the config file's path, so every fresh CODEX_HOME would skip the hooks tender seeds from the template.
    launch: (wt, prompt, nono, a = {}) => [`export CODEX_HOME=${codexHome(wt)}${nono ? ` CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}` : ""}`, ["codex", ...(nono ? ["--no-daemon"] : []), "--dangerously-bypass-hook-trust", "--sandbox", "danger-full-access", "--ask-for-approval", "never", ...(a.model ? ["-m", quote(a.model)] : []), ...(a.effort ? ["-c", quote(`model_reasoning_effort="${a.effort}"`)] : []), "-C", wt, prompt]],
    store: (wt) => [codexHome(wt), "sessions"],
    transcripts: (wt) => jsonl(join(codexHome(wt), "sessions"), true),
    cwd: (o) => o?.type === "session_meta" && o.payload?.cwd,
    live: async () => codexState,
  },
};
