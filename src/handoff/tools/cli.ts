import type { HandoffTool } from "../tool";

const cliAgent = (name: string, args: (prompt: string) => string[]): HandoffTool => ({
  name,
  check: (c) => void c.bin(name),
  argv: (c) => [c.bin(name), ...args(c.prompt)],
});

export const opencode = cliAgent("opencode", (p) => ["--prompt", p, "."]);
export const cursorAgent = cliAgent("cursor-agent", (p) => ["--workspace", ".", p]);
