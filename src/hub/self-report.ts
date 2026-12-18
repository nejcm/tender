import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { hubFile, isStore, SCHEMA } from "../db";
import { forgeOf } from "../forges";
import { canFile, marker, ownLabels, ticketAt } from "../intake";
import { ms } from "../intake-protocol";
import { redact } from "../redact";
import { adapter, adapters } from "../trackers";
import type { Config, Io, SelfReport, Source, Target, Ticket, Tracker, With } from "../types";
import { clean, defang, hasLabel } from "../util";
import { WARNING_COUNTS, WARNINGS, type WarningCode } from "../warnings";
import { recheck, type Save, sweep } from "./intake-rules";

/** The self-report's `intake_runs` / `intake_seen` rule id, and its named run `tender intake tender:self-report`. */
export const SELF_REPORT = "tender:self-report";
const LABEL = "no-automerge";
const RECHECK = { recheck: true, recheckAfter: "24h" };
const PROVENANCE = "Filed by tender's self-report: tender recorded this warning in enough runs to cross its threshold. Every line here comes from tender's warning registry and its own counts.";
const STATS = /^Seen in ([1-9]\d*) attempts? between (\d{4}-\d{2}-\d{2}) and (\d{4}-\d{2}-\d{2})\.$/m;

export type Count = { code: WarningCode; score: number; first: string; last: string };

/** A self-report's title and body: registry text, the score, first and last day, and the marker; nothing from the events themselves. */
export function render(code: WarningCode, c: Omit<Count, "code">) {
  const w = WARNINGS[code];
  const text = (s: string) => redact(defang(s));
  const stats = `Seen in ${c.score} attempt${c.score === 1 ? "" : "s"} between ${c.first.slice(0, 10)} and ${c.last.slice(0, 10)}.`;
  return { title: text(`tender: ${w.title}`), body: [text(PROVENANCE), text(w.hint), text(stats), marker(SELF_REPORT, code)].join("\n\n") };
}

// The counts an issue was filed with are not kept, so its stats line is read back and the body rendered again from it.
function fits(code: WarningCode, body: string) {
  const text = body.replace(/\r\n/g, "\n").trim();
  const s = STATS.exec(text);
  return !!s && text === render(code, { score: Number(s[1]), first: s[2]!, last: s[3]! }).body;
}

/** Per trusted registry code, distinct attempts plus unbound identity-hours of `warning` events at or after `since`, leaving out events on `skip` (`<repo> <ticket id>`); highest score first. */
export const counts = (db: Database, since: string, skip: string[]): Count[] =>
  db
    .query<{ code: unknown; attempts: number; unbound: number; first: string; last: string }, [string, string]>(`SELECT json_extract(data, '$.code') AS code, ${WARNING_COUNTS}, min(at) AS first, max(at) AS last FROM events WHERE kind = 'warning' AND at >= ?1 AND repo || ' ' || ticket NOT IN (SELECT value FROM json_each(?2)) GROUP BY 1`)
    .all(since, JSON.stringify(skip))
    .filter((r): r is typeof r & { code: WarningCode } => typeof r.code === "string" && Object.hasOwn(WARNINGS, r.code) && WARNINGS[r.code as WarningCode].trust === "trusted")
    .map((r) => ({ code: r.code, score: r.attempts + r.unbound, first: r.first, last: r.last }))
    .sort((a, b) => b.score - a.score || (a.code < b.code ? -1 : 1));

type Found = Awaited<ReturnType<With<"markerTickets">["markerTickets"]>>;
const adoptable = (code: WarningCode, found: Found) => (found.length === 1 && found[0]!.own && fits(code, found[0]!.body) ? found[0]! : undefined);
const doubt = (found: Found) =>
  !found.length ? "no issue carries its marker yet" : found.length > 1 ? `${found.length} issues carry its marker` : found[0]!.own ? `${clean(found[0]!.url)} carries its marker with edited text` : `${clean(found[0]!.url)} carries its marker but tender's GitHub user did not file it`;

type Ok = { s: Source; tr: With<"fileTicket" | "markerTickets" | "reopen">; target: Target };

