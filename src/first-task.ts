import type { Database } from "bun:sqlite";
import { why } from "./node/cli";
import { INTAKE_KIND, PLANNER } from "./protocol";
import { redactPlain } from "./redact";
import { windows } from "./session/windows";
import type { Config, Io } from "./types";
import { hostWhy } from "./ui/status";
import { clean, dur, once } from "./util";

const STUCK_MS = 5 * 60_000;

const STEPS = [
  { kind: "claim", label: "claimed" },
  { kind: "start", label: "session started" },
  { kind: "review", label: "PR opened" },
];

type TaskRow = { id: number; title: string; state: string; created_at: number };
type StepEvent = { kind: string; repo: string; ticket: string; at: string; task: number | null };
type Progress = { id: number; title: string; ticket: string; steps: number; movedAt: number };

/** `was`, the task shown last, stays while it can still move. */
export function leading(tasks: TaskRow[], events: StepEvent[], was?: number): Progress | undefined {
  const key = (e: StepEvent) => `${e.repo}/${e.ticket}`;
  const taskOf = new Map(events.flatMap((e) => (e.task === null ? [] : [[key(e), e.task]])));
  const stopped = new Set(tasks.filter((t) => ["blocked", "failed", "canceled"].includes(t.state)).map((t) => t.id));
  return tasks
    .flatMap((t) => {
      const own = events.filter((e) => taskOf.get(key(e)) === t.id);
      // The last step reached implies the ones before it: a start is recorded before its claim.
      const steps = STEPS.findLastIndex((s) => own.some((e) => e.kind === s.kind)) + 1;
      if (t.state === "done" && steps < STEPS.length) return [];
      const reached = own.find((e) => e.kind === STEPS[steps - 1]?.kind);
      return [{ id: t.id, title: t.title, ticket: reached?.ticket ?? "", steps, movedAt: reached ? Date.parse(reached.at) : t.created_at }];
    })
    .sort((a, b) => Number(b.steps === STEPS.length) - Number(a.steps === STEPS.length) || Number(stopped.has(a.id)) - Number(stopped.has(b.id)) || Number(b.id === was) - Number(a.id === was) || b.steps - a.steps || a.movedAt - b.movedAt || a.id - b.id)[0];
}

export function progress(t: Progress, was?: Progress): string[] {
  const same = was?.id === t.id;
  const done = STEPS.slice(0, t.steps).map((s) => `  ok  ${s.label}${s.kind === "start" ? `     tender runner tail ${clean(t.ticket)}` : ""}`);
  const next = STEPS[t.steps];
  return [
    ...(same ? done.slice(was.steps) : [`First task: T-${t.id} ${clean(redactPlain(t.title))}`, ...done, ...(next ? [`  ..  ${next.label}`] : [])]),
    ...(next ? [] : ["Setup works. Next: review the PR, or label more issues agent."]),
  ];
}

const KINDS = STEPS.map((s) => `'${s.kind}'`).join(", ");
// Intake's own ticket, which alone carries a dedupe key, is nobody's first task until it gets its ready label.
const read = (db: Database, was?: number) =>
  leading(
    db.query<TaskRow, [string, string]>("SELECT id, title, state, created_at FROM tasks WHERE kind NOT IN (?, ?) AND NOT (block_cause IS 'tracker' AND attempt_id IS NULL AND dedupe_key IS NOT NULL)").all(INTAKE_KIND, PLANNER),
    db.query<StepEvent, []>(`SELECT kind, repo, ticket, at, iif(subject_type = 'run', subject_id, NULL) AS task FROM events WHERE kind IN (${KINDS}) ORDER BY id`).all(),
    was,
  );

const reviewed = (db: Database) => !!db.query("SELECT 1 FROM events WHERE kind = 'review' LIMIT 1").get();

// Times and counts move on every read, so they are no new reason; the number in an id such as T-3 stays.
const reasonOf = (text: string) => [...new Set(text.replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z| \d\d:\d\d UTC)/g, "").replace(/(?<![\w#:-])\d+/g, "").split("\n"))].join("\n");

const addOne = (cfg: Config) => {
  const labels = [...new Set(cfg.sources.map((s) => clean(s.readyLabel)))].join(" or ");
  return `First task: none yet. Add one with: tender task new owner/repo "..."${labels ? `, or label an issue ${labels}` : ""}`;
};

/** The promise never rejects, so a caller need not wait. */
export function firstTask(cfg: Config, io: Io, hub: { db: Database; owner: NonNullable<Config["node"]> } | undefined, now = Date.now) {
  if (!hub) return async () => {};
  const began = now();
  let over: boolean | undefined;
  let was: Progress | undefined;
  let hinted = false;
  let asking = false;
  let said = "";
  const explain = async (t: Progress) => {
    const still = now() - Math.max(t.movedAt, began);
    if (still < STUCK_MS) return;
    const wins = await windows(cfg, io);
    const text = await why(io, hub.owner, `T-${t.id}`, false, (repo, task) => hostWhy(cfg, wins, repo, task), now());
    const reason = `${t.id} ${t.steps} ${reasonOf(text)}`;
    if (reviewed(hub.db) || reason === said || was?.id !== t.id || was.steps !== t.steps) return;
    said = reason;
    io.log(`First task: T-${t.id} has not moved for ${dur(still)}, next step: ${STEPS[t.steps]!.label}`);
    for (const l of text.split("\n")) io.log(`  ${l}`);
  };
  return async () => {
    try {
      over ??= reviewed(hub.db);
      if (over) return;
      const t = read(hub.db, was?.id);
      if (!t) {
        if (!hinted && now() - began >= STUCK_MS) io.log(addOne(cfg)), (hinted = true);
        return;
      }
      for (const l of progress(t, was)) io.log(l);
      was = t;
      over = reviewed(hub.db);
      if (over || asking) return;
      asking = true;
      await explain(t).finally(() => (asking = false));
    } catch (e) {
      once(io, `first task progress not shown: ${(e as Error).message}`);
    }
  };
}
