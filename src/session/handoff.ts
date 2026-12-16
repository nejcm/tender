import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { AGENT_NAMES, AGENTS, type AgentName, DEFAULT_AGENT, recordedAgent } from "../agents";
import { repoDir, validRepo } from "../config/config";
import { stopSession, windows } from "./launcher";
import type { Worker } from "../node/worker";
import { NATIVE_ID } from "../protocol";
import { transcript, withFile } from "../ui/tail";
import type { Config, Io } from "../types";
import { agentBranch, diskRepos, passLocked, put, SAFE_ID } from "../util";

export const TOOLS = [...AGENT_NAMES, "t3", "editor"] as const;
export type Tool = (typeof TOOLS)[number];

/** The repo and clone of `<ID>` or `<owner/repo>/<ID>`; throws unless exactly one clone exists. */
export function ticketClone(cfg: Config, target: string) {
  const i = target.lastIndexOf("/");
  const [repo, id] = [i < 0 ? undefined : target.slice(0, i), target.slice(i + 1)];
  if (repo !== undefined && !validRepo(repo)) throw new Error(`invalid repo ${JSON.stringify(repo.slice(0, 70))}`);
  if (!SAFE_ID.test(id)) throw new Error(`invalid ticket id ${JSON.stringify(id.slice(0, 70))}`);
  const keys = (repo ? [repo] : diskRepos(cfg)).filter((k) => lstatSync(join(repoDir(cfg, k), id), { throwIfNoEntry: false })?.isDirectory());
  if (keys.length > 1) throw new Error(`${id} is in several repos (${keys.sort().join(", ")}); use <owner/repo>/${id}`);
  if (!keys[0]) throw new Error(`${target} has no worktree`);
  return { key: keys[0], dir: repoDir(cfg, keys[0]), id, wt: join(repoDir(cfg, keys[0]), id) };
}

/** Copies `wt`'s newest `agent` transcript into the person's own store and returns its session id; an existing copy is kept, as they may have continued it. */
export function adopt(agent: AgentName, wt: string, store: string) {
  const p = transcript(wt, agent, "");
  if (!p) return;
  const [home, sub] = AGENTS[agent].store(wt);
  const own = join(realpathSync(home), sub) + "/";
  // One open: where the fd really points, so a link planted in the agent-writable store is refused.
  const found = withFile(p, (fd) => {
    const real = readlinkSync(`/proc/self/fd/${fd}`);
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

/** What to run from the clone: a resume when `session` is the tool's own, a fresh session told about the earlier work otherwise; nothing for t3. */
export function toolArgv(tool: Tool, session: string | undefined, prompt: string, editor: string | undefined): string[] {
  if (tool === "t3") return [];
  if (tool !== "editor") return AGENTS[tool].resume(session, prompt);
  if (!editor?.trim()) throw new Error("set $VISUAL or $EDITOR");
  // Through sh, as git runs it: the value may quote a path with spaces or carry flags.
  return ["sh", "-c", `${editor} "$@"`, "sh", "."];
}

const word = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
/** Whether `<ID>` names a hub task with no ticket. */
export const isNative = (id: string) => NATIVE_ID.test(id);

/** How a hand-off parks: through the hub, which pauses a task with no ticket and labels a ticket, holding its PR from the gate meanwhile. */
export const nodePark = (w: Pick<Worker, "track">) => (key: string, id: string) => w.track(key, id, { op: "park" });

/** `argv` run from `cwd` as one line that is safe to paste into a POSIX shell. */
export const shellLine = (cwd: string, argv: string[]) => `cd ${word(cwd)} && ${argv.map(word).join(" ")}`;

/** Parks `<ID>` with `<ID>.handoff` (after `park` labels the ticket), stops its session and returns what to run to continue it in `tool` (default: the agent it ran). */
export const handoff = (cfg: Config, io: Io, target: string, tool: Tool | undefined, stores: Record<AgentName, string>, editor: string | undefined, park: (key: string, id: string) => Promise<void>) =>
  passLocked(cfg, io.log, () => handoffLocked(cfg, io, target, tool, stores, editor, park));

async function handoffLocked(cfg: Config, io: Io, target: string, tool: Tool | undefined, stores: Record<AgentName, string>, editor: string | undefined, park: (key: string, id: string) => Promise<void>) {
  const { key, dir, id, wt } = ticketClone(cfg, target);
  const agent = recordedAgent(dir, id);
  // A clone whose first launch stopped before recording its agent opens in the default agent.
  const use = tool ?? agent ?? DEFAULT_AGENT;
  // A missing editor fails before anything is stopped.
  if (use === "editor") toolArgv(use, undefined, "", editor);
  await park(key, id);
  put(io, join(dir, `${id}.handoff`), `${use}\n`);
  io.event?.("handoff", key, id, { tool: use });
  const wins = await windows(cfg, io);
  if (!wins.listed) throw new Error("tmux windows unknown; not handed off");
  await stopSession(cfg, io, key, id, wins);
  const session = agent && use === agent ? adopt(agent, wt, stores[agent]) : undefined;
  if (session) io.log("this history was written inside the sandbox; resuming it runs with your own login, settings and permissions");
  // The sandboxed session named the path under its store, and the prompt becomes an unsandboxed agent's first turn.
  const found = transcript(wt, agent, "");
  const tx = found && /^[A-Za-z0-9._/-]+$/.test(relative(dir, found)) ? found : undefined;
  const prompt = `Continue ticket ${id} in this clone, on branch ${agentBranch(id)}. The task is in ${join(dir, `${id}.prompt.md`)}${tx ? `; the earlier session's transcript is ${tx}` : ""}; tender's run files are in .tender/run/. Check git status and git log first.`;
  return { key, id, wt, argv: toolArgv(use, session, prompt, editor) };
}