async function preflight(cfg: Config, io: Io, sr: SelfReport, tracker: (s: Source) => Tracker): Promise<Ok | string> {
  const native = cfg.sources.filter((s) => adapter(s.tracker)?.repoNative);
  if (native.length !== 1) return `${native.length} ${adapters().filter((a) => a.repoNative).map((a) => a.system).join(" or ")} sources in hub.sources, need exactly one`;
  const s = native[0]!;
  if (!Object.hasOwn(cfg.repos, sr.repo)) return `${sr.repo} is not in repos`;
  if (hasLabel(ownLabels(s), LABEL)) return `${LABEL} is one of ${s.name}'s own labels`;
  const tr = tracker(s);
  if (!canFile(io, tr, s, "self-report") || !tr.markerTickets) return `${s.name} cannot file self-reports`;
  let v: string;
  try {
    v = await forgeOf(sr.repo).visibility(io, sr.repo);
  } catch (e) {
    return `${sr.repo} is of unknown visibility: ${(e as Error).message}`;
  }
  if (v !== "PRIVATE" && !(sr.public && ["PUBLIC", "INTERNAL"].includes(v))) return ["PUBLIC", "INTERNAL"].includes(v) ? `${sr.repo} is ${v}; hub.intake.selfReport.public must be true to file there` : `${sr.repo} is of unknown visibility`;
  return { s, tr: tr as Ok["tr"], target: { repo: sr.repo } };
}

/** `tender intake`'s self-report: files one GitHub issue, labelled `no-automerge`, per warning code whose score reaches `threshold` within `window`, at most once ever, and reopens a Done one once if it recurs; any doubt files nothing, and the run row says why. A dry run reads the store file, never `db`. */
export async function selfReport(cfg: Config, io: Io, db: Database, { now = Date.now(), tracker }: { now?: number; tracker: (s: Source) => Tracker }) {
  if (!io.dry) return report(cfg, io, db, now, tracker);
  const file = hubFile(cfg);
  if (!existsSync(file)) return io.log("dry: self-report: no store");
  const ro = new Database(file, { readonly: true });
  try {
    if (!isStore(ro, SCHEMA, file)) return io.log("dry: self-report: no store");
    await report(cfg, io, ro, now, tracker);
  } finally {
    ro.close();
  }
}

async function report(cfg: Config, io: Io, db: Database, now: number, tracker: (s: Source) => Tracker) {
  const sr = cfg.intake!.selfReport!;
  const say = (m: string) => io.log(`${io.dry ? "dry: " : ""}self-report: ${m}`);
  const errors: string[] = [];
  const fail = (m: string) => (say(m), errors.push(m));
  try {
    const ok = await preflight(cfg, io, sr, tracker);
    if (typeof ok === "string") fail(`nothing filed: ${ok}`);
    else await fileOver(io, db, ok, sr, now, say, fail);
  } catch (e) {
    fail(`failed: ${(e as Error).message}`);
  }
  if (!io.dry) db.run("INSERT INTO intake_runs (rule, ran_at, error) VALUES (?, ?, ?) ON CONFLICT (rule) DO UPDATE SET ran_at = excluded.ran_at, error = excluded.error", [SELF_REPORT, new Date(now).toISOString(), errors.length ? clean(errors.join("; "), 300) : null]);
}

