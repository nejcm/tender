import type { Changes, Check, Io, Seen, Ticket, TicketComment, FullTracker } from "../types";
import { hasLabel, hasMarker, Kept, nonEmpty, ours, signed } from "../util";
import type { Adapter, SourceBase } from "./adapter";
import { ticketRepo } from "./shared";

export type LinearSource = SourceBase & {
  tracker: "linear";
  team: string;
  todo: string;
  inProgress: string;
  inReview: string;
  /** Unset: tickets stay In Review. */
  readyToMerge?: string;
  done: string[];
};

export function parseLinear(r: Record<string, any>, at: string, check: Check) {
  const s = { team: r.team, todo: r.todo ?? "Todo", inProgress: r.inProgress ?? "In Progress", inReview: r.inReview ?? "In Review", readyToMerge: r.readyToMerge, done: r.done ?? ["Done"] };
  for (const k of ["todo", "inProgress", "inReview"] as const) check(nonEmpty(s[k]), `${at}.${k}: non-empty string`);
  check(s.readyToMerge === undefined || nonEmpty(s.readyToMerge), `${at}.readyToMerge: non-empty string`);
  check(Array.isArray(s.done) && s.done.length > 0 && s.done.every(nonEmpty), `${at}.done: non-empty string array`);
  check(typeof s.team === "string" && /^[A-Z0-9]+$/.test(s.team), `${at}.team: Linear team key, e.g. ENG`);
  return s;
}

/** A repo's `tracker.linear` from its `.tender/config.yaml`: the Linear project whose tickets go to it; `team` is only checked against the ticket's source. */
export type LinearRepo = { project: string; team?: string };
export type ProjectClaim = LinearRepo & { repo: string };

function parseLinearRepo(raw: unknown, at: string, check: Check) {
  const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  check(obj(raw) && Object.keys(raw).every((k) => ["project", "team"].includes(k)), `${at}: mapping with project and team`);
  if (obj(raw)) check(nonEmpty(raw.project), `${at}.project: non-empty string, the Linear project's name`);
  if (obj(raw)) check(raw.team === undefined || (nonEmpty(raw.team) && /^[A-Z0-9]+$/.test(raw.team)), `${at}.team: Linear team key, e.g. ENG`);
  return raw as LinearRepo;
}

// Project id to the claim it last resolved to alone, so a project renamed in Linear keeps its repo.
// shortcut: in memory, so a rename is forgotten on restart; persist it if that bites.
const knownIds = new Map<string, ProjectClaim>();
const logged = new Set<string>();

/** The repo whose config claims project `p`: the one it resolved to before while that repo still claims it, else by name (case-insensitive); none if two repos claim it. */
export function projectRepo(claims: ProjectClaim[], team: string, p: { id: string; name?: string }, log: (m: string) => void) {
  const once = (key: string, msg: string) => {
    if (!logged.has(key)) log(msg);
    logged.add(key);
  };
  const known = knownIds.get(p.id);
  const name = typeof p.name === "string" ? p.name.toLowerCase() : undefined;
  const hits = claims.filter((c) => c.project.toLowerCase() === name || (c.repo === known?.repo && c.project.toLowerCase() === known.project.toLowerCase()));
  const repos = hits.map((h) => h.repo).join(", ");
  if (hits.length > 1) once(`${p.id} ${repos}`, `linear project ${JSON.stringify(String(p.name).slice(0, 100))} is claimed by ${repos}; its tickets need a repo: label or description line`);
  const hit = hits[0];
  if (!hit || hits.length > 1) return;
  knownIds.set(p.id, hit);
  if (hit.team && hit.team !== team) once(`${p.id} ${hit.repo} ${team}`, `linear project ${JSON.stringify(hit.project)} is claimed by ${hit.repo} for team ${hit.team}, but routes a ${team} ticket`);
  return hit.repo;
}

// A label inside a Linear label group is named `<group>:<name>`, so a `repo` group holding `owner/name` reads `repo:owner/name`.
const labelNames = (c: any): string[] => (c?.nodes ?? []).map((x: any) => (x.parent?.name ? `${x.parent.name}:${x.name}` : x.name));

