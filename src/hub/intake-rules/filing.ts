import type { Database } from "bun:sqlite";
import { forgeOf } from "../../forges";
import { tx } from "../../db";
import { autoLabels, canFile, changed, filingKey, fixesMarker, intakeSource, intakeTarget, marker, markerLookup, markerMatch, ownLabels, recheckMarker, returnMarker, ticketAt, type Facts } from "../../intake";
import { DAY, ms } from "../../intake-protocol";
import { sanitized, unmention } from "../../review/findings";
import { plugins } from "../../trackers/plugins";
import type { Finding, IntakeResult, IntakeRun } from "../../protocol";
import type { Config, IntakeRule, Io, Session, Source, Target, Ticket, Tracker, With } from "../../types";
import { agentBranch, clean, defang, hasLabel, Kept, landed, truncate } from "../../util";
import { adapterIdentity } from "../intake";
import { propose, unread } from "../tasks";

const MAX_BODY = 4000;

type SeenState = "filing" | "open" | "done" | "rechecking" | "returning" | "reopened" | "closed" | "canceled" | "quarantined";

/** The moves a stored row may make; an upsert replaces the row with a new filing instead. `rechecking` and `returning` are a reopen begun but not known to have landed. */
export const SEEN: Record<SeenState, readonly SeenState[]> = {
  filing: ["open", "done", "closed", "canceled"],
  open: ["done", "closed", "canceled"],
  done: ["open", "rechecking", "closed", "canceled"],
  rechecking: ["returning", "reopened", "closed", "canceled"],
  returning: ["rechecking", "reopened", "closed", "canceled"],
  reopened: ["closed", "canceled"],
  closed: ["open", "returning", "canceled"],
  canceled: [],
  quarantined: [],
};

interface Seen {
  key: string;
  ticket_url: string | null;
  filed_at: string | null;
  state: SeenState;
  facts: string | null;
  commented_at: string | null;
  done_at: string | null;
  seq: number;
}
type Param = string | number | null;
/** Returns the rows changed, or undefined in a dry run. */
export type Save = (sql: string, ...params: Param[]) => number | undefined;
export type RuleRun = { cfg: Config; io: Io; db: Database; save: Save; id: string; r: Session; rule: IntakeRule; now: number; tracker: (s: Source) => Tracker };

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

export async function settle({ cfg, io, db, save, id, r, rule, now, tracker }: RuleRun, run: Partial<Pending> & { label: string }, vis: Map<string, string>, resolved?: string[]) {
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
  const unchecked = rule.recheck ? await recheck(io, save, db, ok.tr, ok.s, r.key, id, result.rechecks) : [];
  if ("error" in result) {
    io.log(`intake ${id}: failed: ${result.timeout ? "timed out: " : ""}${result.error}`);
    return (note(`${result.timeout ? "timed out: " : ""}${result.error}`, ...unchecked, ...(resolved ?? [])), false);
  }
  const errors = [...(await collect(io, db, save, ok.tr, ok.s, intakeTarget(r, ok.s), id, rule, result.findings, now, !!resolved)), ...(resolved ?? [])];
  // Not returned: a run in the same pass asks these again.
  note(...errors, ...unchecked);
  return errors;
}

// Callers catch the throw per key: the intake lock keeps other passes out, but a person may edit or delete a row by hand meanwhile.
export function move(save: Save, id: string, key: string, to: SeenState, set = "", ...params: Param[]) {
  const from = (Object.keys(SEEN) as SeenState[]).filter((s) => SEEN[s].includes(to));
  if (save(`UPDATE intake_seen SET state = ?${set} WHERE rule = ? AND key = ? AND state IN (SELECT value FROM json_each(?))`, to, ...params, id, key, JSON.stringify(from)) === 0) throw new Error(`its row is gone or in a state that cannot become ${to}`);
}

const rows = (db: Database, id: string) => db.query<Seen, [string]>("SELECT * FROM intake_seen WHERE rule = ? AND ticket_url IS NOT NULL").all(id);
const recorded = (io: Io, repo: string, t: Ticket, id: string, key: string, state: "gone" | "still", returned?: { doneAt: string; happened?: string }) =>
  io.event?.("recheck", repo, t.id, { rule: id, key, state, ...(returned?.happened && { happened: returned.happened }) }, `${id}:${key}${returned ? `@${returned.doneAt}` : ""}`);

