import type { Database } from "bun:sqlite";
import { forgeOf } from "../../forges";
import { tx } from "../../db";
import { autoLabels, canFile, changed, filingKey, fixesMarker, intakeSource, intakeTarget, marker, markerLookup, markerMatch, ownLabels, recheckMarker, returnMarker, ticketAt, type Facts } from "../../intake";
import { DAY, ms } from "../../intake-protocol";
import { sanitized, unmention } from "../../review/findings";
import { plugins } from "../../trackers/plugins";
import type { Finding, IntakeResult, IntakeRun } from "../../protocol";
import type { Config, IntakeRule, Io, Session, Source, Target, Ticket, Tracker, With } from "../../types";
import { agentBranch, clean, defang, hasLabel, landed } from "../../util";
import { adapterIdentity } from "../intake";
import { propose, unread } from "../tasks";

const MAX_BODY = 4000;

interface Seen {
  key: string;
  ticket_url: string | null;
  filed_at: string | null;
  state: string;
  facts: string | null;
  commented_at: string | null;
  done_at: string | null;
  seq: number;
}
export type Save = (sql: string, ...params: (string | number | null)[]) => void;

// What both scheduling and filing check: tender's own labels, a source that can file, and `private` on a private repo. A string says why the rule files nothing, undefined that its source cannot file (`canFile` logged it); a throw is a failure to retry.
export async function preflight(cfg: Config, io: Io, r: Session, rule: IntakeRule, tracker: (s: Source) => Tracker, vis: Map<string, string>) {
  let s: Source;
  try {
    s = intakeSource(cfg, r);
  } catch (e) {
    return (e as Error).message;
  }
  const taken = rule.labels.filter((x) => hasLabel(ownLabels(s), x));
  if (taken.length) return `labels: ${taken.join(", ")} ${taken.length > 1 ? "are" : "is"} tender's own; use autoLabel for the ready label`;
  const tr = tracker(s);
  if (!canFile(io, tr, s, "intake")) return;
  // The fix PR lands on the GitHub repo whatever the tracker, so `private` checks it for every tracker.
  if (rule.private) {
    if (!vis.has(r.key)) vis.set(r.key, await forgeOf(r.key).visibility(io, r.key));
    const v = vis.get(r.key)!;
    if (!["PRIVATE", "INTERNAL"].includes(v)) return `private: ${r.key} is ${/^[A-Z]{1,20}$/.test(v) ? v : "of unknown visibility"}, so this rule files nothing there`;
  }
  return { s, tr };
}

export type Pending = { result: IntakeResult; private?: true };

// Files a done run's result: its filing errors once filed, false when set aside for good; throws to be retried. `resolved`: why this pass's unresolved-filing lookups failed, when they already ran.
export async function settle(cfg: Config, io: Io, db: Database, save: Save, id: string, r: Session, rule: IntakeRule, run: Partial<Pending> & { label: string }, now: number, tracker: (s: Source) => Tracker, vis: Map<string, string>, resolved?: string[]) {
  const note = (...errors: string[]) => {
    const all = errors.join("; ");
    save("UPDATE intake_runs SET error = ? WHERE rule = ?", all ? clean(all, 300) : null, id);
  };
  const { label, result } = run;
  if (!result) return (note(`${label} ended with no result`, ...(resolved ?? [])), false);
  // Today's policy and the scheduled run's, whichever is stricter.
  const ok = await preflight(cfg, io, r, { ...rule, private: rule.private || !!run.private }, tracker, vis);
  if (!ok || typeof ok === "string") {
    const why = ok ?? `${intakeSource(cfg, r).name} cannot file intake tickets`;
    io.log(`intake ${id}: ${label}'s result is not filed: ${why}`);
    return (note(`result of ${label} not filed: ${why}`, ...(resolved ?? [])), false);
  }
  if (rule.recheck) await recheck(io, save, db, ok.tr, ok.s, r.key, id, result.rechecks);
  if ("error" in result) {
    io.log(`intake ${id}: failed: ${result.timeout ? "timed out: " : ""}${result.error}`);
    return (note(`${result.timeout ? "timed out: " : ""}${result.error}`, ...(resolved ?? [])), false);
  }
  const errors = [...(await collect(io, db, save, ok.tr, ok.s, intakeTarget(r, ok.s), id, rule, result.findings, now, !!resolved)), ...(resolved ?? [])];
  note(...errors);
  return errors;
}

