import type { Changes, Check, Io, Seen, Ticket, TicketComment, With } from "../../types";
import { hasLabel, hasMarker, Kept, nonEmpty, signed } from "../../util";
import type { Adapter, SourceBase } from "../adapter";
import { listIn, type Marked, markOwn, newPlaces, restJson, ticketRepo } from "../shared";

export type PlaneSource = SourceBase & {
  tracker: "plane";
  /** The self-hosted instance's origin, e.g. https://plane.acme.internal. */
  baseUrl: string;
  workspace: string;
  /** The project identifier, e.g. ENG. */
  project: string;
  todo: string;
  inProgress: string;
  inReview: string;
  /** Unset: tickets stay In Review. */
  readyToMerge?: string;
  done: string[];
};

export function parsePlane(r: Record<string, any>, at: string, check: Check) {
  const s = { baseUrl: r.baseUrl, workspace: r.workspace, project: r.project, todo: r.todo === undefined ? "Todo" : r.todo, inProgress: r.inProgress === undefined ? "In Progress" : r.inProgress, inReview: r.inReview === undefined ? "In Review" : r.inReview, readyToMerge: r.readyToMerge, done: r.done === undefined ? ["Done"] : r.done };
  for (const k of ["todo", "inProgress", "inReview"] as const) check(nonEmpty(s[k]), `${at}.${k}: non-empty string`);
  check(s.readyToMerge === undefined || nonEmpty(s.readyToMerge), `${at}.readyToMerge: non-empty string`);
  check(Array.isArray(s.done) && s.done.length > 0 && s.done.every(nonEmpty), `${at}.done: non-empty string array`);
  check(typeof s.baseUrl === "string" && /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/localhost)(:\d{1,5})?$/.test(s.baseUrl), `${at}.baseUrl: the Plane instance's origin, e.g. https://plane.acme.internal (http only for localhost)`);
  check(typeof s.workspace === "string" && /^[\w-]+$/.test(s.workspace), `${at}.workspace: the Plane workspace slug, e.g. acme`);
  check(typeof s.project === "string" && /^[A-Z][A-Z0-9]*$/.test(s.project), `${at}.project: Plane project identifier, e.g. ENG`);
  return s;
}

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIORITY: Record<string, number> = { urgent: 1, high: 2, medium: 3, low: 4 };
const EXPAND = "expand=state,labels,assignees";
const LIST_PAGES = 10;
// A poll looks back this far past its cursor, for an item that becomes visible after a newer one; a 19 s lag was seen, and the cursor's pairs make the re-listing cheap.
const POLL_OVERLAP = 60_000;
// A comment bumps its item's `updated_at` from Plane's Celery activity job, so the bump can land well after the comment; a backed-up worker queue takes minutes.
const COMMENT_LAG = 5 * 60_000;
const EPOCH = "1970-01-01T00:00:00.000000Z";
const COMMENT_PAGES = 20;
// Sortable to the microsecond, as Plane stamps; Date keeps only milliseconds.
const micros = (s: string) => Date.parse(s) * 1000 + Number((/\.\d{3}(\d{0,3})/.exec(s)?.[1] ?? "").padEnd(3, "0"));
const isOpen = (i: any) => !["completed", "cancelled"].includes(i?.state?.group);
const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
const iso = (s: unknown) => {
  const t = Date.parse(String(s ?? ""));
  return Number.isNaN(t) ? "" : new Date(t).toISOString();
};
const creator = (i: any) => (typeof i.created_by === "string" ? i.created_by : undefined);
// Plane's own answer for a work item that is deleted or archived; an unknown route answers "Page not found." instead.
const gone = (e: Error) => /^plane 404: .*does not exist/.test(e.message);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const paragraphs = (text: string) => text.split(/\n[ \t]*\n/).filter((p) => p.trim()).map((p) => `<p>${esc(p.trim()).replace(/\n/g, "<br>")}</p>`).join("");
export function toHtml(md: string) {
  const parts: string[] = [];
  let at = 0;
  // An unclosed fence runs to the end, so no later one is tried, and stays text.
  for (const m of md.matchAll(/^```[^\n]*(?:\n([\s\S]*?)^```[ \t]*$|[\s\S]*)/gm)) {
    if (m[1] === undefined) break;
    parts.push(paragraphs(md.slice(at, m.index)), `<pre><code>${esc(m[1].replace(/\n$/, ""))}</code></pre>`);
    at = m.index + m[0].length;
  }
  return [...parts, paragraphs(md.slice(at))].join("");
}
const point = (n: number) => (n <= 0x10ffff ? String.fromCodePoint(n) : "\ufffd");
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const toText = (html: unknown) =>
  String(html ?? "")
    .replace(/<br\s*\/?>|<\/(?:li|div|tr)>/gi, "\n")
    .replace(/<\/(?:p|h[1-6]|pre|blockquote|ul|ol)>/gi, "\n\n")
    .replace(/<[^>]*(>?)/g, (all, end: string) => (end ? "" : all))
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => (e[0] === "#" ? point(Number(e[1] === "x" || e[1] === "X" ? `0${e.slice(1)}` : e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m)))
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

