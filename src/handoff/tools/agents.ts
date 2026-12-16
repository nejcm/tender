import { AGENT_NAMES, AGENTS } from "../../agents";
import type { HandoffTool } from "../tool";

export const agentTools: HandoffTool[] = AGENT_NAMES.map((name) => ({
  name,
  check: (c) => void c.bin(name),
  argv: (c) => [c.bin(name), ...AGENTS[name].resume(c.session, c.prompt).slice(1)],
}));
