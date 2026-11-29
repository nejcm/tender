import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import type { Bounds } from "../hub/areas";
import { LEASE } from "../hub/tasks";
import { handedOff, stopSession, windows, winName } from "../session/launcher";
import type { Config, Io, Ticket, TicketComment } from "../types";
import { call, token } from "./cli";
import { ticketInbox } from "./registry";

type Row = { repo: string; ticket: string; task: string; attempt_id: number; fence: number; state: "held" | "ended" | "lost" };
type HubTask = { attempt_id: number | null; fence: number; state: string; requeue_ok: number; awaiting_human?: true };

export const RENEW_MS = 60_000;
const CALL_MS = 30_000;
const LOST = ["fence_stale", "forbidden", "not_found"];
const HOLDING = ["claimed", "working"];
const REVIEWING = ["in_review", "verifying"];
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A worker node's hub claims in `node.db`: a session starts only under a lease, which `tick` renews; one that loses its lease is stopped. */
export function worker(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database) {
  token(cfg.node);
  // The token is read per call, so one saved by a new join is used without a restart.
  const send = (method: "GET" | "POST", path: string, body?: object, key?: string) => call(io, cfg.node, method, path, body, undefined, AbortSignal.timeout(CALL_MS), key);
  const post = (path: string, body?: object, key?: string) => send("POST", path, body, key);
  const row = (repo: string, ticket: string) => db.query<Row, [string, string]>("SELECT * FROM attempts WHERE repo = ? AND ticket = ?").get(repo, ticket) ?? undefined;
  const mark = (r: Row, state: Row["state"]) => db.run("UPDATE attempts SET state = ? WHERE repo = ? AND ticket = ? AND attempt_id = ?", [state, r.repo, r.ticket, r.attempt_id]);
  const at = (r: Row, op: string) => `/v1/tasks/${r.task}/${op}`;
  const hold = (r: Row) => ({ attempt_id: r.attempt_id, fence: r.fence });
  const refused = (e: unknown) => LOST.includes((e as { code?: string }).code ?? "");
  const same = (r: Row, t: HubTask) => t.attempt_id === r.attempt_id && t.fence === r.fence;
  // A held row whose report the hub took, but whose answer was lost or never recorded.
  const reported = (r: Row) => send("GET", `/v1/tasks/${r.task}`).then(({ task }) => same(r, task) && REVIEWING.includes(task.state), (e) => (refused(e) ? false : Promise.reject(e)));
  // When each held claim was last claimed or renewed, by this clock.
  const since = new Map<string, number>();
  // Claimed and still in start(), which can fetch or clone for longer than a lease, so renewed with no window.
  const starting = new Set<string>();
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

  // The hub's stamp for a hand-off, kept as the marker's second line once the hub gave it.
  const marker = (repo: string, ticket: string) => join(repoDir(cfg, repo), `${ticket}.handoff`);
  const stampOf = (repo: string, ticket: string) => {
    const n = Number(readFileSync(marker(repo, ticket), "utf8").split("\n")[1]);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  // A fresh key each send: the hub keeps one hand-off per stamp, and a refusal an older hub cached must not answer the next try. Only an explicit answer counts.
  const handing = (repo: string, ticket: string, op: "handoff" | "resume") =>
    serial(async () => {
      const r = row(repo, ticket);
      const marked = existsSync(marker(repo, ticket));
      if (!r || r.state === "lost" || (op === "handoff" && !marked)) return false;
      try {
        let stamp = marked ? stampOf(repo, ticket) : undefined;
        if (op === "handoff") {
          const got = await post(at(r, "tracker"), { ...hold(r), op, stamp });
          if (got.handed_off !== true || !Number.isSafeInteger(got.stamp)) return io.log(`handoff ${r.task}: the hub did not confirm it holds`), false;
          if (stamp === undefined) writeFileSync(marker(repo, ticket), `${readFileSync(marker(repo, ticket), "utf8").split("\n")[0]}\n${got.stamp}\n`);
          return true;
        }
        // A resume whose hand-off the hub never confirmed here ends the one the hub records now.
        if (stamp === undefined) {
          const got = await send("GET", `/v1/tasks/${r.task}?attempt_id=${r.attempt_id}&fence=${r.fence}`);
          if (!("handoff_stamp" in got)) return io.log(`resume ${r.task}: the hub does not answer handoff_stamp; upgrade it`), false;
          if (got.handoff_stamp === null) return true;
          stamp = got.handoff_stamp;
        }
        return (await post(at(r, "tracker"), { ...hold(r), op, stamp })).handed_off === false;
      } catch (e) {
        if (!refused(e)) throw e;
        io.log(`${op} ${r.task}: not recorded: ${(e as Error).message}`);
        return false;
      }
    });

  let ticking = false;
  const renewAll = async () => {
    const wins = await windows(cfg, io);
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

  return {
    /** Claims the hub task linked to `t` before its session starts, answering the areas its PR must keep to; false when it has none yet or another holder has it. */
    lease: (system: string, t: Ticket & { repo: string }) =>
      serial(async () => {
        if (!t.externalId) return void io.log(`skip ${t.id}: no external id to find its hub task by`), false;
        const k = winName(t.repo, t.id);
        const stale = row(t.repo, t.id);
        // A claim recorded but never started (a restart, a failed renew of its replay) is given back before a new one.
        if (stale?.state === "held" && !starting.has(k) && !handedOff(repoDir(cfg, t.repo), t.id)) {
          const wins = await windows(cfg, io);
          if (!wins.listed || wins.has(k)) return void io.log(`skip ${t.id}: ${stale.task} is held here with its window open or unknown`), false;
          await post(at(stale, "release"), { ...hold(stale), reason: "never started" }).then(
            () => void mark(stale, "ended"),
            (e) => (refused(e) ? lose(stale, `refused: ${e.message}`) : Promise.reject(e)),
          );
        }
        const prior = db.query<{ key: string; at: number }, [string, string]>("SELECT key, at FROM claim_keys WHERE repo = ? AND ticket = ?").get(t.repo, t.id);
        // A claim whose answer was lost, even before a restart, is sent again with its key, so the hub replays it.
        const c = prior ?? { key: crypto.randomUUID(), at: Date.now() };
        if (!prior) db.run("INSERT INTO claim_keys VALUES (?, ?, ?, ?)", [t.repo, t.id, c.key, c.at]);
        const forget = () => db.run("DELETE FROM claim_keys WHERE repo = ? AND ticket = ?", [t.repo, t.id]);
        try {
          const r = await post(`/v1/tasks/${encodeURIComponent(`${system}:${t.externalId}`)}/claim`, undefined, c.key);
          db.transaction(() => {
            db.run("INSERT OR REPLACE INTO attempts VALUES (?, ?, ?, ?, ?, 'held')", [t.repo, t.id, r.task.id, r.attempt_id, r.fence]);
            forget();
          })();
          since.set(k, c.at);
          if (prior) {
            const held = row(t.repo, t.id)!;
            // A replayed grant may be older than its lease: renewed, or given back so the hub requeues it now.
            const live = await post(at(held, "renew"), hold(held)).then(() => true, (e) => (refused(e) ? false : Promise.reject(e)));
            if (!live) {
              await lose(held, "replayed with its lease run out").catch((x) => io.log(`stop ${t.repo}/${t.id} failed: ${x.message}`));
              return false;
            }
            since.set(k, Date.now());
          }
          starting.add(k);
          return { area: r.area?.paths, taken: r.taken } as Bounds;
        } catch (e) {
          const status = (e as { status?: number }).status;
          // A 5xx (a gateway's too) or no answer may hide a grant, so its key is kept for the replay.
          if (status !== undefined && status < 500 && status !== 408) forget();
          if (status !== 404 && status !== 409 && status !== 429) throw e;
          return void io.log(`skip ${t.id}: not claimed: ${(e as Error).message}`), false;
        }
      }),
    /** Runs `open` (the session's window) right after the hub confirms this node's attempt still holds the task, with no hub call between; false, with the claim given up, when it no longer does or the hub could not say. */
    held: (repo: string, ticket: string, open: () => Promise<unknown>) =>
      serial(async () => {
        const r = row(repo, ticket);
        if (r?.state !== "held") return false;
        let got: Record<string, any> | undefined;
        try {
          got = await send("GET", `/v1/tasks/${r.task}?attempt_id=${r.attempt_id}&fence=${r.fence}`);
        } catch (e) {
          if (!refused(e)) return io.log(`start ${r.task}: claim unconfirmed: ${(e as Error).message}`), false;
        }
        // A hub older than `holds` cannot say: the claim is released, not lost, so its orphan budget is kept.
        if (got && got.holds === undefined) return io.log(`start ${r.task}: claim unconfirmed: the hub does not answer holds; upgrade it`), false;
        // shortcut: a cancel landing between this answer and the window is stopped by the next renew (60 s), not before.
        if (got?.holds !== true) {
          await lose(r, `no longer held at start: ${got?.task.state ?? "refused"}`).catch((x) => io.log(`stop ${repo}/${ticket} failed: ${x.message}`));
          return false;
        }
        await open();
        return true;
      }),
    /** Ends the start of a claimed ticket: from now on its claim is renewed only while its session lives. */
    started: (repo: string, ticket: string) => void starting.delete(winName(repo, ticket)),
    /** Gives back a claim whose session did not start. */
    release: (repo: string, ticket: string, reason: string) => end(repo, ticket, "release", { reason }),
    /** "mine" while the hub counts this node's attempt on `t` current; "free" when its task waits for any node (requeued, or reopened by hand); a session of this node that is neither is stopped. */
    check: (system: string, t: Ticket & { repo: string }) =>
      serial(async (): Promise<"mine" | "free" | undefined> => {
        const r = row(t.repo, t.id);
        const live = r && r.state !== "lost" ? r : undefined;
        const ref = live?.task ?? (t.externalId && encodeURIComponent(`${system}:${t.externalId}`));
        if (!ref) return;
        let task: HubTask;
        try {
          task = (await send("GET", `/v1/tasks/${ref}`)).task;
        } catch (e) {
          if (!refused(e)) throw e;
          if (live) await lose(live, `refused: ${(e as Error).message}`);
          return;
        }
        const free = (task.state === "orphaned" && task.requeue_ok === 1) || (task.state === "open" && task.attempt_id !== null);
        if (live && same(live, task) && ((live.state === "ended" ? REVIEWING : [...HOLDING, ...REVIEWING]).includes(task.state) || (live.state === "held" && task.awaiting_human))) {
          if (live.state === "held" && REVIEWING.includes(task.state)) mark(live, "ended");
          return "mine";
        }
        // An ended attempt left no session to stop.
        if (live && (live.state === "held" || !free)) await lose(live, `no longer held: ${task.state}, fence ${task.fence}`);
        return free ? "free" : undefined;
      }),
    /** Whether a session is this node's and not lost; false for one started without a claim. */
    mine: (repo: string, ticket: string) => ["held", "ended"].includes(row(repo, ticket)?.state ?? ""),
    /** Forgets the claim of a closed ticket; the hub follows the tracker's close itself. */
    drop: (repo: string, ticket: string) => void (db.run("DELETE FROM attempts WHERE repo = ? AND ticket = ?", [repo, ticket]), db.run("DELETE FROM ticket_inbox WHERE repo = ? AND ticket = ?", [repo, ticket])),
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
        const a = (asks as { id: number; kind: string; question: string; state: string; answer: string; answered_by: string; answered_at: number }[]).findLast((a) => a.kind === "question" && sha(a.question) === hash);
        return a?.state === "answered" ? { id: `ask:${a.id}`, body: a.answer, createdAt: new Date(a.answered_at).toISOString(), author: a.answered_by } : undefined;
      }),
    /** Has the hub hold a hand-off (`tender open`) back from its gate under the stamp it gives, kept in the marker so a resend changes nothing; true only once the hub confirms it holds. */
    handoff: (repo: string, ticket: string) => handing(repo, ticket, "handoff"),
    /** Ends the hub's hold on `resume`: the marker's hand-off, or without one the hand-off the hub records now; true only once the hub confirms none holds. */
    resume: (repo: string, ticket: string) => handing(repo, ticket, "resume"),
    report: (repo: string, ticket: string, pr: string, merge?: string) => end(repo, ticket, "report", { outcome: "in_review", pr, merge }),
    exited: (repo: string, ticket: string) => end(repo, ticket, "exited"),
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
        await renewAll();
      } finally {
        ticking = false;
      }
    },
  };
}

export type Worker = ReturnType<typeof worker>;