// A `still` reopens a ticket once, ever: the recheck comment's marker is the tracker-side record.
export async function sweep(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, rule: Pick<IntakeRule, "recheck" | "recheckAfter" | "onReturn">, now: number) {
  const iso = new Date(now).toISOString();
  const set = (key: string, state: SeenState, doneAt?: string) => move(save, id, key, state, ...(doneAt ? [", done_at = ?", doneAt] : []));
  const due: IntakeRun["rechecks"] = [];
  for (const row of rows(db, id).filter((x) => ["open", "reopened", "done", "rechecking", "returning"].includes(x.state))) {
    const t = ticketAt(row.ticket_url!, repo, [s]);
    if (!t) continue;
    const begun = row.state === "rechecking" || row.state === "returning";
    try {
      const st = await tr.closed(t.id, repo);
      if (!st) {
        if (row.state === "done") set(row.key, "open");
        // Open with a reopen begun: tender's reopen may have landed; without its marked comment it never got that far, so a human reopened it.
        if (begun) {
          set(row.key, "reopened");
          const returned = row.state === "returning" ? { doneAt: row.done_at! } : undefined;
          if (await landed(tr, t, 0, returned ? returnMarker(id, row.key, returned.doneAt) : recheckMarker(id, row.key))) recorded(io, repo, t, id, row.key, "still", returned);
        }
        continue;
      }
      if (st !== "done") {
        set(row.key, "canceled");
        continue;
      }
      if (begun) {
        // The rule may have changed since the reopen began: it is finished the way the rule reopens now, or dropped.
        const to = rule.onReturn === "reopen" ? "returning" : rule.recheck ? "rechecking" : "closed";
        if (row.state !== to) set(row.key, (row.state = to));
        if (to === "returning") await reopenReturned(io, save, tr, t, repo, id, row.key, row.done_at!);
        if (to === "rechecking") {
          await reopenOnce(tr, t, repo, recheckMarker(id, row.key), stillSeen(id));
          set(row.key, "reopened");
          recorded(io, repo, t, id, row.key, "still");
        }
        continue;
      }
      if (!rule.recheck || row.state === "reopened") {
        set(row.key, "closed", ["open", "reopened"].includes(row.state) ? iso : undefined);
        continue;
      }
      const doneAt = row.state === "done" ? row.done_at! : ((await mergedAt(io, repo, t.id)) ?? iso);
      if (row.state !== "done") set(row.key, "done", doneAt);
      if (now - Date.parse(doneAt) < ms(rule.recheckAfter)) continue;
      if (await landed(tr, t, 0, recheckMarker(id, row.key))) {
        set(row.key, "closed");
        continue;
      }
      due.push({ key: row.key, done_at: doneAt });
    } catch (e) {
      // A ticket the tracker will not read or reopen must not stop the rule's runs; its row stays as it is, so the next run tries again.
      io.log(`intake ${id}: ${row.state === "returning" ? "return of" : "recheck"} ${row.key} failed: ${(e as Error).message}`);
    }
  }
  return due;
}

