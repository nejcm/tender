import type { FailureCause } from "../protocol";

/** The provider error a session's transcript reports, and when the provider says it passes (ms); with `waitingSince` (ms) the session has not stopped: it waits since then and goes on by itself at `until`. */
export type Failure = { cause: FailureCause; until?: number; waitingSince?: number };

/** A subscription limit in an API error's text: `You've hit your session limit`, `… weekly limit`, `<model> requires usage credits`. */
export const USAGE_LIMIT = /hit your [\w -]{0,40}limit|requires usage credits/i;
/** A safety refusal in an API error's text: `API Error: <model>'s safeguards flagged this message`. */
export const SAFEGUARDS = /safeguards flagged/i;
/** An agent CLI's start banner names the plan of the runner's own login. */
export const PLAN = /\b(?:Google AI (?:Pro|Ultra|Plus)|Antigravity Starter Quota|Claude (?:Pro|Max|Team|Enterprise)|ChatGPT (?:Free|Go|Plus|Pro|Team|Business|Enterprise|Edu))\b/g;

const WAITS = /^Usage limit reached(?: again)? · set to continue automatically at (\d{1,2}(?::\d{2})? ?[ap]m)$/i;
const WAIT_OVER = /^Usage limit reset\b/i;

// Codex's `format_retry_timestamp`: the time alone for a reset later today, else the date too.
const RETRY = /try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), \d{4} )?(\d{1,2}:\d{2} [ap]m)/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESETS = /resets (?:([a-z]{3})[a-z]* (\d{1,2}), )?(\d{1,2})(?::(\d{2}))? ?(am|pm) \(([^()\s]{1,64})\)/i;
// A reset read just after it passed is that one, not the next day's or year's.
const JUST_PASSED = 10 * 60_000;

const partsIn = (zone: string, ms: number) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return { year: p.year!, month: p.month! - 1, day: p.day!, hour: p.hour!, minute: p.minute! };
};

const offsetAt = (zone: string, ms: number) => {
  const p = partsIn(zone, ms);
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute) - (ms - (ms % 60_000));
};

// Twice, so a wall time across a DST change from the first guess gets that side's offset.
function wallTime(zone: string, year: number, month: number, day: number, hour: number, minute: number) {
  const guess = Date.UTC(year, month, day, hour, minute);
  return guess - offsetAt(zone, guess - offsetAt(zone, guess));
}

/** Reads `resets 2am (Asia/Singapore)` and `resets Oct 12, 11pm (Europe/Paris)`. */
export function resetAt(text: string, at: number): number | undefined {
  const m = RESETS.exec(text);
  if (!m) return undefined;
  const [, mon, date, h, min, half, zone] = m;
  const month = mon === undefined ? undefined : MONTHS.indexOf(mon.toLowerCase());
  const hour = (Number(h) % 12) + (half!.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(min ?? 0);
  if (month === -1 || Number(h) > 12 || minute > 59) return undefined;
  let now;
  try {
    now = partsIn(zone!, at);
  } catch {
    return undefined;
  }
  const next = (n: number) => (month === undefined ? wallTime(zone!, now.year, now.month, now.day + n, hour, minute) : wallTime(zone!, now.year + n, month, Number(date), hour, minute));
  const first = next(0);
  if (first >= at) return first;
  // The second of an hour repeated when the clocks go back.
  const again = first + 3_600_000;
  const last = partsIn(zone!, again).hour === hour ? again : first;
  if (last >= at) return last;
  return at - last < JUST_PASSED ? at : next(1);
}

const hostZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Reads Codex's `try again at 3:04 PM` and `try again at Oct 12th, 2026 3:04 PM`, times in this host's zone. */
export function retryAt(text: string, at: number) {
  const [, month, day, time] = RETRY.exec(text) ?? [];
  const minute = time && resetAt(`resets ${month === undefined ? "" : `${month} ${day}, `}${time} (${hostZone()})`, at);
  // Codex drops the seconds, and refuses until they have passed too.
  return minute ? minute + 60_000 : undefined;
}

/** The notice leaves its time zone out, so its time is read in this host's zone; null when the notice ends a wait. */
export function usageWait(text: string, at: number): Failure | null | undefined {
  if (WAIT_OVER.test(text)) return null;
  const time = WAITS.exec(text)?.[1];
  const until = time && resetAt(`resets ${time} (${hostZone()})`, at);
  return until ? { cause: "quota", until, waitingSince: at } : undefined;
}
