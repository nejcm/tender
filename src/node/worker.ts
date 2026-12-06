import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { forgeOf } from "../forges";
import type { Bounds } from "../hub/areas";
import { COMMENTS_PAGE, LAUNCH_MARGIN, LEASE, type State } from "../hub/tasks";
import { handedOff, stopSession, windows, winName } from "../session/launcher";
import { clearParked } from "../session/parked";
import type { Grant } from "../trackers/tender";
import type { Config, Io, Ticket, TicketComment } from "../types";
import { call, save, token, type Wire } from "./cli";
import { LOCAL_HUB } from "./client";
import { ticketInbox } from "./registry";

type Row = { repo: string; ticket: string; task: string; attempt_id: number; fence: number; state: "held" | "ended" | "lost" };
type HubTask = { attempt_id: number | null; fence: number; state: State; kind: string; requeue_ok: number; awaiting_human?: true };
type Standing = { as: "holder" | "orphan" | "review" | "canceled" | "stale"; of?: "work" | "plan" };

export const RENEW_MS = 60_000;
const CALL_MS = 30_000;
// A give-back sent again waits less, so a hub that never answers cannot hold the pass lock.
const RETRY_MS = 5_000;
// Above nono's 15 min capture cache plus a tick, so a cached App token never outlives its hour.
export const APP_REFRESH_MS = 20 * 60_000;
const LOST = ["fence_stale", "forbidden", "not_found"];
// A claim-next the hub may have run with no answer back: a timeout, a dropped connection or a 5xx.
const unknown = (e: { status?: number }) => e.status === undefined || e.status >= 500;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A worker node's hub claims in `node.db`: a session starts only under a lease, which `tick` renews; one that loses its lease is stopped. */
export function worker(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database) {
  token(cfg.node);
  // The token is read per call, so one saved by a new join is used without a restart.
  const send = (method: "GET" | "POST", path: string, body?: object, key?: string, ms = CALL_MS) => call(io, cfg.node, method, path, body, undefined, AbortSignal.timeout(ms), key);
  const post = (path: string, body?: object, key?: string, ms?: number) => send("POST", path, body, key, ms);
  const row = (repo: string, ticket: string) => db.query<Row, [string, string]>("SELECT * FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket) ?? undefined;
  const mark = (r: Row, state: Row["state"]) => db.run("UPDATE attempts SET state = ? WHERE repo = ? AND ticket = ? AND attempt_id = ?", [state, r.repo, r.ticket, r.attempt_id]);
  const at = (r: Row, op: string) => `/v1/tasks/${r.task}/${op}`;
  const hold = (r: Row) => ({ attempt_id: r.attempt_id, fence: r.fence });
  const refused = (e: unknown) => LOST.includes((e as { code?: string }).code ?? "");
  const same = (r: Row, t: HubTask) => t.attempt_id === r.attempt_id && t.fence === r.fence;
  const fenced = (r: Row) => `/v1/tasks/${r.task}?attempt_id=${r.attempt_id}&fence=${r.fence}`;
  // A held row whose report the hub took, but whose answer was lost or never recorded.
  const reported = (r: Row) => send("GET", fenced(r)).then((got) => (got.standing as Standing).as === "review", (e) => (refused(e) ? false : Promise.reject(e)));
  // When each held claim was last claimed or renewed, by this clock.
  const since = new Map<string, number>();
  // Claimed and still in start(), which can fetch or clone for longer than a lease, so renewed with no window.
  const starting = new Set<string>();
  // A claim-next whose answer was lost, sent again unchanged so the hub replays a grant it made.
  let unanswered: { key: string; body: object } | undefined;
  // Tasks this host gave back or failed to start since the last pass began.
  const passed = new Set<string>();
  // Grants whose give-back never reached the hub, sent again before the next pull.
  const unreturned = new Map<string, { g: Grant; reason: string }>();
  const merges = new Map<string, string | undefined>();
  // One hub call at a time per node, so the renew timer never races a pass's report, release or exit.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const p = queue.then(f);
    queue = p.catch(() => {});
    return p;
  };
  // Marked lost only once stopped, so a failed stop is tried again; the exit proof then lets the hub requeue at once.
  const lose = async (r: Row, why: string) => {
    const wins = await windows(cfg, io);
    await stopSession(cfg, io, r.repo, r.ticket, wins);
    if (!wins.listed) throw new Error(`tmux windows unknown, so ${winName(r.repo, r.ticket)} may still run`);
    // Before the exit proof: once the window is gone no renew retries, so a lost answer would strand it.
    clearParked(io, repoDir(cfg, r.repo), r.ticket);
    await post(at(r, "exited"), hold(r)).catch((e) => {
      if (!refused(e)) throw e;
    });
    mark(r, "lost");
    io.log(`stopped ${r.repo}/${r.ticket}: ${r.task} ${why}; clone and files kept`);
  };
  // False when the hub refused the attempt, which is then stopped; true when written, or when no live claim of this node backs the session.
  const end = (repo: string, ticket: string, op: string, body: object = {}) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (r?.state !== "held") return r?.state !== "lost";
      try {
        await post(at(r, op), { ...hold(r), ...body });
      } catch (e) {
        if (!refused(e)) throw e;
        await lose(r, `refused: ${(e as Error).message}`);
        return false;
      }
      mark(r, "ended");
      return true;
    });

  // When each claim's App token expires, by this clock; unknown after a restart, so refreshed at once.
  const expiry = new Map<string, number>();
  const appFile = (r: Row) => forgeOf(r.repo).tokenFile(repoDir(cfg, r.repo), r.ticket);
  // A local hub with no App leaves the session on the host's gh login; a remote one fails the start. A refusal empties the file, so nono's capture fails instead.
  const mint = async (r: Row): Promise<string | undefined> => {
    const k = winName(r.repo, r.ticket);
    try {
      const got = await post(at(r, "github-token"), hold(r));
      save(appFile(r), got.token);
      expiry.set(k, Date.parse(got.expires_at));
      return got.co_author;
    } catch (e) {
      expiry.delete(k);
      if ((e as { code?: string }).code === "not_configured" && cfg.node.hub === LOCAL_HUB) return void rmSync(appFile(r), { force: true });
      if (refused(e)) save(appFile(r), "");
      throw e;
    }
  };
  const minted = (r: Row) => (statSync(appFile(r), { throwIfNoEntry: false })?.size ?? 0) > 0;
  const fresh = (repo: string, ticket: string) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost" || !minted(r) || (expiry.get(winName(repo, ticket)) ?? 0) - Date.now() > APP_REFRESH_MS) return;
      await mint(r).catch((e) => io.log(`github token ${r.task}: not refreshed: ${(e as Error).message}`));
    });

  let ticking = false;
  const renewAll = async (wins: Awaited<ReturnType<typeof windows>>) => {
    for (const { repo, ticket, attempt_id } of db.query<Row, []>("SELECT * FROM attempts WHERE state = 'held'").all()) {
      const k = winName(repo, ticket);
      if (wins.listed && !wins.has(k) && !starting.has(k) && !handedOff(repoDir(cfg, repo), ticket)) continue;
      await serial(async () => {
        const r = row(repo, ticket);
        if (r?.state !== "held" || r.attempt_id !== attempt_id) return;
        const sent = Date.now();
        if (!since.has(k)) since.set(k, sent);
        try {
          await post(at(r, "renew"), hold(r));
          return void since.set(k, sent);
        } catch (e) {
          const why = (e as Error).message;
          if (!refused(e) && sent - since.get(k)! < LEASE) return io.log(`renew ${r.task} failed: ${why}`);
          if (refused(e) && (await reported(r))) return void mark(r, "ended");
          await lose(r, refused(e) ? `lease lost: ${why}` : `lease ran out unrenewed: ${why}`).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
        }
      });
    }
  };

  // Opens right after the hub confirms this attempt holds the task with launch margin left (a short lease is renewed once); gives up the claim only on the hub's no.
  const confirmed = async (r: Row, open: () => Promise<unknown>, what: string, renewed = false): Promise<boolean> => {
    const sent = Date.now();
    let got: Wire | undefined;
    try {
      got = await send("GET", fenced(r));
    } catch (e) {
      if (!refused(e)) return io.log(`${what} ${r.task}: claim unconfirmed: ${(e as Error).message}`), false;
    }
    // A reply buffered past its lease margin may predate a reassignment, so it is not trusted.
    if (Date.now() - sent >= LAUNCH_MARGIN) return io.log(`${what} ${r.task}: claim unconfirmed: the hub answered too late for its lease margin`), false;
    // shortcut: a cancel landing between this answer and the window is stopped by the next renew (60 s), not before.
    if (got?.holds !== true) {
      await lose(r, `no longer held at ${what}: ${got?.task.state ?? "refused"}`).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
      return false;
    }
    if (got.launch_ok !== true) {
      if (renewed || got.launch_ok !== false) return io.log(`${what} ${r.task}: claim unconfirmed: its lease is too short to launch on`), false;
      try {
        await post(at(r, "renew"), hold(r));
      } catch (e) {
        if (!refused(e)) return io.log(`${what} ${r.task}: claim unconfirmed: ${(e as Error).message}`), false;
        await lose(r, `no longer held at ${what}: ${(e as Error).message}`).catch((x) => io.log(`stop ${r.repo}/${r.ticket} failed: ${x.message}`));
        return false;
      }
      since.set(winName(r.repo, r.ticket), sent);
      return confirmed(r, open, what, true);
    }
    await open();
    return true;
  };
  const held = (repo: string, ticket: string, open: () => Promise<unknown>) =>
    serial(async () => {
      const r = row(repo, ticket);
      return r?.state === "held" && confirmed(r, open, "start");
    });
  // A write sent again unchanged after a failure keeps its key, so the hub replays one whose reply was lost.
  const keys = new Map<string, string>();
  // A held claim, or one whose PR is in review.
  const track = (repo: string, ticket: string, op: object) =>
    serial(async () => {
      const r = row(repo, ticket);
      if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to write its ticket through the hub with`);
      const body = { ...hold(r), ...op };
      const write = `${r.task}\n${JSON.stringify(body)}`;
      const key = keys.get(write) ?? `track:${crypto.randomUUID()}`;
      keys.set(write, key);
      await post(at(r, "tracker"), body, key).catch((e) => {
        const status = (e as { status?: number }).status ?? 0;
        // A definite refusal is stored under its key, so a retry with it would only replay that.
        if (status >= 400 && status < 500 && status !== 429) keys.delete(write);
        throw e;
      });
      keys.delete(write);
    });

  // A release the hub refuses (a lapsed lease, a started claim) falls back to proof of exit, which frees the task at once.
  const giveBack = (g: Grant, reason: string, ms?: number) =>
    serial(async () => {
      const h = { attempt_id: g.attempt_id, fence: g.fence };
      const release = () => post(`/v1/tasks/${g.task.id}/release`, { ...h, reason }, undefined, ms);
      try {
        await release().catch((e: Wire) => (refused(e) || e.code === "not_releasable" ? post(`/v1/tasks/${g.task.id}/exited`, h, undefined, ms) : Promise.reject(e)));
        unreturned.delete(g.task.id);
      } catch (e) {
        if (refused(e)) unreturned.delete(g.task.id);
        else unreturned.set(g.task.id, { g, reason });
        io.log(`${g.task.id}: not given back: ${(e as Error).message}`);
      }
    });

  return {
    /** Claims up to `max` hub tasks in `repos`, passing over those `passOver` named, waiting up to `wait` s for one; none when the hub refuses or is unreachable. */
    next: async (o: { max: number; repos: string[]; wait?: number }): Promise<Grant[]> => {
      for (const { g, reason } of [...unreturned.values()]) await giveBack(g, reason, RETRY_MS);
      const req = unanswered ?? { key: crypto.randomUUID(), body: { max: o.max, repos: o.repos, skip: [...passed] } };
      const wait = o.wait ?? 0;
      const sent = Date.now();
      let got: Wire;
      try {
        got = await call(io, cfg.node, "POST", `/v1/claim-next${wait ? `?wait=${wait}` : ""}`, req.body, undefined, AbortSignal.timeout(CALL_MS + wait * 1000), req.key);
      } catch (e) {
        // A 401, 404 or 429 came before the hub ran the request, so one still unanswered stays; any other answer ends it.
        const status = (e as Wire).status as number | undefined;
        if (unknown(e as Wire)) unanswered = req;
        else if (![401, 404, 429].includes(status!)) unanswered = undefined;
        return io.log(`not claimed: ${(e as Error).message}`), [];
      }
      const replayed = req === unanswered;
      unanswered = undefined;
      const grants = ((got.grants ?? []) as Omit<Grant, "at">[]).map((g) => ({ ...g, at: sent }));
      if (!replayed) return grants;
      // A replayed grant may be older than its lease, or its task since canceled: renewed, else given back.
      const live: Grant[] = [];
      for (const g of grants)
        await serial(() => post(`/v1/tasks/${g.task.id}/renew`, { attempt_id: g.attempt_id, fence: g.fence })).then(
          () => void live.push({ ...g, at: Date.now() }),
          (e: Error) => giveBack(g, `replayed claim not renewed: ${e.message}`),
        );
      return live;
    },
    /** Has this host's pulls pass over task `id` until `newPass`. */
    passOver: (id: string) => void passed.add(id),
    /** Lets the next pull try again the tasks passed over. */
    newPass: () => passed.clear(),
    /** Records grant `g` as the ticket's claim before its session starts, answering the areas its PR must keep to. */
    hold: (repo: string, ticket: string, g: Grant) =>
      serial(async () => {
        const k = winName(repo, ticket);
        db.run("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?, ?, ?, 'held')", [repo, ticket, g.task.id, g.attempt_id, g.fence]);
        since.set(k, g.at);
        starting.add(k);
        return { area: g.area?.paths, taken: g.taken } as Bounds;
      }),
    /** Gives back a grant this host will not start, before it is recorded. */
    giveBack,
    held,
    /** Queues `op` on the hub for the ticket's claim here. */
    track,
    /** The hub task this node last claimed for the ticket. */
    taskOf: (repo: string, ticket: string) => row(repo, ticket)?.task,
    /** Attaches a `kind` artifact to the ticket's task, while its claim here holds it or has its PR in review. */
    attach: (repo: string, ticket: string, kind: "phases" | "finding", body: object) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") throw new Error(`${repo}/${ticket}: no claim of this node to attach its ${kind} with`);
        await post(at(r, "artifacts"), { ...hold(r), kind, body });
      }),
    /** The ticket's tracker comments the hub took in after hub event `after`, in that order, page by page, while this node holds its task. */
    comments: (repo: string, ticket: string, after = 0) =>
      serial(async (): Promise<TicketComment[]> => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return [];
        const all: TicketComment[] = [];
        for (;;) {
          const { comments } = await send("GET", `${at(r, "comments")}?${new URLSearchParams({ attempt_id: String(r.attempt_id), fence: String(r.fence), after: String(all.at(-1)?.seq ?? after) })}`);
          all.push(...(comments as { seq: number; id: string; author: string; trust: string; body: string; created_at: string; answer?: boolean }[]).map((c) => ({ seq: c.seq, id: c.id, author: c.author, trust: c.trust, body: c.body, createdAt: c.created_at, answer: c.answer })));
          if (comments.length < COMMENTS_PAGE) return all;
        }
      }),
    /** A hub read with this node's token. */
    get: (path: string) => send("GET", path),
    /** Opens a resumed hand-off's window by the hub's task: past a start's check while this attempt holds it, at once while the gate reviews its PR. */
    resumed: (repo: string, ticket: string, open: () => Promise<unknown>) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (!r || r.state === "lost") return false;
        const got = await send("GET", fenced(r));
        const task: HubTask = got.task;
        const s: Standing = got.standing;
        if (s.as === "review" && s.of === "work" && typeof got.pr === "string") {
          if (r.state === "held") mark(r, "ended");
          await mint(r);
          await open();
          return true;
        }
        if (same(r, task) && r.state === "held") {
          // Before the check, so the mint's round trips never eat into the launch margin; a refusal is left for the check to lose.
          await mint(r).catch((e) => { if (!refused(e)) throw e; });
          return confirmed(r, open, "resume");
        }
        if (r.state === "held") await lose(r, `no longer held at resume: ${task.state}, fence ${task.fence}`).catch((x) => io.log(`stop ${repo}/${ticket} failed: ${x.message}`));
        return false;
      }),
    /** Mints the claim's GitHub App token into `<ID>.ghtoken` before its session starts, answering the `Co-authored-by` trailer for its task's human; a local hub with no App leaves the host's gh login. */
    github: (repo: string, ticket: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r && r.state !== "lost") return mint(r);
        rmSync(forgeOf(repo).tokenFile(repoDir(cfg, repo), ticket), { force: true });
      }),
    /** Mints the claim's App token again when it nears expiry; the tick does this for every live session. */
    fresh,
    /** Ends the start of a claimed ticket: from now on its claim is renewed only while its session lives. */
    started: (repo: string, ticket: string) => void starting.delete(winName(repo, ticket)),
    /** Gives back a claim whose session did not start. */
    release: (repo: string, ticket: string, reason: string) => end(repo, ticket, "release", { reason }),
    /** "mine" while the hub counts this node's attempt on `t` current; a claim recorded but never started is given back, and a session of this node that is neither is stopped. */
    check: (t: Ticket & { repo: string }) =>
      serial(async (): Promise<"mine" | undefined> => {
        const r = row(t.repo, t.id);
        const live = r && r.state !== "lost" ? r : undefined;
        if (!live) return;
        let got: Wire;
        try {
          got = await send("GET", fenced(live));
        } catch (e) {
          if (!refused(e)) throw e;
          await lose(live, `refused: ${(e as Error).message}`);
          return;
        }
        const task = got.task;
        const s: Standing = got.standing;
        const free = (task.state === "orphaned" && task.requeue_ok === 1) || (task.state === "open" && task.attempt_id !== null);
        if (s.as === "review" || (live.state === "held" && s.as === "holder")) {
          if (live.state === "held" && s.as === "review") mark(live, "ended");
          // A claim recorded but never started (a restart mid-start) has no clone, so it goes back to the hub.
          if (live.state === "held" && s.as === "holder" && !starting.has(winName(t.repo, t.id)) && !existsSync(join(repoDir(cfg, t.repo), t.id))) {
            await post(at(live, "release"), { ...hold(live), reason: "never started" }).then(
              () => void mark(live, "ended"),
              (e) => (refused(e) ? lose(live, `refused: ${e.message}`) : Promise.reject(e)),
            );
            return;
          }
          return "mine";
        }
        // An ended attempt left no session to stop.
        if (live.state === "held" || !free) await lose(live, `no longer held: ${task.state}, fence ${task.fence}`);
      }),
    /** Whether a session is this node's and not lost; false for one started without a claim. */
    mine: (repo: string, ticket: string) => ["held", "ended"].includes(row(repo, ticket)?.state ?? ""),
    /** Forgets the claim of a closed ticket; the hub follows the tracker's close itself. */
    drop: (repo: string, ticket: string) =>
      db.transaction(() => {
        db.run("DELETE FROM attempts WHERE repo = ? AND ticket = ?", [repo, ticket]);
        db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ?", [repo, ticket]);
      })(),
    /** The task messages `tender node` queued for the ticket's session. */
    inbox: (repo: string, ticket: string) => ticketInbox(db, repo, ticket),
    /** Opens the session's question as a hub ask, once per `round`, which blocks its task `awaiting_human` until the owner answers; a lost attempt asks nothing. */
    ask: (repo: string, ticket: string, question: string, round = "") =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r?.state !== "held") return;
        await post("/v1/asks", { task: r.task, question, ...hold(r) }, `ask:${r.attempt_id}:${sha(`${round}\n${question}`)}`).catch((e) => {
          if (!refused(e)) throw e;
          io.log(`ask ${r.task}: not opened: ${(e as Error).message}`);
        });
      }),
    /** The owner's hub answer to the latest ask of the session's question with sha256 `hash`, as the comment `deliverAnswer` takes. */
    answer: (repo: string, ticket: string, hash: string) =>
      serial(async (): Promise<TicketComment | undefined> => {
        const r = row(repo, ticket);
        if (!r) return;
        const { asks } = await send("GET", `/v1/asks?${new URLSearchParams({ task: r.task })}`);
        const a = (asks as { id: number; kind: string; question: string; state: string; answer: string; answered_by: string; answered_at: number; answer_ref: string | null }[]).findLast((a) => a.kind === "question" && sha(a.question) === hash);
        return a?.state === "answered" ? { id: a.answer_ref ?? `ask:${a.id}`, body: a.answer, createdAt: new Date(a.answered_at).toISOString(), author: a.answered_by } : undefined;
      }),
    report: (repo: string, ticket: string, pr: string, merge?: string) => end(repo, ticket, "report", { outcome: "in_review", pr, merge }),
    exited: (repo: string, ticket: string, note?: string) => end(repo, ticket, "exited", note ? { note } : {}),
    /** Sends a reported session's merge file again when it changed, so the gate judges its later heads on the current one. */
    sendMerge: (repo: string, ticket: string, merge?: string) =>
      serial(async () => {
        const r = row(repo, ticket);
        const k = winName(repo, ticket);
        if (r?.state !== "ended" || (merges.has(k) && merges.get(k) === merge)) return;
        try {
          await post(at(r, "report"), { ...hold(r), outcome: "in_review", merge });
          merges.set(k, merge);
        } catch (e) {
          if (!refused(e)) throw e;
          io.log(`merge ${ticket}: not sent: ${(e as Error).message}`);
        }
      }),
    /** Renews every held claim whose session lives (or whose windows are unknown); a refused renew stops its session. */
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        const wins = await windows(cfg, io);
        await renewAll(wins);
        for (const r of db.query<Row, []>("SELECT * FROM attempts WHERE state IN ('held', 'ended')").all()) if (wins.has(winName(r.repo, r.ticket))) await fresh(r.repo, r.ticket);
      } finally {
        ticking = false;
      }
    },
  };
}

export type Worker = ReturnType<typeof worker>;