// The runner's answers for keys still Done; one failing row must not starve the others or collect, and its state says where the next run resumes.
async function recheck(io: Io, save: Save, db: Database, tr: With<"reopen">, s: Source, repo: string, id: string, answers: IntakeResult["rechecks"]) {
  const errors: string[] = [];
  const fail = (key: string, why: string) => {
    io.log(`intake ${id}: recheck ${key} failed: ${why}`);
    errors.push(`recheck of ${key} failed`);
  };
  for (const a of answers) {
    const row = db.query<Seen, [string, string]>("SELECT * FROM intake_seen WHERE rule = ? AND key = ?").get(id, a.key);
    const t = row?.state === "done" && row.ticket_url ? ticketAt(row.ticket_url, repo, [s]) : undefined;
    if (!t) continue;
    if ("error" in a) {
      fail(a.key, a.error);
      continue;
    }
    try {
      if ((await tr.closed(t.id, repo)) !== "done") continue;
      io.log(`intake ${id}: recheck ${a.key} (${t.id}): ${a.state}`);
      if (a.state === "gone") {
        move(save, id, a.key, "closed");
        recorded(io, repo, t, id, a.key, "gone");
        continue;
      }
      move(save, id, a.key, "rechecking");
      await reopenOnce(tr, t, repo, recheckMarker(id, a.key), `${stillSeen(id)}${a.detail ? ` ${defang(unmention(a.detail, s.tracker))}` : ""}`);
      move(save, id, a.key, "reopened");
      recorded(io, repo, t, id, a.key, "still");
    } catch (e) {
      fail(a.key, (e as Error).message);
    }
  }
  return errors;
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

async function reopenReturned(io: Io, save: Save, tr: With<"reopen">, t: Ticket, repo: string, id: string, key: string, doneAt: string, happened?: string) {
  await reopenOnce(tr, t, repo, returnMarker(id, key, doneAt), `intake ${id} saw this again after it was done, so it is reopened without the ready label.${happened ? ` It last happened ${happened}.` : ""}`);
  move(save, id, key, "reopened");
  recorded(io, repo, t, id, key, "still", { doneAt, happened });
}

// A row with no `done_at` predates it being kept, so its ticket is read before anything is decided.
function returned(io: Io, id: string, rule: IntakeRule, f: Finding, row: Seen, now: number) {
  if (!rule.onReturn || row.state !== "closed" || !f.happened) return false;
  const at = Date.parse(f.happened);
  if (at > now) io.log(`intake ${id}: ${f.key}: happened ${f.happened} is in the future, ignored`);
  return at <= now && (!row.done_at || at > Date.parse(row.done_at) + ms(rule.recheckAfter));
}

// Undefined when tender did not open one, so observed-Done time stands in.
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

export async function resolveRuleFiling({ cfg, io, db, save, id, r, rule, now, tracker }: RuleRun) {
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
    let failed = "unresolved filing lookup failed";
    try {
      const match = markerMatch(await markerLookup(tr, target, marker(id, row.key, row.seq)), target.repo, s);
      if ("why" in match) {
        io.log(`intake ${id}: ${row.key} unresolved since ${row.filed_at?.slice(0, 10) ?? "?"}: ${match.why}, so nothing is filed`);
        continue;
      }
      const { state, doneAt } = await adoptedState(io, tr, match.ticket, target.repo, rule, iso);
      io.log(`intake ${id}: adopted ${row.key} as ${clean(match.hit.url)}`);
      failed = "found filing not adopted";
      move(save, id, row.key, state, ", ticket_url = ?, last_seen_at = ?, done_at = COALESCE(?, done_at)", match.hit.url, iso, doneAt);
      if (state === "open" && !io.dry) {
        const v = await tr.view(match.ticket).catch(() => undefined);
        if (v?.open !== false) {
          const text = sanitized(v?.title?.trim() || `${id}:${row.key}`, v?.body ?? match.hit.body, s.tracker);
          toTask(io, db, now, s, match.ticket, filingKey(id, row.key, row.seq), defang(text.title), truncate(defang(text.body), MAX_BODY), false);
        }
      }
    } catch (e) {
      io.log(`intake ${id}: ${row.key}: ${(e as Error).message}`);
      errors.push(`${failed} for ${row.key}`);
    }
  }
  return errors;
}

