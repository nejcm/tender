import { AGENTS, type AgentName } from "../agents";
import type { Failure } from "../agents/failure";
import type { AuthState, BoardTask, FailureCause } from "../protocol";
import type { State } from "../session/state";
import type { PhaseStatus } from "../review/phases";
import type { Action } from "./dash";
import { authWord, label, sessionLook, type Row, WAITS } from "./status";
import { fit, KIND } from "./tail";
import { hasPhases, motionOf, spinner, treeView } from "./tree";
import { agentBranch, clean, dur } from "../util";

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
export type ListPane = "list" | "history";
export type Pane = ListPane | "tail";
/** A list entry: a ticket with a clone here, or a hub task without one. */
export type Item = Row | BoardTask;
export const isRow = (i: Item | undefined): i is Row => !!i && "agent" in i;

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
const ORDER: Look[] = ["waiting", "question", "awaiting", "parked", "working", "idle", "unknown", "answered", "handoff", "orphan", "ended"];

export const s = (P: Palette, tone: Tone, t: string, x: Omit<Span, "t"> = {}): Span => ({ t, fg: P[tone], d: P.mono && (tone === "dim" || tone === "faint" || tone === "gone") ? true : undefined, ...x });
const w = (l: Line) => l.reduce((n, x) => n + Bun.stringWidth(x.t), 0);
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

export const barTone = (r: Row): Tone => (r.phases && r.phases.total > 0 && r.phases.done >= r.phases.total ? "ok" : ({ working: "accent", waiting: "warn", question: "warn", awaiting: "warn", parked: "warn", idle: "idle", unknown: "idle", answered: "idle", handoff: "idle", orphan: "gone", ended: "gone" } as const)[label(r)]);

/** A thin `width`-cell meter; a part-done one never reads as empty or full. */
export function meter(P: Palette, tone: Tone, done: number, total: number, width: number, st: Omit<Span, "t"> = {}): Line {
  const full = done <= 0 || total <= 0 ? 0 : done >= total ? width : Math.min(width, Math.max(1, Math.min(width - 1, Math.round((done / total) * width))));
  return [s(P, tone, "━".repeat(Math.max(0, full)), st), s(P, "faint", (P.mono ? "─" : "━").repeat(Math.max(0, width - full)), st)];
}

export const counts = (rs: Row[]) => {
  const c: Partial<Record<Look, number>> = Object.fromEntries(ORDER.filter((k) => !(k in WAITS)).map((k) => [k, 0]));
  for (const r of rs) c[label(r)] = (c[label(r)] ?? 0) + 1;
  return c;
};

