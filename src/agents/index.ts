import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Agent } from "./agent";
import { antigravity } from "./antigravity";
import { claude } from "./claude";
import { codex } from "./codex";
import { NODE_DB, openNodeDb, tx } from "../db";
import { type AuthState, type FailureCause, type HubLoginState, MAX_PAUSE } from "../protocol";
import type { AgentConfig, Config, Io } from "../types";
import { truncate } from "../util";

export const AGENT_NAMES = ["claude", "codex", "antigravity"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export const AGENTS: Record<AgentName, Agent> = { claude, codex, antigravity };
export const DEFAULT_AGENT: AgentName = "claude";
/** Not `agent`, which can be another vendor's CLI. */
export const AGENT_CLIS: Record<string, { dirs: string[]; hosts: string[]; isolate?: true }> = {
  // Both already use the session's config dirs and any available credentials.
  claude: { dirs: [], hosts: [] },
  codex: { dirs: [], hosts: [] },
  "cursor-agent": { dirs: [".cursor", ".config/cursor", ".local/share/cursor-agent"], hosts: ["cursor.com", "*.cursor.com", "*.cursor.sh"] },
  opencode: {
    dirs: [".config/opencode", ".local/share/opencode", ".local/state/opencode", ".cache/opencode"],
    // nono's llm_apis group.
    hosts: ["opencode.ai", "*.opencode.ai", "models.dev", "api.openai.com", "api.anthropic.com", "generativelanguage.googleapis.com", "aiplatform.googleapis.com", "api.groq.com", "api.mistral.ai", "api.cohere.com", "api.together.xyz", "api.fireworks.ai", "api.deepseek.com", "api.perplexity.ai", "inference.cerebras.ai", "openrouter.ai", "api.x.ai"],
  },
  agy: { dirs: [".gemini"], hosts: ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "oauth2.googleapis.com", "generativelanguage.googleapis.com"], isolate: true },
};
export const MIN_VERSIONS: Record<string, { version: string; for: string }> = {
  claude: { version: "2.1.319", for: "permissions.denyInsteadOfPrompting" },
};
/** Grants for the helpers `cmd` starts beside its resolved `exe`: a Codex release runs its tool host, `rg` and `bwrap` from `<release>/{bin,codex-path,codex-resources}`. */
export const exeHelperGrants = (cmd: string, exe: string): [string, string][] => {
  const release = dirname(dirname(exe));
  const at = (p: string) => lstatSync(join(release, p), { throwIfNoEntry: false });
  if (cmd !== "codex" || basename(dirname(exe)) !== "bin" || !at("codex-package.json")?.isFile()) return [];
  return [["--read-file", join(release, "codex-package.json")], ...["bin", "codex-path", "codex-resources"].filter((d) => at(d)?.isDirectory()).map((d): [string, string] => ["--read", join(release, d)])];
};
/** The prompt's note for a sandboxed session whose PATH has a `codex`, which cannot start a sandbox of its own inside it. */
export const nestedSandboxNote = (onPath: Map<string, string>) =>
  onPath.has("codex") ? "This session's sandbox bounds every process you start, and none can start a sandbox of its own inside it: run a helper\n`codex` with `-s danger-full-access`, as its `read-only` or `workspace-write` sandbox, which a repo's own config can set, fails\nevery command it runs, and with `</dev/null`, as it otherwise waits for input until its stdin closes. For a read-only review, tell it in\nits prompt not to write.\n\n" : "";
export const DEVICE_AUTH = AGENT_NAMES.filter((a) => Object.values(AGENTS[a].auth).some((s) => s.deviceAuth));
export const EXPIRES = AGENT_NAMES.filter((a) => Object.values(AGENTS[a].auth).some((s) => s.expires));