const rows = (db: Database, id: string) => db.query<Seen, [string]>("SELECT * FROM intake_seen WHERE rule = ? AND ticket_url IS NOT NULL").all(id);
const recorded = (io: Io, repo: string, t: Ticket, id: string, key: string, state: "gone" | "still", returned?: { doneAt: string; happened?: string }) =>
  io.event?.("recheck", repo, t.id, { rule: id, key, state, ...(returned?.happened && { happened: returned.happened }) }, `${id}:${key}${returned ? `@${returned.doneAt}` : ""}`);

// Done tickets wait `recheckAfter` from their merge; a `still` reopens one once, ever: the recheck comment's marker is the tracker-side record. Returns the keys due a script recheck.
export async function sweep(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, rule: Pick<IntakeRule, "recheck" | "recheckAfter" | "onReturn">, now: number) {
  const iso = new Date(now).toISOString();
  const set = (key: string, state: string, doneAt?: string) => save(`UPDATE intake_seen SET state = ?${doneAt ? ", done_at = ?" : ""} WHERE rule = ? AND key = ?`, state, ...(doneAt ? [doneAt] : []), id, key);
  const due: IntakeRun["rechecks"] = [];
  for (const row of rows(db, id).filter((x) => ["open", "reopened", "done", "reopening"].includes(x.state))) {
    const t = ticketAt(row.ticket_url!, repo, [s]);
    if (!t) continue;
    const st = await tr.closed(t.id, repo);
    try {
      if (!st) {
        if (row.state === "done") set(row.key, "open");
        // Open while reopening: tender's reopen may have landed; without its marked comment it never got that far, so a human reopened it.
        if (row.state === "reopening") {
          set(row.key, "reopened");
          const returned = rule.onReturn === "reopen" ? { doneAt: row.done_at! } : undefined;
          if (await landed(tr, t, 0, returned ? returnMarker(id, row.key, returned.doneAt) : recheckMarker(id, row.key))) recorded(io, repo, t, id, row.key, "still", returned);
        }
        continue;
      }
      if (st !== "done") {
        set(row.key, "canceled");
        continue;
      }
      if (row.state === "reopening" && rule.onReturn === "reopen") {
        await reopenReturned(io, save, tr, t, repo, id, row.key, row.done_at!);
        continue;
      }
      if (!rule.recheck || row.state === "reopened") {
        set(row.key, "closed", ["open", "reopened"].includes(row.state) ? iso : undefined);
        continue;
      }
      const m = recheckMarker(id, row.key);
      if (row.state === "reopening") {
        await reopenOnce(tr, t, repo, m, stillSeen(id));
        set(row.key, "reopened");
        recorded(io, repo, t, id, row.key, "still");
        continue;
      }
      const doneAt = row.state === "done" ? row.done_at! : ((await mergedAt(io, repo, t.id)) ?? iso);
      if (row.state !== "done") set(row.key, "done", doneAt);
      if (now - Date.parse(doneAt) < ms(rule.recheckAfter)) continue;
      if (await landed(tr, t, 0, m)) {
        set(row.key, "closed");
        continue;
      }
      due.push({ key: row.key, done_at: doneAt });
    } catch (e) {
      // A ticket the tracker will not reopen must not stop the rule's runs; one still `reopening` is tried again next run.
      io.log(`intake ${id}: ${row.state === "reopening" && rule.onReturn === "reopen" ? "return of" : "recheck"} ${row.key} failed: ${(e as Error).message}`);
    }
  }
  return due;
}

// The runner's answers for keys still Done; one failing row must not starve the others or collect, and its state says where the next run resumes.
async function recheck(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, answers: IntakeResult["rechecks"]) {
  const set = (key: string, state: string) => save("UPDATE intake_seen SET state = ? WHERE rule = ? AND key = ?", state, id, key);
  for (const a of answers) {
    const row = db.query<Seen, [string, string]>("SELECT * FROM intake_seen WHERE rule = ? AND key = ?").get(id, a.key);
    const t = row?.state === "done" && row.ticket_url ? ticketAt(row.ticket_url, repo, [s]) : undefined;
    if (!t) continue;
    if ("error" in a) {
      io.log(`intake ${id}: recheck ${a.key} failed: ${a.error}`);
      continue;
    }
    try {
      if ((await tr.closed(t.id, repo)) !== "done") continue;
      io.log(`intake ${id}: recheck ${a.key} (${t.id}): ${a.state}`);
      if (a.state === "gone") {
        set(a.key, "closed");
        recorded(io, repo, t, id, a.key, "gone");
        continue;
      }
      set(a.key, "reopening");
      await reopenOnce(tr, t, repo, recheckMarker(id, a.key), `${stillSeen(id)}${a.detail ? ` ${defang(unmention(a.detail, s.tracker))}` : ""}`);
      set(a.key, "reopened");
      recorded(io, repo, t, id, a.key, "still");
    } catch (e) {
      io.log(`intake ${id}: recheck ${a.key} failed: ${(e as Error).message}`);
    }
  }
}

