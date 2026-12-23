import type { Check } from "./types";

const MINUTE = 60_000;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** `runner.startWindow`: "HH:MM" on `timezone`'s clock; one that closes earlier than it opens runs past midnight and belongs to the day it opens. */
export interface StartWindow {
  opens: string;
  closes: string;
  days: string[];
  timezone: string;
}

const clock = (timeZone: string) => {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return (at: number) => f.format(at).split(" ") as [day: string, time: string];
};

const zoned = (timeZone: unknown) => {
  try {
    return typeof timeZone === "string" && !!clock(timeZone);
  } catch {
    return false;
  }
};

/** The window `runner.startWindow` sets, its faults told to `check`. */
export function parseWindow({ hours, days = DAYS, timezone = Intl.DateTimeFormat().resolvedOptions().timeZone }: Record<string, any>, check: Check): StartWindow {
  const [, opens = "", closes = ""] = (typeof hours === "string" && /^((?:[01]\d|2[0-3]):[0-5]\d)-((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(hours)) || [];
  check(opens !== closes, 'runner.startWindow.hours: "HH:MM-HH:MM", two different times from 00:00 to 23:59');
  check(Array.isArray(days) && days.length > 0 && days.every((d) => DAYS.includes(d)), `runner.startWindow.days: non-empty array of ${DAYS.join(", ")}`);
  check(zoned(timezone), 'runner.startWindow.timezone: a time zone name, such as "Europe/Ljubljana"');
  return { opens, closes, days, timezone };
}

const opener = (w: StartWindow) => {
  const read = clock(w.timezone);
  return (at: number) => {
    const [day, time] = read(at);
    const today = DAYS.indexOf(day.toLowerCase());
    const listed = (d: number) => w.days.includes(DAYS[d]!);
    return w.opens < w.closes ? listed(today) && time >= w.opens && time < w.closes : (listed(today) && time >= w.opens) || (listed((today + 6) % 7) && time < w.closes);
  };
};

/** Whether new sessions may start at `now`: always with no window. */
export const isOpen = (w: StartWindow | undefined, now: number) => !w || opener(w)(now);

/** The next instant `isOpen` flips. Walks the clock minute by minute, so a clock change that skips or repeats an edge needs no case of its own. */
export function nextChange(w: StartWindow, now: number) {
  const open = opener(w);
  const was = open(now);
  let at = Math.floor(now / MINUTE) * MINUTE;
  do at += MINUTE;
  while (open(at) === was);
  return at;
}

/** When new sessions start again, as one line; undefined while they may. */
export function closedNote(w: StartWindow | undefined, now: number) {
  if (!w || isOpen(w, now)) return;
  const at = nextChange(w, now);
  const [day, time] = clock(w.timezone)(at);
  return `new sessions start ${at - now < 24 * 60 * MINUTE ? "at" : day} ${time} (${w.timezone})`;
}
