import type { Board, BoardTask, HubStatus } from "../protocol";
import { call, sleep, token, type Sleep, type Wire } from "../node/cli";
import type { Config, Io } from "../types";
import { clean, dur } from "../util";
import { AUTH_EXPIRY_WARN_MS } from "./dash/view";
import { clip, GLYPH, hintBar, hintKey, type Line, type Look, type Palette, s, scroll, type Span, TONE, wrap } from "./spans";
import { authWord, iso } from "./status";

export type HubView = (HubStatus & { local?: true }) | { error: string };
type Inbox = { items: Wire[]; next: number | null };
export type Team = { sessions: Wire[]; claims: Wire[]; more: boolean; instances?: Wire[] };

const TIMEOUT_MS = 5000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const following = (h: HubStatus & { local?: true }) => (h.local ? null : h.nodes.filter((n) => n.following).length);

/** The hub's `GET /v1/status` for this node's token; a refusal or an unreachable hub is `{error}`, so the worktrees still show. A `local` hub, opened in-process by this command, never sees the feed polls of the process serving it, so its `following` is unknown (`null`). */
export const hubStatus = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, local = false): Promise<HubView> =>
  call(io, node, "GET", "/v1/status", undefined, undefined, AbortSignal.timeout(TIMEOUT_MS)).then(
    (r) => (local ? { ...r, local, nodes: (r as HubStatus).nodes.map((n) => ({ ...n, following: null })) } : r) as HubView,
    (e) => ({ error: (e as Error).message }),
  );

const str = (x: unknown) => typeof x === "string";
// Past 8.64e15 ms a `Date` is invalid and throws when drawn.
const num = (x: unknown) => typeof x === "number" && Math.abs(x) <= 8.64e15;
const orNull = (is: (x: unknown) => boolean) => (x: unknown) => x === null || is(x);
const TASK: Record<keyof BoardTask, (x: unknown) => boolean> = {
  task: str, id: str, repo: str, title: str, state: str, paused: (x) => typeof x === "boolean",
  url: orNull(str), pr: orNull(str), pr_state: orNull(str), cli: orNull(str), model: orNull(str),
  attempts: num, created_at: num, started_at: orNull(num), finished_at: orNull(num),
};

/** The hub's `GET /v1/board` for this node's token; a failure is `{error}`. */
export const board = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>): Promise<Board | { error: string }> =>
  call(io, node, "GET", "/v1/board", undefined, undefined, AbortSignal.timeout(TIMEOUT_MS)).then(
    (r) => {
      const ok = [r?.queued, r?.finished].every((ts) => Array.isArray(ts) && ts.every((t) => Object.entries(TASK).every(([k, is]) => is(t?.[k]))));
      return ok && num(r.finished_total) ? (r as Board) : { error: "hub: malformed answer for the task lists" };
    },
    (e) => ({ error: (e as Error).message }),
  );

const PAGE = 500;

const MALFORMED = "hub: malformed answer for tender team";

/** `tender team`: the sessions, live pool instances and live claims in the token's repos, from `GET /v1/presence` and every page of `GET /v1/tasks?held=1`; a failure is `{error}`. */
export async function team(io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, cancel?: AbortSignal): Promise<Team | { error: string }> {
  try {
    const sibling = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), sibling.signal, ...(cancel ? [cancel] : [])]);
    const bearer = token(node);
    const get = (path: string) => call(io, node, "GET", path, undefined, bearer, signal);
    const claims = async (after = "", got: Wire[] = []): Promise<Wire[]> => {
      const { tasks } = await get(`/v1/tasks?held=1${after && `&after=${after}`}`);
      if (!Array.isArray(tasks) || tasks.some((t) => typeof t?.id !== "string" || t.holder === undefined)) throw new Error(MALFORMED);
      got.push(...tasks);
      signal.throwIfAborted();
      return tasks.length < PAGE ? got : claims(tasks.at(-1).id, got);
    };
    const [p, held] = await Promise.all([get("/v1/presence"), claims()]).finally(() => sibling.abort());
    if (!Array.isArray(p.sessions) || typeof p.more !== "boolean") throw new Error(MALFORMED);
    return { sessions: p.sessions, claims: held, more: p.more, instances: Array.isArray(p.instances) ? p.instances : [] };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

const field = (x: unknown, max = 80) => clean(String(x ?? "-"), max);
const who = (name: unknown, owner: unknown) => (owner === null ? field(name, 64) : `${field(name, 64)} via ${field(owner, 64)}`);

