import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { combine, loadSession, parseRepoConfig } from "../config/repo-config";
import { append, tx } from "../db";
import { baseBranch, canonical, findPr, prKey, sameRepo } from "../github";
import { type Assessment, checkState, type PrFacts, type PrView, MAX_MERGE_BYTES, mergeDecision, parseAssessment, policyHoldMayBeOff, prFiles, prHatch, prMode, PR_FIELDS, viewPr, WOULD } from "../review/merge";
import { cloned } from "../session/launcher";
import type { Config, Io, Repo, Session, Ticket, Tracker } from "../types";
import { GIT, put, read, readRun, remove, write } from "../util";
import { freeAreas, trespass } from "./areas";
import { hubMarker, parkQueued, routed, ticketRef, type Route } from "./outbox";
import { rolledUp } from "./planner";
import { alert, CLOSED, inSet, paused, pinned, PLANNER, REVIEWING, type State, unmergeable } from "./tasks";

/** What the hub's gate hands `autoMerge`: the PR the attempt reported, the head branch the hub linked it by, its `.tender/run/merge.json`, when that attempt started, the state moves, false once the task left the gate, why its changed files are out of bounds, and the task it waits to merge after. */
export type HubGate = { url: string; branch?: string; mark?: string; merge?: string; since: number; step: (to: keyof typeof NEXT, reason: string, once?: string) => boolean; scope?: (files?: PrFacts["files"]) => string | undefined; wait?: string; held?: () => boolean; merging?: { free: () => boolean; set: () => void } };

const NEXT = {
  verifying: { from: ["in_review"], to: "verifying" },
  done: { from: ["in_review", "verifying"], to: "done" },
  bounced: { from: ["verifying"], to: "in_review" },
  back: { from: ["verifying"], to: "in_review" },
  canceled: { from: ["in_review", "verifying"], to: "canceled" },
} as const;

const checkName = (c: any): string => c.name ?? c.context;

// A task with no ticket is judged as its own `T-<n>` ticket, on branch `agent/T-<n>`, with nothing to label, park, comment on or close.
const NO_TRACKER = { view: async () => ({ title: "", body: "", labels: [], open: true }), parked: async () => false, comment: async () => {}, done: async () => {} } as Partial<Tracker> as Tracker;
const hubOnly = (id: number, repo: string) => ({ tracker: NO_TRACKER, ticket: { id: `T-${id}`, ref: `T-${id}`, title: "", body: "", url: "", repo } satisfies Ticket });

// The URL is the agent's claim, like findPr's filter: only the ticket's own branch, or the branch the hub linked the PR by.
type Owner = Pick<PrView, "url" | "state" | "isCrossRepository" | "headRefName">;
const foreign = (pr: Omit<Owner, "state">, url: string, id: string, branch?: string | null) => !sameRepo(pr.url, url) || pr.isCrossRepository || (pr.headRefName !== `agent/${id}` && (branch == null || pr.headRefName !== branch));

// Pinned to the viewed base and head, like prHatch; a rebase that changes no line of the PR keeps it.
async function patchId(io: Io, repo: string, pr: PrView) {
  const script = 'set -o pipefail; gh api -H "Accept: application/vnd.github.diff" "$1" | "${@:2}" patch-id --stable';
  const r = await io.run(["bash", "-c", script, "bash", `repos/${repo}/compare/${pr.baseRefOid}...${pr.headRefOid}`, ...GIT]);
  return (r.code === 0 && r.out.split(" ")[0]) || undefined;
}

