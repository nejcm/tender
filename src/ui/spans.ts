import type { State } from "../session/state";
import { label, type Row } from "./status";
import { fit } from "./tail";

export interface Span {
  t: string;
  fg?: string;
  bg?: string;
  b?: boolean;
  d?: boolean;
  u?: boolean;
  r?: boolean;
}
export type Line = Span[];
export type Look = State | "handoff" | "awaiting" | "answered" | "orphan" | "parked";

const COLORS = {
  fg: "#d1d7e0",
  dim: "#7d8590",
  faint: "#3d444d",
  ink: "#0d1117",
  accent: "#56d4dd",
  blue: "#58a6ff",
  ok: "#7ee787",
  warn: "#e3b341",
  ember: "#7a6223",
  bad: "#f47067",
  idle: "#9aa5b1",
  orphan: "#b08a3e",
  gone: "#5c6570",
  head: "#161b22",
  sel: "#1b2733",
  track: "#2d333b",
  badge: "#262c36",
};
export type Tone = keyof typeof COLORS;
export type Palette = { mono: boolean } & Partial<Record<Tone, string>>;

/** Truecolor palette, or none at all (bold/dim/reverse only) under NO_COLOR. */
export const palette = (env: Record<string, string | undefined> = process.env): Palette => (env.NO_COLOR ? { mono: true } : { mono: false, ...COLORS });

export const TONE: Record<Look, Tone> = { working: "accent", waiting: "warn", question: "warn", awaiting: "warn", parked: "warn", idle: "idle", unknown: "bad", answered: "idle", handoff: "idle", orphan: "orphan", ended: "gone" };
export const GLYPH: Record<Look, string> = { working: "●", waiting: "◆", question: "◇", awaiting: "◈", parked: "■", idle: "○", unknown: "?", answered: "◉", handoff: "◐", orphan: "◌", ended: "✕" };

export const s = (P: Palette, tone: Tone, t: string, x: Omit<Span, "t"> = {}): Span => ({ t, fg: P[tone], d: P.mono && (tone === "dim" || tone === "faint" || tone === "gone") ? true : undefined, ...x });
export const w = (l: Line) => l.reduce((n, x) => n + Bun.stringWidth(x.t), 0);
const seg = new Intl.Segmenter();

/** `l` truncated (with …) or padded with `pad`'s style to exactly `n` columns. */
export function clip(l: Line, n: number, pad: Omit<Span, "t"> = {}): Line {
  const out: Line = [];
  let left = Math.max(0, n);
  for (const x of l) {
    if (!left) break;
    const xw = Bun.stringWidth(x.t);
    if (xw <= left) {
      if (x.t) out.push(x);
      left -= xw;
    } else {
      out.push({ ...x, t: fit(x.t, left) });
      left = 0;
    }
  }
  if (left) out.push({ ...pad, t: " ".repeat(left) });
  return out;
}

/** `l` split at column `n`; a wide char straddling the cut becomes spaces. */
export function cut(l: Line, n: number): [Line, Line] {
  const a: Line = [];
  const b: Line = [];
  let col = 0;
  for (const x of l) {
    let ta = "";
    let tb = "";
    for (const { segment } of seg.segment(x.t)) {
      const cw = Bun.stringWidth(segment);
      if (col >= n) tb += segment;
      else if (col + cw <= n) ta += segment;
      else (ta += " ".repeat(n - col)), (tb += " ".repeat(col + cw - n));
      col += cw;
    }
    if (ta) a.push({ ...x, t: ta });
    if (tb) b.push({ ...x, t: tb });
  }
  return [a, b];
}

export function put(lines: Line[], x: number, y: number, content: Line[]) {
  content.forEach((line, i) => {
    if (!lines[y + i]) return;
    const [left, rest] = cut(lines[y + i]!, x);
    lines[y + i] = [...left, ...line, ...cut(rest, w(line))[1]];
  });
}

/** `left`, then `right` flush to column `n` when both fit, else `left` alone; padded with `pad`. */
export function spread(left: Line, right: Line, n: number, pad: Omit<Span, "t"> = {}): Line {
  const gap = n - w(left) - w(right);
  return gap >= 1 ? [...left, { ...pad, t: " ".repeat(gap) }, ...right] : clip(left, n, pad);
}