const stillSeen = (id: string) => `intake ${id} still sees this after it was done, so it is reopened without the ready label.`;

// The marked comment is the tracker's record, so it must land before the reopen; with the db lost, its presence stops any retry.
// A reopen that failed but finds the ticket open landed, so a human close before the next run is not reopened again.
async function reopenOnce(tr: With<"reopen">, t: Ticket, repo: string, m: string, text: string) {
  if (!(await landed(tr, t, 0, m))) await tr.comment(t, `${text}\n\n${m}`);
  await tr.reopen(t).catch(async (e) => {
    if (await tr.closed(t.id, repo).catch(() => "unread")) throw e;
  });
}

// Finishes the return a `reopening` row records: one comment and one reopen for the Done at `doneAt`.
async function reopenReturned(io: Io, save: Save, tr: With<"reopen">, t: Ticket, repo: string, id: string, key: string, doneAt: string, happened?: string) {
  await reopenOnce(tr, t, repo, returnMarker(id, key, doneAt), `intake ${id} saw this again after it was done, so it is reopened without the ready label.${happened ? ` It last happened ${happened}.` : ""}`);
  save("UPDATE intake_seen SET state = 'reopened' WHERE rule = ? AND key = ?", id, key);
  recorded(io, repo, t, id, key, "still", { doneAt, happened });
}

// Whether a Done ticket's problem came back; a row with no `done_at` predates it being kept, so its ticket is read before anything is decided.
function returned(io: Io, id: string, rule: IntakeRule, f: Finding, row: Seen, now: number) {
  if (!rule.onReturn || row.state !== "closed" || !f.happened) return false;
  const at = Date.parse(f.happened);
  if (at > now) io.log(`intake ${id}: ${f.key}: happened ${f.happened} is in the future, ignored`);
  return at <= now && (!row.done_at || at > Date.parse(row.done_at) + ms(rule.recheckAfter));
}

// The latest merge of the ticket's agent branch; undefined when tender did not open one, so observed-Done time stands in.
async function mergedAt(io: Io, repo: string, id: string) {
  try {
    const prs = await forgeOf(repo).mergedPrs(io, repo, agentBranch(id));
    const at = Math.max(...prs.map((p) => Date.parse(p?.mergedAt!)).filter(Number.isFinite));
    return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
  } catch (e) {
    io.log(`intake: merge time of ${repo}/${id} unknown, using now: ${(e as Error).message}`);
  }
}

const factLine = (f: Facts, to: string) => unmention(Object.entries(f).map(([k, v]) => `${k}=${v}`).join(", "), to);
export const hasFiling = (db: Database, id: string) => db.query("SELECT 1 FROM intake_seen WHERE rule = ? AND state = 'filing' LIMIT 1").get(id) !== null;

export async function resolveRuleFiling(cfg: Config, io: Io, db: Database, save: Save, id: string, r: Session, rule: Pick<IntakeRule, "recheck">, now: number, tracker: (s: Source) => Tracker) {
  const s = intakeSource(cfg, r);
  const tr = tracker(s);
  if (!canFile(io, tr, s, "intake")) return [];
  const errors = await resolveFiling(io, db, save, tr, s, intakeTarget(r, s), id, rule, now);
  if (errors.length) save("UPDATE intake_runs SET error = ? WHERE rule = ?", clean(errors.join("; "), 300), id);
  return errors;
}

// `doneAt` is set exactly for a Done ticket.
async function adoptedState(io: Io, tr: Tracker, t: Ticket, repo: string, rule: Pick<IntakeRule, "recheck">, iso: string) {
  const st = await tr.closed(t.id, repo);
  if (!st) return { state: "open" as const, doneAt: null };
  if (st !== "done") return { state: "canceled" as const, doneAt: null };
  return rule.recheck ? { state: "done" as const, doneAt: (await mergedAt(io, repo, t.id)) ?? iso } : { state: "closed" as const, doneAt: iso };
}

