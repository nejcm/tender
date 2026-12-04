import type { HubStatus } from "../hub/status";
import { call, token, type Wire } from "../node/cli";
import type { Config, Io } from "../types";
import { clean } from "../util";
import { type Line, type Palette, s } from "./dash-view";
import { dur } from "./status";

export type HubView = HubStatus | { error: string };
type Inbox = { items: Wire[]; next: number | null };
export type Team = { sessions: Wire[]; claims: Wire[]; more: boolean };

const TIMEOUT_MS = 5000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const following = (h: HubStatus) => h.nodes.filter((n) => n.following).length;

/** The hub's `GET /v1/status` for this node's token; a refusal or an unreachable hub is `{error}`, so the worktrees still show. */
export const hubStatus = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>): Promise<HubView> =>
  call(io, node, "GET", "/v1/status", undefined, undefined, AbortSignal.timeout(TIMEOUT_MS)).then(
    (r) => r as HubStatus,
    (e) => ({ error: (e as Error).message }),
  );

const PAGE = 500;

const OLD_HUB = "hub: its answer lacks the sessions' more or the tasks' holder; upgrade the hub for tender team";

/** `tender team`: the sessions and live claims in the token's repos, from `GET /v1/presence` and every page of `GET /v1/tasks?held=1`; a failure is `{error}`. */
export async function team(io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>): Promise<Team | { error: string }> {
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const bearer = token(node);
    const get = (path: string) => call(io, node, "GET", path, undefined, bearer, signal);
    // A hub from before held=1 ignores it and lists every task, so a row without `holder` refuses the answer.
    const claims = async (after = "", got: Wire[] = []): Promise<Wire[]> => {
      const { tasks } = await get(`/v1/tasks?held=1${after && `&after=${after}`}`);
      if (!Array.isArray(tasks) || tasks.some((t) => t?.holder === undefined)) throw new Error(OLD_HUB);
      got.push(...tasks);
      return tasks.length < PAGE ? got : claims(tasks.at(-1).id, got);
    };
    const [p, held] = await Promise.all([get("/v1/presence"), claims()]);
    if (!Array.isArray(p.sessions) || typeof p.more !== "boolean") throw new Error(OLD_HUB);
    return { sessions: p.sessions, claims: held, more: p.more };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

const field = (x: unknown, max = 80) => clean(String(x ?? "-"), max);
const who = (name: unknown, owner: unknown) => (owner === null ? field(name, 64) : `${field(name, 64)} via ${field(owner, 64)}`);

/** `tender team`'s lines: each session, then each claim, never merged, since a session can be linked to a task someone else holds. */
export function teamLines(t: Team | { error: string }, now = Date.now()) {
  if ("error" in t) return [clean(t.error, 200)];
  return [
    ...t.sessions.map((p) => `session ${who(p.identity, p.owner)}  ${field(p.state, 16)}  ${field(p.repo)}  ${field(p.task, 32)}  ${field(p.branch, 160)}  seen ${dur(Math.max(0, now - p.last_seen_at))} ago`),
    ...t.claims.map((c) => `claim ${field(c.id, 32)}  ${c.state === "blocked" ? "awaiting human" : field(c.state, 16)}  ${field(c.repo)}  ${c.holder === null ? "-" : who(c.holder, c.holder_owner)}  ${field(c.title, 120)}`),
    ...(t.more ? ["more sessions not shown"] : []),
  ];
}

/** `status`'s hub lines: a summary, then each node, area, open ask and overlap. */
export function hubLines(url: string, h: HubView, now = Date.now()) {
  if ("error" in h) return [`hub ${clean(url, 80)}  ${clean(h.error, 200)}`];
  return [
    `hub ${clean(url, 80)}  ${plural(h.nodes.length, "node")}, ${following(h)} following  ${plural(h.areas.length, "area")}  ${plural(h.asks.length, "open ask")}  outbox ${h.outbox}`,
    ...h.nodes.map((n) => `node ${clean(n.name, 64)}  ${n.following ? "following" : "not following"}  ${plural(n.sessions, "session")}  seen ${n.last_seen_at === null ? "never" : `${dur(Math.max(0, now - n.last_seen_at))} ago`}`),
    ...h.areas.map((a) => `area ${clean(a.repo, 80)}  ${a.task ?? "-"}  ${clean(a.holder ?? "-", 64)}  ${a.source} ${a.mode}  ${clean(a.paths.slice(0, 3).join(", "), 160)}${a.paths.length > 3 ? ` +${a.paths.length - 3}` : ""}`),
    ...h.asks.map((a) => `ask ${a.id}  ${a.task}  ${a.kind}  from ${clean(a.from, 64)}  ${clean(a.question, 120)}`),
    ...(h.overlaps ?? []).map(overlapLine),
  ];
}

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
export async function inbox(io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>, after = 0) {
  const page = (await call(io, node, "GET", `/v1/status?inbox=${after}`)).inbox as Inbox;
  return [...page.items.map(itemLine), ...(page.next === null ? [] : [`more: tender inbox --after ${page.next}`])].join("\n");
}

/** The dashboard's hub chip: following/all nodes, areas and outbox, then open asks highlighted, since they need you. */
export function hubChip(h: HubView | undefined, P: Palette): Line {
  if (!h) return [];
  const bg = { bg: P.head };
  if ("error" in h) return [s(P, "warn", " hub ✕ ", { ...bg, b: true })];
  return [
    s(P, "dim", ` ⇄ ${following(h)}/${plural(h.nodes.length, "node")} · ${plural(h.areas.length, "area")} · outbox ${h.outbox} `, bg),
    ...(h.asks.length ? [s(P, "warn", ` ${plural(h.asks.length, "ask")} `, { ...bg, b: true })] : []),
  ];
}
