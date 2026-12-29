import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SHARES, validGlob, validRepo } from "../config/config";
import { forgeOf } from "../forges";
import { CLOSED } from "../protocol";
import { branchTicket, ticketRefs } from "../trackers/registry";
import type { Config, Io, Share } from "../types";
import { secretNames, withoutSessionSecrets } from "../session/grants";
import { GIT, read, yaml } from "../util";
import { call, renewed, type Wire } from "./cli";
import { DEAD_MS, fatal } from "./client";
import { changed } from "./observe";
import { bind, enqueue, senderTag, type Session, sessionProcess } from "./registry";

type Node = NonNullable<Config["node"]>;
type Row = Session & { cwd: string | null; attempt_id: number | null; fence: number | null; ticket: string | null; branch: string | null; share: "private" | Share | null; link: string | null };
type Hold = { attempt_id: number; fence: number };
// A link in flight: its requests reuse `key`, so a lost answer replays rather than repeats.
// `mine`: the attempt this session last held, so a relink to it is no news to its holder.
type Pending = { branch: string; repo: string; key: string; paths: string[]; mine?: number };
type LinkState =
  | { state: "inactive" | "releasing" | "claimed" | "linked" | "skipped" | "unlinked"; mine?: undefined }
  | { state: "pending"; sent: Pending; mine?: number }
  | { state: "lost"; mine: number };

// The refusals that mean the claim is no longer this session's, as for a worker.
const LOST = ["fence_stale", "forbidden", "not_found"];
const lost = (e: unknown) => LOST.includes((e as { code?: string }).code ?? "");
// The refusals that end a branch's link; a `version_skew` ends with this machine's upgrade, so its link stays in flight.
const settled = (e: unknown) => fatal(e) && (e as { code?: string }).code !== "version_skew";

export function repoShare(top: string): Share {
  const file = join(top, ".tender", "config.yaml");
  try {
    if (statSync(file).size > 64 * 1024) return "explicit";
    const v: unknown = yaml(readFileSync(file, "utf8")) ?? {};
    if (typeof v !== "object" || Array.isArray(v)) return "explicit";
    const share = (v as { share?: unknown }).share;
    return share === undefined ? "ticket-branch" : SHARES.includes(share as Share) ? (share as Share) : "explicit";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "ticket-branch" : "explicit";
  }
}

const post = (io: Pick<Io, "fetch">, node: Node, path: string, body: object, key?: string) => call(io, node, "POST", path, body, { signal: AbortSignal.timeout(DEAD_MS), key });
const at = (task: string, what: string) => `/v1/tasks/${encodeURIComponent(task)}/${what}`;

/**
 * What a session's row says of its link, the first that holds. `inactive` is dead or private with nothing to release; `lost` held attempt `mine`.
 * A task wins over a `link` another process's bind raced, and a `link` over `branch`, the last branch settled without a task, which `tend` still skips while HEAD is on it.
 */
export function linkState(s: Pick<Row, "dead_at" | "share" | "task" | "attempt_id" | "branch" | "link">): LinkState {
  if (s.dead_at !== null || s.share === "private") return { state: s.task === null ? "inactive" : "releasing" };
  if (s.attempt_id !== null) return { state: "claimed" };
  if (s.task !== null) return { state: "linked" };
  const link: Partial<Pending> = s.link ? JSON.parse(s.link) : {};
  if (link.key !== undefined) return { state: "pending", sent: link as Pending, mine: link.mine };
  if (link.mine !== undefined) return { state: "lost", mine: link.mine };
  return { state: s.branch !== null ? "skipped" : "unlinked" };
}