export const agentSecrets = () => [...new Set(Object.values(AGENTS).flatMap((a) => Object.values(a.auth).flatMap((s) => s.secretEnv)))];
export const authName = (cfg: Pick<Config, "agentAuth">, agent: AgentName) => cfg.agentAuth?.[agent] ?? Object.keys(AGENTS[agent].auth)[0]!;
export const authSource = (cfg: Config, agent: AgentName) => AGENTS[agent].auth[authName(cfg, agent)]!;
const stamp = (path: string) => {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : "";
};
const fileOf = (cfg: Config, io: Pick<Io, "home">, agent: AgentName) => authSource(cfg, agent).file && join(io.home, authSource(cfg, agent).file!);
const PAUSE: Partial<Record<FailureCause, { ms: number; reason?: string }>> = {
  auth: { ms: 3_600_000 },
  quota: { ms: 3_600_000, reason: "usage limit" },
  rate_limit: { ms: 600_000, reason: "rate limited or overloaded" },
  network: { ms: 120_000, reason: "provider unreachable" },
};
// Per agent and auth source, not credential file: Codex's `login` and `hub` have none, and a Codex refresh rewrites auth.json. An `auth` pause keeps the stamp its file had, so storing it again ends the pause.
// A session waiting for its usage limit has its own row, `<source>:<repo>/<id>`, so its going on ends no other pause.
type Pause = { source: string; cause: FailureCause; until: number; since: number; stamp: string | null };
const pausesOf = (db: Database, cfg: Config, io: Pick<Io, "home">, agent: AgentName) =>
  db.query<Pause, [string, string, string]>("SELECT source, cause, until, since, stamp FROM pauses WHERE home = ? AND agent = ? AND source || ':' LIKE ? || ':%' ORDER BY cause = 'auth' DESC, until DESC").all(io.home, agent, authName(cfg, agent));
