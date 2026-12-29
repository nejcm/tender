import { expect, test } from "bun:test";
import { busy } from "../src/session/idle";
import { fakeIo } from "./helpers";

const UNIT = "tender-acme-web-gh-1.scope";
// pid, ppid, age in seconds, unit, command.
type P = [number, number, number, string, string];
const CLI: P[] = [[100, 1, 3000, UNIT, "sh gh-1.sh"], [101, 100, 2998, UNIT, "claude"], [102, 101, 2975, UNIT, "node mcp-server.js"], [900, 1, 5, "other.scope", "make"]];
const waiter: P = [103, 101, 60, UNIT, "/bin/sh -c head -c 1048576 .tender/run/inbox; rm .tender/run/inbox.pid"];

test.each<[string, boolean, P[] | undefined, "claude" | "codex"]>([
  ["only the CLI and what it started with", false, CLI, "claude"],
  ["a command the session started later", true, [...CLI, [103, 101, 600, UNIT, "bun test"]], "claude"],
  ["the same, detached from the CLI", true, [...CLI, [103, 1, 600, UNIT, "npm run dev"]], "claude"],
  ["a finished command nobody collected", false, [...CLI, [103, 101, 600, UNIT, "[bun] <defunct>"]], "claude"],
  ["the inbox waiter and its child", false, [...CLI, waiter, [104, 103, 1, UNIT, "sleep 2"]], "claude"],
  ["an inbox waiter's command line under an agent that has none", true, [...CLI, waiter], "codex"],
  ["no process of the session", false, [[900, 1, 5, "other.scope", "make"]], "claude"],
  ["processes that cannot be read", false, undefined, "claude"],
])("busy: %s", async (_what, want, ps, agent) => {
  const { io } = fakeIo((a) => (a[0] !== "ps" ? undefined : ps ? { out: ps.map(([pid, ppid, age, unit, args]) => `  ${pid}  ${ppid}  ${age} 0::/user.slice/${unit} ${args}`).join("\n") } : { code: 1, err: "no" }));
  expect(await busy(io, agent, UNIT)).toBe(want);
});