export const LINEAR_ISSUES = `query($f: IssueFilter, $after: String) { issues(filter: $f, first: 100, after: $after) { nodes { id identifier title description url priority labels { nodes { name parent { name } } } project { id name } assignee { id name } } pageInfo { hasNextPage endCursor } } }`;
const LIST_PAGES = 10;
const FIELDS = "id identifier title description url priority updatedAt trashed state { name type } team { key } labels { nodes { name parent { name } } } project { id name } assignee { id name }";
export const LINEAR_CHANGED = `query($f: IssueFilter, $after: String) { issues(filter: $f, first: 100, after: $after, includeArchived: true, sort: [{ updatedAt: { order: Ascending } }]) { nodes { ${FIELDS} } pageInfo { hasNextPage endCursor } } }`;
export const LINEAR_COMMENTS = `query($f: CommentFilter, $after: String) { comments(filter: $f, first: 100, after: $after) { nodes { id body createdAt user { id email } issue { identifier } } pageInfo { hasNextPage endCursor } } }`;
// A change stamped just before the last one seen can show up in the listing after it, so each poll looks back this far.
const OVERLAP = 60_000;
const IDENTIFIER = /^[A-Z0-9]+-\d+$/;
const isOpen = (i: any) => !i.trashed && !["completed", "canceled", "duplicate"].includes(i.state?.type);

export function linearTicket(i: any): Ticket {
  const labels = labelNames(i.labels);
  const priority = [1, 2, 3, 4].includes(i.priority) ? i.priority : undefined;
  return { id: i.identifier, ref: i.id, externalId: i.identifier, title: i.title ?? "", body: i.description ?? "", url: i.url ?? "", labels, repo: ticketRepo(labels, i.description), priority };
}

