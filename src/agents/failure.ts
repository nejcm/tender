import type { FailureCause } from "../protocol";

/** The provider error a session's transcript reports, and when the provider says it passes (ms). */
export type Failure = { cause: FailureCause; until?: number };

/** A subscription limit in an API error's text: `You've hit your session limit`, `… weekly limit`, `<model> requires usage credits`. */
export const USAGE_LIMIT = /hit your [\w -]{0,40}limit|requires usage credits/i;
/** A safety refusal in an API error's text: `API Error: <model>'s safeguards flagged this message`. */
export const SAFEGUARDS = /safeguards flagged/i;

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

/** When a limit text's `resets 2am (Asia/Singapore)` or `resets Oct 12, 11pm (Europe/Paris)` falls next, from `at` (ms); none for an unknown zone or text it cannot read. */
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
  return at - first < JUST_PASSED ? at : next(1);
}
