import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubFile, openHubDb } from "./db";
import { hub } from "./hub/api";
import { authenticate, join as redeem, newAgent, ownerToken } from "./hub/auth";
import { gate } from "./hub/gate";
import { hubEvents } from "./hub/runs";
import { loops } from "./hub/serve";
import { follow, NODE_DB, openNodeDb } from "./node/client";
import { save } from "./node/cli";
import { deliverEvent } from "./node/deliver";
import type { Config, Io } from "./types";

/** The URL a local hub answers on, in-process only. */
export const LOCAL_HUB = "http://tender.local";
const OWNER = "owner";

/** A host with repos and neither a node nor sources runs hub tasks on its own local hub. */
export const runsLocal = (cfg: Config) => !cfg.node && !cfg.sources.length && Object.keys(cfg.repos).length > 0;

type Policy = { areasOf?: Parameters<typeof hub>[4]; pace?: Parameters<typeof hub>[6]; app?: Parameters<typeof hub>[8] };

/** The local hub over `hubFile(cfg)`, its owner token and, with `node` (`run`, `open`, `resume`), its node token, each in `workspaceRoot`, minted when missing or dead. */
export function localHub(cfg: Config, log: (m: string) => void, { node = false, now = Date.now, areasOf, pace, app }: Policy & { node?: boolean; now?: () => number } = {}) {
  mkdirSync(dirname(hubFile(cfg)), { recursive: true });
  const db = openHubDb(hubFile(cfg));
  const owner = { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "owner.token") };
  const self = { hub: LOCAL_HUB, tokenFile: join(cfg.workspaceRoot, "node.token") };
  const live = (token: string | undefined) => {
    try {
      return !!token && !!authenticate(db, now(), token);
    } catch {
      return false;
    }
  };
  const kept = (file: string, mint: () => string) => {
    let token: string | undefined;
    try {
      token = readFileSync(file, "utf8").trim();
    } catch {}
    if (live(token)) return token!;
    token = mint();
    save(file, `${token}\n`);
    return token;
  };
  kept(owner.tokenFile, () => ownerToken(db, now(), OWNER));
  const mintNode = () => redeem(db, now(), newAgent(db, now(), cfg.host, OWNER, true)).token;
  let nodeToken = node ? kept(self.tokenFile, mintNode) : undefined;
  const old = new Set<string>();
  const api = hub(db, now, [], log, areasOf, cfg.hub?.hopLimit, pace, undefined, app);
  // A node token is a session token, dead after SESSION_LIFE; a long run re-mints it, and callers holding an old one (the feed) get the new one.
  const fresh = (bearer: string) => {
    if (nodeToken === undefined || (bearer !== nodeToken && !old.has(bearer))) return bearer;
    if (!live(nodeToken)) {
      old.add(nodeToken);
      nodeToken = kept(self.tokenFile, mintNode);
    }
    return nodeToken;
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
  const start = (io: Io) => {
    const hio = { ...io, event: hubEvents(db, cfg.host, log) };
    const none = () => undefined;
    const stop = loops(db, api, log, none, [], () => gate(db, now, cfg, hio, none), cfg.pollIntervalMs, cfg.hub?.mention ?? {}, now, io);
    const ndb = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
    void follow({ fetch: io.fetch, log }, self, ndb, (e) => deliverEvent(ndb, {}, e, log)).catch((e) => log(`feed stopped: ${(e as Error).message}`));
    return stop;
  };
  return { db, api, route, start, node: self, owner };
}