export async function tend(io: Io, node: Node, db: Database, cfg: Partial<Pick<Config, "sshAliases" | "repos">> = {}) {
  const env = withoutSessionSecrets(secretNames(cfg));
  const verified = new Set<string>();
  const unbind = (s: Row, link: Partial<Pending> | null = null) => db.run("UPDATE sessions SET task = NULL, attempt_id = NULL, fence = NULL, ticket = NULL, branch = NULL, link = ? WHERE cli = ? AND id = ? AND task IS ? AND attempt_id IS ?", [link && JSON.stringify(link), s.cli, s.id, s.task, s.attempt_id]);
  const release = async (s: Row, reason: string) => {
    if (s.attempt_id !== null)
      await post(io, node, at(s.task!, "release"), { attempt_id: s.attempt_id, fence: s.fence, reason }).catch((e) => {
        if (!lost(e)) throw e;
      });
  };
  const renewing: Row[] = [];
  for (const s of db.query<Row, []>("SELECT * FROM sessions ORDER BY registered_at, cli, id").all()) {
    try {
      const { state } = linkState(s);
      if (state === "inactive") continue;
      if (state === "releasing") {
        await release(s, s.dead_at !== null ? "session ended" : "session went private");
        unbind(s);
        continue;
      }
      const [where, origin] = s.cwd ? await Promise.all([head(io, s.cwd, env).catch((e) => void io.log(`session ${s.cli}:${s.id}: ${(e as Error).message}`)), read(io, [...GIT, "-C", s.cwd, "remote", "get-url", "origin"], undefined, undefined, { env }).then((u) => forgeOf().remoteRepo(u.trim(), cfg), () => undefined)]) : [];
      const repo = validRepo(origin) ? origin! : s.repo;
      // Only onto the checkout it was read from: a re-registration meanwhile may have moved the session. An origin moved to another repo takes the branch with it, and an unbound branch's skip is the old repo's.
      const kept = db.run("UPDATE sessions SET head = ?, branch = iif(task IS NULL AND repo IS NOT ?2, NULL, branch), link = iif(task IS NULL AND repo IS NOT NULL AND repo IS NOT ?2, NULL, link), repo = ?2 WHERE cli = ? AND id = ? AND cwd IS ? AND repo IS ?", [where?.branch ?? null, repo, s.cli, s.id, s.cwd, s.repo]).changes > 0;
      if (kept && repo === origin) {
        if (s.task === null && s.repo !== repo) [s.branch, s.link] = [null, s.repo === null ? s.link : null];
        s.repo = repo;
        verified.add(`${s.cli}:${s.id} ${repo}`);
      }
      // A detached HEAD (a rebase, a bisect) names no branch, so it neither releases nor links.
      const ticket = where?.branch ? branchTicket(where.branch) : undefined;
      if (s.ticket !== null && where?.branch && ticket !== s.ticket) {
        await release(s, `branch ${where.branch} left ${s.ticket}`);
        unbind(s);
        Object.assign(s, { task: null, attempt_id: null, branch: null, link: null });
      } else if (state === "claimed") {
        renewing.push(s);
        continue;
      } else if (state === "linked") continue;
      if (!where?.branch || where.branch === s.branch || !ticket || !s.repo) continue;
      if ((s.share ?? node.share?.[s.repo] ?? repoShare(where.top)) !== "ticket-branch") continue;
      await link(io, node, db, s, s.repo, where.branch, ticket, env);
    } catch (e) {
      io.log(`session ${s.cli}:${s.id}: ${(e as Error).message}`);
    }
  }
  if (renewing.length) {
    // One request for every session's claim; a refused claim unbinds only its session.
    const got = await post(io, node, "/v1/renew", { holds: renewing.map((s) => ({ task: s.task, attempt_id: s.attempt_id, fence: s.fence })) }).catch((e: Error) => e);
    renewing.forEach((s, i) => {
      try {
        if (got instanceof Error) throw got;
        renewed(got.leases?.[i]);
      } catch (e) {
        if (!lost(e)) return io.log(`session ${s.cli}:${s.id}: ${(e as Error).message}`);
        io.log(`session ${s.cli}:${s.id}: ${s.task} no longer held (${(e as Error).message}); unbound`);
        unbind(s, { mine: s.attempt_id! });
      }
    });
  }
  return verified;
}

/** A task its branch's ticket names is released, as a linked one is, when the branch leaves it. */
export async function bindClaim(io: Pick<Io, "fetch" | "log" | "run">, node: Node, db: Database, task: string, hold: Hold, proc = sessionProcess()) {
  const was = proc && db.query<Row, [number, string]>("SELECT * FROM sessions WHERE pid = ? AND proc_start = ? AND dead_at IS NULL").get(proc.pid, proc.start);
  if (!was || !bind(db, task, proc, hold)) return false;
  if (was.attempt_id != null && was.task !== task)
    await post(io, node, at(was.task!, "release"), { attempt_id: was.attempt_id, fence: was.fence, reason: `session took ${task}` }).catch((e) => lost(e) || io.log(`${was.task} not released: ${(e as Error).message}`));
  const where = was.cwd && was.repo ? await head(io as Io, was.cwd).catch(() => undefined) : undefined;
  const ticket = where?.branch ? branchTicket(where.branch) : undefined;
  if (!ticket || was.ticket === ticket) return true;
  for (const [system, id] of ticketRefs(was.repo!, ticket)) {
    const named = await call(io, node, "GET", `/v1/tasks/${encodeURIComponent(`${system}:${id}`)}`).catch(() => undefined);
    if ((named?.task as Wire | undefined)?.id !== task) continue;
    db.run("UPDATE sessions SET ticket = ?, branch = ? WHERE cli = ? AND id = ? AND task = ?", [ticket, where!.branch, was.cli, was.id, task]);
    break;
  }
  return true;
}

