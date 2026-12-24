import { CLOSED, type FeedEvent, INTAKE_KIND, NATIVE_ID, PLANNER, type State } from "../protocol";
import type { Wire } from "./cli";
import type { Worker } from "./worker";
import type { Config, HubTracker, Io, Source, Ticket } from "../types";
import { hasLabel, Kept, once, SAFE_ID } from "../util";

/** The runner's one source: its hub's tasks, from its node's hub, or without a node from its local hub. */
export const NATIVE: Source = { name: "tender", tracker: "tender", readyLabel: "", needsHumanLabel: "needs-human" };
export const runsNative = (cfg: Config) => Object.keys(cfg.repos).length > 0;
export const NATIVE_DESCRIBE = "hub tasks in the repos this host serves";

export type HubTicket = { system: string; external_id: string; url: string | null; completed: number | null; id: string | null; label: string | null; phases: boolean; filing: boolean; ready: boolean; ready_head: string | null; closes: string | null };
export type Task = { id: string; repo: string; title: string; body: string; kind: string; state: State; attempt_id: number | null; attempts: number; paused: number; labels: string[] | null; park_queued: boolean; priority: number | null; feedback?: string | null; ticket: HubTicket | null };

const PAGE = 500;
// A kind is the task type's label, so one the core reads as a workflow label is left off.
const workflowLabel = (kind: string) => hasLabel([kind], NATIVE.needsHumanLabel) || /^(agent-(model|effort)|skill|runner):/i.test(kind);

const LISTED = ["open", "claimed", "working", "blocked", "orphaned", "in_review", "verifying"];
const IN_PROGRESS = ["claimed", "working", "blocked", "orphaned"];
const parkedTask = (t: Task) => !!t.paused || t.park_queued || (!!t.ticket?.label && hasLabel(t.labels ?? [], t.ticket.label));
/** A claim-next grant, with when it was asked for by this host's clock. */
export type Grant = { task: Task; attempt_id: number; fence: number; area?: { paths: string[] }; taken: { task: string; paths: string[] }[]; backlog?: FeedEvent[]; through?: number; comments_after?: number; state?: string; at: number; mono?: number };

/** The ticket a hub task runs as: a task with a ticket is named by its ticket's id, so its worktree and branch keep that name. */
export const hubTicket = (t: Task): Ticket => {
  const k = t.ticket;
  const hold = parkedTask(t) ? [NATIVE.needsHumanLabel] : [];
  const extra = { ...(t.priority !== null && { priority: t.priority }), ...(t.attempts > 0 && { attempted: true }), ...(!!t.feedback && { round: true }) };
  if (!k) return { id: t.id, ref: t.id, externalId: t.id, title: t.title, body: t.body, url: "", repo: t.repo, labels: [...(workflowLabel(t.kind) ? [] : [t.kind]), ...hold], ...extra };
  const labels = (t.labels ?? []).filter((l) => !hasLabel([l], NATIVE.needsHumanLabel) && !(k.label && hasLabel([l], k.label)));
  return { id: k.id!, ref: k.external_id, externalId: t.id, title: t.title, body: t.body, url: k.url ?? "", repo: t.repo, labels: [...labels, ...hold], ...extra, hub: { system: k.system, phases: k.phases, filing: k.filing, ...(k.closes && { closes: k.closes }) } };
};
/** Why a task with a ticket cannot run here, if it cannot. */
export const unnamed = (t: Task) => (t.ticket && (t.ticket.id === null || !SAFE_ID.test(t.ticket.id)) ? `its ticket ${t.ticket.system}:${t.ticket.external_id} has no usable id here` : undefined);

