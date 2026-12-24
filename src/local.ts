import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubFile, openHubDb } from "./db";
import { hub, type HubOptions } from "./hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "./hub/auth";
import { gate } from "./hub/gate";
import { hubEvents } from "./hub/runs";
import { loops } from "./hub/serve";
import { follow, LOCAL_HUB, NODE_DB, openNodeDb } from "./node/client";
import { deliverEvent } from "./node/deliver";
import { notifying } from "./notify";
import { invalidTracker, makeTracker, refRouter, watches } from "./trackers";
import { sessionOf } from "./config/repo-config";
import { attributionOf, judgeOf } from "./config/config";
import { cloned } from "./session/clone";
import type { Config, Io, Session } from "./types";
import { save } from "./util";

const OWNER = "owner";

/** Doctor's tracker check: each source's tracker read as the hub's first poll reads it. */
export async function probeSources(cfg: Config, ro: Io, say: (m: string) => void, fail: (m: string) => void) {
  for (const s of cfg.sources) {
    try {
      const logged: string[] = [];
      const tr = makeTracker(s, { ...ro, log: (m) => void logged.push(m) }, Object.keys(cfg.repos));
      const why = invalidTracker(tr);
      if (why) throw new Error(why);
      if (!tr.changes && !tr.webhook) throw new Error(`tracker ${s.tracker} has neither changes nor webhook, so the hub would never make a task for its tickets`);
      if (!tr.changes && cfg.runner && runsLocal(cfg)) throw new Error(webhookOnly(s.tracker));
      const read = await tr.changes?.(undefined, Date.now());
      // Adapters log and return no cursor when a whole read fails, so the hub would retry it forever.
      if (read && !read.cursor && !read.tickets.length) throw new Error(logged.pop() ?? "its first changes read failed");
      for (const m of logged) say(`WARN source ${s.name}: ${m}`);
    } catch (e) {
      fail(`source ${s.name} failed: ${(e as Error).message}`);
    }
  }
}

export const runsLocal = (cfg: Config) => !cfg.node;

/** What `runner run` and `runner doctor` say of a runner whose local hub polls trackers: no other hub may. */
export const localHubWarnings = (cfg: Config) =>
  cfg.runner && runsLocal(cfg) && cfg.sources.length
    ? [`local hub: this machine is the only hub for ${cfg.sources.map((s) => `${s.name} (${s.tracker})`).join(", ")}; a second machine on the same tracker must join it (runner.hub), or both will work the same tickets`]
    : [];

/** Each repo's `tracker.<system>` block from its `.tender/` at its freshly fetched base commit; any repo unread fails it all. */
export function projectTargets(cfg: Config, io: Io, system: string, sessions = new Map<string, Promise<Session | undefined>>()) {
  // Settled before failing, so no clone outlives the map and races a start.
  return Promise.allSettled(
    Object.values(cfg.repos).map(async (r) => {
      try {
        if (!(await cloned(cfg, io, r))) return [];
        const s = await sessionOf(io, sessions, r);
        if (!s) throw new Error("invalid .tender/");
        return s.tracker?.[system] === undefined ? [] : [{ repo: r.key, target: s.tracker[system] }];
      } catch (e) {
        io.log(`${r.key}: ${system} project map unavailable, project-routed tickets wait: ${(e as Error).message}`);
        throw e;
      }
    }),
  ).then((x) => {
    const failed = x.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    return x.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  });
}

/** Each system's `projectTargets`, one read shared by the callers that ask while it runs: a listing's tickets ask at once, and parallel reads would race to clone the same repo. */
export function projectMap(cfg: Config, io: Io) {
  const reading = new Map<string, ReturnType<typeof projectTargets>>();
  return (system: string) => () => reading.get(system) ?? reading.set(system, projectTargets(cfg, io, system).finally(() => reading.delete(system))).get(system)!;
}

type Policy = Pick<HubOptions, "areasOf" | "pace" | "app"> & { attribution?: (repo: string) => boolean };

const webhookOnly = (system: string, runner = true) => `tracker ${system} takes only webhooks, and a local hub has no listener; run hub serve for it and ${runner ? "set runner.hub" : "reach it through a tender.json whose dev.hub and dev.token name it"}`;

