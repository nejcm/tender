import type { Check, Io, Seen, Ticket, TicketComment, FullTracker } from "../types";
import { hasLabel, hasMarker, Kept, nonEmpty } from "../util";
import type { Adapter, SourceBase } from "./adapter";
import { listIn, type Marked, markOwn, restJson, ticketRepo } from "./shared";

export type JiraSource = SourceBase & {
  tracker: "jira";
  /** The Jira Cloud site, e.g. https://acme.atlassian.net. */
  site: string;
  project: string;
  todo: string;
  inProgress: string;
  inReview: string;
  /** Unset: tickets stay In Review. */
  readyToMerge?: string;
  done: string[];
  issueType: string;
};

export function parseJira(r: Record<string, any>, at: string, check: Check) {
  const s = { site: r.site, project: r.project, todo: r.todo === undefined ? "To Do" : r.todo, inProgress: r.inProgress === undefined ? "In Progress" : r.inProgress, inReview: r.inReview === undefined ? "In Review" : r.inReview, readyToMerge: r.readyToMerge, done: r.done === undefined ? ["Done"] : r.done, issueType: r.issueType === undefined ? "Task" : r.issueType };
  for (const k of ["todo", "inProgress", "inReview", "issueType"] as const) check(nonEmpty(s[k]), `${at}.${k}: non-empty string`);
  check(s.readyToMerge === undefined || nonEmpty(s.readyToMerge), `${at}.readyToMerge: non-empty string`);
  check(Array.isArray(s.done) && s.done.length > 0 && s.done.every(nonEmpty), `${at}.done: non-empty string array`);
  check(typeof s.site === "string" && /^https:\/\/[A-Za-z0-9.-]+$/.test(s.site), `${at}.site: the Jira site, e.g. https://acme.atlassian.net`);
  // Issue keys become ticket ids, which allow no underscore.
  check(typeof s.project === "string" && /^[A-Z][A-Z0-9]+$/.test(s.project), `${at}.project: Jira project key without underscores, e.g. ENG`);
  return s;
}

export const JIRA_FIELDS = ["summary", "description", "labels", "status", "assignee", "priority", "updated", "creator"];
const LIST_PAGES = 10;
// JQL takes the window relative to now on the hub's clock, so the look-back also covers skew against Jira's.
const OVERLAP = 5 * 60_000;
const COMMENT_PAGES = 20;
const KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const PRIORITY: Record<string, number> = { highest: 1, high: 2, medium: 3, low: 4, lowest: 4 };
const isDone = (i: any) => i?.fields?.status?.statusCategory?.key === "done";
const iso = (s: unknown) => {
  const t = Date.parse(String(s ?? ""));
  return Number.isNaN(t) ? "" : new Date(t).toISOString();
};
const jql = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();

function auth(io: Io, mutate: boolean) {
  const user = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  if (!(mutate && io.dry) && (!user || !token)) throw new Error("JIRA_EMAIL and JIRA_API_TOKEN must be set");
  return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
}

function rest(io: Io, site: string, method: string, path: string, body?: object, mutate = method !== "GET"): Promise<any> {
  const headers = { Accept: "application/json", "Content-Type": "application/json", Authorization: auth(io, mutate) };
  return restJson(io, "jira", `${site}/rest/api/2/`, path, { method, headers, body }, mutate);
}

const refusesLabels = (e: { response?: { status: number; text: string } }) => {
  try {
    const errors = e.response?.status === 400 && JSON.parse(e.response.text)?.errors;
    return !!errors && typeof errors === "object" && Object.hasOwn(errors, "labels");
  } catch {
    return false;
  }
};

