import type { HandoffTool } from "./tool";
import { agentTools } from "./tools/agents";
import { editor } from "./tools/editors";
import { t3 } from "./tools/t3";

export const builtInTools = (): HandoffTool[] => [...agentTools, t3, editor];
export const toolNames = () => builtInTools().map((t) => t.name);
export const toolNamed = (name: string) => builtInTools().find((t) => t.name === name);
