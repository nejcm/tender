#!/usr/bin/env -S bun --no-env-file
// tender intake example: one ticket per frequent active PostHog error tracking issue. Needs POSTHOG_TOKEN (personal API key, error_tracking:read only) and the PostHog host in `network`.
// Copy to .tender/intake/posthog-errors.ts (executable) and add a rule with `labels: [posthog]` and `args: [--project, <project id>]`; see docs/intake.md.
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  args: process.argv.slice(2),
  options: {
    project: { type: "string" },
    url: { type: "string", default: "https://us.posthog.com" },
    "min-events": { type: "string", default: "10" },
    "min-users": { type: "string", default: "3" },
    "period-days": { type: "string", default: "14" },
    top: { type: "string", default: "10" },
    recheck: { type: "string" },
  },
});
const num = (k: "min-events" | "min-users" | "period-days" | "top") => {
  const n = Number(a[k]);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${k}: non-negative integer`);
  return n;
};
if (!a.project) throw new Error("--project is required");
const token = process.env.POSTHOG_TOKEN;
if (!token) throw new Error("POSTHOG_TOKEN is not set");
const host = a.url.replace(/\/$/, "");
const base = `${host}/api/projects/${encodeURIComponent(a.project)}/error_tracking/query`;

// A rule's whole run has 300 seconds.
const TIMEOUT_MS = 20_000;

async function post(path: "issues" | "issue_events", body: object) {
  const res = await fetch(`${base}/${path}/`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} from ${path}: ${(await res.text()).slice(0, 200).replace(/[\ud800-\udbff]$/, "")}`);
  return (await res.json()) as any;
}

if (a.recheck !== undefined) {
  const id = /^posthog:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(a.recheck)?.[1];
  const since = process.env.TENDER_DONE_AT;
  if (!id || !since || !Number.isFinite(Date.parse(since))) throw new Error("--recheck posthog:<issue id> needs TENDER_DONE_AT");
  const done = Date.parse(since);
  const say = (state: string, detail: string) => (console.log(JSON.stringify({ state, detail })), process.exit(0));
  let seen = 0, bare = 0;
  for (let offset = 0, pages = 0; ; pages++) {
    if (pages >= 10) throw new Error(`over ${seen} events since ${since}, none on a release created after it; cannot decide, so this recheck fails and is retried next run`);
    // A 404 (deleted issue, or a wrong --project) fails rather than closing every ticket as gone.
    const page = await post("issue_events", { issueId: id, dateRange: { date_from: new Date(done).toISOString() }, include: ["release"], limit: 20, offset });
    for (const e of page.results) {
      const at = Date.parse(e.timestamp);
      if (!Number.isFinite(at) || at < done) throw new Error(`event at ${JSON.stringify(e.timestamp)} is not after ${since}; cannot decide`);
      const rel = e.properties?.$exception_release;
      // Like sentry.ts: an event without a release may come from the old build, so it is no evidence.
      if (rel == null) {
        bare++;
        continue;
      }
      const created = Date.parse(rel.timestamp);
      if (!Number.isFinite(created)) throw new Error(`release ${JSON.stringify(rel.version)} has no readable timestamp; cannot decide, so this recheck fails and is retried next run`);
      if (created > done) say("still", `New events on a release created after ${since}: ${rel.version}.`);
    }
    seen += page.results.length;
    if (!page.hasMore) break;
    offset = page.nextOffset ?? offset + 20;
  }
  const ignored = bare ? ` (${bare} without a release ignored)` : "";
  say("gone", seen ? `${seen} events since ${since}, none on a release created after it${ignored}.` : `No events since ${since}.`);
}

const [minEvents, minUsers, days, top] = [num("min-events"), num("min-users"), num("period-days"), num("top")];
const dateRange = { date_from: `-${days}d` };
const count = (i: any, k: "occurrences" | "users") => {
  const n = i.aggregations?.[k];
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`issue ${i.id}: aggregations.${k} is not a number`);
  return n;
};
const issues: any[] = [];
for (let offset = 0, pages = 1; ; pages++) {
  const page = await post("issues", { status: "active", dateRange, orderBy: "occurrences", orderDirection: "DESC", limit: 100, offset });
  issues.push(...page.results.filter((i: any) => count(i, "occurrences") >= minEvents && count(i, "users") >= minUsers));
  const last = page.results.at(-1);
  if (issues.length >= 100 || !page.hasMore || pages >= 10 || !last || count(last, "occurrences") < minEvents) break;
  offset = page.nextOffset ?? offset + 100;
}

// Anyone with the project token writes this text; controls take 6 bytes each in JSON, and over 1 MiB of output fails the run.
const text = (v: unknown, max: number) => String(v).replace(/[^\P{Cc}\n\t]/gu, " ").slice(0, max).replace(/[\ud800-\udbff]$/, "");
const frame = (f: any) => text(`- \`${f.source || "?"}${f.line ? `:${f.line}` : ""}\` in \`${f.resolved_name || f.mangled_name || "?"}\``, 200);
const list = (v: any): any[] => (Array.isArray(v) ? v.filter(Boolean) : []);
let unread = 0;
for (const [n, i] of issues.slice(0, 100).entries()) {
  // The event is optional detail; after 3 failed reads the rest go without, so a slow PostHog never uses up the run's time.
  const ev = n < top && unread < 3 ? await post("issue_events", { issueId: i.id, dateRange, include: ["exception", "stacktrace", "release"], limit: 1 }).then((r) => r.results[0] ?? null).catch((e) => void (unread++, console.error(`${i.id}: latest event unread: ${e.message}`))) : undefined;
  const props = ev?.properties ?? {};
  const frames = list(props.$exception_list).flatMap((x) => list(x.stacktrace?.frames));
  // Reversed like PostHog's own top_in_app_frame: the last frame of the list is the innermost.
  const inApp = frames.filter((f) => f.in_app === true).reverse().slice(0, 10);
  const release = typeof props.$exception_release?.version === "string" ? text(props.$exception_release.version, 200) : undefined;
  const level = typeof props.$exception_level === "string" ? text(props.$exception_level, 200) : undefined;
  const body = [
    `**${text(i.name ?? "Unnamed issue", 300)}**`,
    i.description && `Message: ${text(i.description, 2000)}`,
    inApp.length ? `In-app frames, innermost first:\n${inApp.map(frame).join("\n")}` : ev ? "No in-app frames in the latest event." : ev === null ? `PostHog returned no event of the last ${days} days, so there are no frames.` : n < top ? "No latest event could be read, so there are no frames." : undefined,
    `${count(i, "occurrences")} events from ${count(i, "users")} users in ${days} days. First seen ${i.first_seen}, last seen ${i.last_seen}.`,
    release && `Latest event's release: ${release}`,
    `PostHog: ${host}/project/${encodeURIComponent(a.project)}/error-tracking/${i.id}`,
  ].filter(Boolean);
  const facts = { events: count(i, "occurrences"), users: count(i, "users"), firstSeen: String(i.first_seen), ...(typeof i.severity === "string" ? { severity: i.severity } : {}), ...(level ? { level } : {}), ...(release ? { release } : {}) };
  const title = text(`PostHog: ${[i.name, i.description].filter(Boolean).join(": ") || i.id}`, 300);
  const last = Date.parse(i.last_seen);
  const happened = Number.isFinite(last) ? { happened: new Date(last).toISOString() } : {};
  console.log(JSON.stringify({ key: `posthog:${i.id}`, title, body: body.join("\n\n"), facts, ...happened }));
}