const live = (cfg: Config, io: Pick<Io, "home">, agent: AgentName, p: Pause) => pauseState(cfg, io, agent, p) === "running";
export function withNodeDb<T>(cfg: Config, fn: (db: Database) => T) {
  const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const activePause = (cfg: Config, io: Pick<Io, "home">, agent: AgentName) =>
  existsSync(join(cfg.workspaceRoot, NODE_DB)) ? withNodeDb(cfg, (db) => pausesOf(db, cfg, io, agent).find((p) => live(cfg, io, agent, p))) : undefined;
/** Stops `agent`'s starts on this workspace, kept in its `node.db` across restarts, after a provider error ended its session started at `since` (ms): until `until` when it is ahead, else the cause's default, at most `MAX_PAUSE` from now; a running pause is kept when it is of the same cause or a rejected login's; otherwise this one replaces it when it is a rejected login or ends later. Answers the pause's end, the same one for the same session unless `clearPauses` ended it, after which no session of its cause started before that clear pauses; none when the cause pauses nothing, or for `auth` when the credential was stored after that session started. `onNew` hears the end only when this call started the pause, with none of its cause or a rejected login's running, once it is stored. `waiting` names a session (`<repo>/<id>`) that has not ended but waits since its own `since`, whose pause is its own until `endWait` and takes a newer wait's end. */
export function pauseAgent(cfg: Config, io: Pick<Io, "home">, agent: AgentName, cause: FailureCause, until: number | undefined, since: number, onNew?: (end: number) => void, waiting?: { session: string; since: number }) {
  const pause = PAUSE[cause];
  if (!pause) return undefined;
  const path = fileOf(cfg, io, agent);
  const source = authName(cfg, agent) + (waiting ? `:${waiting.session}` : "");
  const at = waiting?.since ?? since;
  let started = false;
  const pausedUntil = withNodeDb(cfg, (db) =>
    tx(db, () => {
      const all = pausesOf(db, cfg, io, agent);
      const was = all.find((p) => p.source === source);
      if (was?.since === at && was.cause === cause) return pauseState(cfg, io, agent, was) === "cleared" ? undefined : was.until;
      // A cleared pause's `since` is when `tender auth` cleared it, so a session that shared it, stopped again, pauses nothing.
      if (all.some((p) => pauseState(cfg, io, agent, p) === "cleared" && p.cause === cause && since <= p.since)) return undefined;
      if (cause === "auth" && path && (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > since) return undefined;
      const now = Date.now();
      // The hub takes only an integer `until`; the transcript is agent-written.
      const end = Math.floor(Math.min(Number.isFinite(until) && until! > now ? until! : now + pause.ms, now + MAX_PAUSE));
      const running = all.filter((p) => live(cfg, io, agent, p));
      const active = running.find((p) => p === was);
      if (active && !waiting && (active.cause === cause || active.cause === "auth" || (cause !== "auth" && active.until >= end))) return active.until;
      db.run("INSERT OR REPLACE INTO pauses VALUES (?, ?, ?, ?, ?, ?, ?)", [io.home, agent, source, cause, end, at, cause === "auth" && path ? stamp(path) : null]);
      started = !running.some((p) => p.cause === cause || p.cause === "auth");
      return end;
    }),
  );
  if (started && pausedUntil) onNew?.(pausedUntil);
  return pausedUntil;
}
/** `cleared` by `tender auth` (`until` 0, which only `clearPauses` writes), `outdated` once a rejected login's file changed. */
export function pauseState(cfg: Config, io: Pick<Io, "home">, agent: AgentName, p: Pause): "running" | "expired" | "cleared" | "outdated" {
  if (p.until === 0) return "cleared";
  if (Date.now() >= p.until) return "expired";
  return p.stamp === null || p.stamp === stamp(fileOf(cfg, io, agent)!) ? "running" : "outdated";
}
/** Keeps a row `clearPauses` ended, and creates no `node.db`. */
export const endWait = (cfg: Config, io: Pick<Io, "home">, waiting: string) =>
  existsSync(join(cfg.workspaceRoot, NODE_DB)) && withNodeDb(cfg, (db) => db.run("DELETE FROM pauses WHERE home = ? AND until > 0 AND substr(source, instr(source, ':') + 1) = ?", [io.home, waiting]));
/** Keeps each row, so a retried stop of a session started before it pauses nothing; creates no `node.db`. */
export const clearPauses = (cfg: Config, io: Pick<Io, "home">, agent: AgentName) =>
  existsSync(join(cfg.workspaceRoot, NODE_DB)) && withNodeDb(cfg, (db) => db.run("UPDATE pauses SET until = 0, since = MAX(since, ?) WHERE home = ? AND agent = ?", [Date.now(), io.home, agent]));
export function authState(cfg: Config, io: Pick<Io, "home">, agent: AgentName, nono?: boolean): AuthState {
  const modes = nono === undefined ? [...new Set(Object.values(cfg.repos).map((r) => r.sandbox === "nono"))] : [nono];
  const all = (modes.length ? modes : [true]).map((m) => authSource(cfg, agent).health(io, m));
  const h = all.find((x) => x.status === "broken") ?? all[0]!;
  const source = authName(cfg, agent);
  if (h.status === "broken") return { source, status: "broken", reason: h.reason };
  const p = activePause(cfg, io, agent);
  if (p?.cause === "auth") return { source, status: "broken", reason: `the ${agent} API rejected ${fileOf(cfg, io, agent) || `its ${source} credential`}: run \`tender auth ${agent}\`` };
  if (p) return { source, status: "paused", reason: PAUSE[p.cause]!.reason, until: p.until };
  return h.status === "expiry" && !h.renews ? { source, status: "expiry", expires_at: h.expiresAt } : { source, status: "ok" };
}
export const optedIn = (cfg: Pick<Config, "agentAuth" | "judge" | "runner">, agent: AgentName) => !AGENTS[agent].optIn || !!cfg.agentAuth?.[agent] || (!!cfg.runner && cfg.judge?.agent === agent);
export function authTodos(cfg: Config, home: string, installed = (a: AgentName) => !!Bun.which(AGENTS[a].binary)) {
  if (cfg.hub && !cfg.runner) return [];
  return AGENT_NAMES.filter((a) => optedIn(cfg, a) && installed(a) && authState(cfg, { home }, a).status === "broken").map((a) => `TODO: bun tender.ts auth ${a}`);
}
const hubLogin = (s: any): HubLoginState | undefined => (s?.status === "broken" ? { status: "broken", reason: truncate(String(s.reason), 500) } : s?.status === "ok" ? { status: "ok" } : undefined);
export const hearHub = (logins: any) => {
  for (const n of AGENT_NAMES) for (const s of Object.values(AGENTS[n].auth)) s.hubState?.(hubLogin(logins?.[n]));
};
export class BrokenAuth extends Error {
  constructor(readonly agent: AgentName, reason: string, readonly until?: number) {
    super(until === undefined ? `${agent} auth is broken: ${reason}` : `${agent} is paused until ${new Date(until).toISOString()}: ${reason}`);
  }
}
export const agentPrefixes = () => Object.values(AGENTS).flatMap((a) => a.envPrefixes);

export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]{0,99}$/;

export function recordedAgentConfig(dir: string, id: string): AgentConfig | undefined {
  try {
    const raw = readFileSync(join(dir, `${id}.agent`), "utf8").trim();
    const a = raw.startsWith("{") ? JSON.parse(raw) : { name: raw };
    const ok = AGENT_NAMES.includes(a.name) && (a.model === undefined || (typeof a.model === "string" && MODEL.test(a.model))) && (a.effort === undefined || AGENTS[a.name as AgentName].efforts.includes(a.effort));
    return ok ? { name: a.name, model: a.model, effort: a.effort } : undefined;
  } catch {
    return undefined;
  }
}
export const recordedAgent = (dir: string, id: string) => recordedAgentConfig(dir, id)?.name;
export const agentLabel = (name: AgentName, model?: string) => `${name[0]!.toUpperCase()}${name.slice(1)}${model ? ` (${model})` : ""}`;
