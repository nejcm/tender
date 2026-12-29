import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { AGENTS, type AgentName, DEFAULT_AGENT, recordedAgent } from "../agents";
import { withFile } from "../agents/agent";
import { repoDir, validRepo } from "../config/config";
import { toolNamed } from "../handoff/registry";
import { checkArgv, findBin, type HandoffContext, type HandoffTool } from "../handoff/tool";
import { cloneTarget, stopSession, waitingFile, windows } from "./windows";
import type { Worker } from "../node/worker";
import { NATIVE_ID } from "../protocol";
import { ticketTarget, transcript } from "../ui/tail";
import type { Config, Io } from "../types";
import { agentBranch, diskRepos, fdPath, passLocked, put, remove, SAFE_ID, truncate } from "../util";

export function ticketClone(cfg: Config, target: string) {
  const { repo, id } = ticketTarget(cloneTarget(cfg, target));
  if (!SAFE_ID.test(id)) throw new Error(`invalid ticket id ${JSON.stringify(truncate(id, 70))}`);
  const keys = (repo ? [repo] : diskRepos(cfg).filter(validRepo)).filter((k) => lstatSync(join(repoDir(cfg, k), id), { throwIfNoEntry: false })?.isDirectory());
  if (keys.length > 1) throw new Error(`${id} is in several repos (${keys.sort().join(", ")}); use <owner/repo>/${id}`);
  if (!keys[0]) throw new Error(`${target} has no worktree`);
  return { key: keys[0], dir: repoDir(cfg, keys[0]), id, wt: join(repoDir(cfg, keys[0]), id) };
}

/** An existing copy is kept, as they may have continued it. */
export function adopt(agent: AgentName, wt: string, store: string) {
  const p = transcript(wt, agent, "");
  if (!p) return;
  const [home, sub] = AGENTS[agent].store(wt);
  const own = join(realpathSync(home), sub) + "/";
  // One open: where the fd really points, so a link planted in the agent-writable store is refused.
  const found = withFile(p, (fd) => {
    const real = realpathSync(fdPath(fd));
    const rel = real.startsWith(own) ? real.slice(own.length) : "";
    const id = AGENTS[agent].transcriptId.exec(rel)?.[1];
    return id ? { rel, id, data: readFileSync(fd) } : undefined;
  });
  if (!found) return;
  const dest = join(store, sub, found.rel);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(dest, found.data, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return found.id;
}

export const isNative = (id: string) => NATIVE_ID.test(id);

export const nodePark = (w: Pick<Worker, "track">) => (key: string, id: string) => w.track(key, id, { op: "park" });

export const handoff = (cfg: Config, io: Io, target: string, tool: HandoffTool | undefined, stores: Record<AgentName, string>, editor: string | undefined, park: (key: string, id: string) => Promise<void>, path = process.env.PATH) =>
  passLocked(cfg, io.log, () => handoffLocked(cfg, io, target, tool, stores, editor, park, path));

async function handoffLocked(cfg: Config, io: Io, target: string, tool: HandoffTool | undefined, stores: Record<AgentName, string>, editor: string | undefined, park: (key: string, id: string) => Promise<void>, path: string | undefined) {
  const { key, dir, id, wt } = ticketClone(cfg, target);
  const agent = recordedAgent(dir, id);
  // A clone whose first launch stopped before recording its agent opens in the default agent.
  const use = tool ?? toolNamed(agent ?? DEFAULT_AGENT)!;
  // The sandboxed session named the path under its store, and the prompt becomes an unsandboxed agent's first turn.
  const continuePrompt = () => {
    const found = transcript(wt, agent, "");
    const tx = found && /^[A-Za-z0-9._/-]+$/.test(relative(dir, found)) ? found : undefined;
    return `Continue ticket ${id} in this clone, on branch ${agentBranch(id)}. The task is in ${join(dir, `${id}.prompt.md`)}${tx ? `; the earlier session's transcript is ${tx}` : ""}; tender's run files are in .tender/run/. Check git status and git log first.`;
  };
  const context = (prompt: string, session?: string): HandoffContext => ({ clone: wt, repo: key, id, branch: agentBranch(id), agent, prompt, session, editor, bin: (name) => findBin(name, wt, path) });
  use.check?.(context(continuePrompt()));
  const wins = await windows(cfg, io);
  if (!wins.listed && !wins.absent) throw new Error("tmux windows unknown; not handed off");
  await park(key, id);
  put(io, join(dir, `${id}.handoff`), `${use.name}\n`);
  remove(io, waitingFile(dir, id));
  io.event?.("handoff", key, id, { tool: use.name });
  await stopSession(cfg, io, key, id, wins);
  const session = agent && use.name === agent ? adopt(agent, wt, stores[agent]) : undefined;
  if (session) io.log("this history was written inside the sandbox; resuming it runs with your own login, settings and permissions");
  return { key, id, wt, tool: use.name, argv: checkArgv(use.name, use.argv(context(continuePrompt(), session))) };
}
