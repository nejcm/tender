import { AGENT_NAMES, AGENTS, agentLabel } from "../../agents";
import type { HandoffTool } from "../tool";

export const agentTools: HandoffTool[] = AGENT_NAMES.map((name) => ({
  name,
  summary: `${agentLabel(name)}: resumes its own session, else starts one with the continue prompt`,
  argv: (c) => AGENTS[name].resume(c.session, c.prompt),
}));