/** `tender team`'s lines: each session, each live pool instance, then each claim, never merged, since a session can be linked to a task someone else holds. */
export function teamLines(t: Team | { error: string }, now = Date.now()) {
  if ("error" in t) return [clean(t.error, 200)];
  return [
    ...t.sessions.map((p) => `session ${who(p.identity, p.owner)}  ${field(p.state, 16)}  ${field(p.repo)}  ${field(p.task, 32)}  ${field(p.branch, 160)}  seen ${dur(Math.max(0, now - p.last_seen_at))} ago`),
    ...(t.instances ?? []).map((i) => `${i.pool ? "runner" : "node"} ${who(i.name, i.owner)}${i.pool ? `  pool ${field(i.pool, 64)}` : ""}  seen ${i.last_seen_at === null ? "never" : `${dur(Math.max(0, now - i.last_seen_at))} ago`}`),
    ...t.claims.map((c) => `claim ${field(c.id, 32)}  ${c.state === "blocked" ? "awaiting human" : field(c.state, 16)}  ${field(c.repo)}  ${c.holder === null ? "-" : who(c.holder, c.holder_owner)}  ${field(c.title, 120)}`),
    ...(t.more ? ["more sessions not shown"] : []),
  ];
}

const LOOK: Record<string, Look> = { working: "working", idle: "idle", stale: "orphan", offline: "ended" };

/** The dashboard's team view: `teamLines` with a state glyph each, the row `sel` kept in view; `t` undefined is still loading. */
export function teamScreen(t: Team | { error: string } | undefined, sel: number, msg: string, now: number, n: number, h: number, P: Palette): Line[] {
  if (h <= 0) return [];
  const bg = { bg: P.head };
  const mark: Span = P.mono ? { t: " team ", b: true, r: true } : { t: " team ", fg: P.ink, bg: P.accent, b: true };
  const bodyH = Math.max(0, h - 2);
  let body: Line[];
  if (!t) body = [[s(P, "dim", " loading team from hub… (w/esc to go back)")]];
  else if ("error" in t) {
    const hint = t.error.includes("tender.json")
      ? "set dev.hub or runner.hub in tender.json (or run tender join), then press w/esc to go back"
      : "check the hub URL and token or run tender hub serve; press r to retry or w/esc to go back";
    body = [[s(P, "bad", ` ${teamLines(t)[0]}`)], ...wrap(hint, Math.max(1, n - 1)).map((l) => [s(P, "dim", ` ${l}`)])];
  } else {
    const looks: (Look | undefined)[] = [...t.sessions.map((p) => LOOK[p.state] ?? "unknown"), ...(t.instances ?? []).map((): Look => "idle"), ...t.claims.map((): Look => "working")];
    const rows = teamLines(t, now);
    sel = Math.max(0, Math.min(sel, rows.length - 1));
    const selRow = rows[sel];
    const preview = selRow && Bun.stringWidth(selRow) > Math.max(0, n - 3) && bodyH >= 4 ? wrap(selRow, Math.max(1, n - 2)).slice(0, Math.min(3, bodyH - 2)) : [];
    const listH = Math.max(1, bodyH - (preview.length ? preview.length + 1 : 0));
    const start = scroll(sel, rows.length, listH);
    body = rows.length
      ? rows.slice(start, start + listH).map((l, i) => {
          const look = looks[start + i];
          const isSel = start + i === sel;
          const st = isSel ? { bg: P.sel, r: P.mono ? true : undefined } : {};
          const bar = isSel ? s(P, "accent", "▌", { ...st, b: true }) : s(P, "fg", " ", st);
          return clip([bar, s(P, look ? TONE[look] : "dim", `${look ? GLYPH[look] : " "} `, st), s(P, look ? "fg" : "dim", l, st)], n, st);
        })
      : [[s(P, "dim", " no sessions or claims")], ...wrap("start tender node or tender runner run, or press r to refresh", Math.max(1, n - 1)).map((l) => [s(P, "dim", ` ${l}`)])];
    if (preview.length) {
      while (body.length < bodyH - preview.length - 1) body.push([]);
      body.push([s(P, "faint", "─".repeat(n))], ...preview.map((l) => [s(P, "fg", ` ${l}`)]));
    }
  }
  const nodes = t && !("error" in t) && t.instances?.length ? ` · ${plural(t.instances.length, "node")}` : "";
  const top: Line = [mark, s(P, "dim", t && !("error" in t) ? ` ${plural(t.sessions.length, "session")} · ${plural(t.claims.length, "claim")}${nodes} ` : " ", bg)];
  const footer = msg
    ? clip([s(P, "warn", ` ${clean(msg, 300)} `, { b: true })], n)
    : hintBar(
        [
          { line: hintKey(P, "j/k", "select"), prio: 1 },
          { line: hintKey(P, "w/esc", "back"), prio: 1 },
          { line: hintKey(P, "r", "refresh"), prio: 2 },
          { line: hintKey(P, "?", "help"), prio: 1 },
          { line: hintKey(P, "q", "quit"), prio: 1 },
        ],
        n,
      );
  const lines = [clip(top, n, bg), ...body.slice(0, bodyH).map((l) => clip(l, n))];
  while (lines.length < h - 1) lines.push(clip([], n));
  if (h >= 2) lines.push(footer);
  return lines.slice(0, h);
}

/** The date a hub token ends when that is 14 days off or less; undefined on a `local` hub, which mints its own again. */
export const tokenDue = (h: HubStatus & { local?: true }, at: number | undefined, now: number) => (!h.local && at !== undefined && at - now <= AUTH_EXPIRY_WARN_MS ? iso(at)?.split("T")[0] : undefined);