// The PR's failed checks that also failed on its base branch's head: noise the PR did not cause.
async function baseNoise(io: Io, repo: string, pr: PrView): Promise<string[]> {
  const failed: string[] = [...new Set<string>(pr.statusCheckRollup.filter((c: any) => checkState(c) === "failed").map(checkName).filter(Boolean))];
  if (!failed.length) return [];
  const [owner, name] = repo.split("/");
  // shortcut: the base's first 100 checks only, so a check past them counts as the PR's; page if a repo runs more.
  const query = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){ref(qualifiedName:$b){target{...on Commit{statusCheckRollup{contexts(first:100){nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}}}";
  const out = await read(io, ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=refs/heads/${pr.baseRefName}`, "--jq", ".data.repository.ref.target.statusCheckRollup.contexts.nodes"]);
  const red = new Set((JSON.parse(out || "null") ?? []).filter((c: any) => checkState(c) === "failed").map(checkName));
  return failed.filter((n) => red.has(n));
}

// The only Tracker.done call outside the adapters: a ticket is done only through the gate.
async function close(tr: Tracker, t: Ticket, step?: HubGate["step"]) {
  if (step && !step("verifying", "merged")) return false;
  await tr.done(t);
  step?.("done", "merged");
  return true;
}

// tender merges, pinned to the head it judged (the agent's git credential can still push to the base; see docs/auto-merge.md). "Not merged" and shadow's verdict are commented once per head SHA and reason; shadow skips a push that keeps its last verdict.
// With `share`, the first view also fetches `share.fields` and lands in `share.pr`, so feedback need not view the PR again.
// Returns that view unless tender merged, or tried to merge, the PR.
export async function autoMerge(cfg: Config, r: Session, t: Ticket, tr: Tracker, io: Io, parked = false, share?: { fields: string; pr?: PrView }, hub?: HubGate): Promise<PrView | undefined> {
  const dir = repoDir(cfg, r.key);
  const url = hub ? hub.url : await findPr(r.key, t.id, io, dir);
  const n = url && /\/pull\/(\d+)$/.exec(url)?.[1];
  if (!n) return;
  const view = <T = PrView>(fields = PR_FIELDS) => viewPr<T>(io, r.key, n, fields);
  const signed = (text: string) => (hub?.mark ? `${text}\n\n${hub.mark}` : text);
  const ours = async () => {
    const name = await canonical(io, r.key, true);
    return !!name && sameRepo(name, r.key);
  };
  const pr = await view(PR_FIELDS + (hub ? ",headRefName,mergedAt" : "") + (share?.fields ?? ""));
  // Merged only after the attempt started.
  if (hub && (foreign(pr, hub.url, t.id, hub.branch) || (pr.state === "MERGED" && !(Date.parse(pr.mergedAt ?? "") >= hub.since)))) return void io.log(`merge ${t.id}: ${hub.url} is not this attempt's PR`);
  const f = join(dir, `${t.id}.merge`);
  // Head SHA (on the hub, then its patch-id), then one JSON line per reason already judged on that head, `would `-prefixed for a shadow "would auto-merge", latest last.
  const marker = existsSync(f) ? readFileSync(f, "utf8").split("\n") : [];
  const [head, pid] = (marker[0] ?? "").split(" ");
  const id = hub && pid && head !== pr.headRefOid ? await patchId(io, r.key, pr) : undefined;
  const held = head === pr.headRefOid || (!!id && id === pid);
  if (!held) remove(io, f);
  else if (id) put(io, f, [(marker[0] = `${pr.headRefOid} ${id}`), ...marker.slice(1)].join("\n"));
  if (pr.state === "MERGED" && !pr.isCrossRepository && pr.baseRefName === r.baseBranch && (await ours())) {
    if (!(await close(tr, t, hub?.step))) return;
    // Keyed by PR: a retry after tender's own merge keeps the first, auto: true, event.
    io.event?.("merged", r.key, t.id, { pr: pr.url, auto: false }, pr.url);
    return void io.event?.("done", r.key, t.id, { pr: pr.url }, pr.url);
  }
  if (parked) return hub?.step("back", "held for a human"), pr;
  let a: Assessment | undefined;
  try {
    const raw = hub ? hub.merge : readRun(join(dir, t.id), "merge.json", MAX_MERGE_BYTES);
    a = raw === undefined ? undefined : parseAssessment(raw);
  } catch (e) {
    io.log(`merge ${t.id}: .tender/run/merge.json ignored: ${(e as Error).message}`);
  }
  // Undefined skips the file gates and judges by the highest mode trust allows; only this pre-check may leave it unset.
  pr.files = undefined;
  const noise = hub ? await baseNoise(io, r.key, pr).catch((e) => (io.log(`merge ${t.id}: base checks unread, so every failed check counts: ${e.message}`), [])) : [];
  // Judged as if green, so a medium change or a required check counts it; `noisy` below still holds the merge.
  if (noise.length) {
    pr.statusCheckRollup = pr.statusCheckRollup.map((c: any) => (noise.includes(checkName(c)) && checkState(c) === "failed" ? { __typename: "CheckRun", name: checkName(c), status: "COMPLETED", conclusion: "SUCCESS" } : c));
    if (pr.mergeStateStatus === "BLOCKED") pr.mergeStateStatus = undefined;
  }
  let d = mergeDecision(pr, a, r, t.labels);
  // File gates only refuse, so the files are fetched only when everything else would merge.
  const fetch = d.merge === true || policyHoldMayBeOff(pr, r);
  if (fetch) {
    pr.files = await prFiles(io, r.key, n);
    d = mergeDecision(pr, a, r, t.labels);
    if (d.merge === true) {
      pr.hatch = await prHatch(io, r.key, pr, r.escapeHatches);
      d = mergeDecision(pr, a, r, t.labels);
    }
  }
  // Fresh files when a merge is near, so a push since the round's first read is judged too.
  const off = hub?.scope?.(pr.files);
  if (off) d = { merge: false, reason: off };
  else if (d.merge === true && hub?.wait) d = { merge: "wait", reason: hub.wait };
  // Held, never bounced: the session cannot fix a check its base fails too.
  const noisy = !!noise.length && d.merge === true;
  if (noisy) d = { merge: false, reason: `base noise: ${noise.join(", ")} also failed on ${pr.baseRefName}` };
  const mode = prMode(r, pr.files);
  const line = `${d.merge === true && mode === "shadow" ? WOULD : ""}${JSON.stringify(d.reason)}`;
  const other = (l: string, i: number) => !i || (l.startsWith(WOULD) ? l.slice(WOULD.length) : l) !== JSON.stringify(d.reason);
  const seen = held && !marker.every(other);
  const gate = () => io.event?.("gate", r.key, t.id, { pr: pr.url, head: pr.headRefOid, mode, merge: d.merge, reason: d.reason });
  if (d.merge === "wait" || (held && (mode === "shadow" ? seen : !d.merge && (pr.state !== "OPEN" || seen)))) {
    // A verdict already commented on that comes back is not commented again, but status and stats follow it.
    if (seen && marker.at(-1) !== line) put(io, f, [...marker.filter(other), line].join("\n")), gate();
    // Shared only when nothing was awaited since the view, so feedback never reads a stale one.
    if (share && !fetch) share.pr = pr;
    // Pending checks (a merge queue, a re-run) are no refusal, so a verifying task waits there.
    if (d.merge !== "wait" && !noisy) hub?.step("back", d.reason);
    return pr;
  }
  if (d.merge && mode !== "shadow") {
    if (!(await ours())) return;
    // gh pr merge can pin the head but not the base, so a retarget after this fresh view still races.
    const now = await view();
    // Files and diff are a function of the head and base, which are checked next.
    now.files = pr.files;
    now.hatch = pr.hatch;
    // A marker kept as `held` names the old head.
    if (now.headRefOid !== pr.headRefOid) return void remove(io, f);
    if (now.baseRefOid !== pr.baseRefOid) return;
    if (mergeDecision(now, a, r, t.labels).merge !== true) return;
    // The listing may predate a human parking it; a failed read throws, so no merge. The hub's checks then run with no await before gh starts.
    const merge = async (...del: string[]) => {
      if ((await tr.parked(t)) || hub?.held?.() || (hub?.merging && !hub.merging.free()) || (hub && !hub.step("verifying", d.reason))) return false;
      hub?.merging?.set();
      await write(io, ["gh", "pr", "merge", n, "--repo", r.key, "--squash", ...del, "--match-head-commit", pr.headRefOid]);
      return true;
    };
    if (!(await merge("--delete-branch").catch(async (e) => {
      // gh refuses -d on a merge-queue branch (cli/cli pkg/cmd/pr/merge canMerge); without it, gh enqueues the PR, so it is held again first.
      if (!/^gh pr merge: \S+ Cannot use `-d` or `--delete-branch` when merge queue enabled$/.test(e.message)) throw e;
      return (await merge()) || void io.log(`merge ${t.id}: parked or closed during gh pr merge, so not enqueued`);
    }))) return;
    const state = io.dry ? "MERGED" : (await view<Pick<PrView, "state">>("state")).state;
    if (state !== "MERGED") return void io.log(`merge ${t.id}: ${pr.url} is ${state} after gh pr merge, rechecking next poll`);
    io.event?.("merged", r.key, t.id, { pr: pr.url, auto: true, mode, reason: d.reason }, pr.url);
    await tr.comment(t, signed(`auto-merged ${pr.url}: ${d.reason}`));
    if (!(await close(tr, t, hub?.step))) return;
    return void io.event?.("done", r.key, t.id, { pr: pr.url }, pr.url);
  }
  const before = held ? marker : [hub ? `${pr.headRefOid} ${id ?? (await patchId(io, r.key, pr)) ?? ""}`.trimEnd() : pr.headRefOid];
  // The caller read the labels before this round's awaits, so a hand-off since then would get a stale verdict.
  if ((await tr.parked(t)) || hub?.held?.()) return hub?.step("back", "held for a human"), pr;
  // Before the comment, so a crash after it cannot lose the bounce; `once` keeps a retried comment from bouncing again.
  if (!d.merge && !noisy) hub?.step("bounced", d.reason, `${pr.headRefOid}:${line}`);
  put(io, f, [...before, line].join("\n"));
  // Shadow's last verdict on the PR, kept across heads, so a push alone does not repeat it.
  const said = join(dir, `${t.id}.said`);
  const verdict = `${pr.url} ${line}`;
  if (mode === "shadow" && existsSync(said) && readFileSync(said, "utf8") === verdict) return gate(), pr;
  try {
    await tr.comment(t, signed(`${d.merge ? "would auto-merge" : "not auto-merged"}: ${d.reason}`));
  } catch (e) {
    if (held) put(io, f, before.join("\n"));
    else remove(io, f);
    throw e;
  }
  if (mode === "shadow") put(io, said, verdict);
  else remove(io, said);
  gate();
  return pr;
}

// A bounce is an event every time autoMerge reports one (once per head and reason) on a task still in the gate; the other steps only when the state moves.
// Only while the attempt judged is still the task's, so a re-claim mid-round is never moved on the old PR's verdict.
function move(db: Database, at: number, taskId: number, attemptId: number, step: keyof typeof NEXT, payload: { pr?: string; reason: string; by?: "tracker" }, once?: string) {
  return tx(db, () => {
    const { from, to } = NEXT[step];
    const t = db.query<{ state: string; attempt_id: number | null; claimed_by: number | null }, [number]>("SELECT state, attempt_id, claimed_by FROM tasks WHERE id = ?").get(taskId);
    const state = t?.attempt_id === attemptId ? t.state : "";
    const kind = step === "back" ? "task.bounced" : `task.${step}`;
    const moves = (from as readonly string[]).includes(state);
    if (moves) db.run("UPDATE tasks SET state = ?1, updated_at = ?2, merging = iif(?1 IN ('done', 'canceled'), NULL, merging) WHERE id = ?3", [to, at, taskId]);
    const dup = once !== undefined && !!db.query("SELECT 1 FROM events WHERE kind = ? AND repo = '' AND ticket = '' AND once = ?").get(kind, once);
    const told = !dup && (moves || (step === "bounced" && state === to));
    if (told) append(db, { at, actorId: null, kind, subjectType: "task", subjectId: taskId, payload, once });
    if (told && kind === "task.bounced") alert(db, at, t!.claimed_by, taskId, "gate_failed", { attempt_id: attemptId, pr: payload.pr, reason: payload.reason }, `T-${taskId}@${attemptId}`);
    if (moves && (to === "done" || to === "canceled")) freeAreas(db, at, taskId);
    return { ok: moves || state === to, told };
  });
}

const changed = (files: NonNullable<PrFacts["files"]>) => [...new Set(files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]))];

// Of two PRs in review in one repo that change a path in common, the newer (higher number) needs the older, unless a link already orders them.
function overlap(db: Database, at: number, open: { id: number; slug: string; n: number; files: PrFacts["files"] }[]) {
  let links = 0;
  const linked = db.prepare<{ x: number }, [number, number]>("SELECT 1 AS x FROM task_needs WHERE (task_id = ?1 AND needs_task_id = ?2) OR (task_id = ?2 AND needs_task_id = ?1)");
  for (const a of open)
    for (const b of open) {
      if (a.slug !== b.slug || !a.files || !b.files || !(a.n < b.n) || linked.get(a.id, b.id)) continue;
      const mine = changed(b.files);
      const shared = changed(a.files).filter((p) => mine.includes(p));
      if (!shared.length) continue;
      tx(db, () => {
        db.run("INSERT INTO task_needs VALUES (?, ?)", [b.id, a.id]);
        append(db, { at, actorId: null, kind: "task.needs", subjectType: "task", subjectId: b.id, payload: { by: "gate", needs: `T-${a.id}`, paths: shared.slice(0, 100) } });
      });
      links++;
    }
  return links;
}

const DAY = 86_400_000;

// gh pr merge cannot be called back (and a merge queue merges later), so whoever canceled a verifying task is told once its PR merged anyway.
async function mergedAfterCancel(db: Database, at: number, io: Io) {
  const rows = db
    .query<{ id: number; slug: string; attempt: number; pr: string; who: number | null }, [number]>(
      `SELECT t.id, r.slug, t.attempt_id AS attempt, json_extract(v.data, '$.pr') AS pr, ifnull((SELECT actor_id FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind = 'task.canceled' ORDER BY id DESC LIMIT 1), a.agent_id) AS who
       FROM tasks t JOIN repos r ON r.id = t.repo_id JOIN attempts a ON a.id = t.attempt_id
       JOIN events v ON v.id = (SELECT max(id) FROM events WHERE subject_type = 'task' AND subject_id = t.id AND kind IN ('task.in_review', 'task.verifying', 'task.bounced'))
       WHERE t.state = 'canceled' AND v.kind = 'task.verifying' AND t.updated_at > ?
         AND NOT EXISTS (SELECT 1 FROM events WHERE kind = 'alert.merged_after_cancel' AND repo = '' AND ticket = '' AND once = 'T-' || t.id || '@' || t.attempt_id)`,
    )
    .all(at - DAY);
  for (const c of rows) {
    const n = /\/pull\/(\d+)$/.exec(c.pr ?? "")?.[1];
    const pr = n ? await viewPr<Pick<PrView, "state">>(io, c.slug, n, "state").catch((e) => void io.log(`gate T-${c.id}: ${c.pr} unread: ${e.message}`)) : undefined;
    if (pr?.state === "MERGED") tx(db, () => alert(db, at, c.who, c.id, "merged_after_cancel", { pr: c.pr }, `T-${c.id}@${c.attempt}`));
  }
}

// Only the gate retires a merge marker, from a fresh read of the marked PR before any merge this round: closed, or merged once no longer the task's current review (that one goes done).
async function reconcile(db: Database, io: Io) {
  const rows = db
    .query<{ id: number; merging: string; state: State; current: string | null }, []>(
      "SELECT t.id, t.merging, t.state, (SELECT json_extract(e.data, '$.pr') FROM events e WHERE e.subject_type = 'task' AND e.subject_id = t.id AND e.kind = 'task.in_review' AND json_extract(e.data, '$.attempt_id') = t.attempt_id ORDER BY e.id DESC LIMIT 1) AS current FROM tasks t WHERE t.merging IS NOT NULL",
    )
    .all();
  for (const t of rows) {
    const [, repo, n] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(t.merging) ?? [];
    const pr = repo && n ? await viewPr<Pick<PrView, "state">>(io, repo, n, "state").catch((e) => void io.log(`gate T-${t.id}: ${t.merging} unread, so parks stay refused: ${e.message}`)) : undefined;
    const reviewing = REVIEWING.includes(t.state) && t.current !== null && prKey(t.current) === t.merging;
    if (pr?.state === "CLOSED" || (pr?.state === "MERGED" && !reviewing)) tx(db, () => db.run("UPDATE tasks SET merging = NULL WHERE id = ? AND merging = ?", [t.id, t.merging]));
  }
}

/** One gate round on the hub: each task in review is judged on the PR its attempt reported, with the same decision and merge as a single-host poll, and only this moves it to `verifying` and `done`; a refusal is a `task.bounced` event with the reason. A planner is closed, with its ticket, once every child is done. Returns how many steps and `needs` links it added. */
export async function gate(db: Database, now: () => number, cfg: Config, io: Io, route: Route) {
  await reconcile(db, io);
  const sessions = new Map<string, Promise<Session | undefined>>();
  const load = (r: Repo) => sessions.get(r.key) ?? sessions.set(r.key, cloned(cfg, io, r).then((ok) => (ok ? loadSession(io, r) : undefined))).get(r.key)!;
  const tasks = db.query<{ id: number; slug: string; repo_id: number }, [string]>(`SELECT t.id, r.slug, t.repo_id FROM tasks t JOIN repos r ON r.id = t.repo_id WHERE t.state IN ${inSet(REVIEWING)} AND t.kind <> ? ORDER BY t.id`).all(PLANNER);
  // The fence-checked report, not external_refs, which any token may add to.
  const reported = (id: number) =>
    db
      .query<{ pr: string | null; branch: string | null; merge: string | null; attempt: number; since: number }, [number]>(
        "SELECT json_extract(e.data, '$.pr') AS pr, json_extract(e.data, '$.branch') AS branch, json_extract(e.data, '$.merge') AS merge, a.id AS attempt, a.started_at AS since FROM events e JOIN attempts a ON a.id = json_extract(e.data, '$.attempt_id') WHERE e.subject_type = 'task' AND e.subject_id = ? AND e.kind = 'task.in_review' ORDER BY e.id DESC LIMIT 1",
      )
      .get(id);
  const open = tasks.map((t) => {
    const r = routed(db, route, t.id);
    return { ...t, rep: reported(t.id), hit: r ? r.hit : hubOnly(t.id, t.slug), n: 0, files: undefined as PrFacts["files"] };
  });
  for (const t of open) {
    const n = /\/pull\/(\d+)$/.exec(t.rep?.pr ?? "")?.[1];
    const r = cfg.repos[t.slug];
    if (!n || !t.hit || !r || r.autoMerge === "off") continue;
    t.n = Number(n);
    // Only the attempt's own open PR can order another, as autoMerge would judge it.
    const own = async (pr: Owner) => (pr.state === "OPEN" && !foreign(pr, t.rep!.pr!, t.hit!.ticket.id, t.rep!.branch) ? prFiles(io, t.slug, n) : undefined);
    t.files = await viewPr<Owner>(io, t.slug, n, "url,state,isCrossRepository,headRefName").then(own).catch((e) => void io.log(`gate T-${t.id}: files of ${t.rep!.pr} unread: ${e.message}`));
  }
  let steps = overlap(db, now(), open);
  // Read before any merge this round, so a task waits at least one round after what it needs is done.
  const waits = new Map(open.map((t) => [t.id, db.query<{ id: number }, [number]>(`SELECT d.id FROM task_needs n JOIN tasks d ON d.id = n.needs_task_id WHERE n.task_id = ? AND d.state NOT IN ${inSet(CLOSED)} ORDER BY d.id`).all(t.id).map((d) => `T-${d.id}`)]));
  for (const { id, slug, repo_id, rep, hit, files } of open) {
    const url = rep?.pr;
    const r = cfg.repos[slug];
    if (!rep || !url || !hit || !r || (hit.ticket.repo ?? slug) !== slug) {
      io.log(`gate T-${id}: skipped, ${!url ? "no PR reported" : !r ? `repo ${slug} is not configured` : !hit ? "no configured tracker for its ticket" : `its ticket is in ${hit.ticket.repo}`}`);
      continue;
    }
    const step = (to: keyof typeof NEXT, reason: string, once?: string) => {
      const m = move(db, now(), id, rep.attempt, to, { pr: url, reason, ...(to === "canceled" && { by: "tracker" as const }) }, once && `T-${id}@${rep.attempt}:${once}`);
      if (m.told) steps++;
      return m.ok;
    };
    const read = now();
    try {
      const v = await hit.tracker.view(hit.ticket);
      const t = { ...hit.ticket, repo: slug, labels: v.labels };
      const held = () => parkQueued(db, id) || paused(db, id);
      // One marker a task: a merge already sent for another PR still open blocks this one until the reconcile retires it.
      const merging = {
        free: () => db.query("SELECT 1 FROM tasks WHERE id = ? AND merging IS NOT NULL AND merging <> ?").get(id, prKey(url)) === null || (io.log(`merge T-${id}: a merge sent for another PR of it is unresolved, so ${url} waits`), false),
        set: () => void db.run("UPDATE tasks SET merging = ? WHERE id = ? AND attempt_id = ?", [prKey(url), id, rep.attempt]),
      };
      const parked = !v.open || held() || (await hit.tracker.parked(t));
      const ses = r.autoMerge === "off" ? undefined : await load(r).catch((e) => void io.log(`gate T-${id}: .tender/ unavailable, so only a merged PR closes it: ${e.message}`));
      // A parked ticket, a closed one or one without a valid merge mode is only closed once a human merges its PR; a closed one is canceled otherwise.
      const judged = !!ses && prMode(ses) !== "off";
      // A .tender/ that failed to load holds nobody back, so a verifying task stays until it loads.
      const unloaded = !parked && r.autoMerge !== "off" && !ses;
      const wait = waits.get(id)!;
      const scope = (f = files) => f && trespass(db, now(), repo_id, id, rep.attempt, changed(f));
      const rs = ses ?? combine(r, await baseBranch(io, r), parseRepoConfig([]));
      const pr = await autoMerge(cfg, rs, t, hit.tracker, io, parked || !judged, undefined, { url, branch: rep.branch ?? undefined, mark: hubMarker(id, `gate:${rep.attempt}`), merge: rep.merge ?? undefined, since: rep.since, step: (to, reason, once) => (unloaded && to === "back") || step(to, reason, once), scope, wait: wait.length ? `waits for ${wait.join(", ")} to merge first` : undefined, held, merging });
      // Read after the ticket, so a close made by this PR's merge is seen as MERGED here.
      if (!v.open && pr && pr.state !== "MERGED") {
        // A session's PR that cannot merge blocks its review, as PR intake would, rather than cancel it.
        const why = db.query("SELECT 1 FROM attempts WHERE id = ? AND session = 1").get(rep.attempt) !== null && unmergeable(pr.state.toLowerCase(), pr.isDraft, pr.baseRefName === rs.baseBranch);
        if (!why) step("canceled", "ticket closed");
        // A PR observation by intake since this read began supersedes it.
        else if (tx(db, () => db.query("SELECT 1 FROM prs WHERE url = ? AND seen_at >= ?").get(url, read) === null && pinned(db, now(), id, url, why, rep.attempt))) steps++;
      }
    } catch (e) {
      io.log(`gate T-${id} failed: ${(e as Error).message}`);
    }
  }
  await mergedAfterCancel(db, now(), io);
  for (const p of rolledUp(db)) {
    const ref = ticketRef(db, p.id);
    const hit = ref && route(ref.system, ref.external_id);
    const step = (to: keyof typeof NEXT) => {
      const m = move(db, now(), p.id, p.attempt_id, to, { reason: "every child is done" });
      if (m.told) steps++;
      return m.ok;
    };
    if (ref && (!hit || (hit.ticket.repo ?? p.slug) !== p.slug)) {
      io.log(`gate T-${p.id}: skipped, ${!hit ? "no configured tracker for its ticket" : `its ticket is in ${hit.ticket.repo}`}`);
      continue;
    }
    try {
      if (hit) await close(hit.tracker, hit.ticket, step);
      else step("done");
    } catch (e) {
      io.log(`gate T-${p.id} failed: ${(e as Error).message}`);
    }
  }
  return steps;
}
