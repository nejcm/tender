import type { Changes, Check, Io, Seen, Ticket, TicketComment, With } from "../../types";
import { hasLabel, hasMarker, Kept, nonEmpty, ours, SAFE_ID, signed } from "../../util";
import type { Adapter, SourceBase } from "../adapter";
import { plainText, restJson, ticketRepo } from "../shared";

export type ClickUpSource = SourceBase & {
  tracker: "clickup";
  /** The Workspace id, as ClickUp's API calls it a team. */
  team: string;
  space: string;
  /** Unset: every list of the space. */
  lists?: string[];
  /** The custom task id prefix, e.g. ENG; unset: tickets go by task id. */
  prefix?: string;
  todo: string;
  inProgress: string;
  inReview: string;
  /** Unset: tickets stay In Review. */
  readyToMerge?: string;
  done: string[];
  /** Statuses that mean canceled; any other done or closed status means done. */
  canceled?: string[];
  /** A URL custom field tender sets to the PR; unset: the PR is posted as a comment. */
  prField?: string;
};

const digits = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);

export function parseClickUp(r: Record<string, any>, at: string, check: Check) {
  const s = { team: r.team, space: r.space, lists: r.lists, prefix: r.prefix, todo: r.todo ?? "to do", inProgress: r.inProgress ?? "in progress", inReview: r.inReview ?? "in review", readyToMerge: r.readyToMerge, done: r.done ?? ["complete"], canceled: r.canceled, prField: r.prField };
  for (const k of ["todo", "inProgress", "inReview"] as const) check(nonEmpty(s[k]), `${at}.${k}: non-empty string`);
  check(s.readyToMerge === undefined || nonEmpty(s.readyToMerge), `${at}.readyToMerge: non-empty string`);
  check(Array.isArray(s.done) && s.done.length > 0 && s.done.every(nonEmpty), `${at}.done: non-empty string array`);
  check(s.canceled === undefined || (Array.isArray(s.canceled) && s.canceled.every(nonEmpty)), `${at}.canceled: string array`);
  check(digits(s.team), `${at}.team: the ClickUp Workspace id, e.g. "9012345"`);
  check(digits(s.space), `${at}.space: the ClickUp Space id, e.g. "90123456"`);
  check(s.lists === undefined || (Array.isArray(s.lists) && s.lists.length > 0 && s.lists.every(digits)), `${at}.lists: non-empty array of ClickUp List ids`);
  check(s.prefix === undefined || (typeof s.prefix === "string" && /^[A-Z][A-Z0-9]*$/.test(s.prefix)), `${at}.prefix: the custom task id prefix, e.g. ENG`);
  check(s.prField === undefined || (typeof s.prField === "string" && /^[0-9a-f-]{36}$/i.test(s.prField)), `${at}.prField: a ClickUp custom field id`);
  return s;
}

export const CLICKUP = "https://api.clickup.com/api/v2/";
const APP = "https://app.clickup.com";
const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
// ClickUp task ids are short lowercase base-36 strings, e.g. 86abc123x.
const TASK_ID = /^(?=[a-z]*\d)[0-9a-z]{3,16}$/;
const PAGE = 100;
const COMMENT_PAGE = 25;
const LIST_PAGES = 10;
const COMMENT_PAGES = 40;
// A poll looks back this far past its cursor, for a save that becomes visible after a newer one.
const POLL_OVERLAP = 60_000;
const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();
const iso = (ms: unknown) => (Number.isFinite(Number(ms)) && String(ms ?? "") !== "" ? new Date(Number(ms)).toISOString() : "");
const gone = (e: Error) => /^clickup 404:/.test(e.message);
// Seen live for a deleted task; a 404 without it, or a 401 (ClickUp's answer for an id it does not know), may be a task out of reach.
const deletedTask = (e: Error) => /^clickup 404: .*Task not found, deleted/.test(e.message);
const isKey = (id: string) => KEY.test(id) && SAFE_ID.test(id);
const query = (ps: [string, unknown][]) => ps.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");

