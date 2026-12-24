import type { Database } from "bun:sqlite";
import { append, tx } from "../db";
import { freeAreas } from "./areas";
import { HubError } from "./auth";
import { attach } from "./messages";
import { endAttempt, held, type Hold, inSet, openAreas, propose, REVIEWING } from "./tasks";
import { MAX_ARTIFACT, PLANNER } from "../protocol";

export const MAX_CHILDREN = 50;

/** A child task of a plan; `needs` lists earlier children by their index in the plan. */
export type Child = { title: string; body?: string; paths?: string[]; needs?: number[] };
export type Plan = { summary?: string; children: Child[] };

/** A planner attempt's report: each child becomes a task through `propose`, with the parent and its `needs`, the plan one `plan` artifact listing them, and the parent goes `in_review` (handoff `plan_ready`) with its areas released, for the gate to close once every child is done. */
export function plan(db: Database, at: number, actor: number, h: Hold & { plan: Plan; raw?: Plan }) {
  const { children } = h.plan;
  if (!children.length || children.length > MAX_CHILDREN) throw new HubError("bad_plan", 400, `a plan has 1-${MAX_CHILDREN} children`);
  children.forEach((c, i) => {
    if (!(c.needs ?? []).every((n) => Number.isInteger(n) && n >= 0 && n < i)) throw new HubError("bad_plan", 400, `child ${i} may need only earlier children, by index`);
  });
  return tx(db, () => {
    const t = held(db, at, actor, h);
    if (t.kind !== PLANNER) throw new HubError("not_planner", 409, `T-${t.id} is a ${t.kind} task, not a planner`);
    const sized = (tasks: string[]) => {
      if (JSON.stringify({ ...(h.raw ?? h.plan), tasks }).length > MAX_ARTIFACT) throw new HubError("bad_plan", 400, `a plan with its task ids is at most ${MAX_ARTIFACT} characters of JSON`);
    };
    // Also before the children, whose ids are only known after, so a plan too large costs no queries.
    sized([]);
    const repo = db.query<{ slug: string }, [number]>("SELECT slug FROM repos WHERE id = ?").get(t.repo_id)!.slug;
    const open = openAreas(db, t.repo_id, t.id);
    const ids: number[] = [];
    for (const c of children) ids.push(propose(db, at, actor, { repo, title: c.title, body: c.body, paths: c.paths, needs: (c.needs ?? []).map((n) => ids[n]!), parentId: t.id, reservedFor: t.reserved_for ?? undefined }, open).task.id);
    const tasks = ids.map((id) => `T-${id}`);
    const body = { ...h.plan, tasks };
    sized(tasks);
    const { artifact_id } = attach(db, at, actor, { ...h, kind: "plan", body });
    db.run("UPDATE tasks SET state = 'in_review', handoff_state = 'plan_ready', lease_expires_at = NULL, updated_at = ? WHERE id = ?", [at, t.id]);
    endAttempt(db, at, h.attemptId, "completed");
    append(db, { at, actorId: actor, kind: "task.in_review", subjectType: "task", subjectId: t.id, payload: { attempt_id: h.attemptId, fence: h.fence, pr: null, plan: artifact_id, children: tasks } });
    freeAreas(db, at, t.id);
    return { artifact_id, children: tasks };
  });
}

/** SQL: tasks of kind `?1` in review whose children are all `done`. */
export const ROLLED_UP = `SELECT p.id, p.attempt_id, r.slug FROM tasks p JOIN repos r ON r.id = p.repo_id WHERE p.kind = ? AND p.state IN ${inSet(REVIEWING)} AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id) AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = p.id AND c.state <> 'done') ORDER BY p.id`;
/** Planner tasks in review whose children are all `done`, for the gate to close. */
export const rolledUp = (db: Database) => db.query<{ id: number; attempt_id: number; slug: string }, [string]>(ROLLED_UP).all(PLANNER);