/** `status`'s hub lines: a summary, then each node, area, open ask and overlap, then the team's sessions and claims, its runners being the nodes. */
export function hubLines(url: string, h: HubView, now = Date.now(), t?: Team | { error: string }) {
  if ("error" in h) return [`hub ${clean(url, 80)}  ${clean(h.error, 200)}`];
  const expiry = (at?: number) => {
    const due = tokenDue(h, at, now);
    return due ? `  token expires ${due}` : "";
  };
  return [
    `hub ${clean(url, 80)}  ${plural(h.nodes.length, "node")}${following(h) === null ? "" : `, ${following(h)} following`}  ${plural(h.areas.length, "area")}  ${plural(h.asks.length, "open ask")}  outbox ${h.outbox}${expiry(h.token_expires_at)}`,
    ...h.nodes.map((n) => `node ${who(n.name, n.owner)}${n.pool ? `  pool ${clean(n.pool, 64)}` : ""}${n.accept?.routed_only ? "  routed tickets only" : ""}${n.accept?.from === "owner" ? "  owner's tickets only" : ""}${n.following === null ? "" : n.following ? "  following" : "  not following"}  ${plural(n.sessions, "session")}  seen ${n.last_seen_at === null ? "never" : `${dur(Math.max(0, now - n.last_seen_at))} ago`}${expiry(n.token_expires_at)}${authLine(n.auth)}`),
    ...h.areas.map((a) => `area ${clean(a.repo, 80)}  ${a.task ?? "-"}  ${clean(a.holder ?? "-", 64)}  ${a.source} ${a.mode}  ${clean(a.paths.slice(0, 3).join(", "), 160)}${a.paths.length > 3 ? ` +${a.paths.length - 3}` : ""}`),
    ...h.asks.map((a) => `ask ${a.id}  ${a.task}  ${a.kind}  from ${clean(a.from, 64)}  ${clean(a.question, 120)}`),
    ...(h.overlaps ?? []).map(overlapLine),
    ...(!t ? [] : "error" in t ? [`team ${clean(t.error, 200)}`] : teamLines({ ...t, instances: [] }, now)),
  ];
}

const authLine = (auth: HubStatus["nodes"][number]["auth"]) =>
  !auth || !Object.keys(auth).length ? "" : `  auth ${Object.entries(auth).map(([a, x]) => `${clean(a, 32)} ${authWord(x)}`).join(", ")}`;

type Overlap = NonNullable<HubStatus["overlaps"]>[number];
const overlapLine = (o: Overlap) => `overlap ${clean(o.repo, 80)}  ${clean(o.session, 160)}  ${o.task ?? "-"} ~ ${o.other ?? "-"} (${clean(o.by ?? "no owner", 64)})  ${o.files ? `${o.files} files` : "dirs"}  ${clean(o.dirs.join(", "), 160)}`;

const itemLine = (i: Wire) => {
  if (i.kind === "overlap") return overlapLine(i as Overlap);
  const at = `${clean(i.repo, 80)}  ${i.task}`;
  if (i.kind === "ask") return `ask ${i.id}  ${at}  ${i.ask}  from ${clean(i.from, 64)}${i.session ? `  ${clean(i.session, 160)}` : ""}  ${clean(i.text, 120)}`;
  if (i.kind === "mention") return `mention ${at}  ${plural(i.count, "mention")}  from ${clean(i.from, 130)}  ${clean(i.text, 120)}`;
  return `${i.kind === "blocked" ? "blocked" : "in review"} ${at}  ${clean(i.title, 120)}${i.prs ? `  ${clean(i.prs.join(", "), 200)}` : ""}`;
};

/** `tender inbox`: one page from offset `after` of what waits on the token's human, a line each, then how to get the next page. */
export async function inbox(io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, after = 0, wait: Sleep = sleep) {
  const page = (await call(io, node, "GET", `/v1/status?inbox=${after}`, undefined, undefined, undefined, undefined, { retry: true, wait })).inbox as Inbox;
  return [...page.items.map(itemLine), ...(page.next === null ? [] : [`more: tender inbox --after ${page.next}`])].join("\n");
}

/** The dashboard's hub chip: following/all nodes, areas and outbox (`short`: the node count alone), then open asks highlighted, since they need you. */
export function hubChip(h: HubView | undefined, P: Palette, short = false): Line {
  if (!h) return [];
  const bg = { bg: P.head };
  if ("error" in h) return [s(P, "warn", short ? " hub ✕ (r retry) " : " hub ✕ (check hub; r retry) ", { ...bg, b: true })];
  const f = following(h);
  return [
    s(P, "dim", short ? ` ⇄ ${h.nodes.length} ` : ` ⇄ ${f === null ? "" : `${f}/`}${plural(h.nodes.length, "node")}${h.areas.length ? ` · ${plural(h.areas.length, "area")}` : ""}${h.outbox ? ` · outbox ${h.outbox}` : ""} `, bg),
    ...(h.asks.length ? [s(P, "warn", ` ${plural(h.asks.length, "ask")} `, { ...bg, b: true })] : []),
  ];
}
