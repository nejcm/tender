import { expect, test } from "bun:test";
import { closedNote, isOpen, nextChange, parseWindow } from "../src/start-window";

const win = (hours: string, days?: string[], timezone = "Europe/Ljubljana") =>
  parseWindow({ hours, days, timezone }, (ok, msg) => {
    if (!ok) throw new Error(msg);
  });
const at = (iso: string) => Date.parse(iso);
const next = (w: ReturnType<typeof win>, iso: string) => new Date(nextChange(w, at(iso))).toISOString().slice(0, 16);

test("a window is open from its first minute up to its last, on its zone's clock", () => {
  const w = win("09:15-17:45");
  expect(["08:14:59", "08:15:00", "16:44:59", "16:45:00"].map((t) => isOpen(w, at(`2026-12-23T${t}Z`)))).toEqual([false, true, true, false]);
  expect(isOpen(win("09:15-17:45", undefined, "America/New_York"), at("2026-12-23T08:15Z"))).toBe(false);
  expect([next(w, "2026-12-23T03:00:30Z"), next(w, "2026-12-23T08:15Z"), next(w, "2026-12-23T16:45Z")]).toEqual(["2026-12-23T08:15", "2026-12-23T16:45", "2026-12-24T08:15"]);
});

test("no window is always open", () => {
  expect(isOpen(undefined, 0)).toBe(true);
});

test("a window past midnight belongs to the day it opens: Friday's runs into Saturday, Sunday's does not open", () => {
  const w = win("22:00-07:00", ["mon", "tue", "wed", "thu", "fri"]);
  const open = (iso: string) => isOpen(w, at(iso));
  expect(open("2026-12-25T21:00Z")).toBe(true);
  expect(open("2026-12-26T05:59Z")).toBe(true);
  expect(next(w, "2026-12-25T21:00Z")).toBe("2026-12-26T06:00");
  expect([open("2026-12-26T06:00Z"), open("2026-12-26T21:30Z"), open("2026-12-28T01:00Z"), open("2026-12-28T21:00Z")]).toEqual([false, false, false, true]);
  expect(next(w, "2026-12-26T06:00Z")).toBe("2026-12-28T21:00");
});

test("a window that closes at 00:00 ends with its day", () => {
  const w = win("18:00-00:00", ["fri"]);
  expect([isOpen(w, at("2026-12-25T22:59Z")), isOpen(w, at("2026-12-25T23:00Z")), next(w, "2026-12-25T20:00Z")]).toEqual([true, false, "2026-12-25T23:00"]);
});

test("nextChange keeps to the zone's clock across both clock changes", () => {
  const w = win("22:00-07:00");
  expect([next(w, "2027-03-27T21:00Z"), next(w, "2027-03-28T05:00Z")]).toEqual(["2027-03-28T05:00", "2027-03-28T20:00"]);
  expect([next(w, "2026-10-24T20:00Z"), next(w, "2026-10-25T06:00Z")]).toEqual(["2026-10-25T06:00", "2026-10-25T21:00"]);
});

test("an edge the spring clock change skips falls at the change; a window wholly inside the skipped hour waits a day", () => {
  expect(next(win("02:30-07:00"), "2027-03-28T00:00Z")).toBe("2027-03-28T01:00");
  expect(next(win("22:00-02:30"), "2027-03-28T00:00Z")).toBe("2027-03-28T01:00");
  expect(next(win("02:15-02:45"), "2027-03-28T00:00Z")).toBe("2027-03-29T00:15");
});

test("an edge in the hour the autumn clock change repeats counts both times", () => {
  const flips = (w: ReturnType<typeof win>) => ["2026-10-24T23:00Z", "2026-10-25T00:30Z", "2026-10-25T01:00Z", "2026-10-25T01:30Z"].map((t) => [isOpen(w, at(t)), next(w, t).slice(11)]);
  expect(flips(win("22:00-02:30"))).toEqual([[true, "00:30"], [false, "01:00"], [true, "01:30"], [false, "21:00"]]);
  expect(flips(win("02:30-07:00"))).toEqual([[false, "00:30"], [true, "01:00"], [false, "01:30"], [true, "06:00"]]);
});

test("closedNote names the next open on the zone's clock, with its day when a day or more away; nothing while open or with no window", () => {
  const nights = win("22:00-07:00", ["mon", "tue", "wed", "thu", "fri"]);
  expect(closedNote(nights, at("2026-12-23T12:00Z"))).toBe("new sessions start at 22:00 (Europe/Ljubljana)");
  expect(closedNote(nights, at("2026-12-26T06:00Z"))).toBe("new sessions start Mon 22:00 (Europe/Ljubljana)");
  expect(closedNote(nights, at("2026-12-27T21:00Z"))).toBe("new sessions start Mon 22:00 (Europe/Ljubljana)");
  expect(closedNote(win("02:30-07:00"), at("2027-03-28T00:00Z"))).toBe("new sessions start at 03:00 (Europe/Ljubljana)");
  expect([closedNote(nights, at("2026-12-23T21:00Z")), closedNote(undefined, 0)]).toEqual([undefined, undefined]);
});
