import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES, AGENTS, authSource } from "../agents";
import { repoDir } from "../config/config";
import { forgeOf } from "../forges";
import { HOST_LOGIN, tokenIn } from "../forges/forge";
import { hubTokenFile } from "../session/launcher";
import { winName } from "../session/windows";
import type { Config, Io } from "../types";
import { once, save } from "../util";
import { clearing } from "../warnings";
import type { Wire } from "./cli";
import type { Row } from "./worker";

// Above nono's 15 min capture cache plus a tick, so a cached App token never outlives its hour.
export const APP_REFRESH_MS = 20 * 60_000;
// A hub-held agent login is asked for again hourly, so a session's copy follows the hub's weekly refresh, and sooner once under 20 h is left.
const LOGIN_REFRESH_MS = 20 * 3_600_000;
const LOGIN_ASK_MS = 3_600_000;
const LOGIN_RETRY_MS = 5 * 60_000;

export function claimFiles(
  cfg: Config & { node: NonNullable<Config["node"]> },
  io: Io,
  { post, row, at, hold, refused, revive, due, unstopped }: { post: (path: string, body?: object) => Promise<Wire>; row: (repo: string, ticket: string) => Row | undefined; at: (r: Row, op: string) => string; hold: (r: Row) => object; refused: (e: unknown) => boolean; revive: (r: Row) => Promise<boolean>; due: (r: Row) => boolean; unstopped: Set<string> },
) {
  const revoking = new Set<Promise<void>>();
  const revoke = (r: Pick<Row, "repo" | "ticket">, token: string) => {
    const sent = forgeOf(r.repo).revokeToken?.(io, token).catch((e: Error) => io.log(`${r.repo}/${r.ticket}: App token not revoked, it expires within the hour: ${e.message}`));
    if (sent) revoking.add(sent), void sent.then(() => revoking.delete(sent));
  };
  const emptyApp = (r: Pick<Row, "repo" | "ticket">) =>
    clearing(io, "app", r.repo, r.ticket, () => {
      if (!existsSync(appFile(r))) return;
      const token = tokenIn(readFileSync(appFile(r), "utf8"));
      save(appFile(r), "");
      // Revoked too, so neither a running push nor nono's capture cache can use it for the rest of its hour.
      if (token && token !== HOST_LOGIN) revoke(r, token);
    });
  // The App token, or the host's login, goes with the claim, whether or not its session stopped.
  const unmint = (r: Pick<Row, "repo" | "ticket">) => {
    try {
      emptyApp(r);
    } catch (e) {
      unstopped.add(winName(r.repo, r.ticket));
      io.log(`${r.repo}/${r.ticket}: App token file not emptied, tried again each tick: ${(e as Error).message}`);
    }
  };
  // When each claim's App token expires, by this clock; unknown after a restart, so refreshed at once.
  const expiry = new Map<string, number>();
  const appFile = (r: Pick<Row, "repo" | "ticket">) => forgeOf(r.repo).tokenFile(repoDir(cfg, r.repo), r.ticket);
  // A refresh runs outside the queue, so its answer may land after the claim ended.
  const gone = (r: Row) => {
    const now = row(r.repo, r.ticket);
    return now?.state !== r.state || now.attempt_id !== r.attempt_id;
  };
  const usesHost = (r: Row) => existsSync(appFile(r)) && tokenIn(readFileSync(appFile(r), "utf8")) === HOST_LOGIN;
  // Only the hub's explicit `not_configured` starts a session on the host's gh login, and never moves a running one onto it; a refusal empties the file, so nono's capture fails instead.
  const mint = async (r: Row, start = true, revived = false): Promise<string | undefined> => {
    const k = winName(r.repo, r.ticket);
    try {
      const got = await post(at(r, "github-token"), hold(r));
      if (typeof got.token !== "string" || got.token === HOST_LOGIN || tokenIn(got.token) !== got.token) throw new Error("the hub's answer holds no GitHub token");
      if (gone(r)) return revoke(r, got.token), undefined;
      save(appFile(r), got.token);
      expiry.set(k, Date.parse(got.expires_at));
      return got.co_author;
    } catch (e) {
      if (gone(r)) return;
      expiry.delete(k);
      if ((e as { code?: string }).code === "not_configured") {
        if (!start) throw new Error("the hub has no GitHub App any more, so this session's pushes fail once its token expires");
        return void save(appFile(r), HOST_LOGIN);
      }
      // The hub may have an App by now, so a failed start leaves no `host` from an earlier one.
      if (start && usesHost(r)) emptyApp(r);
      if (!refused(e)) throw e;
      if (!revived && (await revive(r))) return mint(r, start, true);
      if (gone(r)) return;
      if (existsSync(appFile(r))) emptyApp(r);
      else save(appFile(r), "");
      throw e;
    }
  };
  // When each claim's hub-held agent logins (`runner.auth` source `hub`) are next asked for, by this clock; unknown after a restart, so asked at once.
  const loginDue = new Map<string, number>();
  const loginFiles = (r: Pick<Row, "repo" | "ticket">, all = false) => AGENT_NAMES.flatMap((n) => {
    const sources = all ? Object.values(AGENTS[n].auth) : [authSource(cfg, n)];
    return sources.flatMap((s) => {
      const file = s.claimFile?.(join(repoDir(cfg, r.repo), r.ticket));
      return file ? [[n, file] as const] : [];
    });
  });
  const unlogin = (r: Pick<Row, "repo" | "ticket">) => {
    for (const [n, file] of loginFiles(r, true)) {
      clearing(io, "login", r.repo, r.ticket, () => rmSync(file, { force: true }));
      loginDue.delete(`${winName(r.repo, r.ticket)} ${n}`);
    }
  };
  const unloginLater = (r: Pick<Row, "repo" | "ticket">) => {
    try {
      unlogin(r);
    } catch (e) {
      once(io, `${r.repo}/${r.ticket}: agent login files not removed, tried again each tick: ${(e as Error).message}`);
    }
  };
  // Asked for only by the live holder: at a start for the configured sources, where a failed ask empties the file, so only a session that needs the login fails; then by the tick for the files the session started with, keeping a served one.
  const logins = async (r: Row, start = true) => {
    if (start) unlogin(r);
    if (r.state !== "held") return;
    for (const [n, file] of start ? loginFiles(r) : loginFiles(r, true).filter(([, f]) => existsSync(f))) {
      const k = `${winName(r.repo, r.ticket)} ${n}`;
      if (!start && (loginDue.get(k) ?? 0) > Date.now()) continue;
      let got: Wire | undefined;
      try {
        got = await post(at(r, "agent-token"), { ...hold(r), agent: n });
        loginDue.set(k, Math.max(Math.min(Number(got.expires_at) - LOGIN_REFRESH_MS, Date.now() + LOGIN_ASK_MS), Date.now() + LOGIN_RETRY_MS));
      } catch (e) {
        loginDue.set(k, Date.now() + LOGIN_RETRY_MS);
        once(io, `${n} login ${r.task}: the hub served none: ${(e as Error).message}`);
      }
      // An answer that lands after the claim ended would bring back a file its end removed.
      const now = row(r.repo, r.ticket);
      if (now?.state !== "held" || now.attempt_id !== r.attempt_id) return;
      if (got) save(file, String(got.login));
      else if (start) save(file, "");
    }
  };
  const hubFile = (r: Pick<Row, "repo" | "ticket">) => hubTokenFile(repoDir(cfg, r.repo), r.ticket);
  const unseat = (r: Pick<Row, "repo" | "ticket">) => {
    try {
      clearing(io, "session", r.repo, r.ticket, () => rmSync(hubFile(r), { force: true }));
    } catch (e) {
      io.log(`${r.repo}/${r.ticket}: session token file not removed: ${(e as Error).message}`);
    }
  };
  const seat = async (r: Row, revived = false): Promise<void> => {
    if (cfg.node.local || r.state !== "held") return unseat(r);
    try {
      const got = await post(at(r, "session-token"), hold(r));
      save(hubFile(r), JSON.stringify({ hub: cfg.node.hub, task: got.task, token: got.token }));
    } catch (e) {
      // A resume's lease may have lapsed while handed off; renewing revives it, as for the App token.
      if (!revived && refused(e) && (await revive(r).catch(() => false))) return seat(r, true);
      unseat(r);
      io.log(`session token ${r.task}: not minted, so its session uses the run files: ${(e as Error).message}`);
    }
  };
  // Any content: an ended claim's file that still lets its session push, by either login.
  const minted = (r: Row) => (statSync(appFile(r), { throwIfNoEntry: false })?.size ?? 0) > 0;
  const fresh = async (repo: string, ticket: string) => {
    const r = row(repo, ticket);
    if (r?.state !== "held" || due(r)) throw new Error(`${repo}/${ticket}: no live claim of this node to push with`);
    if (!minted(r) || usesHost(r) || (expiry.get(winName(repo, ticket)) ?? 0) - Date.now() > APP_REFRESH_MS) return;
    await mint(r, false).catch((e) => once(io, `github token ${r.task}: not refreshed: ${(e as Error).message}`));
  };
  return { appFile, emptyApp, expiry, fresh, logins, mint, minted, revoked: () => Promise.all(revoking), seat, unlogin, unloginLater, unmint, unseat };
}