async function head(io: Io, cwd: string, env?: Record<string, string>) {
  const [top = "", ref = ""] = (await read(io, [...GIT, "--no-optional-locks", "-C", cwd, "rev-parse", "--show-toplevel", "--symbolic-full-name", "HEAD"], undefined, undefined, { env })).split("\n");
  return { top, branch: ref.startsWith("refs/heads/") ? ref.slice(11) : null };
}

async function link(io: Io, node: Node, db: Database, s: Row, repo: string, branch: string, ticket: string, env: Record<string, string>) {
  const who = `session ${s.cli}:${s.id}`;
  // Rechecked after each await: `tender private` or another claim may land meanwhile.
  const free = () => db.query("SELECT 1 FROM sessions WHERE cli = ? AND id = ? AND task IS NULL AND dead_at IS NULL AND share IS NOT 'private'").get(s.cli, s.id) !== null;
  const record = (task: string | null, hold?: Hold) =>
    db.run("UPDATE sessions SET task = ?, attempt_id = ?, fence = ?, ticket = ?, branch = ?, link = NULL WHERE cli = ? AND id = ? AND task IS NULL AND dead_at IS NULL AND share IS NOT 'private'", [task, hold?.attempt_id ?? null, hold?.fence ?? null, task && ticket, branch, s.cli, s.id]).changes > 0;
  const was = linkState(s);
  const sent = was.state === "pending" && was.sent.branch === branch && was.sent.repo === repo ? was.sent : undefined;
  const p: Pending = sent ?? { branch, repo, key: crypto.randomUUID(), mine: was.mine, paths: s.cwd ? (await changed(io, [...GIT, "--no-optional-locks", "-C", s.cwd], true, env).catch(() => [])).filter(validGlob) : [] };
  if (!free()) return;
  if (!sent) db.run("UPDATE sessions SET link = ? WHERE cli = ? AND id = ?", [JSON.stringify(p), s.cli, s.id]);
  const send = (path: string, body: object, what: string) => post(io, node, path, body, `${p.key}:${what}`);
  const rekey = () => db.run("UPDATE sessions SET link = ? WHERE cli = ? AND id = ?", [JSON.stringify({ mine: p.mine }), s.cli, s.id]);
  let r: Wire;
  try {
    r = await send("/v1/tasks/propose", { repo, title: branch, ticket, for: "me", ...(p.paths.length && { paths: p.paths }) }, "propose");
  } catch (e) {
    if (!settled(e)) throw e;
    io.log(`${who}: branch ${branch} links no task: ${(e as Error).message}`);
    return record(null);
  }
  const t = r.task as Wire;
  if (r.result === "possible_duplicate") {
    const like = (r.duplicate_of as string[]).map((d, i) => `${d} (${r.duplicate_owners?.[i] ?? "no owner"})`).join(", ");
    if (record(null)) enqueue(db, s.cli, s.id, `tender: branch ${branch} made ${t.id} for ${ticket}, which may duplicate ${like}; it waits blocked and is not claimed. Ask on that task, or reopen ${t.id} if it is separate work.`);
    return;
  }
  if (CLOSED.includes(t.state)) return void record(null);
  // Left unlinked with a fresh key, so a later pass proposes and claims anew once a human unparks it.
  const paused = () => {
    rekey();
    io.log(`${who}: ${t.id} is paused; claimed once a human unparks it`);
  };
  if (t.state === "open" || t.state === "requeued") {
    if (t.paused) return paused();
    try {
      if (!free()) return;
      const hold = (await send(at(t.id, "claim"), { session: true, ...(r.result === "existing" && t.state === "open" && { reserve: true }) }, `claim:${t.id}`)) as Hold;
      if (record(t.id, hold)) return;
      return void (await post(io, node, at(t.id, "release"), { attempt_id: hold.attempt_id, fence: hold.fence, reason: "session went private or took another task" }).catch((e) => lost(e) || io.log(`${who}: ${t.id} not released: ${(e as Error).message}`)));
    } catch (e) {
      if (!settled(e)) throw e;
      if ((e as { code?: string }).code === "paused") return paused();
      io.log(`${who}: ${t.id} linked, not claimed: ${(e as Error).message}`);
    }
  }
  if (!record(t.id) || t.attempt_id === p.mine) return;
  // Another session here holding it is this developer's own claim: no notice.
  if (db.query("SELECT 1 FROM sessions WHERE task = ? AND attempt_id IS NOT NULL AND dead_at IS NULL").get(t.id)) return;
  // The hub drops the same author's repeat of this body on the task, so a holder hears it once.
  await send(at(t.id, "messages"), { kind: "status", body: `A session on branch ${branch} works on ${ticket} too; it is linked to ${t.id} for awareness and has not claimed it.`, ...(t.claimed_by !== null && { mentions: ["holder"] }), sender: senderTag(s) }, `notice:${t.id}`).catch((e) => io.log(`${who}: notice on ${t.id} not sent: ${(e as Error).message}`));
}