export function jira(l: JiraSource, io: Io, repos: string[] = []): FullTracker {
  const api = (method: string, path: string, body?: object, mutate?: boolean) => rest(io, l.site, method, path, body, mutate);
  const issue = (key: string) => `issue/${encodeURIComponent(key)}`;
  const url = (key: string) => browse(l, key);
  let me: Promise<string> | undefined;
  // A failed lookup is dropped, so the next call asks again.
  const viewer = () =>
    (me ??= api("GET", "myself").then(
      (d) => {
        if (!nonEmpty(d?.accountId)) throw new Error("jira myself: no accountId");
        return d.accountId as string;
      },
      (e) => {
        me = undefined;
        throw e;
      },
    ));
  const search = async (q: string, fields = JIRA_FIELDS) => {
    const all: any[] = [];
    for (let page = 0, next: string | undefined; page < LIST_PAGES; page++) {
      const r = await api("POST", "search/jql", { jql: q, fields, maxResults: 100, ...(next && { nextPageToken: next }) }, false);
      all.push(...listIn(r, "issues", `jira ${l.project}`));
      if (!r.nextPageToken) return { all, more: false };
      next = r.nextPageToken;
    }
    return { all, more: true };
  };
  const ticket = async (i: any): Promise<Ticket> => {
    const f = i.fields ?? {};
    const labels: string[] = Array.isArray(f.labels) ? f.labels.map(String) : [];
    const t: Ticket = { id: i.key, ref: i.key, externalId: i.key, title: String(f.summary ?? ""), body: String(f.description ?? ""), url: url(i.key), labels, repo: ticketRepo(labels, f.description), priority: PRIORITY[String(f.priority?.name).toLowerCase()], authorId: nonEmpty(f.creator?.accountId) ? f.creator.accountId : undefined };
    if (nonEmpty(f.assignee?.accountId) && f.assignee.accountId !== (await viewer())) t.otherAssignee = String(f.assignee.displayName || f.assignee.accountId);
    return t;
  };
  const endOf = (i: any) => (!isDone(i) ? undefined : l.done.some((d) => same(i.fields.status.name, d)) ? "done" : "canceled");
  // The hub routes a ticket only by its own repo: label or line, matched to an allowlisted repo.
  const seen = async (i: any): Promise<Seen> => {
    const t = await ticket(i);
    t.repo = repos.find((r) => same(r, t.repo ?? ""));
    const mine = nonEmpty(i.fields?.assignee?.accountId) && !t.otherAssignee;
    const ready = same(i.fields?.status?.name, l.todo) && (hasLabel(t.labels, l.readyLabel) || mine) && !hasLabel(t.labels, l.needsHumanLabel) && !t.otherAssignee;
    return { ...t, externalId: i.key, state: isDone(i) ? "closed" : ready ? "ready" : "open", completed: endOf(i) === "done" };
  };
  const comment = async (t: Ticket, body: string) => void (await api("POST", `${issue(t.ref)}/comment`, { body: `tender: ${body}` }));
  // Callers treat the list as complete, so past 20 pages it throws rather than return part of it.
  // Newest first, so a read stops at the first comment not after `since`.
  const comments = async (t: Ticket, since = 0, max = COMMENT_PAGES): Promise<(TicketComment & { externalId: string })[]> => {
    const all: any[] = [];
    for (let page = 0; page < max; page++) {
      const r = await api("GET", `${issue(t.ref)}/comment?orderBy=-created&maxResults=100&startAt=${all.length}`);
      const cs = listIn(r, "comments", `jira comments of ${t.id}`);
      all.push(...cs);
      const old = (c: any) => Date.parse(c.created) <= since;
      if (!cs.length || all.length >= (r.total ?? 0) || cs.some(old))
        return all
          .filter((c) => !old(c))
          .map((c) => ({ id: String(c.id), body: String(c.body ?? ""), createdAt: iso(c.created), author: c.author?.displayName ?? c.author?.emailAddress ?? undefined, authorId: c.author?.accountId ?? undefined, altered: (c.updateAuthor && c.updateAuthor.accountId !== c.author?.accountId) || undefined, externalId: t.ref }))
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    }
    throw new Error(`jira comments: more than ${max * 100} on ${t.id}`);
  };
  // Jira moves an issue only along its workflow, so the target status is reached through the transition that leads to it.
  const move = async (key: string, status: string, go?: () => void | Promise<void>) => {
    const i = await api("GET", `${issue(key)}?fields=status&expand=transitions`);
    await go?.();
    if (same(i.fields?.status?.name, status)) return;
    const to = (i.transitions ?? []).find((x: any) => same(x.to?.name, status));
    if (!to) throw new Error(`jira ${key}: no transition to "${status}"`);
    await api("POST", `${issue(key)}/transitions`, { transition: { id: String(to.id) } });
  };
  const labels = (key: string, op: "add" | "remove", names: string[]) => api("PUT", issue(key), { update: { labels: names.map((n) => ({ [op]: n })) } }).then(() => {});
  const subtaskType = async () => {
    const t = ((await api("GET", `project/${l.project}`)).issueTypes ?? []).find((x: any) => x.subtask === true);
    if (!t) throw new Error(`jira project ${l.project}: no subtask issue type`);
    return { id: String(t.id) };
  };
  const create = async (fields: object, subtask = false, go?: () => void): Promise<string> => {
    const issuetype = subtask ? await subtaskType() : { name: l.issueType };
    auth(io, true);
    go?.();
    const d = await api("POST", "issue", { fields: { project: { key: l.project }, issuetype, ...fields } });
    if (io.dry) return "";
    if (!nonEmpty(d?.key) || !KEY.test(d.key)) throw new Error("jira create: no issue key returned");
    return d.key;
  };
  const fields = async (t: Ticket, names: string) => (await api("GET", `${issue(t.ref)}?fields=${names}`)).fields ?? {};
  // Text search drops punctuation, so it looks for the marker's words and then checks for the exact line.
  const markerTickets: Marked = async (_target, marker) => {
    const words = marker.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const { all, more } = await search(`project = ${l.project} AND description ~ ${jql(`"${words}"`)}`, ["description", "creator"]);
    const exact = all.filter((i) => typeof i.fields?.description === "string" && hasMarker(i.fields.description, marker));
    return markOwn(exact.map((i) => ({ url: url(i.key), body: i.fields.description, by: i.fields.creator?.accountId })), viewer, more && `jira: over ${all.length} issues mention ${marker}`);
  };
  return {
    describe: () => `jira ${l.project}`,
    // Jira answers 404 for a deleted issue and for one out of reach alike, so neither counts as deleted.
    async closed(id) {
      const i = await api("GET", `${issue(id)}?fields=status`).catch((e) => Promise.reject(/^jira 404:/.test(e.message) ? new Kept(e.message, `${id}: ${e.message}`) : e));
      return endOf(i);
    },
    async claim(t, by) {
      await api("PUT", `${issue(t.ref)}/assignee`, { accountId: await viewer() });
      await move(t.ref, l.inProgress);
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up${by ? ` on ${by}` : ""}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, note, go) {
      await move(t.ref, l.inReview, go);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    ...(l.readyToMerge && {
      async toReadyToMerge(t: Ticket, note: string, go?: () => void | Promise<void>) {
        await move(t.ref, l.readyToMerge!, go);
        await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
      },
    }),
    done: (t) => move(t.ref, l.done[0]!),
    async park(t, go, label = l.needsHumanLabel) {
      await go?.();
      await labels(t.ref, "add", [label]);
    },
    parked: async (t) => hasLabel((await fields(t, "labels")).labels, l.needsHumanLabel),
    comment,
    comments,
    async ownComments(t, since) {
      const me = await viewer();
      return (await comments(t, since)).filter((c) => c.authorId === me);
    },
    createPhase: (parent, title, description, go) => create({ summary: title, description, parent: { key: parent.ref } }, true, go),
    async createTicket(_from, title, description, go, label) {
      const fields = { summary: title, description };
      if (label && /\s/.test(label)) io.log(`jira label ${JSON.stringify(label)} has a space; filed without it`);
      if (!label || /\s/.test(label)) return url(await create(fields, false, go));
      const key = await create({ ...fields, labels: [label] }, false, go).catch((e) => {
        if (!refusesLabels(e)) throw e;
        io.log(`jira ${l.project}: the create refused its labels (${e.message}); retrying without the label`);
        return create(fields, false, go);
      });
      return url(key);
    },
    fileTicket: async (_target, title, description, ls, go) => url(await create({ summary: title, description, ...(ls.length && { labels: ls }) }, false, go)),
    markerTickets,
    findMarker: async (target, marker) => (await markerTickets(target, marker))[0]?.url,
    // Label and bot assignee first: a ticket back in To Do with either could be claimed before the removal lands.
    async reopen(t) {
      await labels(t.ref, "remove", [l.readyLabel]);
      await api("PUT", `${issue(t.ref)}/assignee`, { accountId: null });
      await move(t.ref, l.todo);
    },
    async view(t) {
      const i = await api("GET", `${issue(t.ref)}?fields=summary,description,labels,status,creator`);
      return { title: String(i.fields?.summary ?? ""), body: String(i.fields?.description ?? ""), labels: (i.fields?.labels ?? []).map(String), open: !isDone(i), authorId: nonEmpty(i.fields?.creator?.accountId) ? i.fields.creator.accountId : undefined };
    },
    // On the blocked issue, a Blocks link names its blocker as the inward issue.
    async blockers(t) {
      const links = (await fields(t, "issuelinks")).issuelinks;
      if (!Array.isArray(links)) throw new Error(`jira blockers of ${t.id}: unreadable`);
      const bs = links.filter((x: any) => x?.type?.name === "Blocks" && x.inwardIssue);
      if (bs.some((x: any) => !x.inwardIssue.fields?.status?.statusCategory)) throw new Error(`jira blockers of ${t.id}: a blocker is unreadable`);
      return bs.filter((x: any) => !isDone(x.inwardIssue)).map((x: any) => String(x.inwardIssue.key));
    },
    addLabels: (t, ls) => labels(t.ref, "add", ls),
    removeLabels: (t, ls) => labels(t.ref, "remove", ls),
    listPhases: async (parent) => (await search(`parent = ${jql(parent.ref)} ORDER BY key`, ["summary", "description"])).all.map((i) => ({ ref: String(i.key), title: String(i.fields?.summary ?? ""), body: String(i.fields?.description ?? "") })),
    setPhase: (_parent, ref, status) => move(ref, status === "done" ? l.done[0]! : l.inProgress),
    // A remote link with the same global id is updated, not added again.
    linkPr: async (t, u) => void (await api("POST", `${issue(t.ref)}/remotelink`, { globalId: u, object: { url: u, title: "Pull request" } })),
    async changes(cursor) {
      const start = new Date().toISOString();
      const from = cursor ? Date.parse(cursor) - OVERLAP : undefined;
      try {
        // The first poll lists open tickets only; comments start with the second.
        const window = from === undefined ? "statusCategory != Done" : `updated >= -${Math.max(1, Math.ceil((Date.now() - from) / 60_000))}m`;
        const { all, more } = await search(`project = ${l.project} AND ${window} ORDER BY updated ASC`);
        const issues = all.filter((i) => KEY.test(i.key));
        const tickets = await Promise.all(issues.map(seen));
        // A new comment bumps its issue's `updated`, so only listed issues can have one.
        const notes = from === undefined ? [] : (await Promise.all(tickets.map((t) => comments(t, from, Infinity)))).flat();
        if (more) io.log(`jira ${l.project}: ${issues.length} changed issues listed, the rest next poll`);
        // Issues come oldest change first, so a listing cut short resumes after its last one.
        const last = issues.map((i) => iso(i.fields?.updated)).sort().at(-1);
        return { tickets, comments: notes, cursor: last && !(cursor! >= last) ? last : cursor || start };
      } catch (e) {
        io.log(`jira ${l.project}: changes skipped: ${(e as Error).message}`);
        return { tickets: [], comments: [], cursor: cursor ?? "", failed: true };
      }
    },
  };
}

const browse = (s: JiraSource, key: string) => key && `${s.site}/browse/${key}`;
const keyTicket = (key: string, url = "", repo?: string): Ticket => ({ id: key, ref: key, externalId: key, title: "", body: "", url, repo });
const projectOf = (key: string) => (KEY.test(key) ? key.slice(0, key.lastIndexOf("-")) : undefined);

export const jiraAdapter: Adapter<JiraSource> = {
  apiVersion: 1,
  system: "jira",
  parse: parseJira,
  make: (s, c) => jira(s, c.io, c.repos),
  ticket: (s, externalId) => (jiraAdapter.ownsId(externalId, s) ? keyTicket(externalId, browse(s, externalId)) : undefined),
  ownsId: (id, s) => projectOf(id) !== undefined && (!s || projectOf(id) === s.project),
  issuePath: /^\/(?:[\w.-]+\/)*browse\/[A-Z][A-Z0-9_]*-\d+$/,
  fromUrl(s, url, repo) {
    const key = url.startsWith(`${s.site}/browse/`) ? url.slice(s.site.length + 8) : "";
    return jiraAdapter.ownsId(key, s) ? keyTicket(key, url, repo) : undefined;
  },
  label: (t) => t.id,
  site: (s) => s.site,
  // Jira renders `[~accountid:<id>]` as a mention.
  escape: (text) => text.replace(/\[(?=~)/g, "[\u200b"),
  user: {
    normalize: (id) => id.toLowerCase(),
    async lookup(_io, accountId) {
      if (!/^[\w:-]{1,128}$/.test(accountId)) throw new Error("a jira user is its accountId, e.g. 5b10ac8d82e05b22cc7d4ef5");
      return accountId;
    },
  },
  secretEnv: ["JIRA_EMAIL", "JIRA_API_TOKEN"],
};
