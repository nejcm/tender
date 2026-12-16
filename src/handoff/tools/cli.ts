import type { HandoffTool } from "../tool";

const cliAgent = (name: string, summary: string, args: (prompt: string) => string[]): HandoffTool => ({
  name,
  summary,
  check: (c) => void c.bin(name),
  argv: (c) => [c.bin(name), ...args(c.prompt)],
});

export const opencode = cliAgent("opencode", "opencode: a fresh session on the clone with the continue prompt", (p) => [".", "--prompt", p]);
export const cursorAgent = cliAgent("cursor-agent", "Cursor's terminal agent: a fresh session on the clone with the continue prompt", (p) => ["--workspace", ".", p]);