/** The local hub over `hubFile(cfg)`, fed by `cfg`'s sources through `io` as `hub serve` is, with its owner token and, with `node` (`run`, `open`, `resume`), its node token, each in `workspaceRoot`, minted when missing or dead. On a hub-only host with several owners it mints no owner token and throws. */
export function localHub(cfg: Config, log: (m: string) => void, io: Io, { node = false, now = Date.now, areasOf, pace, app, attribution }: Policy & { node?: boolean; now?: () => number } = {}) {
  let event: NonNullable<Io["event"]> = () => {};
  const tio: Io = { ...io, event: (...a) => event(...a) };
  const ws = watches(cfg, tio, projectMap(cfg, tio));
  const hooked = ws.find((w) => !w.tracker.changes);
  if (hooked) throw new Error(`source ${hooked.adapter}: ${webhookOnly(hooked.system, node)}`);
  const tickets = refRouter(cfg, tio);
  mkdirSync(dirname(hubFile(cfg)), { recursive: true });
  const db = openHubDb(hubFile(cfg));
  event = hubEvents(db, cfg.host, log);
  const owner = { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "owner.token"), local: true as const };
  const self = { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "node.token"), local: true as const };
  const holder = (token: string | undefined) => {
    try {
      return token ? authenticate(db, now, token).identityId : undefined;
    } catch {
      return undefined;
    }
  };
  const kept = (file: string, mint: () => { token: string; agentId?: number }) => {
    let token: string | undefined;
    try {
      token = readFileSync(file, "utf8").trim();
    } catch {}
    const agentId = holder(token);
    if (agentId !== undefined) return { token: token!, agentId };
    const minted = mint();
    save(file, `${minted.token}\n`);
    return minted;
  };
  // The human who owns this host's agent, whose name no other owner's agent may take, else the first; a second human would make `agent new` ask for --owner.
  const human = () => db.query<{ name: string }, [string]>("SELECT name FROM identities WHERE kind = 'human' ORDER BY id = (SELECT owner_id FROM identities WHERE kind = 'agent' AND pool_id IS NULL AND lower(name) = lower(?)) DESC, id LIMIT 1").get(cfg.host)?.name ?? OWNER;
  const mintOwner = () => {
    const names = db.query<{ name: string }, []>("SELECT name FROM identities WHERE kind = 'human' ORDER BY id").all().map((h) => h.name);
    if (!cfg.runner && names.length > 1) throw new Error(`this hub has several owners (${names.join(", ")}), so a command here cannot tell which one you are: use a tender.json whose dev.hub names this hub and dev.token holds your token from \`tender hub owner-token <name>\``);
    return { token: ownerToken(db, now(), human()) };
  };
  const mintNode = () => redeem(db, now(), newAgent(db, now(), cfg.host, human(), { force: true }));
  let nodeHeld: { token: string; agentId?: number } | undefined;
  try {
    kept(owner.tokenFile, mintOwner);
    nodeHeld = node ? kept(self.tokenFile, mintNode) : undefined;
  } catch (e) {
    db.close();
    throw e;
  }
  const old = new Set<string>();
  const nodeCap = { claims: cfg.maxConcurrent, is: (identityId: number) => identityId === nodeHeld?.agentId };
  const api = hub(db, now, ws, log, { areasOf, hopLimit: cfg.hub?.hopLimit, pace, route: tickets, app, nodeCap, judge: judgeOf(cfg) });
  // A node token is a session token, dead once idle or as old as SESSION_LIFE allows; a long run re-mints it, and callers holding an old one (the feed) get the new one.
  const fresh = (bearer: string) => {
    if (nodeHeld === undefined || (bearer !== nodeHeld.token && !old.has(bearer))) return bearer;
    if (holder(nodeHeld.token) === undefined) {
      old.add(nodeHeld.token);
      nodeHeld = kept(self.tokenFile, mintNode);
    }
    return nodeHeld.token;
  };
  const route = (real: typeof fetch) =>
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (!r.url.startsWith(`${LOCAL_HUB}/`)) return real(r);
      const bearer = r.headers.get("authorization")?.replace(/^Bearer /, "");
      if (bearer) r.headers.set("authorization", `Bearer ${fresh(bearer)}`);
      return api.fetch(r);
    }) as typeof fetch;
  // Gate bounces and `tender msg` reach a run session's inbox only through the feed, which `tender node` follows on a worker host.
  const start = () => {
    const hio = { ...io, fetch: route(io.fetch), event: notifying(hubEvents(db, cfg.host, log), cfg, log) };
    const stop = loops(db, api, log, { route: tickets, watches: ws, gate: (stopped) => gate(db, now, cfg, hio, tickets, stopped), gateMs: cfg.hub?.gateMs ?? 60_000, mention: cfg.hub?.mention ?? {}, now, io: hio, attribution: attribution ?? attributionOf(cfg) });
    if (!node) return stop;
    const ndb = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
    const ended = new AbortController();
    const fed = follow({ fetch: hio.fetch, log }, self, ndb, (e) => deliverEvent(ndb, {}, e, log), ended.signal).catch((e) => log(`feed stopped: ${(e as Error).message}`));
    return () => {
      stop();
      ended.abort();
      void fed.finally(() => ndb.close());
    };
  };
  return { db, api, route, start, node: self, owner };
}