async function graphql(io: Io, query: string, variables: object, mutate = false): Promise<any> {
  if (mutate) io.log(`${io.dry ? "dry: " : ""}linear ${/\{\s*(\w+)/.exec(query)?.[1]} ${JSON.stringify(variables)}`);
  if (mutate && io.dry) return {};
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new Error("LINEAR_API_KEY not set");
  const r = await io.fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: key },
    body: JSON.stringify({ query, variables }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error(`linear ${r.status}: ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
  return j.data;
}

/** The immutable id of the Linear user with `email`, which trust is keyed on. */
export async function linearUserId(io: Io, email: string) {
  const nodes: any[] = (await graphql(io, `query($e: String!) { users(filter: { email: { eqIgnoreCase: $e } }) { nodes { id } } }`, { e: email })).users?.nodes ?? [];
  if (nodes.length !== 1 || typeof nodes[0].id !== "string" || !nodes[0].id) throw new Error(`linear user ${email}: ${nodes.length} found, need exactly one`);
  return nodes[0].id as string;
}

export function linear(l: LinearSource, host: string, io: Io, defaultHost = false, repos: string[] = [], claims: () => Promise<ProjectClaim[]> = async () => []): FullTracker {
  const gql = (query: string, variables: object, mutate = false) => graphql(io, query, variables, mutate);
  let states: Map<string, string> | undefined;
  let teamId = "";
  const stateId = async (name: string) => {
    if (!states) {
      const nodes = (await gql(`query($t: String!) { workflowStates(filter: { team: { key: { eq: $t } } }) { nodes { id name team { id } } } }`, { t: l.team })).workflowStates.nodes;
      states = new Map(nodes.map((s: any) => [s.name, s.id]));
      teamId = nodes[0]?.team?.id ?? "";
    }
    const id = states!.get(name);
    if (!id) throw new Error(`linear state "${name}" not found in team ${l.team}`);
    return id;
  };
  let me: Promise<string> | undefined;
  const viewer = () =>
    (me ??= gql(`query { viewer { id } }`, {}).then((d) => {
      if (typeof d?.viewer?.id !== "string" || !d.viewer.id) throw new Error("linear viewer: no id");
      return d.viewer.id;
    }));
  const issueComments = async (t: Ticket, since: number, author: "email" | "id"): Promise<TicketComment[]> => {
    const q = `query($id: String!, $since: DateTimeOrDuration!, $after: String) { issue(id: $id) { comments(filter: { createdAt: { gt: $since } }, first: 100, after: $after) { nodes { id body createdAt user { ${author} } } pageInfo { hasNextPage endCursor } } } }`;
    const nodes: any[] = [];
    for (let page = 0, after: string | null = null; page < 20; page++) {
      const c: any = (await gql(q, { id: t.ref, since: new Date(since).toISOString(), after })).issue?.comments;
      nodes.push(...(c?.nodes ?? []));
      if (!c?.pageInfo?.hasNextPage) return nodes.map((c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.user?.[author] ?? undefined }));
      after = c.pageInfo.endCursor;
    }
    throw new Error(`linear comments: more than 2000 on ${t.id}`);
  };
  const unrouted = new WeakSet<Ticket>();
  const list = async (state: string, labels: string[], complete = false): Promise<Ticket[]> => {
    const filter = { team: { key: { eq: l.team } }, state: { name: { eq: state } }, and: labels.map((n) => ({ labels: { some: { name: { eq: n } } } })) };
    const all: any[] = [];
    let more = true;
    for (let page = 0, after: string | null = null; more && page < LIST_PAGES; page++) {
      const c: any = await gql(LINEAR_ISSUES, { f: filter, after }).then(
        (d) => d.issues,
        (e) => {
          if (complete || !page) throw e;
          io.log(`linear ${l.team} ${state}: page ${page + 1} failed, ${all.length} issues kept: ${e.message}`);
          return { nodes: [] };
        },
      );
      all.push(...c.nodes);
      more = !!c.pageInfo?.hasNextPage;
      after = c.pageInfo?.endCursor;
    }
    if (more) {
      const msg = `linear ${l.team} ${state}: ${all.length} issues listed, the rest unknown`;
      if (complete) throw new Error(msg);
      io.log(msg);
    }
    const nodes = all.filter((i: any) => /^[A-Z0-9]+-\d+$/.test(i.identifier));
    return Promise.all(
      nodes.map(async (i: any) => {
        const t = linearTicket(i);
        if (typeof i.assignee?.id === "string" && i.assignee.id !== (await viewer())) t.otherAssignee = String(i.assignee.name || i.assignee.id);
        if (t.repo === undefined && typeof i.project?.id === "string")
          t.repo = await claims().then(
            (c) => projectRepo(c, l.team, i.project, io.log),
            (e) => {
              if (complete) throw e;
              return void unrouted.add(t);
            },
          );
        return t;
      }),
    );
  };
  // A ready ticket naming no repo is routed by project claim, only where the repos' clones are (a local hub); undefined when the claims are unreadable.
  const seen = async (i: any, routes: () => Promise<ProjectClaim[] | undefined> = claims): Promise<Seen | undefined> => {
    const t = linearTicket(i);
    if (typeof i.assignee?.id === "string" && i.assignee.id !== (await viewer())) t.otherAssignee = String(i.assignee.name || i.assignee.id);
    const ready = isOpen(i) && i.state?.name === l.todo && hasLabel(t.labels, l.readyLabel) && !hasLabel(t.labels, l.needsHumanLabel) && !t.otherAssignee;
    if (ready && t.repo === undefined && typeof i.project?.id === "string") {
      const c = await routes();
      if (!c) return;
      t.repo = projectRepo(c, l.team, i.project, io.log);
    }
    t.repo = repos.find((r) => r.toLowerCase() === t.repo?.toLowerCase());
    return { ...t, externalId: i.identifier, state: !isOpen(i) ? "closed" : ready ? "ready" : "open" };
  };
  const note = (identifier: string, c: any) => ({ id: String(c.id), body: c.body ?? "", createdAt: c.createdAt ?? "", author: c.user?.email ?? undefined, authorId: c.user?.id ?? undefined, externalId: identifier });
  const pages = async (query: string, f: object) => {
    const all: any[] = [];
    for (let page = 0, after: string | null = null; page < LIST_PAGES; page++) {
      const c: any = Object.values(await gql(query, { f, after }))[0];
      all.push(...c.nodes);
      if (!c.pageInfo?.hasNextPage) return { all, more: false };
      after = c.pageInfo.endCursor;
    }
    return { all, more: true };
  };
  const comment = async (t: Ticket, body: string) => {
    const d = await gql(`mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }`, { i: { issueId: t.ref, body: `tender: ${body}` } }, true);
    if (!io.dry && !d.commentCreate?.success) throw new Error(`linear commentCreate: not successful for ${t.id}`);
  };
  const move = async (ref: string, state: string, more: object = {}, go?: () => void) => {
    const id = await stateId(state);
    go?.();
    const d = await gql(`mutation($id: String!, $i: IssueUpdateInput!) { issueUpdate(id: $id, input: $i) { success } }`, { id: ref, i: { stateId: id, ...more } }, true);
    if (!io.dry && !d.issueUpdate?.success) throw new Error(`linear issueUpdate: not successful for ${ref}`);
  };
  const create = async (input: object, go?: () => void): Promise<{ id: string; url: string }> => {
    const todo = await stateId(l.todo);
    go?.();
    const d = await gql(`mutation($i: IssueCreateInput!) { issueCreate(input: $i) { issue { id url } } }`, { i: { teamId, stateId: todo, ...input } }, true);
    if (io.dry) return { id: "", url: "" };
    const i = d.issueCreate?.issue;
    if (typeof i?.id !== "string" || !i.id) throw new Error("linear issueCreate: no id returned");
    return { id: i.id, url: i.url };
  };
  const labelId = async (name: string) => {
    const q = `query($n: String!, $t: String!) { issueLabels(filter: { name: { eqIgnoreCase: $n }, or: [{ team: { key: { eq: $t } } }, { team: { null: true } }] }) { nodes { id parent { name } } } }`;
    const nodes: any[] = (await gql(q, { n: name, t: l.team })).issueLabels.nodes;
    // A grouped label lists as `<group>:<name>`, which the label checks would not match.
    const id = nodes.find((x) => !x.parent)?.id;
    if (!id) throw new Error(`linear label "${name}" ${nodes.length ? "is inside a label group; use an ungrouped label" : `not found in team ${l.team} or the workspace`}`);
    return id as string;
  };
  const projectOf = async (name: string) => {
    const nodes: any[] = (await gql(`query($n: String!) { projects(filter: { name: { eqIgnoreCase: $n } }) { nodes { id } } }`, { n: name })).projects.nodes;
    if (nodes.length !== 1) throw new Error(`linear project ${JSON.stringify(name)}: ${nodes.length} found, need exactly one`);
    return nodes[0].id as string;
  };
  const addLabel = async (t: Ticket, name: string, go?: () => void | Promise<void>) => {
    const id = await labelId(name);
    await go?.();
    const d = await gql(`mutation($id: String!, $l: String!) { issueAddLabel(id: $id, labelId: $l) { success } }`, { id: t.ref, l: id }, true);
    if (!io.dry && !d.issueAddLabel?.success) throw new Error(`linear issueAddLabel: not successful for ${t.id}`);
  };
  const removeLabel = async (t: Ticket, name: string) => {
    const d = await gql(`mutation($id: String!, $l: String!) { issueRemoveLabel(id: $id, labelId: $l) { success } }`, { id: t.ref, l: await labelId(name) }, true);
    if (!io.dry && !d.issueRemoveLabel?.success) throw new Error(`linear issueRemoveLabel: not successful for ${t.id}`);
  };
  const hostLabel = `host:${host}`;
  const listMine = (state: string, labels: string[], complete = false) => defaultHost ? list(state, labels, complete).then((r) => r.filter((t) => ours(t, host, true))) : list(state, [...labels, hostLabel], complete);
  return {
    globalIds: true,
    restartHint: () => `move it to ${l.todo}`,
    describe: () => `linear ${l.team}`,
    // Unrouted: some repo's claims could not be read, so the ticket waits rather than start elsewhere or be rejected.
    listReady: async () => (await listMine(l.todo, [l.readyLabel])).filter((t) => !hasLabel(t.labels, l.needsHumanLabel) && !unrouted.has(t)),
    listInProgress: () => listMine(l.inProgress, [l.readyLabel]),
    listInReview: async (complete) => [
      ...(await listMine(l.inReview, [l.readyLabel], complete)),
      ...(l.readyToMerge ? (await listMine(l.readyToMerge, [l.readyLabel], complete)).map((t) => ({ ...t, readyToMerge: true })) : []),
    ],
    async closed(id) {
      const i = (
        await gql(`query($id: String!) { issue(id: $id) { trashed state { name type } } }`, { id }).catch((e) => Promise.reject(/Entity not found/.test(e.message) ? new Kept(e.message, `${id}: ${e.message}`) : e))
      ).issue;
      if (i?.trashed) return "deleted";
      // The schema makes `issue` non-null, so a response without one is malformed, never proof of deletion.
      if (!i) return "canceled";
      const st = i.state;
      return st?.type === "canceled" || st?.type === "duplicate" ? "canceled" : l.done.includes(st?.name) ? "done" : undefined;
    },
    async claim(t, by = host) {
      await move(t.ref, l.inProgress, { assigneeId: await viewer() });
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up on ${by}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, note, go) {
      await move(t.ref, l.inReview, {}, go);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    ...(l.readyToMerge && {
      async toReadyToMerge(t: Ticket, note: string) {
        await move(t.ref, l.readyToMerge!);
        await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
      },
    }),
    done: (t) => move(t.ref, l.done[0]!),
    park: (t, go, label = l.needsHumanLabel) => addLabel(t, label, go),
    parked: async (t) =>
      hasLabel(labelNames((await gql(`query($id: String!) { issue(id: $id) { labels { nodes { name parent { name } } } } }`, { id: t.ref })).issue?.labels), l.needsHumanLabel),
    comment,
    // Callers treat the list as complete, so past 20 pages it throws rather than return part of it.
    comments: (t, since) => issueComments(t, since, "email"),
    ownComments: async (t, since) => {
      const me = await viewer();
      return (await issueComments(t, since, "id")).filter((c) => c.author === me);
    },
    createPhase: async (parent, title, description, go) => (await create({ parentId: parent.ref, title, description }, go)).id,
    async createTicket(_from, title, description, go) {
      const { url } = await create({ title, description }, go);
      if (io.dry) return url;
      if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url)) throw new Error("linear issueCreate: no url returned");
      return url;
    },
    async fileTicket(target, title, description, labels) {
      const project = (target.config as LinearRepo | undefined)?.project;
      const projectId = project === undefined ? undefined : await projectOf(project);
      const labelIds = await Promise.all(labels.map(labelId));
      return (await create({ title, description, ...(projectId && { projectId }), ...(labelIds.length && { labelIds }) })).url;
    },
    async findMarker(_target, marker) {
      const q = `query($t: String!, $m: String!) { issues(filter: { team: { key: { eq: $t } }, description: { contains: $m } }, first: 100, includeArchived: true) { nodes { url description } pageInfo { hasNextPage } } }`;
      const { nodes, pageInfo } = (await gql(q, { t: l.team, m: marker })).issues;
      const url = nodes.find((i: any) => typeof i.description === "string" && hasMarker(i.description, marker))?.url;
      if (!url && pageInfo?.hasNextPage) throw new Error(`linear: over 100 issues mention ${marker}, none exactly; cannot rule out a duplicate`);
      return url;
    },
    // Label first: a ticket back in Todo that still had it could be claimed before the removal lands.
    async reopen(t) {
      await removeLabel(t, l.readyLabel);
      await move(t.ref, l.todo);
    },
    async view(t) {
      const i = (await gql(`query($id: String!) { issue(id: $id) { title description trashed state { type } labels { nodes { name parent { name } } } } }`, { id: t.ref })).issue;
      if (!i) throw new Error(`linear issue ${t.id} not found`);
      return { title: String(i.title ?? ""), body: String(i.description ?? ""), labels: labelNames(i.labels), open: isOpen(i) };
    },
    // By state type, not this source's done names, so a blocker in another team counts too.
    async blockers(t) {
      const q = `query($id: String!) { issue(id: $id) { inverseRelations(first: 50) { nodes { type issue { identifier trashed state { type } } } pageInfo { hasNextPage } } } }`;
      const r = (await gql(q, { id: t.ref })).issue?.inverseRelations;
      if (!Array.isArray(r?.nodes) || r.pageInfo?.hasNextPage !== false) throw new Error(`linear blockers of ${t.id}: unreadable or more than 50`);
      const bs = r.nodes.filter((n: any) => !n || n.type === "blocks");
      if (bs.some((n: any) => !n?.issue)) throw new Error(`linear blockers of ${t.id}: a blocker is unreadable`);
      return bs.filter((n: any) => isOpen(n.issue)).map((n: any) => String(n.issue.identifier));
    },
    async addLabels(t, labels) {
      for (const x of labels) await addLabel(t, x);
    },
    listPhases: async (parent) =>
      (await gql(`query($id: String!) { issue(id: $id) { children(first: 100) { nodes { id title description } } } }`, { id: parent.ref })).issue.children.nodes.map((i: any) => ({ ref: i.id, title: i.title, body: String(i.description ?? "") })),
    setPhase: (_parent, ref, status) => move(ref, status === "done" ? l.done[0]! : l.inProgress),
    verifyWebhook: async (req) => signed(process.env.LINEAR_WEBHOOK_SECRET, await req.clone().text(), req.headers.get("linear-signature")),
    // Linear keys attachments by issue and URL, so a repeat updates the first.
    async linkPr(t, url) {
      const d = await gql(`mutation($i: AttachmentCreateInput!) { attachmentCreate(input: $i) { success } }`, { i: { issueId: t.ref, url, title: "Pull request" } }, true);
      if (!io.dry && !d.attachmentCreate?.success) throw new Error(`linear attachmentCreate: not successful for ${t.id}`);
    },
    async changes(cursor) {
      const team = { key: { eq: l.team } };
      const start = new Date().toISOString();
      const from = cursor && new Date(Date.parse(cursor) - OVERLAP).toISOString();
      try {
        // The first poll lists open tickets only; comments start with the second.
        const issues = await pages(LINEAR_CHANGED, from ? { team, updatedAt: { gt: from } } : { team, state: { type: { nin: ["completed", "canceled", "duplicate"] } } });
        const notes = from ? await pages(LINEAR_COMMENTS, { createdAt: { gt: from }, issue: { team } }) : { all: [], more: false };
        if (notes.more) io.log(`linear ${l.team}: over ${notes.all.length} new comments, the older ones skipped`);
        let read: Promise<ProjectClaim[] | undefined> | undefined;
        const routes = () => (read ??= claims().catch(() => undefined));
        const valid = issues.all.filter((i) => IDENTIFIER.test(i.identifier));
        const listed = await Promise.all(valid.map((i) => seen(i, routes)));
        const tickets = listed.filter((t) => t !== undefined);
        // Issues come oldest change first, so a listing cut short resumes after its last one; comments come newest first.
        const comments = notes.all.filter((c) => IDENTIFIER.test(c.issue?.identifier ?? "")).map((c) => note(c.issue.identifier, c)).reverse();
        const last = [...issues.all.map((i) => String(i.updatedAt ?? "")), ...(issues.more ? [] : notes.all.map((c) => String(c.createdAt ?? "")))].sort().at(-1);
        // A deferred ticket holds the cursor, or on a first poll starts one at it, so the next poll lists it again; the rest replay harmlessly.
        const next = tickets.length < listed.length ? cursor || String(valid[listed.indexOf(undefined)]!.updatedAt ?? "") : last && !(cursor! >= last) ? last : cursor || start;
        if (issues.more && cursor && !(next > cursor)) io.log(`linear ${l.team}: stuck at ${cursor}: ${issues.all.length} changed issues listed, the page limit, and the cursor stayed put; later changes wait`);
        return { tickets, comments, cursor: next };
      } catch (e) {
        io.log(`linear ${l.team}: changes skipped: ${(e as Error).message}`);
        return { tickets: [], comments: [], cursor: cursor ?? "" };
      }
    },
    async webhook(req) {
      const p = await req.json();
      const issueId = p?.type === "Issue" ? p.data?.id : p?.type === "Comment" ? p.data?.issueId : undefined;
      const c = p?.type === "Comment" && p.action === "create" ? p.data : undefined;
      const changes = async (): Promise<Changes> => {
        if (typeof issueId !== "string" || !issueId) return { tickets: [], comments: [] };
        // Read fresh, so a late delivery cannot roll the ticket back; a deleted one answers 200, since Linear disables a hook that keeps failing.
        const i = (await gql(`query($id: String!) { issue(id: $id) { ${FIELDS} } }`, { id: issueId }).catch((e) => (/Entity not found/.test(e.message) ? {} : Promise.reject(e)))).issue;
        if (i?.team?.key !== l.team || !IDENTIFIER.test(i.identifier)) return { tickets: [], comments: [] };
        const t = await seen(i);
        return { tickets: t ? [t] : [], comments: c ? [note(i.identifier, { ...c, user: { id: c.userId ?? c.user?.id, email: c.user?.email } })] : [] };
      };
      return { delivery: req.headers.get("linear-delivery") ?? "", changes };
    },
  };
}

const issueUrl = /^https:\/\/linear\.app\/[\w-]+\/issue\/([A-Z0-9]+-\d+)(?:\/[\w-]*)?$/;
const keyTicket = (key: string, url = "", repo?: string): Ticket => ({ id: key, ref: key, externalId: key, title: "", body: "", url, repo });
const teamOf = (key: string) => (IDENTIFIER.test(key) ? key.slice(0, key.lastIndexOf("-")) : undefined);

// Percent-escape runs decoded as UTF-8 until stable, NFKC, default-ignorables dropped, ideographic dots as `.`.
const normalized = (w: string) => {
  for (let p = ""; p !== w; ) [p, w] = [w, w.replace(/(?:%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } })];
  return w.normalize("NFKC").replace(/\p{DI}/gu, "").replace(/[\u3002\uff0e\uff61]/g, ".");
};
const host = (u: string) => { try { return new URL(u).hostname; } catch { return ""; } };
const linearLink = (w: string) =>
  /linear\.app/i.test(normalized(w)) ||
  [w, ...[...w.matchAll(/http/gi)].map((m) => w.slice(m.index))].some((c) => [host(c), host(`https://${c}`)].some((h) => h.endsWith("linear.app")));

export const linearAdapter: Adapter<LinearSource> = {
  apiVersion: 1,
  system: "linear",
  parse: parseLinear,
  parseRepo: parseLinearRepo,
  make: (s, c) => linear(s, c.host, c.io, c.defaultHost, c.repos, async () => (await c.repoTargets()).map(({ repo, target }) => ({ repo, ...(target as LinearRepo) }))),
  // Linear takes an identifier wherever it takes an issue id.
  ticket: (s, externalId) => (linearAdapter.ownsId(externalId, s) ? keyTicket(externalId) : undefined),
  ownsId: (id, s) => teamOf(id) !== undefined && (!s || teamOf(id) === s.team),
  issuePath: /^\/[\w.-]+\/issue\/[A-Za-z0-9]+-\d+(?:\/[\w-]*)?$/,
  fromUrl(_s, url, repo) {
    const key = issueUrl.exec(url)?.[1];
    return key ? keyTicket(key, url, repo) : undefined;
  },
  label: (t) => t.id,
  // Linear turns its profile URLs into mentions, so a word that resolves to linear.app is replaced whole (never decoded, which could reintroduce controls).
  escape: (text) => text.replace(/\S+/g, (w) => (linearLink(w) ? "[linear[.]app link removed]" : w)),
  repoHint: "have exactly one repo claim it under `tracker.linear` in .tender/config.yaml",
  files: (s, target) => (target as LinearRepo).team === undefined || (target as LinearRepo).team === s.team,
  user: { normalize: (id) => id.toLowerCase(), lookup: linearUserId },
  secretEnv: ["LINEAR_API_KEY", "LINEAR_WEBHOOK_SECRET"],
};
