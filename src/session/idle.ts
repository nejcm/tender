import { type AgentName, AGENTS } from "../agents";
import type { Io } from "../types";
import { read } from "../util";

// The CLI and the servers it starts itself (MCP) are up by then; what starts later is the session's own work.
const LAUNCH_SECS = 30;

/** Whether a command the session started after its launch still runs in its scope; false where that cannot be read. */
export async function busy(io: Io, agent: AgentName | undefined, unit: string) {
  const own = (await read(io, ["ps", "-eww", "-o", "pid=,ppid=,etimes=,cgroup:512=,args="]).catch(() => "")).split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    return m?.[4]!.endsWith(`/${unit}`) ? [{ pid: m[1]!, ppid: m[2]!, age: Number(m[3]), args: m[5]! }] : [];
  });
  const waiter = agent && AGENTS[agent].inboxWaiter;
  const waiters = new Set(waiter ? own.filter((p) => new RegExp(waiter).test(p.args)).map((p) => p.pid) : []);
  const born = Math.max(...own.map((p) => p.age));
  return own.some((p) => born - p.age > LAUNCH_SECS && !waiters.has(p.pid) && !waiters.has(p.ppid) && !p.args.endsWith("<defunct>"));
}