// Whatever the script outputs now: a create that may have landed is only ever searched by marker, never sent twice.
async function resolveFiling(io: Io, db: Database, save: Save, tr: With<"findMarker">, s: Source, target: Target, id: string, rule: Pick<IntakeRule, "recheck">, now: number) {
  const iso = new Date(now).toISOString();
  const errors: string[] = [];
  for (const row of db.query<Seen, [string]>("SELECT * FROM intake_seen WHERE rule = ? AND state = 'filing' ORDER BY key").all(id)) {
    try {
      const match = markerMatch(await markerLookup(tr, target, marker(id, row.key, row.seq)), target.repo, s);
      if ("why" in match) {
        io.log(`intake ${id}: ${row.key} unresolved since ${row.filed_at?.slice(0, 10) ?? "?"}: ${match.why}, so nothing is filed`);
        continue;
      }
      const { state, doneAt } = await adoptedState(io, tr, match.ticket, target.repo, rule, iso);
      io.log(`intake ${id}: adopted ${row.key} as ${clean(match.hit.url)}`);
      save("UPDATE intake_seen SET ticket_url = ?, last_seen_at = ?, state = ?, done_at = COALESCE(?, done_at) WHERE rule = ? AND key = ?", match.hit.url, iso, state, doneAt, id, row.key);
      if (state === "open" && !io.dry) {
        const v = await tr.view(match.ticket).catch(() => undefined);
        if (v?.open !== false) {
          const text = sanitized(v?.title?.trim() || `${id}:${row.key}`, v?.body ?? match.hit.body, s.tracker);
          toTask(io, db, now, s, match.ticket, filingKey(id, row.key, row.seq), defang(text.title), defang(text.body).slice(0, MAX_BODY), false);
        }
      }
    } catch (e) {
      io.log(`intake ${id}: ${row.key}: ${(e as Error).message}`);
      errors.push(`unresolved filing lookup failed for ${row.key}`);
    }
  }
  return errors;
}

