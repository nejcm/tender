#!/usr/bin/env -S bun --no-env-file
// tender intake adapter: one ticket per period from a factory preset ticket spec (.factory/tickets/<entry>.md). Needs only the clone.
// Copy to .tender/intake/factory.ts (executable) and add a rule with `args: [.factory/tickets/<entry>.md]`; see docs/using-factory.md.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const DAY = 864e5;

/** The first day, UTC, of the `period` holding `now`: today, or this week's Monday. */
export const periodStart = (period: string, now: Date) => {
  const back = { day: 0, week: (now.getUTCDay() + 6) % 7 }[period];
  if (back === undefined) throw new Error(`Period ${period} is not day or week`);
  return new Date(now.getTime() - back * DAY).toISOString().slice(0, 10);
};

/** The spec at `path` as tender intake: `{ key, title, body, facts }`. */
export function ticket(path: string, now = new Date()) {
  const entry = basename(path, ".md");
  if (!/^[A-Za-z0-9.-]{1,100}$/.test(entry)) throw new Error(`${path}: the entry name must be [A-Za-z0-9.-], at most 100`);
  const [first = "", ...rest] = readFileSync(path, "utf8").split("\n");
  const title = /^# (.+)$/.exec(first)?.[1]?.trim();
  if (!title) throw new Error(`${path}: the first line must be "# <title>"`);
  const blank = rest.indexOf("");
  const period = /^Period: *(\S*)/m.exec((blank < 0 ? rest : rest.slice(0, blank)).join("\n"))?.[1] ?? "";
  const start = periodStart(period, now);
  return { key: `${entry}:${start}`, title: `${title} (${period} of ${start})`, body: blank < 0 ? "" : rest.slice(blank + 1).join("\n").trim(), facts: { kind: "recurring", period } };
}

/** stdout for `argv`: `<spec>`, or `<spec> --recheck <key>`, which is always gone: a finished period stays finished. */
export function main(argv: string[], now = new Date()) {
  const [path, flag, key] = argv;
  if (!path || !(flag === undefined || (flag === "--recheck" && key && argv.length === 3))) throw new Error("usage: factory.ts <.factory/tickets/<entry>.md> [--recheck <key>]");
  const t = ticket(path, now);
  return JSON.stringify(flag ? { state: "gone" } : t);
}

if (import.meta.main) console.log(main(process.argv.slice(2)));
