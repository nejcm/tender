import { CLOSED, PLANNER, type State } from "../hub/tasks";
import type { Wire } from "../node/cli";
import type { Worker } from "../node/worker";
import type { Config, Io, Source, Ticket, Tracker } from "../types";
import { hasLabel, Kept } from "../util";
import type { Adapter } from "./adapter";

const NATIVE_ID = /^T-\d+$/;

/** The built-in source of hub tasks with no ticket, which every hub-connected worker with repos, and a host with repos and no sources on its local hub, runs first. */
export const NATIVE: Source = { name: "tender", tracker: "tender", readyLabel: "", needsHumanLabel: "needs-human" };
export const runsNative = (cfg: Config) => (!!cfg.node || !cfg.sources.length) && Object.keys(cfg.repos).length > 0;
export const NATIVE_DESCRIBE = "hub tasks with no ticket, in the repos this host serves";

/** Reserves `tender` and the `T-<n>` shape; the core builds its tracker with `tenderTracker`, so no source names it. */
export const tenderAdapter: Adapter = {
  apiVersion: 1,
  system: "tender",
  ticket: () => undefined,
  ownsId: (id) => NATIVE_ID.test(id),
  label: (t) => t.id,
  secretEnv: [],
};

type Task = { id: string; repo: string; title: string; body: string; kind: string; state: State; attempt_id: number | null; reserved_for: number | null; paused: number; needs_met: number };

const PAGE = 500;
// A kind is the task type's label, so one the core reads as a workflow label is left off.
const workflowLabel = (kind: string) => hasLabel([kind], NATIVE.needsHumanLabel) || /^agent-(model|effort):/i.test(kind);

const LISTED = ["open", "claimed", "working", "blocked", "orphaned", "in_review", "verifying"];
const IN_PROGRESS = ["claimed", "working", "blocked", "orphaned"];

/** Hub tasks with no ticket in `repos`, read with `worker`'s token once per instance: state writes are the lease, the fenced report and the gate; park is the hub's pause flag. */
export function tenderTracker(worker: Worker, repos: string[], io: Io): Tracker {
  const serves = (repo: string) => repos.some((k) => k.toLowerCase() === repo.toLowerCase());
  const ticket = (t: Task): Ticket => ({ id: t.id, ref: t.id, externalId: t.id, title: t.title, body: t.body, url: "", repo: t.repo, labels: [...(workflowLabel(t.kind) ? [] : [t.kind]), ...(t.paused ? [NATIVE.needsHumanLabel] : [])] });
  let listing: Promise<Task[]> | undefined;
  const list = () =>
    (listing ??= (async () => {
      const all: Task[] = [];
      for (let after = ""; ; ) {
        const page = (await worker.get(`/v1/tasks?${new URLSearchParams({ ticket: "none", state: LISTED.join(","), ...(after && { after }) })}`)).tasks as Task[];
        all.push(...page.filter((t) => t.reserved_for === null && t.kind !== PLANNER && serves(t.repo)));
        if (page.length < PAGE) return all;
        after = page.at(-1)!.id;
      }
    })());
  const listed = async (keep: (t: Task) => boolean) => (await list()).filter(keep).map(ticket);
  const task = async (id: string) => (await worker.get(`/v1/tasks/${encodeURIComponent(id)}`)).task as Task;
  return {
    globalIds: false,
    outbox: true,
    restartHint: () => "wait for the hub to requeue its task (`tender task show <task>`)",
    describe: () => NATIVE_DESCRIBE,
    listReady: () => listed((t) => t.state === "open" && t.attempt_id === null && !t.paused && t.needs_met === 1),
    listInProgress: () => listed((t) => IN_PROGRESS.includes(t.state) || (t.state === "open" && t.attempt_id !== null)),
    listInReview: () => listed((t) => t.state === "in_review" || t.state === "verifying"),
    closed: async (id) => {
      const state = await task(id).then(
        (t) => t.state,
        (e: Wire) => (e.status === 404 ? "deleted" : Promise.reject(e)),
      );
      return state === "done" || state === "deleted" ? state : CLOSED.includes(state as State) ? "canceled" : undefined;
    },
    claim: async () => {},
    toReview: async (_t, _note, go) => go?.(),
    done: async () => {},
    park: async (t, go) => {
      await go?.();
      await worker.track(t.repo!, t.id, { op: "park" }).catch((e: Wire) => {
        if (e.code === "merging") throw new Kept(`${t.repo}/${t.id}: not paused: the hub's gate already sent a merge of its PR; close the PR to stop it`);
        throw e;
      });
    },
    parked: async (t) => !!(await task(t.id)).paused,
    comment: async (t, body) => io.log(`${t.id}: not posted, a hub task has no ticket: ${body.split("\n")[0]!.slice(0, 80)}`),
    comments: async () => [],
    view: async (t) => {
      const got = await task(t.id);
      return { title: got.title, body: got.body, labels: ticket(got).labels!, open: !CLOSED.includes(got.state) };
    },
  };
}