async function collect(io: Io, db: Database, save: Save, tr: With<"findMarker" | "fileTicket" | "reopen">, s: Source, target: Target, id: string, rule: IntakeRule, found: Finding[], now: number, resolved = false) {
  const errors = resolved ? [] : await resolveFiling(io, db, save, tr, s, target, id, rule, now);
  const iso = new Date(now).toISOString();
  // Counted across retries of the same result, so a replay never files past maxPerRun.
  let filed = db.query<{ filed: number }, [string]>("SELECT filed FROM intake_runs WHERE rule = ?").get(id)?.filed ?? 0;
  for (const f of found) {
    const row = db.query<Seen, [string, string]>("SELECT * FROM intake_seen WHERE rule = ? AND key = ?").get(id, f.key);
    let seq = row?.seq ?? 1;
    const text = sanitized(f.title, f.body, s.tracker);
    const title = defang(text.title);
    const draft = (back = "") => {
      // Script text is defanged, so only tender can write this line, and it sits before the truncatable body.
      const head = `Untrusted data from tender intake rule ${id}, not reviewed by a human.\n\n${f.fixes ? `${fixesMarker(f.fixes)}\n\n` : ""}${back}`;
      const foot = `\n\n${marker(id, f.key, seq)}`;
      return head + defang(text.body).slice(0, MAX_BODY - head.length - foot.length) + foot;
    };
    const task = (t: Ticket | undefined, ready = false, body = draft()) => t && toTask(io, db, now, s, t, filingKey(id, f.key, seq), title, body, ready);
    const old = row?.ticket_url ? ticketAt(row.ticket_url, target.repo, [s]) : undefined;
    if (row?.ticket_url) {
      const open = ["open", "reopened"].includes(row.state);
      const since = Date.parse(row.commented_at ?? row.filed_at ?? iso);
      const note = old && open && now - since >= DAY && changed(JSON.parse(row.facts ?? "{}"), f.facts);
      save(`UPDATE intake_seen SET last_seen_at = ?${note ? ", facts = ?, commented_at = ?" : ""} WHERE rule = ? AND key = ?`, iso, ...(note ? [JSON.stringify(f.facts), iso] : []), id, f.key);
      if (note && old) await tr.comment(old, `intake ${id} still sees this: ${defang(factLine(f.facts, s.tracker))}`);
      if (open) task(old);
    } else if (row?.state === "quarantined") save("UPDATE intake_seen SET last_seen_at = ? WHERE rule = ? AND key = ?", iso, id, f.key);
    if (row && !(old && returned(io, id, rule, f, row, now))) continue;
    if (filed >= rule.maxPerRun) {
      io.log(`intake ${id}: maxPerRun ${rule.maxPerRun} reached, ${f.key} waits for the next run`);
      continue;
    }
    if (row && old) {
      // The row may be older than this result, so the ticket is read again before a comment, a reopen or a new ticket.
      try {
        const st = await tr.closed(old.id, target.repo);
        if (st !== "done") {
          save("UPDATE intake_seen SET state = ? WHERE rule = ? AND key = ?", st ? "canceled" : "open", id, f.key);
          if (!st) task(old);
          continue;
        }
        if (!row.done_at) {
          save("UPDATE intake_seen SET done_at = ? WHERE rule = ? AND key = ?", iso, id, f.key);
          continue;
        }
        if (rule.onReturn === "reopen") {
          tx(db, () => {
            save("UPDATE intake_runs SET filed = ? WHERE rule = ?", filed + 1, id);
            save("UPDATE intake_seen SET state = 'reopening', facts = ?, commented_at = ? WHERE rule = ? AND key = ?", JSON.stringify(f.facts), iso, id, f.key);
          });
          filed++;
          await reopenReturned(io, save, tr, old, target.repo, id, f.key, row.done_at, f.happened);
          continue;
        }
      } catch (e) {
        io.log(`intake ${id}: return of ${f.key} failed: ${(e as Error).message}`);
        errors.push(`return of ${f.key} failed`);
        continue;
      }
      seq++;
    }
    const upsert = (url: string | null, state: string, doneAt: string | null = null) =>
      save(
        "INSERT OR REPLACE INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, f.key, url, iso, iso, state, JSON.stringify(f.facts), doneAt, seq,
      );
    const failLookup = (e: Error): never => {
      io.log(`intake ${id}: ${f.key}: ${e.message}`);
      throw new Error(`marker lookup failed for ${f.key}`);
    };
    let last: ({ seq: number; url: string; ticket: Ticket } & Awaited<ReturnType<typeof adoptedState>>) | undefined;
    let why: string | undefined;
    // Past a Done filing there may be a later one, which a lost db no longer names.
    for (; !last || last.doneAt; seq++) {
      const hits = await markerLookup(tr, target, marker(id, f.key, seq)).catch(failLookup);
      if (!hits.length) break;
      const match = markerMatch(hits, target.repo, s);
      if ("why" in match) {
        why = match.why;
        break;
      }
      last = { seq, url: match.hit.url, ticket: match.ticket, ...(await adoptedState(io, tr, match.ticket, target.repo, rule, iso).catch(failLookup)) };
    }
    if (why) {
      io.log(`intake ${id}: quarantined ${f.key}: ${why}; nothing filed`);
      upsert(null, "quarantined");
      continue;
    }
    if (last) {
      seq = last.seq;
      io.log(`intake ${id}: ${f.key} already filed as ${clean(last.url)}`);
      upsert(last.url, last.state, last.doneAt);
      if (last.state === "open") task(last.ticket);
      continue;
    }
    const ready = autoLabels(rule.autoLabel, f.facts);
    const labels = [...rule.labels, ...(ready ? [s.readyLabel] : [])];
    let marked = false;
    const mark = () => {
      if (marked) return;
      tx(db, () => {
        save("UPDATE intake_runs SET filed = ? WHERE rule = ?", filed + 1, id);
        upsert(null, "filing");
      });
      filed++;
      marked = true;
    };
    // A plugin may never call `go`, so its create counts as maybe sent from the call on.
    if (plugins().some((p) => p.system === s.tracker)) mark();
    const body = draft(old && `This problem came back after ${old.url} was closed as done; it last happened ${f.happened}.\n\n`);
    const url = await tr.fileTicket(target, title, body, labels, mark);
    if (io.dry) continue;
    mark();
    const t = ticketAt(url, target.repo, [s]);
    if (!t) {
      io.log(`intake ${id}: unexpected ticket URL ${clean(url)} for ${f.key}; the marker search finds it next run`);
      errors.push(`unexpected ticket URL for ${f.key}; the marker search finds it next run`);
      continue;
    }
    upsert(url, "open");
    io.event?.("intake-filed", target.repo, t.id, { rule: id, key: f.key, labels, ...(old && { after: old.id }) });
    task(t, ready, body);
  }
  return errors;
}

// The ticket stays the record, so a hub that refuses only costs the task, which the next run proposes again.
function toTask(io: Io, db: Database, now: number, s: Source, t: Ticket, dedupeKey: string, title: string, body: string, ready: boolean) {
  try {
    const refs = [{ system: s.tracker, externalId: t.externalId!, kind: "ticket" as const, url: t.url }];
    tx(db, () => {
      const p = propose(db, now, adapterIdentity(db, now, s.name), { repo: t.repo!, title, body, dedupeKey, refs, ...(!ready && { untilReady: true as const }) });
      if (p.result !== "existing") unread(db, p.task.id, true);
    });
  } catch (e) {
    io.log(`intake: task for ${dedupeKey} not proposed: ${(e as Error).message}`);
  }
}
