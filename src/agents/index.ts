import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "./agent";
import { claude } from "./claude";
import { codex } from "./codex";
import type { AuthState } from "../protocol";
import type { AgentConfig, Config, Io } from "../types";

export const AGENT_NAMES = ["claude", "codex"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export const AGENTS: Record<AgentName, Agent> = { claude, codex };
export const DEFAULT_AGENT: AgentName = "claude";

/** Host env every nono box unsets. */
export const agentSecrets = () => [...new Set(Object.values(AGENTS).flatMap((a) => Object.values(a.auth).flatMap((s) => s.secretEnv)))];
export const authName = (cfg: Pick<Config, "agentAuth">, agent: AgentName) => cfg.agentAuth?.[agent] ?? Object.keys(AGENTS[agent].auth)[0]!;
export const authSource = (cfg: Config, agent: AgentName) => AGENTS[agent].auth[authName(cfg, agent)]!;
/** `agent`'s credential as this host reports it to the hub: broken in any of the sandbox modes its repos use (or `nono` alone), and an expiry the host renews itself reads ok. */
export function authState(cfg: Config, io: Pick<Io, "home">, agent: AgentName, nono?: boolean): AuthState {
  const modes = nono === undefined ? [...new Set(Object.values(cfg.repos).map((r) => r.sandbox === "nono"))] : [nono];
  const all = (modes.length ? modes : [true]).map((m) => authSource(cfg, agent).health(io, m));
  const h = all.find((x) => x.status === "broken") ?? all[0]!;
  const source = authName(cfg, agent);
  if (h.status === "broken") return { source, status: "broken", reason: h.reason };
  return h.status === "expiry" && !h.renews ? { source, status: "expiry", expires_at: h.expiresAt } : { source, status: "ok" };
}
/** `scripts/setup.sh`'s login TODOs: one per installed agent whose source is broken, none on a hub-only host, which runs no sessions. */
export function authTodos(cfg: Config, home: string, installed = (a: AgentName) => !!Bun.which(a)) {
  if (cfg.hub && !cfg.runner) return [];
  return AGENT_NAMES.filter((a) => installed(a) && authState(cfg, { home }, a).status === "broken").map((a) => `TODO: bun tender.ts auth ${a}`);
}
/** Thrown when a task's agent cannot start here: its credential is broken. */
export class BrokenAuth extends Error {
  constructor(readonly agent: AgentName, reason: string) {
    super(`${agent} auth is broken: ${reason}`);
  }
}
/** Env prefixes reserved for the agents, which a repo script secret may not use. */
export const agentPrefixes = () => Object.values(AGENTS).flatMap((a) => a.envPrefixes);

export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]\/-]{0,99}$/;

/** The agent config a session was started with, from `<ID>.agent` (a plain name or JSON); undefined if missing or invalid. */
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
/** The agent a session was started with; undefined, unknown, when its record is missing or invalid. */
export const recordedAgent = (dir: string, id: string) => recordedAgentConfig(dir, id)?.name;
/** "Claude (claude-opus-5-5)", or "Codex" with no model. */
export const agentLabel = (name: AgentName, model?: string) => `${name[0]!.toUpperCase()}${name.slice(1)}${model ? ` (${model})` : ""}`;