export const sortRows = (rs: Row[]) => [...rs].sort((a, b) => ORDER.indexOf(label(a)) - ORDER.indexOf(label(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));

const frac = (r: Row) => (r.phases ? `${r.phases.done}/${r.phases.total}` : "-");

const rowNote = (r: Row) => (r.session === "running" || label(r) === "parked" ? null : r.reason);

const FAILURE_NOTE: Record<FailureCause, string> = {
  auth: "auth rejected",
  quota: "quota limit",
  rate_limit: "rate limit",
  context: "context full",
  model: "model error",
  network: "network error",
  refused: "refused",
};

const FAILURE_DETAIL: Record<FailureCause, string> = {
  auth: "auth rejected (run tender auth)",
  quota: "usage limit",
  rate_limit: "rate limited",
  context: "context window full",
  model: "model unavailable",
  network: "provider unreachable",
  refused: "safety refusal",
};

const failureDetail = (f: Failure, now: number) => {
  const until = f.until !== undefined && Number.isFinite(f.until) && Math.abs(f.until) <= 8.64e15 ? ` (until ${when(f.until, now)})` : "";
  return f.waitingSince === undefined ? `${f.cause}: ${FAILURE_DETAIL[f.cause]}${until}` : `waits for its usage limit${until}`;
};

export const AUTH_EXPIRY_WARN_MS = 14 * 86_400_000;

function authUnhealthy(x: AuthState, now: number): "bad" | "warn" | undefined {
  if (x.status === "broken") return "bad";
  if (x.status === "paused") return "warn";
  if (x.status === "expiry" && typeof x.expires_at === "number" && Number.isFinite(x.expires_at) && x.expires_at - now <= AUTH_EXPIRY_WARN_MS) return "warn";
  return undefined;
}

/** Header chip when any local runner agent login is broken, paused, or expiring within 14 days; empty when all are healthy. */
export function authChip(auth: Partial<Record<AgentName, AuthState>> | undefined, now: number, P: Palette, short = false): Line {
  if (!auth) return [];
  const bad = (Object.entries(auth) as [AgentName, AuthState][])
    .map(([a, st]) => ({ a, st, tone: authUnhealthy(st, now) }))
    .filter((x): x is { a: AgentName; st: AuthState; tone: "bad" | "warn" } => !!x.tone);
  if (!bad.length) return [];
  const tone: Tone = bad.some((x) => x.tone === "bad") ? "bad" : "warn";
  const text =
    bad.length === 1
      ? short
        ? ` auth ${bad[0]!.a} ${tone === "bad" ? "✕" : "!"} `
        : ` auth ${bad[0]!.a} ${bad[0]!.st.status === "broken" ? "broken" : bad[0]!.st.status === "paused" ? "paused" : "expiring"} `
      : short
        ? ` auth ${tone === "bad" ? "✕" : "!"}${bad.length} `
        : ` auth ${bad.map((x) => x.a).join(",")} ${tone === "bad" ? "✕" : "!"} `;
  return [s(P, tone, text, { bg: P.head, b: true })];
}

/** Column widths shared by every row of both lists. */
export interface Cols {
  id: number;
  pr: number;
}
export type Pick = "on" | "quiet" | false;

/** `id` without the owner of an `owner/repo#n`, which the detail pane has. */
const shortId = (id: string) => clean(id, 200).replace(/^[^/#]+\/(?=[^/#]+#\d+$)/, "");

/** `id` padded or cut to `width`; a cut one keeps its `#number`. */
function idCell(id: string, width: number): string {
  const num = /#\d+$/.exec(id)?.[0] ?? "";
  const cut = Bun.stringWidth(id) > width && num.length < width - 1 ? fit(id.slice(0, id.length - num.length), width - num.length) + num : id;
  return fit(cut, width);
}

const rowStyle = (P: Palette, pick: Pick): Omit<Span, "t"> => (pick === "on" ? { bg: P.sel, ...(P.mono && { r: true, d: undefined }) } : {});

const pickRow = (body: Line, n: number, pick: Pick, P: Palette): Line => {
  const st = rowStyle(P, pick);
  return clip([pick ? s(P, pick === "on" ? "accent" : "dim", "▌", { ...st, b: pick === "on" }) : s(P, "fg", " ", st), ...clip(body, n - 2, st), s(P, "fg", " ", st)], n, st);
};

/** `left`, `text` cut to the room between, then `right` flush to column `n`. */
function gridRow(left: Line, text: Line, right: Line, n: number, st: Omit<Span, "t">): Line {
  const gap = right.length ? 2 : 0;
  return [...left, ...clip(text, n - w(left) - w(right) - gap, st), { ...st, t: " ".repeat(gap) }, ...right];
}

/** A list card (2 lines, or 1 when `two` is false) exactly `n` columns wide; the first column is the selection bar. */
export function card(r: Row, n: number, two: boolean, pick: Pick, P: Palette, cols: Cols): Line[] {
  const look = label(r);
  const gone = ["ended", "orphan"].includes(sessionLook(r));
  const st = rowStyle(P, pick);
  const x = (tone: Tone, t: string, o: Omit<Span, "t"> = {}) => s(P, tone, t, { ...st, ...o });
  const inner = n - 2;
  const keptNote = r.session !== "running" && !r.parked && r.kept ? rowNote(r) : null;
  const cardNote: [Tone, string] | undefined =
    look === "parked" && r.parked
      ? ["warn", clean(r.parked.reason, 24)]
      : keptNote
        ? ["warn", clean(keptNote, 24)]
        : r.failure
          ? r.failure.waitingSince === undefined
            ? ["bad", FAILURE_NOTE[r.failure.cause]]
            : ["warn", "limit wait"]
          : rowNote(r)
            ? ["warn", clean(rowNote(r)!, 24).trim()]
            : undefined;
  const left = [x(TONE[look], GLYPH[look]), x("fg", " "), x(gone ? "dim" : "fg", idCell(shortId(r.id), cols.id), { b: true }), x("fg", "  ")];
  const repo = clean(r.repo, 80);
  const text = (room: number): Line => {
    if (!cardNote) return [x("dim", repo)];
    const both = Bun.stringWidth(cardNote[1]) + 2 + Bun.stringWidth(repo) <= room;
    return [x(cardNote[0], cardNote[1]), ...(both ? [x("dim", `  ${repo}`)] : [])];
  };
  const progress = (bw: number): Line => (r.phases && bw >= 4 ? meter(P, barTone(r), r.phases.done, r.phases.total, bw, st) : [x("fg", " ".repeat(Math.max(0, bw)))]);
  const count = x(!r.phases ? "faint" : gone ? "dim" : "fg", frac(r).padStart(5));
  const times = x("dim", `${dur(r.idleMs).padStart(7)}${dur(r.runtimeMs).padStart(7)}`);
  const line = (right: Line) => pickRow(gridRow(left, text(inner - w(left) - w(right) - 2), right, inner, st), n, pick, P);
  if (!two) {
    const bw = Math.min(16, inner - w(left) - Math.max(12, Bun.stringWidth(cardNote?.[1] ?? "")) - 2 - 6);
    return [line(inner >= 80 ? [x("dim", `${r.agent}  `), ...progress(16), x("fg", " "), count, times] : bw >= 6 ? [...progress(Math.min(8, bw)), x("fg", " "), count] : [count])];
  }
  const bw = Math.max(4, Math.min(20, inner - 2 - 6 - w([times])));
  return [line([x("dim", r.agent)]), pickRow([x("fg", "  "), ...clip([...progress(bw), x("fg", " "), count], inner - 2 - w([times]), st), times], n, pick, P)];
}

const prNumber = (url: string) => `#${/\d+$/.exec(url)?.[0] ?? "?"}`;

function taskLook(t: BoardTask): { glyph: string; tone: Tone; word: string } {
  if (t.finished_at === null) {
    const word = t.state === "blocked" ? "blocked" : t.paused ? "paused" : "queued";
    return { glyph: "·", tone: word === "queued" ? "dim" : "warn", word };
  }
  const word = t.state === "done" && t.pr && t.pr_state === "merged" ? `merged ${prNumber(t.pr)}` : clean(t.state, 16);
  return t.state === "done" ? { glyph: "✓", tone: "ok", word } : { glyph: "✕", tone: t.state === "failed" ? "bad" : "gone", word };
}

const mergedPr = (t: BoardTask) => (t.pr && t.pr_state === "merged" ? prNumber(t.pr) : "");

/** A hub task's list card, sized as `card`: its title, then a queued one's state or a finished one's merged PR and age. */
function taskCard(t: BoardTask, n: number, two: boolean, pick: Pick, P: Palette, cols: Cols, now: number): Line[] {
  const { glyph, tone, word } = taskLook(t);
  const st = rowStyle(P, pick);
  const x = (tone: Tone, text: string, o: Omit<Span, "t"> = {}) => s(P, tone, text, { ...st, ...o });
  const inner = n - 2;
  const past = t.finished_at !== null;
  const left = [x(tone, glyph), x("fg", " "), x(past && pick !== "on" ? "dim" : "fg", idCell(shortId(t.id), cols.id)), x("fg", "  ")];
  const title = clean(t.title, 200);
  if (past) {
    const age = /^\d+\D/.exec(dur(Math.max(0, now - t.finished_at!)))?.[0] ?? "?";
    const text = [...(t.state === "done" ? [] : [x(tone, `${word}  `)]), x("idle", title)];
    return [pickRow(gridRow(left, text, [x("dim", mergedPr(t) && mergedPr(t).padStart(cols.pr)), x("dim", age.padStart(5))], inner, st), n, pick, P)];
  }
  if (!two) return [pickRow(gridRow(left, [x("dim", title)], [x(tone, word)], inner, st), n, pick, P)];
  return [pickRow(gridRow(left, [x("dim", clean(t.repo, 80))], [x(tone, word)], inner, st), n, pick, P), pickRow([x("dim", `  ${title}`)], n, pick, P)];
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

export interface Layout {
  mode: "wide" | "narrow" | "tiny" | "max";
  body: number;
  listW: number;
  listH: number;
  histH: number;
  detailH: number;
  tailH: number;
  cardH: 1 | 2;
}

const maxTop = (body: number) => (body >= 4 ? body - Math.ceil(body * 0.5) : 0);

/** Whether a `width`×`height` screen has the sidebar, the only layout with room for the history list. */
export const isWide = (width: number, height: number) => width >= 110 && height >= 14;

const sidebarW = (width: number) => Math.max(42, Math.min(64, Math.round(width * 0.32)));

const PAGE_W = 132;

/** The maximised view's centred column: past `PAGE_W` columns a wider terminal only adds margin. */
export function pageOf(width: number) {
  const w = Math.min(width, PAGE_W);
  return { x: Math.floor((width - w) / 2), w };
}

/** Pane sizes for a `width`×`height` screen with `n` tickets whose detail wants `need` rows; `history` halves the wide sidebar. */
export function layout(width: number, height: number, n: number, max: boolean, need: number, history = false): Layout {
  const body = Math.max(0, height - 2);
  const base = { body, listW: width, listH: 0, histH: 0, detailH: 0, tailH: 0, cardH: 1 as 1 | 2 };
  if (max) {
    const detailH = Math.min(Math.max(0, need), maxTop(body));
    return { ...base, mode: "max", detailH, tailH: body - detailH };
  }
  if (width < 50 || body < 12) {
    const listH = Math.min(Math.max(n, 1), body > 4 ? Math.ceil(body / 2) : body);
    return { ...base, mode: "tiny", listH, tailH: body - listH };
  }
  if (isWide(width, height)) {
    const listH = history ? Math.ceil(body / 2) : body;
    const detailH = Math.max(0, Math.min(need + 2, body - Math.max(6, Math.ceil(body * 0.4))));
    return { ...base, mode: "wide", listW: sidebarW(width), listH, histH: body - listH, detailH, tailH: body - detailH, cardH: n * 2 <= listH - 2 ? 2 : 1 };
  }
  const listH = Math.min(Math.max(n, 1) + 2, Math.max(3, Math.floor(body * 0.35)));
  const rest = body - listH;
  const detailH = Math.max(0, Math.min(need + 2, rest - Math.max(3, Math.floor(rest * 0.4))));
  return { ...base, mode: "narrow", listH, detailH, tailH: rest - detailH };
}

/** First row index to show so `sel` stays visible in `visible` lines. */
export const scroll = (sel: number, n: number, visible: number) => Math.max(0, Math.min(sel - Math.floor(visible / 2), n - visible));

export function chips(rs: Row[], P: Palette, compact: boolean): Line {
  const c = counts(rs);
  const out: Line = [];
  for (const k of ORDER) {
    if (!c[k]) continue;
    const text = compact ? `${GLYPH[k]}${c[k]}` : `${GLYPH[k]} ${c[k]} ${k}`;
    if (k === "waiting") out.push(P.mono ? { t: ` ${text} `, b: true, r: true } : { t: ` ${text} `, fg: P.ink, bg: P.warn, b: true });
    else out.push(s(P, TONE[k], ` ${GLYPH[k]}`, { bg: P.head }), s(P, "fg", compact ? `${c[k]} ` : ` ${c[k]}`, { bg: P.head, b: true }), ...(compact ? [] : [s(P, "dim", ` ${k} `, { bg: P.head })]));
  }
  return out;
}

function shortNote(note: string): string {
  const m = /^maxInReview reached[^:]*:\s*(.+)$/.exec(note);
  if (!m) return clean(note.split(" (")[0]!, 30);
  const ratio = /\d+\/\d+/.exec(m[1]!)?.[0];
  return ratio ? `review cap ${ratio}` : "review cap";
}

export function header(rs: Row[], host: string, at: string, every: number, n: number, P: Palette, note?: string, chip: Line = [], short: Line = []): Line {
  const bg = { bg: P.head };
  const warn = note ? [s(P, "warn", ` ${clean(note, 120)} `, { ...bg, b: true })] : [];
  const shortWarn = note ? [s(P, "warn", ` ${shortNote(note)} `, { ...bg, b: true })] : [];
  const mark: Span = P.mono ? { t: " tender ", b: true, r: true } : { t: " tender ", fg: P.ink, bg: P.accent, b: true };
  const h = s(P, "dim", ` ${clean(host, 40)} `, bg);
  const time = [s(P, "fg", `${at} `, bg), s(P, "dim", `· every ${every}s `, bg)];
  const clock = [s(P, "fg", `${at} `, bg)];
  for (const [left, right] of [
    [[mark, h, ...chips(rs, P, false), ...chip, ...warn], time],
    [[mark, h, ...chips(rs, P, true), ...chip, ...warn], time],
    [[mark, ...chips(rs, P, true), ...short, ...shortWarn], clock],
    [[mark, ...short, ...shortWarn, ...chips(rs, P, true)], []],
  ] as [Line, Line][])
    if (w(left) + w(right) + 1 <= n || !right.length) return spread(left, right, n, bg);
  return [];
}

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

interface Hints {
  pane: Pane;
  max: boolean;
  help: boolean;
  ticket: boolean;
  /** The selected hub task has no clone here, so the keys that need one are left out. */
  remote: boolean;
  history: boolean;
  window: boolean;
  pr: boolean;
  filter?: { text: string; editing: boolean };
  treeScroll?: boolean;
}

export function footer(h: Hints, msg: string, n: number, P: Palette): Line {
  const k = (key: string, what: string, prio = 2): HintItem => ({ line: hintKey(P, key, what), prio });
  if (h.filter?.editing) {
    const q = clean(h.filter.text, 120);
    return clip([s(P, "accent", " /", { b: true }), s(P, "fg", q), s(P, "accent", "▌"), s(P, "faint", " "), ...hintKey(P, "⏎", "apply"), ...hintKey(P, "esc", "clear")], n);
  }
  const items: HintItem[] = h.help
    ? [k("?/esc", "close help", 1), k("q", "quit", 1)]
    : [
        ...(h.pane === "tail" ? [k("j/k", "scroll", 1), k("g/G", "top/end", 2)] : [k("j/k", "select", 1)]),
        k("tab", h.pane === "tail" ? "list" : h.pane === "list" && h.history ? "history" : "transcript", h.max ? 3 : 2),
        ...(h.remote ? [] : [k("⏎", h.max ? "restore" : "maximise", 1)]),
        ...(h.max ? [k("t", "tree", 1)] : []),
        ...(h.treeScroll ? [k("pgup/dn", "scroll tree", 2)] : []),
        ...(h.window ? [k("a", "attach", 2)] : []),
        ...(h.pr ? [k("o", "open PR", 2)] : []),
        ...(!h.max ? [k("/", "filter", 2)] : []),
        ...(h.ticket ? [k(h.remote ? "y/u" : "y/u/b/p", "copy", 3)] : []),
        k("i", "intake", 3),
        k("w", "team", 3),
        k("r", "refresh", 3),
        k("?", "help", 1),
        k("q", "quit", 1),
      ];
  if (msg) return hintBar(items, n, [s(P, "warn", ` ${msg} `, { b: true }), s(P, "faint", "│")]);
  if (h.filter && !h.help)
    return hintBar(items, n, [s(P, "accent", ` /${clean(h.filter.text, 40)} `, { b: true }), ...(h.max ? [] : hintKey(P, "esc", "clear")), s(P, "faint", "│")]);
  return hintBar(items, n);
}

export type HelpView = "tickets" | "team" | "intake";
export interface HelpRow {
  key: string;
  what: string;
  actions: readonly Action[];
}

export const HELP_ROWS: Record<HelpView, readonly HelpRow[]> = {
  tickets: [
    { key: "j k ↓ ↑", what: "select ticket / scroll transcript", actions: ["down", "up"] },
    { key: "g G", what: "first / last (top / follow in tail)", actions: ["first", "last"] },
    { key: "tab ⇧tab", what: "next / previous pane", actions: ["tab", "prev"] },
    { key: "← →", what: "focus list / transcript (← restores)", actions: ["left", "right"] },
    { key: "enter", what: "maximise / restore ticket", actions: ["focus"] },
    { key: "t", what: "show / hide phase tree (maximised)", actions: ["tree"] },
    { key: "pgup/pgdn", what: "scroll phase tree (^u/^d, wheel)", actions: ["treeUp", "treeDown"] },
    { key: "/", what: "filter tickets (enter/esc)", actions: ["filter"] },
    { key: "a", what: "attach to the ticket's tmux window", actions: ["attach"] },
    { key: "o", what: "open the PR in a browser", actions: ["open"] },
    { key: "y", what: "copy ticket ID", actions: ["copyId"] },
    { key: "u", what: "copy PR URL", actions: ["copyPr"] },
    { key: "b", what: "copy branch", actions: ["copyBranch"] },
    { key: "p", what: "copy worktree path", actions: ["copyWorktree"] },
    { key: "r", what: "refresh now", actions: ["refresh"] },
    { key: "i", what: "intake rules and timer", actions: ["intake"] },
    { key: "w", what: "team: sessions and claims", actions: ["team"] },
    { key: "?  esc", what: "close help / restore / clear filter", actions: ["help", "back"] },
    { key: "q", what: "quit", actions: ["quit"] },
  ],
  team: [
    { key: "j k ↓ ↑", what: "select row", actions: ["down", "up"] },
    { key: "g G", what: "first / last row", actions: ["first", "last"] },
    { key: "r", what: "refresh now", actions: ["refresh"] },
    { key: "i", what: "switch to intake view", actions: ["intake"] },
    { key: "w  ←", what: "back to tickets", actions: ["team", "left"] },
    { key: "?  esc", what: "close help / back to tickets", actions: ["help", "back"] },
    { key: "q", what: "quit", actions: ["quit"] },
  ],
  intake: [
    { key: "j k ↓ ↑", what: "select rule / scroll error", actions: ["down", "up"] },
    { key: "g G", what: "first / last rule (or top / end)", actions: ["first", "last"] },
    { key: "enter  →", what: "open / close selected rule's error", actions: ["focus", "right"] },
    { key: "i  ←", what: "back to tickets (← closes error)", actions: ["intake", "left"] },
    { key: "r", what: "refresh now", actions: ["refresh"] },
    { key: "w", what: "switch to team view", actions: ["team"] },
    { key: "?  esc", what: "close help / error / intake", actions: ["help", "back"] },
    { key: "q", what: "quit", actions: ["quit"] },
  ],
};

/** The key help box for `view` drawn over the middle of `screen` rows 1..n-2. */
export function helpOverlay(screen: Line[], n: number, P: Palette, view: HelpView = "tickets", msg = ""): Line[] {
  const bw = Math.min(n, 52);
  const lines = HELP_ROWS[view].map(({ key, what }) => [s(P, "accent", key.padEnd(11), { b: true }), s(P, "fg", what)]);
  const bh = Math.min(lines.length + 2, screen.length - 2);
  if (bh < 3 || bw < 10) return screen;
  const title = view === "tickets" ? " keys " : ` keys · ${view} `;
  const panel = box({ title: [s(P, "fg", title, { b: true })], focused: true, pad: true }, lines, bw, bh, P).map((l) => l.map((x) => ({ ...x, bg: x.bg ?? P.head })));
  const x0 = Math.floor((n - bw) / 2);
  const y0 = 1 + Math.max(0, Math.floor((screen.length - 2 - bh) / 2));
  const out = [...screen];
  put(out, x0, y0, panel);
  if (out.length >= 2) {
    const items: HintItem[] = [{ line: hintKey(P, "?/esc", "close help"), prio: 1 }, { line: hintKey(P, "q", "quit"), prio: 1 }];
    out[out.length - 1] = msg ? hintBar(items, n, [s(P, "warn", ` ${clean(msg, 300)} `, { b: true }), s(P, "faint", "│")]) : hintBar(items, n);
  }
  return out;
}

const home = (p: string, h: string) => (h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p);
export const when = (ms: number, now: number) => {
  const d = new Date(ms);
  const t = d.toTimeString().slice(0, 5);
  return Math.abs(now - ms) < 20 * 3600_000 ? t : `${d.toISOString().slice(5, 10)} ${t}`;
};
const pct = (done: number, total: number) => (total ? Math.round((done / total) * 100) : 0);

/** The phase strip: one group per phase coloured by its status, or one smooth bar when phases outnumber cells. */
export function segments(items: { status: PhaseStatus }[], n: number, P: Palette): Line {
  if (n <= 0) return [];
  if (!items.length) return clip([s(P, "faint", "─".repeat(n))], n);
  const gap = (n - items.length + 1) / items.length >= 2 ? 1 : 0;
  const size = Math.floor((n - gap * (items.length - 1)) / items.length);
  const toneOf = (st: PhaseStatus): Tone => (st === "done" ? "ok" : st === "in-progress" ? "accent" : "faint");
  if (size < 1) {
    const done = items.filter((x) => x.status === "done").length;
    return meter(P, "ok", done, items.length, n);
  }
  const extra = n - gap * (items.length - 1) - size * items.length;
  const out: Line = items.flatMap((x, i) => {
    const ch = P.mono && x.status !== "done" ? (x.status === "in-progress" ? "╍" : "─") : "━";
    return [...(i && gap ? [{ t: " " }] : []), s(P, toneOf(x.status), ch.repeat(size + (i < extra ? 1 : 0)))];
  });
  return clip(out, n);
}

export interface DetailCtx {
  now: number;
  wt: string;
  home: string;
  auth?: Partial<Record<AgentName, AuthState>>;
}

const badgeSpan = (P: Palette, t: string, tone: Tone): Span => (P.mono ? { t: `[${t}]`, b: true } : s(P, tone, ` ${t} `, { bg: P.badge }));

/** Cells `step` columns apart; the last one runs on. */
const grid = (ls: Line[], step: number): Line => [...ls.slice(0, -1).flatMap((l) => clip(l, step)), ...(ls.at(-1) ?? [])];

function taskDetail(t: BoardTask, n: number, ctx: DetailCtx, P: Palette): Line[] {
  const { glyph, tone, word } = taskLook(t);
  const at = (ms: number | null) => (ms === null ? null : when(ms, ctx.now));
  const agent = [t.cli, t.model].filter((x) => !!x).map((x) => clean(x!, 64)).join("  ");
  const rows: [string, string | null][][] = [
    [["created", at(t.created_at)], ["started", at(t.started_at)], ["finished", at(t.finished_at)]],
    [["attempts", t.attempts ? `${t.attempts}` : null], ["agent", agent]],
    [["PR", t.pr && `${clean(t.pr, 300)}${t.pr_state && !(t.state === "done" && t.pr_state === "merged") ? `  ${clean(t.pr_state, 16)}` : ""}`]],
    [["ticket", t.url && clean(t.url, 300)]],
  ];
  return [
    [s(P, "fg", clean(t.id, 200), { b: true }), s(P, "dim", `  ${clean(t.repo, 80)}  `), badgeSpan(P, `${glyph} ${word}`, tone)],
    [s(P, "fg", clean(t.title, 300))],
    [],
    ...rows.map((r) => r.filter(([, v]) => v)).filter((r) => r.length).map((r) => grid(r.map(([k, v]) => [s(P, "dim", k.padEnd(9)), s(P, "fg", v!)]), Math.floor(n / 3))),
  ];
}

/** The ticket's title row; its state badge moves with `frame`. */
function ticketTitle(r: Row, ctx: DetailCtx, P: Palette, frame?: number): Line {
  const look = label(r);
  const badge = (t: string, tone: Tone) => badgeSpan(P, t, tone);
  const motion = frame === undefined ? undefined : motionOf(r);
  const off = motion === "pulse" && frame! % 16 >= 8;
  const state: Span = { ...badge(`${motion === "spin" ? spinner(frame!) : GLYPH[look]} ${look}`, off ? "ember" : TONE[look]), ...(motion === "pulse" && { b: !off, r: P.mono && !off ? true : undefined }) };
  const title: Line = [s(P, "fg", clean(r.id, 40), { b: true }), s(P, "dim", `  ${clean(r.repo, 80)}  `), badge(r.agent, "dim"), { t: " " }, state];
  if (r.waitingFor) title.push(s(P, "warn", ` ${clean(r.waitingFor, 60)}`, { b: true }));
  if (look === "working" && r.tool) title.push(s(P, "dim", r.tool.ageMs !== null ? ` tool running ${dur(r.tool.ageMs)}` : " tool running"));
  if (r.parked) title.push(s(P, "warn", ` ${r.parked.reason}`, { b: true }), s(P, "dim", ` ${dur(Math.max(0, ctx.now - r.parked.since))}`));
  const ses = sessionLook(r);
  if (look === "parked" && r.session !== "running") title.push({ t: " " }, badge(`${GLYPH[ses]} ${ses}`, TONE[ses]));
  return title;
}

/** The ticket's fields in `n` columns, and the ones a short pane keeps longest. */
function ticketMeta(r: Row, n: number, ctx: DetailCtx, P: Palette): { meta: Line[]; urgent: Line[]; pr: Line } {
  const pr: Line = r.pr ? [s(P, "accent", prNumber(r.pr), { u: true }), ...(r.merge ? [s(P, "warn", ` ${r.merge}`)] : [])] : [];
  const kv = (k: string, v: Line): Line => [s(P, "dim", k.padEnd(9)), ...v];
  const val = (t: string): Line => [s(P, "fg", t)];
  const times = [
    ...(r.runtimeMs === null ? [] : [kv("runtime", val(dur(r.runtimeMs)))]),
    ...(r.idleMs === null ? [] : [kv("idle", val(dur(r.idleMs)))]),
    ...(r.startedAt === null ? [] : [kv("started", val(when(r.startedAt, ctx.now)))]),
  ];
  const cells = r.pr ? [...times, kv("PR", pr)] : times;
  const branch = kv("branch", val(agentBranch(clean(r.id, 40))));
  const tree = kv("worktree", val(clean(home(ctx.wt, ctx.home), 300)));
  const type = r.type && kv("type", [s(P, "fg", r.type.name), s(P, "dim", `  ${home(r.type.instructions, ctx.home)}`)]);
  const meta: Line[] =
    n >= 84
      ? [grid(cells, Math.floor(n / 4)), grid([branch, tree], Math.floor(n / 4) * 2)]
      : n >= 56
        ? [grid(times, Math.floor(n / 3)), ...cells.slice(times.length), branch, tree]
        : n >= 40
          ? [grid(cells.slice(0, 2), Math.floor(n / 2)), grid(cells.slice(2), Math.floor(n / 2)), branch, tree]
          : [...cells, branch, tree];
  if (type) meta.push(type);
  const agentAuth = ctx.auth?.[r.agent];
  const authRow = agentAuth
    ? kv("auth", [s(P, "dim", `${clean(agentAuth.source, 32)}  `), s(P, authUnhealthy(agentAuth, ctx.now) ?? (agentAuth.status === "ok" ? "ok" : "dim"), clean(authWord(agentAuth), 160))])
    : undefined;
  if (authRow) meta.push(authRow);
  const whyParts = [r.failure ? failureDetail(r.failure, ctx.now) : null, rowNote(r)].filter((x): x is string => !!x);
  const why = whyParts.length ? wrap(clean(whyParts.join(" · "), 100), Math.max(20, n - 9)).map((t, i) => kv(i ? "" : "why", [s(P, r.failure && r.failure.waitingSince === undefined ? "bad" : "warn", t)])) : [];
  return { meta: [...why, ...meta.filter((l) => l.length)], urgent: [...why, ...(authRow ? [authRow] : [])], pr };
}

/** The selected ticket's detail rows for an `n`-column pane, at most `rows` (Infinity: its natural height). */
export function detail(r: Item | undefined, n: number, rows: number, ctx: DetailCtx, P: Palette): Line[] {
  if (!r) return [[s(P, "dim", "no ticket selected")]].slice(0, Math.max(0, rows));
  if (!isRow(r)) return taskDetail(r, n, ctx, P).slice(0, Math.max(0, rows));
  const title = ticketTitle(r, ctx, P);
  const { meta, urgent: keep, pr } = ticketMeta(r, n, ctx, P);
  const p = r.phases;
  const items = p?.items ?? [];
  const phHead: Line = p
    ? [s(P, "dim", "PHASES", { b: true }), s(P, "fg", `  ${p.done}/${p.total}`, { b: true }), s(P, "dim", `  ${pct(p.done, p.total)}%`)]
    : [s(P, "dim", "PHASES", { b: true }), s(P, "dim", "  none reported — agent writes .tender/run/phases.json")];
  const strip = p ? [segments(items, n, P)] : [];
  const check = (x: { title: string; status: PhaseStatus }): Line =>
    x.status === "done"
      ? [s(P, "ok", "✓ "), s(P, "fg", x.title)]
      : x.status === "in-progress"
        ? [s(P, "accent", "◐ "), s(P, "accent", x.title, { b: true })]
        : [s(P, "faint", "○ "), s(P, "dim", x.title)];
  const checklist = items.flatMap((x) => [check(x), ...(x.steps ?? []).map((st): Line => [{ t: "  " }, ...check(x.status === "done" ? { ...st, status: "done" } : st)])]);
  const curPhase = items.findIndex((x) => x.status !== "done");
  const curStep = curPhase < 0 ? -1 : (items[curPhase]!.steps ?? []).findIndex((x) => x.status !== "done");
  const curLine = items.slice(0, Math.max(0, curPhase)).reduce((at, x) => at + 1 + (x.steps?.length ?? 0), 0) + curStep + 1;
  let room = rows - 2 - strip.length;
  const showMeta = room >= meta.length + Math.min(checklist.length, 3);
  let shownMeta: Line[] = [];
  if (showMeta) {
    shownMeta = meta;
    room -= meta.length;
  } else {
    const budget = Math.max(0, room - (items.length ? 1 : 0));
    const urgent = keep.slice(0, budget);
    const compact = ([["runtime ", r.runtimeMs], ["idle ", r.idleMs]] as const).flatMap(([k, ms]): Line => (ms === null ? [] : [s(P, "dim", k), s(P, "fg", `${dur(ms)}  `)]));
    if (r.pr) compact.push(s(P, "dim", "PR "), ...pr);
    shownMeta = [...urgent];
    if (compact.length && shownMeta.length < budget && ((shownMeta.length === 0 && checklist.length === items.length) || room - shownMeta.length > Math.min(checklist.length, 2))) shownMeta.push(compact);
    room -= shownMeta.length;
  }
  let list: Line[] = [];
  if (items.length && room > 0) {
    if (checklist.length <= room) list = checklist;
    else {
      const vis = room - 1;
      const start = Math.max(0, Math.min(vis === 1 ? curLine : curLine - 1, checklist.length - vis));
      const below = checklist.length - start - vis;
      list = [...checklist.slice(start, start + vis), [s(P, "dim", `+${checklist.length - vis} more${start ? ` (${start} above${below ? `, ${below} below` : ""})` : ""}`)]];
    }
  } else if (p && !items.length && room > 0) {
    list = [[s(P, "dim", "no phases listed — agent writes .tender/run/phases.json")]];
  }
  const spare = room - list.length;
  const gap = (k: number): Line[] => (showMeta && spare >= k ? [[]] : []);
  const out = [title, ...gap(2), ...shownMeta, ...(shownMeta.length ? gap(1) : []), phHead, ...strip, ...list];
  return out.slice(0, Math.max(0, rows));
}

/** The fewest rows a maximised transcript needs to be drawn with its frame. */
export const FRAME_MIN = 3;

/** The maximised view's rows above the transcript, at most `rows` of `n` columns: the title with the phase tree hanging from it, and the fields beside the tree or, on a narrow page, below it. */
function maxHead(m: Model, r: Row, n: number, rows: number, treeCap: number, P: Palette) {
  const side = n >= 92 ? Math.min(52, Math.floor(n * 0.45)) : 0;
  const left = side ? n - side - 4 : n;
  const tree = treeView(r, left, Math.min(treeCap, rows - 1), P, m.frame, m.treeScroll);
  const { meta } = ticketMeta(r, side || n, m.ctx, P);
  const p = r.phases!;
  const name = ticketTitle(r, m.ctx, P, m.frame);
  const count = s(P, "fg", ` ${p.done}/${p.total}`);
  const bar = [...meter(P, barTone(r), p.done, p.total, 20), count];
  const col = side ? left + 4 : n - w(bar);
  const title = w(name) < col ? [...clip(name, col), ...bar] : [...clip(name, n - w([count])), count];
  const gap = 1 + tree.lines.length + 1 + meta.length <= rows ? [[]] : [];
  const under = side
    ? Array.from({ length: Math.max(tree.lines.length, meta.length) }, (_, i) => [...clip(tree.lines[i] ?? [], left + 4), ...(meta[i] ?? [])])
    : [...tree.lines, ...gap, ...meta];
  return { lines: [title, ...under].slice(0, rows), tree };
}

/** One transcript event as styled rows, the message wrapped under its own column. */
export function event(ev: string, n: number, P: Palette): Line[] {
  if (!/^(\d\d:\d\d:\d\d|--:--:--) /.test(ev)) return [[s(P, "dim", ev)]];
  const [kindPart, rest] = cut([{ t: ev.slice(9) }], KIND);
  const kind = kindPart.map((x) => x.t).join("");
  const msg = rest.map((x) => x.t).join("").slice(1);
  const k = kind.trim();
  const tone: Tone = k === "say" ? "fg" : k === "ERROR" ? "bad" : "idle";
  const head: Line = [s(P, "faint", ev.slice(0, 8)), { t: " " }, s(P, tone, kind, { b: k === "ERROR" }), { t: " " }];
  const indent = 9 + KIND + 1;
  const mtone: Tone = k === "say" ? "fg" : k === "ERROR" ? "bad" : "dim";
  if (n - indent < 30) return [clip([...head, s(P, mtone, msg)], n)];
  return wrap(msg, n - indent).map((t, i) => [...(i ? [{ t: " ".repeat(indent) }] : head), s(P, mtone, t)]);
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

/** Total wrapped rows `evs` take in a transcript pane `n` columns wide. */
export function tailRowCount(evs: string[], n: number, P: Palette, memo = new Map<string, Line[]>()) {
  let total = 0;
  for (const ev of evs) {
    const k = `${n}\0${ev}`;
    let r = memo.get(k);
    if (!r) memo.set(k, (r = event(ev, n, P)));
    total += r.length;
  }
  return total;
}

/** The last `h` transcript rows `back` rows above the end, and how far back it can go. */
export function tailView(evs: string[], n: number, h: number, back: number, P: Palette, memo = new Map<string, Line[]>()) {
  const rows: Line[] = [];
  for (const ev of evs) {
    const k = `${n}\0${ev}`;
    let r = memo.get(k);
    if (!r) memo.set(k, (r = event(ev, n, P)));
    rows.push(...r);
  }
  const maxBack = Math.max(0, rows.length - h);
  const b = Math.max(0, Math.min(back, maxBack));
  return { lines: rows.slice(Math.max(0, rows.length - h - b), rows.length - b), maxBack, back: b };
}

function tailStatus(back: number, unseen: number, hasEvents: boolean, room: number, P: Palette): Line | undefined {
  if (back > 0) {
    const count = unseen > 0 ? ` · ${unseen} new` : "";
    const full = ` paused${count} · G to follow `;
    const short = ` paused${count} · G `;
    const bare = ` paused${count} `;
    const label = Bun.stringWidth(full) <= room ? full : Bun.stringWidth(short) <= room ? short : bare;
    return [s(P, "warn", label)];
  }
  return hasEvents ? [s(P, "dim", " following ")] : undefined;
}

export interface ListRect {
  pane: ListPane;
  w: number;
  y: number;
  h: number;
  n: number;
}

export interface Model {
  rs: Item[];
  /** The hub's finished tasks, shown in the wide view: `items` unset until the first read, `error` the last read's. */
  history?: { items?: BoardTask[]; total: number; error?: string };
  /** The selected history row. */
  hist?: number;
  /** Set while the detail and transcript show the history selection, not the ticket list's. */
  from?: "history";
  /** Unfiltered ticket count while a filter is active. */
  total?: number;
  filter?: { text: string; editing: boolean };
  sel: number;
  pane: Pane;
  max: boolean;
  tree: boolean;
  /** Manual scroll offset for the maximised phase tree; unset auto-centres on the active phase. */
  treeScroll?: number;
  help: boolean;
  back: number;
  /** Transcript events appended while scrolled back (`back > 0`). */
  unseen?: number;
  host: string;
  at: string;
  every: number;
  /** The `maxInReview` line, shown in the header while a limit is reached. */
  note?: string;
  /** The intake chip, dropped first on a narrow header. */
  chip?: Line;
  /** The hub chip's short form, kept on a header too narrow for `chip`. */
  short?: Line;
  msg: string;
  events: string[];
  empty: string;
  ctx: DetailCtx;
  /** The maximised view's animation frame; unset draws it still. */
  frame?: number;
}

/** Every screen row for `m` on a `n`×`h` terminal, each exactly `n` columns. */
export function screen(m: Model, n: number, h: number, P: Palette, memo?: Map<string, Line[]>) {
  if (h <= 0) return { lines: [] as Line[], maxBack: 0, tailW: 1, tailH: 0, treeY: 0, treeH: 0, treeOffset: 0, maxTreeScroll: 0, tailRect: { x: 0, y: 0, h: 0 }, lists: [] as ListRect[] };
  const history = !m.max && isWide(n, h) ? m.history : undefined;
  const sel = history && m.from ? history.items?.[m.hist ?? 0] : m.rs[m.sel];
  const row = isRow(sel) ? sel : undefined;
  const bodyH = Math.max(0, h - 2);
  const page = pageOf(n);
  const detailW = Math.max(0, (m.max ? page.w : n - (isWide(n, h) ? sidebarW(n) : 0)) - 4);
  const top = maxTop(bodyH);
  const head = m.max && m.tree && row && hasPhases(row) && top ? maxHead(m, row, detailW, top, Math.ceil(bodyH * 0.4), P) : undefined;
  const info = m.max ? (head?.lines ?? detail(sel, detailW, top, m.ctx, P)) : [];
  // Spare rows go to air: first above the transcript, then under the header.
  const above = top >= info.length + 2 ? 1 : 0;
  const need = m.max ? above + info.length + 1 : detail(sel, detailW, Infinity, m.ctx, P).length;
  const L = layout(n, h, m.rs.length, m.max, need, !!history);
  const bar = (t: string, x: Omit<Span, "t"> = {}) => s(P, "dim", t, x);
  const name = sel ? clean(`${sel.id} · ${sel.repo}`, 120) : "transcript";
  let maxBack = 0;
  let tailBack = 0;
  let tailW = 1;
  let tailH = 0;

  const emptyTail = () => {
    if (!sel) return m.filter?.text ? "no transcript — press esc to clear the filter" : "no transcript — select a ticket or start tender runner run";
    if (!isRow(sel)) return sel.finished_at !== null ? "no transcript: the clone was cleaned up" : sel.attempts ? "no transcript: no clone on this machine" : "not started yet";
    const why = AGENTS[sel.agent].noTranscript;
    if (why) return sel.window ? `no transcript (${why}) — press a to attach` : `no transcript (${why}) — session is not running`;
    return sel.window ? `${m.empty} — press a to attach` : `${m.empty} — session is not running; press r to refresh`;
  };

  const tailBox = (bw: number, bh: number, borderless = false): Line[] => {
    const inner = Math.max(1, borderless ? bw : bw - 4);
    const innerH = Math.max(0, borderless ? bh : bh - 2);
    const t = tailView(m.events, inner, innerH, m.back, P, memo);
    maxBack = t.maxBack;
    tailBack = t.back;
    tailW = inner;
    tailH = innerH;
    const content = m.events.length ? t.lines : wrap(emptyTail(), inner).map((l) => [bar(l)]);
    if (borderless) return Array.from({ length: bh }, (_, i) => clip(content[i] ?? [], bw));
    const title: Line = [s(P, m.pane === "tail" ? "fg" : "dim", ` ${m.max && !L.detailH ? name : "transcript"} `, { b: m.pane === "tail" })];
    const foot = tailStatus(t.back, m.unseen ?? 0, m.events.length > 0, Math.max(0, bw - 6), P);
    return box({ title, foot, focused: m.pane === "tail", pad: true }, content, bw, bh, P);
  };

  const both = [...m.rs, ...(history?.items ?? [])];
  const cols: Cols = {
    id: Math.min(n >= 80 && !isWide(n, h) ? 24 : 10, Math.max(0, ...both.map((i) => Bun.stringWidth(shortId(i.id))))),
    pr: Math.max(0, ...(history?.items ?? []).map((i) => mergedPr(i).length)),
  };
  const listBox = (pane: ListPane, bw: number, bh: number, cardH: 1 | 2, borderless = false): Line[] => {
    const past = pane === "history" ? history : undefined;
    const items: Item[] = past ? past.items ?? [] : m.rs;
    const at = past ? m.hist ?? 0 : m.sel;
    const total = past ? past.total : m.filter ? m.total : undefined;
    const inner = borderless ? bw : bw - 2;
    const rows = borderless ? bh : bh - 2;
    const vis = Math.max(1, Math.floor(rows / cardH));
    const start = scroll(at, items.length, vis);
    const shownRows = items.slice(start, start + vis);
    const pick = (i: number): Pick => i === at && (!!past === !!(history && m.from) ? "on" : "quiet");
    const emptyList = (): Line[] => {
      if (past && !past.items) return wrap(past.error ? clean(past.error, 200) : "loading from the hub…", Math.max(1, inner - 2)).map((l) => [past.error ? s(P, "warn", `  ${l}`) : bar(`  ${l}`)]);
      if (!m.filter?.text) {
        if (past) return [[bar("  no finished tasks yet")]];
        const none = history ? "no active tickets" : "no worktrees";
        const hint = "start tender runner run or press r to refresh";
        const one = `  ${none} — ${hint}`;
        return Bun.stringWidth(one) <= inner || rows < 2 ? [[bar(one)]] : [[bar(`  ${none}`)], ...wrap(hint, Math.max(1, inner - 2)).map((l) => [bar(`  ${l}`)])];
      }
      const q = clean(m.filter.text, 40);
      const one = `  no tickets match "${q}"  esc clears`;
      return Bun.stringWidth(one) <= inner || rows < 2 ? [[bar(one)]] : [[bar(`  no tickets match "${q}"`)], [bar("  esc clears")]];
    };
    const content = items.length ? shownRows.flatMap((r, i) => (isRow(r) ? card(r, inner, cardH === 2, pick(start + i), P, cols) : taskCard(r, inner, cardH === 2, pick(start + i), P, cols, m.ctx.now))) : emptyList();
    if (borderless) return Array.from({ length: bh }, (_, i) => clip(content[i] ?? [], bw));
    const countText = total !== undefined && (m.filter || total !== items.length) ? `${items.length}/${total}` : `${items.length}`;
    const tag = m.filter?.text ? [s(P, "accent", ` /${clean(m.filter.text, 24)} `)] : [];
    const focused = m.pane === pane;
    const title: Line = [s(P, focused ? "fg" : "dim", past ? " history " : history ? " active " : " tickets ", { b: focused }), ...(past && !past.items ? [] : [bar(`${countText} `)]), ...tag];
    const foot: Line | undefined = past?.error && past.items ? [s(P, "warn", ` ${clean(past.error, 200)} `)] : items.length > vis ? [bar(` ${at + 1}/${items.length} `)] : undefined;
    return box({ title, foot, focused, pad: false }, content, bw, bh, P);
  };

  const detailBox = (bw: number, bh: number): Line[] => box({ title: [bar(" detail ")], focused: false, pad: true }, detail(sel, bw - 4, bh - 2, m.ctx, P), bw, bh, P);

  let body: Line[];
  if (L.mode === "max") {
    const inset = (l: Line, x: number): Line => [{ t: " ".repeat(x) }, ...l];
    const rows = Array.from({ length: L.detailH }, (_, i) => inset(clip(info[i - above] ?? [], detailW), page.x + 2));
    body = [...rows, ...tailBox(page.w, L.tailH, L.tailH < FRAME_MIN).map((l) => inset(l, page.x))];
  } else if (L.mode === "tiny") {
    const tailLines = L.tailH > 1 ? tailBox(n, L.tailH - 1, true) : [];
    const rule: Line[] = [];
    if (L.tailH > 0) {
      const status = L.tailH > 1 ? tailStatus(tailBack, m.unseen ?? 0, m.events.length > 0, Math.max(0, n - 12), P) : undefined;
      if (status && n >= 8) {
        const right = [...clip(status, Math.min(w(status), n - 2)), s(P, "faint", "─")];
        const leftRoom = n - w(right);
        const head = leftRoom >= 4 ? clip([bar(`── ${name} `)], Math.min(leftRoom, Bun.stringWidth(`── ${name} `))) : [];
        const fill = Math.max(0, n - w(head) - w(right));
        rule.push(clip([...head, ...(fill ? [s(P, "faint", "─".repeat(fill))] : []), ...right], n));
      } else {
        const head = clip([bar(`── ${name} `)], Math.min(n, Bun.stringWidth(`── ${name} `)));
        rule.push([...head, s(P, "faint", "─".repeat(Math.max(0, n - w(head))))]);
      }
    }
    body = [...listBox("list", n, L.listH, 1, true), ...rule, ...tailLines];
  } else if (L.mode === "narrow") body = [...listBox("list", n, L.listH, 1), ...detailBox(n, L.detailH), ...tailBox(n, L.tailH)];
  else {
    const left = [...listBox("list", L.listW, L.listH, L.cardH), ...(L.histH ? listBox("history", L.listW, L.histH, 1) : [])];
    const right = [...detailBox(n - L.listW, L.detailH), ...tailBox(n - L.listW, L.tailH)];
    body = left.map((l, i) => [...l, ...(right[i] ?? [])]);
  }
  const hints = { pane: m.pane, max: m.max, help: m.help, ticket: !!sel, remote: !!sel && !row, history: !!history, window: !!row?.window, pr: !!sel?.pr, filter: m.filter, treeScroll: !!head?.tree.maxScroll };
  let lines = [header(m.rs.filter(isRow), m.host, m.at, m.every, n, P, m.note, m.chip, m.short), ...body.slice(0, L.body).map((l) => clip(l, n))];
  while (lines.length < h - 1) lines.push(clip([], n));
  const footX = m.max ? page.x + 1 : 0;
  if (h >= 2) lines.push(clip([{ t: " ".repeat(footX) }, ...footer(hints, m.msg, m.max ? page.w - 1 : n, P)], n));
  lines = lines.slice(0, h);
  const tailRect = {
    x: L.mode === "wide" ? L.listW : 0,
    y: L.mode === "max" ? 1 + L.detailH : L.mode === "wide" ? 1 + L.detailH : L.mode === "narrow" ? 1 + L.listH + L.detailH : 1 + L.listH,
    h: L.tailH,
  };
  const lists: ListRect[] = L.histH
    ? [
        { pane: "list", w: L.listW, y: 1, h: L.listH, n: m.rs.length },
        { pane: "history", w: L.listW, y: 1 + L.listH, h: L.histH, n: history?.items?.length ?? 0 },
      ]
    : [];
  return {
    lines: m.help ? helpOverlay(lines, n, P, "tickets", m.msg) : lines,
    maxBack,
    tailW,
    tailH,
    treeY: 2 + above,
    treeH: head?.tree.lines.length ?? 0,
    treeOffset: head?.tree.offset ?? 0,
    maxTreeScroll: head?.tree.maxScroll ?? 0,
    tailRect,
    lists,
  };
}
