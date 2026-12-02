import type { HubStatus } from "../hub/status";
import { call } from "../node/cli";
import type { Config, Io } from "../types";
import { clean } from "../util";
import { type Line, type Palette, s } from "./dash-view";
import { dur } from "./status";

export type HubView = HubStatus | { error: string };

const TIMEOUT_MS = 5000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const following = (h: HubStatus) => h.nodes.filter((n) => n.following).length;

/** The hub's `GET /v1/status` for this node's token; a refusal or an unreachable hub is `{error}`, so the worktrees still show. */
export const hubStatus = (io: Pick<Io, "fetch">, node: NonNullable<Config["node"]>): Promise<HubView> =>
  call(io, node, "GET", "/v1/status", undefined, undefined, AbortSignal.timeout(TIMEOUT_MS)).then(
    (r) => r as HubStatus,
    (e) => ({ error: (e as Error).message }),
  );

/** `status`'s hub lines: a summary, then each node, area, open ask and overlap. */
export function hubLines(url: string, h: HubView, now = Date.now()) {
  if ("error" in h) return [`hub ${clean(url, 80)}  ${clean(h.error, 200)}`];
  return [
    `hub ${clean(url, 80)}  ${plural(h.nodes.length, "node")}, ${following(h)} following  ${plural(h.areas.length, "area")}  ${plural(h.asks.length, "open ask")}  outbox ${h.outbox}`,
    ...h.nodes.map((n) => `node ${clean(n.name, 64)}  ${n.following ? "following" : "not following"}  ${plural(n.sessions, "session")}  seen ${n.last_seen_at === null ? "never" : `${dur(Math.max(0, now - n.last_seen_at))} ago`}`),
    ...h.areas.map((a) => `area ${clean(a.repo, 80)}  ${a.task ?? "-"}  ${clean(a.holder ?? "-", 64)}  ${a.source} ${a.mode}  ${clean(a.paths.slice(0, 3).join(", "), 160)}${a.paths.length > 3 ? ` +${a.paths.length - 3}` : ""}`),
    ...h.asks.map((a) => `ask ${a.id}  ${a.task}  ${a.kind}  from ${clean(a.from, 64)}  ${clean(a.question, 120)}`),
    ...(h.overlaps ?? []).map((o) => `overlap ${clean(o.repo, 80)}  ${clean(o.session, 160)}  ${o.task ?? "-"} ~ ${o.other ?? "-"} (${clean(o.by ?? "no owner", 64)})  ${o.files ? `${o.files} files` : "dirs"}  ${clean(o.dirs.join(", "), 160)}`),
  ];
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