async function rest(io: Io, base: string, method: string, path: string, body?: object): Promise<any> {
  const key = process.env.PLANE_API_KEY;
  if (!(method !== "GET" && io.dry) && !key) throw new Error("PLANE_API_KEY must be set");
  const headers = { Accept: "application/json", "Content-Type": "application/json", "X-API-Key": key ?? "" };
  return restJson(io, "plane", `${base}/api/v1/`, path, { method, headers, body }).catch((e: Error) =>
    Promise.reject(/^plane 404: .*Page not found/.test(e.message) ? new Error(`plane ${method} ${path.split("?")[0]}: no such route on this instance; tender is tested against Plane v1.5.1`) : e),
  );
}

// A lookup that is asked again after it fails.
const cached = <T>(f: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  const get = () =>
    (p ??= f().catch((e) => {
      p = undefined;
      throw e;
    }));
  return Object.assign(get, { drop: () => void (p = undefined) });
};

export function plane(l: PlaneSource, io: Io, repos: string[] = []): With<"ownComments" | "createTicket" | "blockers" | "fileTicket" | "findMarker" | "reopen" | "addLabels" | "removeLabels" | "linkPr"> {
  const api = (method: string, path: string, body?: object) => rest(io, l.baseUrl, method, path, body);
  const ws = `workspaces/${l.workspace}/`;
  const url = (key: string) => browse(l, key);
  const key = (i: any) => `${l.project}-${i.sequence_id}`;
  const projectId = cached(async () => {
    const p = listIn(await api("GET", `${ws}projects/?per_page=1000`), "results", "plane projects").find((x: any) => x?.identifier === l.project);
    if (!nonEmpty(p?.id)) throw new Error(`plane: no project ${l.project} in workspace ${l.workspace}`);
    return p.id as string;
  });
  const proj = async () => `${ws}projects/${await projectId()}/`;
  const me = cached(async () => {
    const d = await api("GET", "users/me/");
    if (!nonEmpty(d?.id)) throw new Error("plane users/me: no id");
    return d.id as string;
  });
  const states = cached(async () => {
    const all = listIn(await api("GET", `${await proj()}states/?per_page=1000`), "results", "plane states");
    const named = (n: string) => all.find((s) => same(s?.name, n))?.id as string | undefined;
    const missing = [l.todo, l.inProgress, l.inReview, l.readyToMerge, ...l.done].filter((n): n is string => n !== undefined && !named(n));
    if (missing.length) throw new Error(`plane ${l.project}: no state ${missing.map((n) => JSON.stringify(n)).join(", ")}`);
    return (n: string) => named(n)!;
  });
  // `shifted`: the item count changed between the first and last page, so an offset page may have skipped a row.
  const pages = async (stop: (i: any) => boolean = () => false, max = LIST_PAGES) => {
    const all: any[] = [];
    const counts = new Set<unknown>();
    const next = newPlaces("plane work items");
    let cursor = "";
    for (let page = 0; page < max; page++) {
      const r = await api("GET", `${await proj()}work-items/?${EXPAND}&order_by=-updated_at&per_page=1000${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      const items = listIn(r, "results", "plane work items");
      const kept = items.filter((i) => !stop(i));
      all.push(...kept);
      counts.add(r.total_count);
      if (!r.next_page_results || kept.length < items.length) return { all, more: false, shifted: counts.size > 1 };
      cursor = next(String(r.next_cursor));
    }
    return { all, more: true, shifted: counts.size > 1 };
  };
  const item = async (ref: string) => api("GET", UUID.test(ref) ? `${await proj()}work-items/${ref}/?${EXPAND}` : `${ws}work-items/${ref}/?${EXPAND}`);
  const uuid = async (t: Ticket) => (UUID.test(t.ref) ? t.ref : String((await item(t.ref)).id));
  const raw = async (t: Ticket) => {
    const u = await uuid(t);
    const i = await api("GET", `${await proj()}work-items/${u}/`);
    return { path: `${await proj()}work-items/${u}/`, labels: (i.labels ?? []).map(String) as string[], assignees: (i.assignees ?? []).map(String) as string[] };
  };
  const labelIds = async () => new Map<string, string>(listIn(await api("GET", `${await proj()}labels/?per_page=1000`), "results", "plane labels").map((x: any) => [String(x.name).toLowerCase(), String(x.id)]));
  // Creating a label needs a project admin, so tender only uses labels that exist.
  const labelId = (name: string, known: Map<string, string>) => {
    const id = known.get(name.toLowerCase());
    if (!id) throw new Error(`plane ${l.project}: no label ${JSON.stringify(name)}; a project admin must create it`);
    return id;
  };
  const ids = (i: any, f: string): string[] => (i[f] ?? []).map((x: any) => String(x?.id ?? x));
  const ticket = async (i: any): Promise<Ticket> => {
    const labels: string[] = (i.labels ?? []).map((x: any) => String(x?.name ?? x));
    const body = toText(i.description_html);
    const t: Ticket = { id: key(i), ref: String(i.id), externalId: key(i), title: String(i.name ?? ""), body, url: url(key(i)), labels, repo: ticketRepo(labels, body), priority: PRIORITY[i.priority], authorId: creator(i) };
    const assignees: any[] = i.assignees ?? [];
    if (assignees.length && !ids(i, "assignees").includes(await me())) t.otherAssignee = String(assignees[0]?.display_name || assignees[0]?.id || assignees[0]);
    return t;
  };
  const delegated = async (i: any, t: Ticket) => hasLabel(t.labels, l.readyLabel) || ids(i, "assignees").includes(await me());
  // The hub routes a ticket only by its own repo: label or line, matched to an allowlisted repo.
  const seen = async (i: any): Promise<Seen> => {
    const t = await ticket(i);
    t.repo = repos.find((r) => same(r, t.repo ?? ""));
    const ready = same(i.state?.name, l.todo) && (await delegated(i, t)) && !hasLabel(t.labels, l.needsHumanLabel) && !t.otherAssignee;
    return { ...t, externalId: key(i), state: !isOpen(i) ? "closed" : ready ? "ready" : "open", completed: i?.state?.group === "completed" };
  };
  const note = (externalId: string, c: any): TicketComment & { externalId: string } => ({
    id: String(c.id),
    body: toText(c.comment_html),
    createdAt: iso(c.created_at),
    author: c.actor?.display_name ?? undefined,
    authorId: c.actor?.id ?? c.created_by ?? undefined,
    // Plane leaves updated_by null until the comment is first edited.
    altered: (c.updated_by && c.updated_by !== (c.actor?.id ?? c.created_by)) || undefined,
    externalId,
  });
  const comment = async (t: Ticket, body: string) => void (await api("POST", `${(await raw(t)).path}comments/`, { comment_html: toHtml(`tender: ${body}`) }));
  // Newest first; callers treat the list as complete, so past `max` pages it throws rather than return part of it.
  const comments = async (t: Ticket, since = 0, max = COMMENT_PAGES) => {
    const path = `${await proj()}work-items/${await uuid(t)}/comments/?expand=actor&per_page=100`;
    const all: any[] = [];
    const counts = new Set<unknown>();
    const next = newPlaces(`plane comments of ${t.id}`);
    let cursor = "";
    for (let page = 0; page < max; page++) {
      const r = await api("GET", `${path}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      const cs = listIn(r, "results", `plane comments of ${t.id}`);
      all.push(...cs);
      // A comment deleted between offset pages shifts the next one past this read, so the count must hold.
      if (counts.add(r.total_count).size > 1) throw new Error(`plane comments of ${t.id}: changed while read`);
      // Stops only at a comment strictly older than `since`, compared as Plane stamps it, so a page in the same millisecond is still read.
      const older = (c: any) => micros(String(c.created_at)) < since * 1000;
      if (!r.next_page_results || cs.some(older)) return all.filter((c) => !older(c)).map((c) => note(t.id, c));
      cursor = next(String(r.next_cursor));
    }
    throw new Error(`plane comments: more than ${max * 100} on ${t.id}`);
  };
  // A state deleted and made again has a new id, so a refused move asks for them again.
  const patchState = (path: string, body: { state: string; [k: string]: unknown }) => api("PATCH", path, body).catch((e) => (states.drop(), Promise.reject(e)));
  // The write follows `go` in the same tick, so the fence cannot lapse between them.
  const move = async (t: Ticket, status: string, go?: () => void | Promise<void>) => {
    const [state, u, p] = await Promise.all([states(), uuid(t), proj()]);
    const waiting = go?.();
    if (waiting) await waiting;
    await patchState(`${p}work-items/${u}/`, { state: state(status) });
  };
  const addLabels = async (t: Ticket, names: string[], go?: () => void | Promise<void>) => {
    const [r, known] = await Promise.all([raw(t), labelIds()]);
    const add = names.map((n) => labelId(n, known));
    const waiting = go?.();
    if (waiting) await waiting;
    await api("PATCH", r.path, { labels: [...new Set([...r.labels, ...add])] });
  };
  const create = async (body: object, go?: () => void) => {
    const at = `${await proj()}work-items/`;
    go?.();
    const d = await api("POST", at, body);
    if (io.dry) return "";
    if (!Number.isInteger(d?.sequence_id)) throw new Error("plane create: no sequence_id returned");
    return url(key(d));
  };
  const closedOf = (i: any) => (i?.state?.group === "completed" ? "done" : i?.state?.group === "cancelled" ? "canceled" : undefined);
  // v1 has no description search, so it reads every listed work item; archived ones are not listed.
  const markerTickets: Marked = async (_target, marker) => {
    const { all, more } = await pages();
    const exact = all.map((i) => ({ url: url(key(i)), body: toText(i.description_html), by: creator(i) })).filter((i) => hasMarker(i.body, marker));
    return markOwn(exact, me, more && `plane: over ${all.length} work items, not all searched for ${marker}`);
  };
  const tr: ReturnType<typeof plane> = {
    describe: () => `plane ${l.project}`,
    // Plane answers 404 alike for a deleted, archived, triage or draft item, one in an archived project, or one out of reach, so none counts as deleted.
    async closed(id) {
      const i = await item(id).catch((e) => Promise.reject(gone(e) ? new Kept(e.message, `${id}: ${e.message}`) : e));
      return closedOf(i);
    },
    async claim(t, by) {
      const [r, state, bot] = await Promise.all([raw(t), states(), me()]);
      await patchState(r.path, { state: state(l.inProgress), assignees: [...new Set([...r.assignees, bot])] });
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up${by ? ` on ${by}` : ""}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, note, go) {
      await move(t, l.inReview, go);
      await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    ...(l.readyToMerge && {
      async toReadyToMerge(t: Ticket, note: string, go?: () => void | Promise<void>) {
        await move(t, l.readyToMerge!, go);
        await comment(t, note).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
      },
    }),
    done: (t) => move(t, l.done[0]!),
    park: (t, go, label = l.needsHumanLabel) => addLabels(t, [label], go),
    parked: async (t) => hasLabel((await tr.view(t)).labels, l.needsHumanLabel),
    comment,
    comments,
    async ownComments(t, since) {
      const bot = await me();
      return (await comments(t, since)).filter((c) => c.authorId === bot);
    },
    async createTicket(_from, title, description, go, label) {
      const ls = label ? await labelIds().then((known) => [labelId(label, known)]).catch((e) => (io.log(`${e.message}; filed without it`), [])) : [];
      return create({ name: title, description_html: toHtml(description), ...(ls.length && { labels: ls }) }, go);
    },
    async fileTicket(_target, title, description, labels, go) {
      const known = await labelIds();
      const ls = labels.map((n) => labelId(n, known));
      return create({ name: title, description_html: toHtml(description), ...(ls.length && { labels: ls }) }, go);
    },
    markerTickets,
    findMarker: async (target, marker) => (await markerTickets(target, marker))[0]?.url,
    // One write: the ready label and bot assignee go with the move, so a ticket back in Todo is never claimable with either.
    async reopen(t) {
      const [r, state, bot, known] = await Promise.all([raw(t), states(), me(), labelIds()]);
      const ready = known.get(l.readyLabel.toLowerCase());
      await patchState(r.path, { state: state(l.todo), labels: r.labels.filter((x) => x !== ready), assignees: r.assignees.filter((x) => x !== bot) });
    },
    async view(t) {
      const i = await item(t.ref);
      return { title: String(i.name ?? ""), body: toText(i.description_html), labels: (i.labels ?? []).map((x: any) => String(x?.name ?? x)), open: isOpen(i), authorId: creator(i) };
    },
    // By state group, so a blocker in another project counts too; a listed blocker that reads 404 may still be open, so it throws.
    async blockers(t) {
      const r = await api("GET", `${await proj()}work-items/${await uuid(t)}/relations/`);
      if (!Array.isArray(r?.blocked_by)) throw new Error(`plane blockers of ${t.id}: unreadable`);
      const bs = await Promise.all(r.blocked_by.map((b: any) => api("GET", `${ws}projects/${b.project_id}/work-items/${b.issue_id}/?expand=state,project`)));
      if (bs.some((i) => !i?.state?.group || !i.project?.identifier)) throw new Error(`plane blockers of ${t.id}: a blocker is unreadable`);
      return bs.filter(isOpen).map((i) => `${i.project.identifier}-${i.sequence_id}`);
    },
    addLabels: (t, ls) => addLabels(t, ls),
    async removeLabels(t, ls) {
      const [r, known] = await Promise.all([raw(t), labelIds()]);
      const drop = ls.map((n) => known.get(n.toLowerCase()));
      await api("PATCH", r.path, { labels: r.labels.filter((x) => !drop.includes(x)) });
    },
    // Plane refuses a second link with the same URL, so an existing one is left as is.
    async linkPr(t, u) {
      const path = `${await proj()}work-items/${await uuid(t)}/links/`;
      if (listIn(await api("GET", `${path}?per_page=1000`), "results", `plane links of ${t.id}`).some((x: any) => x?.url === u)) return;
      await api("POST", path, { url: u, title: "Pull request" });
    },
    verifyWebhook: async (req) => signed(process.env.PLANE_WEBHOOK_SECRET, new Uint8Array(await req.clone().arrayBuffer()), req.headers.get("x-plane-signature")),
    // The cursor is the newest `updated_at` seen, as Plane wrote it, then `,<id>=<updated_at>` for each item within POLL_OVERLAP of it whose comments were read; it moves only when the whole poll succeeded, so a failed one replays.
    async changes(cursor) {
      const [at = "", ...prev] = (cursor ?? "").split(",");
      // One exact comparison for the listing cutoff and the pairs kept, so an item listed again is always remembered.
      const inWindow = (i: any, top: string) => micros(String(i.updated_at)) >= micros(top) - POLL_OVERLAP * 1000;
      const read = new Set(prev);
      const pair = (i: any) => `${i.id}=${i.updated_at}`;
      try {
        // Newest change first, down to the window; the first poll lists every item, so a closure is never dropped, and comments start with the second.
        const { all, shifted } = await pages((i) => !!at && !inWindow(i, at), Infinity);
        const listed = all.filter((i) => Number.isInteger(i.sequence_id));
        const tickets = await Promise.all(listed.map(seen));
        // A new comment bumps its item's `updated_at`, so only an item listed at a new stamp can have one.
        const notes: Changes["comments"] = [];
        // An item can be listed up to POLL_OVERLAP behind the cursor, and its comment up to COMMENT_LAG behind its stamp.
        const since = Date.parse(at) - POLL_OVERLAP - COMMENT_LAG;
        if (at) for (const [n, i] of listed.entries()) if (!read.has(pair(i))) notes.push(...(await comments(tickets[n]!, since, Infinity)));
        // An empty project still gets a cursor, so its first items are read with their comments.
        const newest = all.map((i) => String(i.updated_at)).filter((s) => !Number.isNaN(Date.parse(s))).reduce((a, b) => (!a || micros(b) > micros(a) ? b : a), at) || EPOCH;
        if (shifted) {
          io.log(`plane ${l.project}: work items added or removed during the poll, so it is read again`);
          return { tickets, comments: notes, cursor: cursor ?? "" };
        }
        const recent = !at ? [] : listed.filter((i) => inWindow(i, newest)).map(pair);
        return { tickets, comments: notes, cursor: [newest, ...recent].join(",") };
      } catch (e) {
        const msg = (e as Error).message;
        io.log(`plane ${l.project}: changes skipped: ${msg}${/^plane 429/.test(msg) ? "; the poll needs more requests than Plane allows a minute, so raise API_KEY_RATE_LIMIT on its api service" : ""}`);
        return { tickets: [], comments: [], cursor: cursor ?? "", failed: true };
      }
    },
    async webhook(req) {
      const p = await req.json();
      const id = p?.event === "issue" ? p.data?.id : p?.event === "issue_comment" ? p.data?.issue : undefined;
      const c = p?.event === "issue_comment" && /^create/.test(String(p.action)) ? p.data : undefined;
      const changes = async (): Promise<Changes> => {
        if (typeof id !== "string" || !UUID.test(id)) return { tickets: [], comments: [] };
        // Read fresh, so a late delivery cannot roll the ticket back; one deleted, archived or in another project reads as gone.
        const i = await item(id).catch((e) => (gone(e) ? undefined : Promise.reject(e)));
        if (!i || !Number.isInteger(i.sequence_id)) return { tickets: [], comments: [] };
        return { tickets: [await seen(i)], comments: c ? [note(key(i), { ...c, actor: { id: c.actor ?? c.created_by, display_name: p.activity?.actor?.display_name } })] : [] };
      };
      return { delivery: req.headers.get("x-plane-delivery") ?? "", changes };
    },
  };
  return tr;
}

const browse = (s: PlaneSource, key: string) => key && `${s.baseUrl}/${s.workspace}/browse/${key}/`;
const keyTicket = (key: string, url = "", repo?: string): Ticket => ({ id: key, ref: key, externalId: key, title: "", body: "", url, repo });
const projectOf = (key: string) => (KEY.test(key) ? key.slice(0, key.lastIndexOf("-")) : undefined);

export const planeAdapter: Adapter<PlaneSource> = {
  apiVersion: 1,
  system: "plane",
  parse: parsePlane,
  make: (s, c) => plane(s, c.io, c.repos),
  ticket: (s, externalId) => (planeAdapter.ownsId(externalId, s) ? keyTicket(externalId, browse(s, externalId)) : undefined),
  ownsId: (id, s) => projectOf(id) !== undefined && (!s || projectOf(id) === s.project),
  issuePath: /^\/[\w-]+\/browse\/[A-Z][A-Z0-9]*-\d+\/?$/,
  fromUrl(s, url, repo) {
    const at = `${s.baseUrl}/${s.workspace}/browse/`;
    const key = url.startsWith(at) ? url.slice(at.length).replace(/\/$/, "") : "";
    return planeAdapter.ownsId(key, s) ? keyTicket(key, url, repo) : undefined;
  },
  label: (t) => t.id,
  site: (s) => s.baseUrl,
  keyPrefix: (s) => s.project,
  user: {
    normalize: (id) => id.toLowerCase(),
    async lookup(_io, id) {
      if (!UUID.test(id)) throw new Error("a plane user is its user id, e.g. 2827d5f9-5f22-4d52-bdf7-c3d94f114463");
      return id;
    },
  },
  secretEnv: ["PLANE_API_KEY", "PLANE_WEBHOOK_SECRET"],
};