async function fileOver(io: Io, db: Database, ok: Ok, sr: SelfReport, now: number, say: (m: string) => void, fail: (m: string) => void) {
  const { s, tr, target } = ok;
  const iso = new Date(now).toISOString();
  const seen = db.query<{ key: string; ticket_url: string | null; state: string; filed_at: string | null }, [string]>("SELECT key, ticket_url, state, filed_at FROM intake_seen WHERE rule = ?").all(SELF_REPORT);
  const set = (code: string, url: string | null, state: string) =>
    void (io.dry || db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (rule, key) DO UPDATE SET ticket_url = excluded.ticket_url, last_seen_at = excluded.last_seen_at, state = excluded.state", [SELF_REPORT, code, url, iso, iso, state]));
  // Whatever the code's count is now: the create may have landed where the search does not see it yet, so it is never sent twice.
  for (const row of seen.filter((r) => r.state === "filing" && Object.hasOwn(WARNINGS, r.key))) {
    const code = row.key as WarningCode;
    try {
      const found = await tr.markerTickets(target, marker(SELF_REPORT, code));
      const mine = adoptable(code, found);
      if (!mine) {
        say(`${code} unresolved since ${row.filed_at?.slice(0, 10) ?? "?"}: ${doubt(found)}, so nothing is filed`);
        continue;
      }
      say(`${io.dry ? "would adopt" : "adopted"} ${code} as ${clean(mine.url)}`);
      set(code, mine.url, "open");
      Object.assign(row, { ticket_url: mine.url, state: "open" });
    } catch (e) {
      fail(`${code}: ${(e as Error).message}`);
    }
  }
  // Warnings raised while an agent works a self-report would otherwise report themselves; the hub stores a bound one under its task.
  const skip = seen.flatMap((r) => {
    const t = r.ticket_url ? ticketAt(r.ticket_url, target.repo, [s]) : undefined;
    if (!t?.externalId) return [];
    const tasks = db.query<{ task_id: number }, [string, string]>("SELECT task_id FROM external_refs WHERE system = ? AND external_id = ?").all(s.tracker, t.externalId);
    return [`${target.repo} ${t.id}`, ...tasks.map((x) => `${target.repo} T-${x.task_id}`)];
  });
  let filed = 0;
  for (const c of counts(db, new Date(now - ms(sr.window)).toISOString(), skip).filter((x) => x.score >= sr.threshold)) {
    if (seen.some((r) => r.key === c.code)) continue;
    try {
      const found = await tr.markerTickets(target, marker(SELF_REPORT, c.code));
      const mine = adoptable(c.code, found);
      if (mine) {
        say(`${io.dry ? "would adopt" : "adopted"} ${c.code} as ${clean(mine.url)}`);
        set(c.code, mine.url, "open");
        continue;
      }
      if (found.length) {
        say(`${io.dry ? "would quarantine" : "quarantined"} ${c.code}: ${doubt(found)}; nothing filed`);
        set(c.code, null, "quarantined");
        continue;
      }
      if (filed >= sr.maxPerRun) {
        say(`maxPerRun ${sr.maxPerRun} reached, ${c.code} waits for the next run`);
        continue;
      }
      filed++;
      if (io.dry) {
        say(`would file ${c.code} (${c.score} attempts)`);
        continue;
      }
      const { title, body } = render(c.code, c);
      const url = await tr.fileTicket(target, title, body, [LABEL], () => set(c.code, null, "filing"));
      const t = ticketAt(url, target.repo, [s]);
      if (!t) {
        fail(`unexpected issue URL ${clean(url)} for ${c.code}; the marker search finds it next run`);
        continue;
      }
      set(c.code, url, "open");
      say(`filed ${c.code} as ${clean(url)}`);
      io.event?.("intake-filed", target.repo, t.id, { rule: SELF_REPORT, key: c.code, labels: [LABEL] });
    } catch (e) {
      fail(`${c.code}: ${(e as Error).message}`);
    }
  }
  await recur(io, db, ok, sr, now, skip, say);
}

// A Done report whose code reaches `threshold` again after it was done is reopened once, through the rules' recheck path; below it until `window` after, it is closed.
async function recur(io: Io, db: Database, { s, tr, target }: Ok, sr: SelfReport, now: number, skip: string[], say: (m: string) => void) {
  const save: Save = (sql, ...params) => void (io.dry || db.run(sql, params));
  // sweep finishes a reopen it finds half done, which a dry run must not send.
  const quiet = io.dry ? { ...tr, comment: async () => {}, reopen: async (t: Ticket) => say(`would reopen ${t.id}`) } : tr;
  const answers = (await sweep(io, save, db, quiet, s, target.repo, SELF_REPORT, RECHECK, now)).flatMap(({ key, done_at }) => {
    const since = Date.parse(done_at);
    const still = (counts(db, new Date(since + 1).toISOString(), skip).find((c) => c.code === key)?.score ?? 0) >= sr.threshold;
    return still || now - since >= ms(sr.window) ? [{ key, state: still ? ("still" as const) : ("gone" as const), detail: "" }] : [];
  });
  if (!io.dry) return recheck(io, save, db, tr, s, target.repo, SELF_REPORT, answers);
  for (const a of answers) say(`would ${a.state === "still" ? "reopen" : "close"} ${a.key}`);
}