const EIGHTHS = "▏▎▍▌▋▊▉";
/** A `width`-cell bar `done/total` full in eighth blocks; the unfilled track is spaces. */
export function bar(done: number, total: number, width: number) {
  if (width <= 0) return "";
  const e = total > 0 ? Math.round((Math.max(0, Math.min(done, total)) / total) * width * 8) : 0;
  const full = Math.floor(e / 8);
  const part = e % 8 ? EIGHTHS[(e % 8) - 1]! : "";
  return "█".repeat(full) + part + " ".repeat(width - full - (part ? 1 : 0));
}

export const barTone = (r: Row): Tone => (r.phases && r.phases.total > 0 && r.phases.done >= r.phases.total ? "ok" : ({ working: "accent", waiting: "warn", question: "warn", awaiting: "warn", parked: "warn", idle: "idle", unknown: "idle", answered: "idle", handoff: "idle", orphan: "gone", ended: "gone" } as const)[label(r)]);

/** A thin `width`-cell meter; a part-done one never reads as empty or full. */
export function meter(P: Palette, tone: Tone, done: number, total: number, width: number, st: Omit<Span, "t"> = {}): Line {
  const full = done <= 0 || total <= 0 ? 0 : done >= total ? width : Math.min(width, Math.max(1, Math.min(width - 1, Math.round((done / total) * width))));
  return [s(P, tone, "━".repeat(Math.max(0, full)), st), s(P, "faint", (P.mono ? "─" : "━").repeat(Math.max(0, width - full)), st)];
}

interface Box {
  title: Line;
  foot?: Line;
  focused: boolean;
  pad: boolean;
  tone?: Tone;
}

/** A rounded box `n`×`h` around `content`; borderless when too small for one. */
export function box(b: Box, content: Line[], n: number, h: number, P: Palette): Line[] {
  if (h <= 0 || n <= 0) return [];
  if (n < 6 || h < 3) return Array.from({ length: h }, (_, i) => clip(content[i] ?? [], n));
  const tone: Tone = b.tone ?? (b.focused ? "accent" : "faint");
  const e = (t: string) => s(P, tone, t, b.focused && P.mono ? { b: true } : {});
  const title = clip(b.title, Math.min(w(b.title), n - 6));
  const foot = b.foot ? clip(b.foot, Math.min(w(b.foot), n - 6)) : [];
  const top = [e("╭─"), ...title, e("─".repeat(n - 3 - w(title))), e("╮")];
  const bottom = [e("╰"), e("─".repeat(n - 3 - w(foot))), ...foot, e("─╯")];
  const inner = b.pad ? n - 4 : n - 2;
  const mid = Array.from({ length: h - 2 }, (_, i) => [e("│"), ...(b.pad ? [{ t: " " }] : []), ...clip(content[i] ?? [], inner), ...(b.pad ? [{ t: " " }] : []), e("│")]);
  return [top, ...mid, bottom];
}

/** First row index to show so `sel` stays visible in `visible` lines. */
export const scroll = (sel: number, n: number, visible: number) => Math.max(0, Math.min(sel - Math.floor(visible / 2), n - visible));

export interface HintItem {
  line: Line;
  prio: number;
}

/** A styled key hint (`key what`) matching the dashboard footer. */
export const hintKey = (P: Palette, key: string, what: string): Line => [s(P, "fg", ` ${key}`, { b: true }), s(P, "dim", ` ${what} `)];

/** Packs `items` into `n` columns after `prefix`, dropping lower-priority hints at whole-hint boundaries while keeping display order. */
export function hintBar(items: HintItem[], n: number, prefix: Line = []): Line {
  let used = w(prefix);
  const keep = new Array<boolean>(items.length).fill(false);
  const order = items.map((_, i) => i).sort((a, b) => items[a]!.prio - items[b]!.prio || a - b);
  for (const i of order) {
    const iw = w(items[i]!.line);
    if (used + iw <= n) {
      keep[i] = true;
      used += iw;
    }
  }
  return clip([...prefix, ...items.flatMap((x, i) => (keep[i] ? x.line : []))], n);
}

/** `t` broken into rows of at most `n` columns, at a space when one is in the back half of the row. */
export function wrap(t: string, n: number): string[] {
  if (n <= 0) return [];
  const out: string[] = [];
  let cur = "";
  let cw = 0;
  for (const { segment } of seg.segment(t)) {
    const gw = Bun.stringWidth(segment);
    if (cw + gw > n) {
      const sp = cur.lastIndexOf(" ");
      if (sp > cur.length / 2) {
        out.push(cur.slice(0, sp));
        cur = cur.slice(sp + 1);
      } else {
        out.push(cur);
        cur = "";
      }
      cw = Bun.stringWidth(cur);
    }
    cur += segment;
    cw += gw;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}