// A task's custom id when `s` has a prefix, else its task id; undefined for a task tender cannot name.
const keyOf = (s: ClickUpSource, i: any) => {
  const id = String((s.prefix ? i?.custom_id : i?.id) ?? "");
  return (s.prefix ? isKey(id) && id.startsWith(`${s.prefix}-`) : TASK_ID.test(id)) ? id : undefined;
};
const urlOf = (s: ClickUpSource, id: string) => id && (s.prefix ? `${APP}/t/${s.team}/${id}` : `${APP}/t/${id}`);

function rest(io: Io, method: string, path: string, body?: object): Promise<any> {
  const token = process.env.CLICKUP_API_KEY;
  if (!(method !== "GET" && io.dry) && !token) throw new Error("CLICKUP_API_KEY must be set");
  return restJson(io, "clickup", CLICKUP, path, { method, headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: token ?? "" }, body });
}

// A lookup that is asked again after it fails.
const cached = <T>(f: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () =>
    (p ??= f().catch((e) => {
      p = undefined;
      throw e;
    }));
};

type ClickUpTracker = With<"ownComments" | "createTicket" | "blockers" | "fileTicket" | "findMarker" | "reopen" | "addLabels" | "createPhase" | "listPhases" | "setPhase">;

export function clickup(l: ClickUpSource, host: string, io: Io, defaultHost = false, repos: string[] = []): ClickUpTracker {
  const api = (method: string, path: string, body?: object) => rest(io, method, path, body);
  // A custom id needs the workspace named; every task route takes the same two parameters.
  const task = (ref: string, sub = "", q = "") => {
    const qs = [q, KEY.test(ref) ? `custom_task_ids=true&team_id=${l.team}` : ""].filter(Boolean).join("&");
    return `task/${encodeURIComponent(ref)}${sub}${qs && `?${qs}`}`;
  };
  const me = cached(async () => {
    const id = (await api("GET", "user"))?.user?.id;
    if (id === undefined || id === null || id === "") throw new Error("clickup user: no id");
    return String(id);
  });
  // Each covered list's effective statuses: its own, its folder's or the space's. A folder listing carries its lists' statuses, a space's folderless listing does not.
  const listStatuses = async (): Promise<[string, any[]][]> => {
    const get = async (id: unknown): Promise<[string, any[]]> => [String(id), (await api("GET", `list/${id}`)).statuses ?? []];
    if (l.lists) return Promise.all(l.lists.map(get));
    const folders: any[] = (await api("GET", `space/${l.space}/folder?archived=false`)).folders ?? [];
    const loose: any[] = (await api("GET", `space/${l.space}/list?archived=false`)).lists ?? [];
    const space = cached(async (): Promise<any[]> => (await api("GET", `space/${l.space}`)).statuses ?? []);
    const inFolders = folders.flatMap((f) => f?.lists ?? []).map((x: any) => (Array.isArray(x?.statuses) ? ([String(x.id), x.statuses] as [string, any[]]) : get(x?.id)));
    return Promise.all([...inFolders, ...loose.map(async (x: any): Promise<[string, any[]]> => (x?.override_statuses ? get(x.id) : [String(x?.id), await space()]))]);
  };
  const statuses = cached(async () => {
    const want = [l.todo, l.inProgress, l.inReview, l.readyToMerge, ...l.done].filter((n): n is string => n !== undefined);
    for (const [id, have] of await listStatuses()) {
      const missing = want.filter((n) => !have.some((h) => same(h?.status, n)));
      if (missing.length) throw new Error(`clickup list ${id}: no status ${missing.map((n) => JSON.stringify(n)).join(", ")}`);
    }
  });
  const named = (i: any) => keyOf(l, i) !== undefined;
  const within = (i: any) => String(i?.space?.id) === l.space && (!l.lists || l.lists.includes(String(i?.list?.id)));
  // A workspace webhook sends every space's tasks; a listing is scoped by its query already.
  const mine = (i: any) => named(i) && within(i);
  // A hub ref names any task of the workspace, so a write checks it is the source's first; listed tasks are known to be.
  const inScope = new Set<string>();
  const outside = (ref: string) => new Error(`clickup ${ref}: not in space ${l.space}${l.lists ? ` lists ${l.lists.join(", ")}` : ""}; left alone`);
  const scope = async (ref: string) => {
    if (inScope.has(ref)) return;
    if (!within(await item(ref))) throw outside(ref);
    inScope.add(ref);
  };
  const pages = async (extra: [string, unknown][], max = LIST_PAGES) => {
    const scope: [string, unknown][] = [["space_ids[]", l.space], ...(l.lists ?? []).map((id): [string, unknown] => ["list_ids[]", id]), ["subtasks", true], ["include_markdown_description", true]];
    const all: any[] = [];
    for (let page = 0; page < max; page++) {
      const r = await api("GET", `team/${l.team}/task?${query([...scope, ...extra, ["page", page]])}`);
      const ts: any[] = r.tasks ?? [];
      all.push(...ts);
      if (ts.length < PAGE || r.last_page === true) return { all, more: false };
    }
    return { all, more: true };
  };
  const item = (ref: string) => api("GET", task(ref, "", "include_markdown_description=true"));
  const taskId = async (t: Ticket) => (TASK_ID.test(t.ref) ? t.ref : String((await item(t.ref)).id));
  // ClickUp stores Markdown re-serialized, with punctuation such as `_` and `*` backslash-escaped; a repo line or marker must read as written.
  const body = (i: any) => String(i.markdown_description || i.description || "").replace(/\\([!-/:-@[-`{-~])/g, "$1");
  const tags = (i: any): string[] => (i.tags ?? []).map((x: any) => String(x?.name ?? x));
  const assigned = (i: any): string[] => (i.assignees ?? []).map((x: any) => String(x?.id ?? x));
  const closedOf = (i: any) => (l.canceled?.some((n) => same(i?.status?.status, n)) ? "canceled" : ["done", "closed"].includes(i?.status?.type) ? "done" : undefined);
  const ticket = async (i: any): Promise<Ticket> => {
    const id = keyOf(l, i)!;
    inScope.add(String(i.id)).add(id);
    const labels = tags(i);
    const priority = Number(i.priority?.id ?? i.priority);
    const t: Ticket = { id, ref: String(i.id), externalId: id, title: String(i.name ?? ""), body: body(i), url: urlOf(l, id), labels, repo: ticketRepo(labels, body(i)), priority: priority >= 1 && priority <= 4 ? priority : undefined };
    const people: any[] = i.assignees ?? [];
    if (people.length && !assigned(i).includes(await me())) t.otherAssignee = String(people[0]?.username || people[0]?.id || people[0]);
    return t;
  };
  const delegated = async (i: any, t: Ticket) => hasLabel(t.labels, l.readyLabel) || assigned(i).includes(await me());
  const list = async (names: string[], complete = false, reassigned = false) => {
    await statuses();
    const { all, more } = await pages(names.map((n): [string, unknown] => ["statuses[]", n]));
    if (more) {
      const msg = `clickup space ${l.space} ${names.join(", ")}: over ${all.length} tasks, the rest unknown`;
      if (complete) throw new Error(msg);
      io.log(msg);
    }
    const ts: Ticket[] = [];
    for (const i of all.filter(named)) {
      const t = await ticket(i);
      if (l.readyToMerge && same(i.status?.status, l.readyToMerge)) t.readyToMerge = true;
      if (((await delegated(i, t)) || (reassigned && t.otherAssignee)) && ours(t, host, defaultHost)) ts.push(t);
    }
    return ts;
  };
  // The hub routes a ticket only by its own repo: label or line, matched to an allowlisted repo.
  const seen = async (i: any): Promise<Seen> => {
    const t = await ticket(i);
    t.repo = repos.find((r) => same(r, t.repo ?? ""));
    const ready = same(i.status?.status, l.todo) && (await delegated(i, t)) && !hasLabel(t.labels, l.needsHumanLabel) && !t.otherAssignee;
    return { ...t, externalId: t.id, state: closedOf(i) ? "closed" : ready ? "ready" : "open" };
  };
  const note = (externalId: string, c: any): TicketComment & { externalId: string } => ({
    id: String(c.id),
    body: String(c.comment_text ?? c.text_content ?? ""),
    createdAt: iso(c.date),
    author: c.user?.username ?? undefined,
    authorId: c.user?.id === undefined || c.user?.id === null ? undefined : String(c.user.id),
    externalId,
  });
  const comment = async (t: Ticket, text: string) => {
    await scope(t.ref);
    await api("POST", task(t.ref, "/comment"), { comment_text: plainText(`tender: ${text}`), notify_all: false });
  };
  // Newest first, 25 a page, each page keyed by the last comment of the one before; past `max` pages it throws rather than return part of the list.
  const comments = async (t: Ticket, since = 0, max = COMMENT_PAGES) => {
    const all: any[] = [];
    let from = "";
    for (let page = 0; page < max; page++) {
      const cs: any[] = (await api("GET", task(t.ref, "/comment", from))).comments ?? [];
      all.push(...cs);
      const older = (c: any) => Number(c.date) < since;
      if (cs.length < COMMENT_PAGE || cs.some(older)) return all.filter((c) => !older(c)).map((c) => note(t.id, c));
      from = query([["start", cs.at(-1).date], ["start_id", cs.at(-1).id]]);
    }
    throw new Error(`clickup comments: more than ${max * COMMENT_PAGE} on ${t.id}`);
  };
  // The write follows `go` in the same tick, so the fence cannot lapse between them.
  const move = async (ref: string, status: string, go?: () => void) => {
    await Promise.all([statuses(), scope(ref)]);
    go?.();
    await api("PUT", task(ref), { status });
  };
  const addLabels = async (t: Ticket, names: string[], go?: () => void | Promise<void>) => {
    await scope(t.ref);
    const waiting = go?.();
    if (waiting) await waiting;
    for (const n of names) await api("POST", task(t.ref, `/tag/${encodeURIComponent(n)}`));
  };
  const content = (title: string, md: string) => ({ name: title, markdown_content: md });
  const create = async (list: string, b: object) => {
    const d = await api("POST", `list/${list}/task`, b);
    if (io.dry) return { url: "", id: "" };
    const id = keyOf(l, d);
    if (!id) throw new Error(`clickup create: no ${l.prefix ? `${l.prefix}- custom id` : "task id"} returned`);
    return { url: urlOf(l, id), id: String(d.id) };
  };
  const tr: ClickUpTracker = {
    globalIds: true,
    restartHint: () => `move it to ${l.todo}`,
    describe: () => `clickup space ${l.space}`,
    listReady: async () => (await list([l.todo])).filter((t) => !hasLabel(t.labels, l.needsHumanLabel)),
    // A ticket delegated only by assignment drops out of `delegated` once reassigned; listed, the pass stops its session.
    listInProgress: () => list([l.inProgress], false, true),
    listInReview: (complete) => list([l.inReview, ...(l.readyToMerge ? [l.readyToMerge] : [])], complete, !complete),
    // Only an explicit "deleted" 404 counts as deleted; other 404s and 401s may be out of the token's reach.
    async closed(id) {
      const i = await item(id).catch((e) => (deletedTask(e) ? undefined : Promise.reject(/^clickup 40[14]:/.test(e.message) ? new Kept(e.message, `${id}: ${e.message}`) : e)));
      return i ? closedOf(i) : "deleted";
    },
    async claim(t, by = host) {
      const [bot] = await Promise.all([me(), statuses(), scope(t.ref)]);
      await api("PUT", task(t.ref), { status: l.inProgress, assignees: { add: [Number(bot)] } });
      // Best-effort: once the ticket is in progress the claim has succeeded; a throw would only report it as failed.
      await comment(t, `picked up on ${by}`).catch((e) => io.log(`${t.id}: picked-up comment failed: ${e.message}`));
    },
    async toReview(t, text, go) {
      await move(t.ref, l.inReview, go);
      await comment(t, text).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
    },
    ...(l.readyToMerge && {
      async toReadyToMerge(t: Ticket, text: string) {
        await move(t.ref, l.readyToMerge!);
        await comment(t, text).catch((e) => io.log(`${t.id}: status comment failed: ${e.message}`));
      },
    }),
    done: (t) => move(t.ref, l.done[0]!),
    park: (t, go, label = l.needsHumanLabel) => addLabels(t, [label], go),
    parked: async (t) => hasLabel((await tr.view(t)).labels, l.needsHumanLabel),
    comment,
    comments,
    async ownComments(t, since) {
      const bot = await me();
      return (await comments(t, since)).filter((c) => c.authorId === bot);
    },
    async createTicket(from, title, description, go) {
      const i = await item(from.ref);
      if (!within(i)) throw outside(from.ref);
      go?.();
      return (await create(String(i.list?.id), content(title, description))).url;
    },
    async fileTicket(_target, title, description, labels) {
      if (!l.lists) throw new Error(`clickup space ${l.space}: filing a ticket needs lists set; it goes to the first`);
      return (await create(l.lists[0]!, { ...content(title, description), ...(labels.length && { tags: labels }) })).url;
    },
    // ClickUp has no description search, so it reads the space's tasks, closed ones included.
    async findMarker(_target, marker) {
      const { all, more } = await pages([["include_closed", true]]);
      const hit = all.filter(named).find((i) => hasMarker(body(i), marker));
      if (!hit && more) throw new Error(`clickup space ${l.space}: over ${all.length} tasks, none mentions ${marker}; cannot rule out a duplicate`);
      return hit && urlOf(l, keyOf(l, hit)!);
    },
    // The ready tag goes first, so a ticket back in the todo status is never claimable with it.
    async reopen(t) {
      const [bot] = await Promise.all([me(), statuses(), scope(t.ref)]);
      await api("DELETE", task(t.ref, `/tag/${encodeURIComponent(l.readyLabel)}`));
      await api("PUT", task(t.ref), { status: l.todo, assignees: { rem: [Number(bot)] } });
    },
    async view(t) {
      const i = await item(t.ref);
      return { title: String(i.name ?? ""), body: body(i), labels: tags(i), open: !closedOf(i) };
    },
    // A task's dependencies hold both directions; it waits on each `depends_on` other than itself. A blocker that cannot be read may still be open, so it throws.
    async blockers(t) {
      const i = await item(t.ref);
      if (!Array.isArray(i?.dependencies)) throw new Error(`clickup blockers of ${t.id}: unreadable`);
      const on = [...new Set(i.dependencies.filter((d: any) => d?.depends_on && String(d.depends_on) !== String(i.id)).map((d: any) => String(d.depends_on)))] as string[];
      const bs = await Promise.all(on.map((id) => api("GET", task(id))));
      return bs.filter((b) => !closedOf(b)).map((b) => keyOf(l, b) ?? String(b.url || b.id));
    },
    addLabels: (t, ls) => addLabels(t, ls),
    async createPhase(parent, title, description, go) {
      const p = await item(parent.ref);
      if (!within(p)) throw outside(parent.ref);
      go?.();
      return (await create(String(p.list?.id), { ...content(title, description), parent: String(p.id) })).id;
    },
    async listPhases(parent) {
      const { all, more } = await pages([["parent", await taskId(parent)], ["include_closed", true]]);
      if (more) throw new Error(`clickup ${parent.id}: over ${all.length} subtasks`);
      return all.map((i) => ({ ref: String(i.id), title: String(i.name ?? ""), body: body(i) }));
    },
    setPhase: (_parent, ref, status) => move(ref, status === "done" ? l.done[0]! : l.inProgress),
    ...(l.prField && {
      // Setting the field to the same URL again changes nothing.
      async linkPr(t: Ticket, url: string) {
        await scope(t.ref);
        await api("POST", task(t.ref, `/field/${l.prField}`), { value: url });
      },
    }),
    verifyWebhook: async (req) => signed(process.env.CLICKUP_WEBHOOK_SECRET, new Uint8Array(await req.clone().arrayBuffer()), req.headers.get("x-signature")),
    // The cursor is the newest `date_updated` seen (ms), then `,<id>=<date_updated>` for each task within POLL_OVERLAP of it whose comments were read; it moves only when the whole poll succeeded, so a failed one replays.
    async changes(cursor) {
      const [at = "", ...prev] = (cursor ?? "").split(",");
      const read = new Set(prev);
      const pair = (i: any) => `${i.id}=${i.date_updated}`;
      const since = Number(at) - POLL_OVERLAP;
      try {
        await statuses();
        // Ordered by creation, which an edit during the poll does not reorder; the first poll lists every task, so a closure is never dropped, and comments start with the second.
        const { all } = await pages([["include_closed", true], ["order_by", "created"], ...(at ? [["date_updated_gt", since] as [string, unknown]] : [])], Infinity);
        const listed = all.filter(named);
        const tickets = await Promise.all(listed.map(seen));
        const notes: Changes["comments"] = [];
        if (at) for (const [n, i] of listed.entries()) if (!read.has(pair(i))) notes.push(...(await comments(tickets[n]!, since, Infinity)));
        const newest = all.map((i) => Number(i.date_updated)).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), Number(at) || 0);
        const recent = !at ? [] : listed.filter((i) => Number(i.date_updated) > newest - POLL_OVERLAP).map(pair);
        return { tickets, comments: notes, cursor: [String(newest), ...recent].join(",") };
      } catch (e) {
        const msg = (e as Error).message;
        io.log(`clickup space ${l.space}: changes skipped: ${msg}${/^clickup 429/.test(msg) ? "; the poll needs more requests than ClickUp allows a minute (100 below Business Plus), so it replays on the next one" : ""}`);
        return { tickets: [], comments: [], cursor: cursor ?? "" };
      }
    },
    // ClickUp sends no delivery id; its history item id stands in, and a deletion, which has none, goes by its task.
    async webhook(req) {
      const p = await req.json();
      const h = Array.isArray(p?.history_items) ? p.history_items[0] : undefined;
      const hook = nonEmpty(p?.webhook_id) ? p.webhook_id : "";
      const delivery = !hook ? "" : p?.event === "taskDeleted" ? `${hook}_deleted_${p.task_id}` : h?.id !== undefined && h?.id !== null ? `${hook}_${h.id}` : "";
      const c = h?.field === "comment" && h.comment ? h.comment : undefined;
      const changes = async (): Promise<Changes> => {
        if (typeof p?.task_id !== "string" || !TASK_ID.test(p.task_id)) return { tickets: [], comments: [] };
        // Read fresh, so a late delivery cannot roll the ticket back; one deleted, out of reach or in another space reads as gone.
        const i = await item(p.task_id).catch((e) => (gone(e) ? undefined : Promise.reject(e)));
        if (!i || !mine(i)) return { tickets: [], comments: [] };
        const t = await seen(i);
        return { tickets: [t], comments: c ? [note(t.externalId, { ...c, comment_text: c.comment_text ?? c.text_content, date: c.date ?? h.date, user: c.user ?? h.user })] : [] };
      };
      return { delivery, changes };
    },
  };
  return tr;
}

const idTicket = (id: string, url = "", repo?: string): Ticket => ({ id, ref: id, externalId: id, title: "", body: "", url, repo });

export const clickupAdapter: Adapter<ClickUpSource> = {
  apiVersion: 1,
  system: "clickup",
  parse: parseClickUp,
  make: (s, c) => clickup(s, c.host, c.io, c.defaultHost, c.repos),
  ticket: (s, externalId) => (clickupAdapter.ownsId(externalId, s) ? idTicket(externalId) : undefined),
  ownsId: (id, s) => (!s ? isKey(id) || TASK_ID.test(id) : s.prefix ? isKey(id) && id.startsWith(`${s.prefix}-`) : TASK_ID.test(id)),
  issuePath: /^\/t\/(?:\d+\/)?[\w-]+\/?$/,
  fromUrl(s, url, repo) {
    const m = /^https:\/\/app\.clickup\.com\/t\/(?:(\d+)\/)?([\w-]+)\/?$/.exec(url);
    return m && (!m[1] || m[1] === s.team) && clickupAdapter.ownsId(m[2]!, s) ? idTicket(m[2]!, url, repo) : undefined;
  },
  label: (t) => t.id,
  site: () => APP,
  // Task ids carry no prefix, so at most one source may go by them.
  keyPrefix: (s) => s.prefix ?? "(task id)",
  user: {
    normalize: (id) => id,
    async lookup(_io, id) {
      if (!/^\d+$/.test(id)) throw new Error("a clickup user is its numeric user id, e.g. 81234567");
      return id;
    },
  },
  secretEnv: ["CLICKUP_API_KEY", "CLICKUP_WEBHOOK_SECRET"],
};