async function collect(io: Io, db: Database, save: Save, tr: With<"findMarker" | "fileTicket" | "reopen">, s: Source, target: Target, id: string, rule: IntakeRule, found: Finding[], now: number, resolved = false) {
  const errors = resolved ? [] : await resolveFiling(io, db, save, tr, s, target, id, rule, now);
  // One failed finding never stops the others, but keeps the result pending, so the next pass files it.
  const failed: string[] = [];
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
      return head + truncate(defang(text.body), MAX_BODY - head.length - foot.length) + foot;
    };
    const task = (t: Ticket | undefined, ready = false, body = draft()) => t && toTask(io, db, now, s, t, filingKey(id, f.key, seq), title, body, ready);
    const old = row?.ticket_url ? ticketAt(row.ticket_url, target.repo, [s]) : undefined;
    if (row?.ticket_url) {
      const open = ["open", "reopened"].includes(row.state);
      const since = Date.parse(row.commented_at ?? row.filed_at ?? iso);
      const note = old && open && now - since >= DAY && changed(JSON.parse(row.facts ?? "{}"), f.facts);
      save(`UPDATE intake_seen SET last_seen_at = ?${note ? ", facts = ?, commented_at = ?" : ""} WHERE rule = ? AND key = ?`, iso, ...(note ? [JSON.stringify(f.facts), iso] : []), id, f.key);
      if (note && old)
        await tr.comment(old, `intake ${id} still sees this: ${defang(factLine(f.facts, s.tracker))}`).catch((e) => {
          io.log(`intake ${id}: comment on ${f.key} (${old.id}) failed: ${e.message}`);
          errors.push(`comment on ${f.key} failed`);
        });
      if (open) task(old);
    } else if (row?.state === "quarantined") save("UPDATE intake_seen SET last_seen_at = ? WHERE rule = ? AND key = ?", iso, id, f.key);
    if (row && !(old && returned(io, id, rule, f, row, now))) continue;
    // A finding that is tried again next pass keeps its place.
    if (filed + failed.length >= rule.maxPerRun) {
      io.log(`intake ${id}: maxPerRun ${rule.maxPerRun} reached, ${f.key} waits for the next run`);
      continue;
    }
    if (row && old) {
      // The row may be older than this result, so the ticket is read again before a comment, a reopen or a new ticket.
      try {
        const st = await tr.closed(old.id, target.repo);
        if (st !== "done") {
          move(save, id, f.key, st ? "canceled" : "open");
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
            move(save, id, f.key, "returning", ", facts = ?, commented_at = ?", JSON.stringify(f.facts), iso);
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
    const upsert = (url: string | null, state: SeenState, doneAt: string | null = null) =>
      save(
        "INSERT OR REPLACE INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, f.key, url, iso, iso, state, JSON.stringify(f.facts), doneAt, seq,
      );
    let last: ({ seq: number; url: string; ticket: Ticket } & Awaited<ReturnType<typeof adoptedState>>) | undefined;
    let why: string | undefined;
    try {
      // Past a Done filing there may be a later one, which a lost db no longer names.
      for (; !last || last.doneAt; seq++) {
        const hits = await markerLookup(tr, target, marker(id, f.key, seq));
        if (!hits.length) break;
        const match = markerMatch(hits, target.repo, s);
        if ("why" in match) {
          why = match.why;
          break;
        }
        last = { seq, url: match.hit.url, ticket: match.ticket, ...(await adoptedState(io, tr, match.ticket, target.repo, rule, iso)) };
      }
    } catch (e) {
      io.log(`intake ${id}: ${f.key}: ${(e as Error).message}`);
      // A ticket out of reach may stay so, and must not keep the rule waiting.
      (e instanceof Kept ? errors : failed).push(`marker lookup failed for ${f.key}`);
      continue;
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
    const plugin = plugins().some((p) => p.system === s.tracker);
    if (plugin) mark();
    const body = draft(old && `This problem came back after ${old.url} was closed as done; it last happened ${f.happened}.\n\n`);
    let url: string;
    try {
      url = await tr.fileTicket(target, title, body, labels, mark);
    } catch (e) {
      const status = plugin ? undefined : refusal(e as Error);
      if (status && marked) {
        filed--;
        tx(db, () => {
          save("UPDATE intake_runs SET filed = ? WHERE rule = ?", filed, id);
          save("DELETE FROM intake_seen WHERE rule = ? AND key = ?", id, f.key);
          if (row) save(`INSERT INTO intake_seen (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
        });
      }
      if (status === 422) {
        io.log(`intake ${id}: ${f.key} refused, a later run may file it: ${(e as Error).message}`);
        errors.push(`${f.key} refused: ${(e as Error).message}`);
        continue;
      }
      // Any other failure ends the pass: a tracker that fails creates would leave one more key unresolved for each.
      failed.push((e as Error).message);
      break;
    }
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
  if (failed.length) throw new Error([...errors, ...failed].join("; "));
  return errors;
}

// Statuses with which a tracker creates nothing for certain; some adapters give theirs only in the message.
function refusal(e: Error & { response?: { status: number } }) {
  const status = e.response?.status ?? Number(/(?:^|[(\n]|: )HTTP (\d{3})\b|^\w+ (\d{3}):/.exec(e.message)?.slice(1).find(Boolean));
  return [401, 403, 422].includes(status) ? status : undefined;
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