/** The hub's tasks in `repos`, read with `worker`'s token once per instance, as `hubTicket` names them. State writes are the lease, the fenced report and the gate; ticket writes are queued on the hub. */
export function tenderTracker(worker: Worker, repos: string[], io: Io): HubTracker {
  const serves = (repo: string) => repos.some((k) => k.toLowerCase() === repo.toLowerCase());
  const ticket = hubTicket;
  let listing: Promise<Task[]> | undefined;
  const list = () =>
    (listing ??= (async () => {
      const all: Task[] = [];
      for (let after = ""; ; ) {
        const page = (await worker.get(`/v1/tasks?${new URLSearchParams({ state: LISTED.join(","), claimable: "1", ...(after && { after }) })}`)).tasks as Task[];
        all.push(...page.filter((t) => t.kind !== PLANNER && t.kind !== INTAKE_KIND && serves(t.repo)));
        if (page.length < PAGE) break;
        after = page.at(-1)!.id;
      }
      const name = (t: Task) => `${t.repo.toLowerCase()}/${t.ticket ? t.ticket.id : t.id}`;
      const seen = new Map<string, number>();
      for (const t of all) seen.set(name(t), (seen.get(name(t)) ?? 0) + 1);
      return all.filter((t) => {
        const why = unnamed(t);
        if (why) return void once(io, `skip ${t.id}: ${why}`), false;
        if (seen.get(name(t))! > 1) return void once(io, `skip ${t.id}: another hub task also names ${name(t)}`), false;
        return true;
      });
    })());
  const listed = async (keep: (t: Task) => boolean) => (await list()).filter(keep).map(ticket);
  // The node's claim row maps a worktree to its task; a task with no ticket is named by its id.
  const taskOf = (t: Pick<Ticket, "id" | "externalId" | "repo">) => t.externalId ?? worker.taskOf(t.repo!, t.id) ?? (NATIVE_ID.test(t.id) ? t.id : undefined);
  const task = async (id: string, query = "") => (await worker.get(`/v1/tasks/${encodeURIComponent(id)}${query}`)).task as Task;
  const ticketed = (t: Ticket) => t.hub !== undefined;
  return {
    describe: () => NATIVE_DESCRIBE,
    listInProgress: () => listed((t) => IN_PROGRESS.includes(t.state) || (t.state === "open" && t.attempt_id !== null)),
    // A feedback round's PR is still in review while the round runs.
    listInReview: () => listed((t) => t.state === "in_review" || t.state === "verifying" || !!t.feedback),
    closed: async (id, repo) => {
      const ref = taskOf({ id, repo });
      if (!ref) return void once(io, `${repo}/${id}: no hub task recorded for it here; left alone`);
      // With the repo named, a token that does not cover it is refused, and a 404 is a task the hub does not have.
      const state = await task(ref, `?${new URLSearchParams({ repo })}`).then(
        // The hub cancels a task whose ticket closed outside its gate, completed or not.
        (t) => (t.ticket?.completed && (t.state === "canceled" || t.state === "failed") ? "completed" : t.state),
        (e: Wire) => (e.status === 404 ? "deleted" : Promise.reject(e)),
      );
      return state === "done" || state === "completed" || state === "deleted" ? state : CLOSED.includes(state as State) ? "canceled" : undefined;
    },
    claim: async (t) => {
      if (ticketed(t)) await worker.track(t.repo!, t.id, { op: "claim" });
    },
    done: async () => {},
    park: async (t, go) => {
      await go?.();
      await worker.track(t.repo!, t.id, { op: "park" }).catch((e: Wire) => {
        if (e.code === "merging") throw new Kept(`${t.repo}/${t.id}: not paused: the hub's gate already sent a merge of its PR; close the PR to stop it`);
        throw e;
      });
    },
    parked: async (t) => {
      const ref = taskOf(t);
      return !!ref && parkedTask(await task(ref));
    },
    comment: async (t, body) => (ticketed(t) ? worker.track(t.repo!, t.id, { op: "comment", body }) : io.log(`${t.id}: not posted, a hub task has no ticket: ${body.split("\n")[0]!.slice(0, 80)}`)),
    comments: async (t) => (ticketed(t) ? worker.comments(t.repo!, t.id) : []),
    view: async (t) => {
      const got = await task(taskOf(t) ?? t.id);
      return { title: got.title, body: got.body, labels: ticket(got).labels!, open: !CLOSED.includes(got.state) };
    },
  };
}
