import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "./agent";
import { claude } from "./claude";
import { codex } from "./codex";
import type { AgentConfig } from "../types";

export const AGENT_NAMES = ["claude", "codex"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export const AGENTS: Record<AgentName, Agent> = { claude, codex };
export const DEFAULT_AGENT: AgentName = "claude";

/** Host env every nono box unsets. */
export const agentSecrets = () => Object.values(AGENTS).flatMap((a) => a.hostSecrets ?? []);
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

/** Claude Code or Codex `hooks` settings that run the node hook `command` at each session start, end and turn boundary. */
// Codex caps a SessionEnd hook at 3 seconds and warns at anything longer.
export const nodeHooks = (command: string) => Object.fromEntries(["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop"].map((e) => [e, [{ hooks: [{ type: "command", command, timeout: e === "SessionEnd" ? 3 : 10 }] }]]));
