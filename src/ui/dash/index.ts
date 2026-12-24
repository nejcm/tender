import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { KeyEvent, MouseEvent, Selection } from "@opentui/core";
import { type AgentName, hearHub } from "../../agents";
import { repoDir } from "../../config/config";
import { authChip, FRAME_MIN, helpOverlay, type HelpView, isRow, isWide, type Item, type ListPane, type ListRect, pageOf, type Pane, screen, sortRows, tailRowCount } from "./view";
import { type Line, type Palette, palette } from "../spans";
import { board, hubChip, hubStatus, type HubView, type Team, team, teamLines, teamScreen } from "../hub";
import { errorOf, type IntakeInfo, intakeChip, intakeInfo, intakeScreen, type Warnings, warningInfo } from "../intake";
import { forgeOf } from "../../forges";
import type { AuthState, Board, BoardTask } from "../../protocol";
import { agentLogins, type Row, snapshot, startLimits } from "../status";
import { follower } from "../tail";
import { agentBranch, clean } from "../../util";
import { hasPhases, treeLive } from "../tree";
import type { Config, Io } from "../../types";

export type CopyAction = "copyId" | "copyPr" | "copyBranch" | "copyWorktree";
export type Action = "down" | "up" | "left" | "right" | "first" | "last" | "focus" | "tab" | "prev" | "back" | "filter" | "attach" | "open" | CopyAction | "refresh" | "help" | "quit" | "tree" | "treeUp" | "treeDown" | "intake" | "team";
export interface Filter {
  text: string;
  editing: boolean;
}
export interface View {
  sel: number;
  /** The selected history row; `from` is set while that row, not `sel`, is the selected ticket: history has the focus, or had it last with no active ticket. */
  hist?: number;
  from?: "history";
  pane: Pane;
  max: boolean;
  tree: boolean;
  /** Manual scroll offset for the maximised phase tree; unset auto-centres on the active phase. */
  treeScroll?: number;
  help: boolean;
  /** Transcript rows scrolled up from the end; 0 follows new events. */
  back: number;
  /** Transcript events appended while scrolled back (`back > 0`). */
  unseen?: number;
  filter?: Filter;
  /** The selected rule while the intake view is open; `detail` scrolls the full error of rule `of`. */
  intake?: { sel: number; detail?: number; of?: string };
  /** The selected row while the team view is open. */
  team?: { sel: number };
}

export const KEYS: ReadonlyMap<string, Action> = new Map<string, Action>([
  ["j", "down"],
  ["down", "down"],
  ["k", "up"],
  ["up", "up"],
  ["left", "left"],
  ["right", "right"],
  ["t", "tree"],
  ["pageup", "treeUp"],
  ["pagedown", "treeDown"],
  ["i", "intake"],
  ["w", "team"],
  ["return", "focus"],
  ["linefeed", "focus"],
  ["tab", "tab"],
  ["escape", "back"],
  ["/", "filter"],
  ["a", "attach"],
  ["o", "open"],
  ["y", "copyId"],
  ["u", "copyPr"],
  ["b", "copyBranch"],
  ["p", "copyWorktree"],
  ["r", "refresh"],
  ["?", "help"],
  ["q", "quit"],
]);

export function action(k: { name: string; shift?: boolean; ctrl?: boolean; meta?: boolean }): Action | undefined {
  if (k.ctrl) return k.name === "u" ? "treeUp" : k.name === "d" ? "treeDown" : undefined;
  if (k.meta) return undefined;
  if (k.name === "g") return k.shift ? "last" : "first";
  if (k.name === "tab" && k.shift) return "prev";
  return KEYS.get(k.name);
}

/** `v` without an intake detail that no longer matches `errored`, the selected rule's id while it has an error. */
export const settled = (v: View, errored?: string): View => (v.intake?.detail !== undefined && v.intake.of !== errored ? { ...v, intake: { sel: v.intake.sel } } : v);

export interface TreeScrollRange {
  offset: number;
  max: number;
  step: number;
}

function scrollTree(v: View, range: { offset: number; max: number } | undefined, delta: number): View {
  if (!range || range.max <= 0) return v.treeScroll !== undefined ? { ...v, treeScroll: undefined } : v;
  const next = Math.max(0, Math.min(range.max, (v.treeScroll ?? range.offset) + delta));
  return next === v.treeScroll ? v : { ...v, treeScroll: next };
}

/** Focuses a list, resetting the transcript scroll when that changes the selected ticket. */
function focusList(v: View, pane: ListPane): View {
  if (v.pane === pane && !v.max) return v;
  const from = pane === "history" ? pane : undefined;
  return { ...v, pane, from, max: false, treeScroll: undefined, ...(from !== v.from && { back: 0, unseen: undefined }) };
}

/** Moves the focused list of `n` rows to row `i`. */
function select(v: View, n: number, i: number): View {
  const at = Math.max(0, Math.min(n - 1, i));
  const past = v.pane === "history";
  if (at === (past ? v.hist ?? 0 : v.sel)) return v;
  return { ...v, ...(past ? { hist: at } : { sel: at }), back: 0, unseen: undefined, treeScroll: undefined };
}

/** `v` on a screen without the history list, whose ticket list has `n` rows. */
export function unsplit(v: View, n: number): View {
  const sel = Math.max(0, Math.min(n - 1, v.sel));
  if (!v.from && sel === v.sel) return v;
  return { ...v, sel, from: undefined, pane: v.pane === "history" ? "list" : v.pane, back: 0, unseen: undefined, treeScroll: undefined };
}

/** Applies `a` on `n` tickets, `rules` intake or team rows (`errored`: see settled), transcript scroll bounded by `maxBack`, or maximised tree scroll bounded by `tree`; `past` is the history list's length, unset while it is not shown. */
export function reduce(v: View, a: Action, n: number, maxBack = Infinity, rules = 0, errored?: string, tree?: TreeScrollRange, past?: number): View {
  v = settled(v, errored);
  if (a === "intake") return { ...v, intake: v.intake ? undefined : { sel: 0 }, team: undefined };
  if (a === "team") return { ...v, team: v.team ? undefined : { sel: 0 }, intake: undefined };
  if (v.team) {
    const pick = (sel: number) => ({ ...v, team: { sel: Math.max(0, Math.min(rules - 1, sel)) } });
    const cur = Math.min(v.team.sel, rules - 1);
    if (a === "down") return pick(cur + 1);
    if (a === "up") return pick(cur - 1);
    if (a === "first") return pick(0);
    if (a === "last") return pick(rules - 1);
    if (a === "back" || a === "left") return v.help ? { ...v, help: false } : { ...v, team: undefined };
    if (a === "help") return { ...v, help: !v.help };
    return v;
  }
  if (v.intake?.detail !== undefined) {
    const d = v.intake.detail;
    const to = (x: number) => ({ ...v, intake: { ...v.intake!, detail: Math.max(0, Math.min(maxBack, x)) } });
    if (a === "down") return to(d + 1);
    if (a === "up") return to(d - 1);
    if (a === "first") return to(0);
    if (a === "last") return to(maxBack);
    if (a === "back" || a === "left") return v.help ? { ...v, help: false } : { ...v, intake: { sel: v.intake.sel } };
    if (a === "focus") return { ...v, help: false, intake: { sel: v.intake.sel } };
    if (a === "help") return { ...v, help: !v.help };
    return v;
  }
  if (v.intake) {
    if (a === "left") return v.help ? { ...v, help: false } : { ...v, intake: undefined };
    if (a === "focus" || a === "right") return errored ? { ...v, help: false, intake: { ...v.intake, detail: 0, of: errored } } : v;
    const pick = (sel: number) => ({ ...v, intake: { sel: Math.max(0, Math.min(rules - 1, sel)) } });
    const cur = Math.min(v.intake.sel, rules - 1);
    if (a === "down") return pick(cur + 1);
    if (a === "up") return pick(cur - 1);
    if (a === "first") return pick(0);
    if (a === "last") return pick(rules - 1);
    if (a === "back") return v.help ? { ...v, help: false } : { ...v, intake: undefined };
    if (a === "help") return { ...v, help: !v.help };
    return v;
  }
  if (a === "tree") return v.max ? { ...v, tree: !v.tree, treeScroll: undefined } : v;
  if (a === "treeUp" || a === "treeDown") {
    if (!v.max || !v.tree || v.help) return v;
    const step = Math.max(1, tree?.step ?? 1);
    return scrollTree(v, tree, a === "treeDown" ? step : -step);
  }
  if (a === "filter") return v.max || v.help ? v : { ...v, pane: v.from ?? "list", filter: { text: v.filter?.text ?? "", editing: true } };
  const len = v.pane === "history" ? past ?? 0 : n;
  const at = v.pane === "history" ? v.hist ?? 0 : v.sel;
  const scrollTo = (b: number) => {
    const back = Math.max(0, Math.min(maxBack, b));
    return { ...v, back, unseen: back ? v.unseen : undefined };
  };
  const tail = v.pane === "tail";
  if (a === "down" && v.pane === "list" && past && at >= n - 1) return select(focusList(v, "history"), past, 0);
  if (a === "up" && v.pane === "history" && n && at === 0) return select(focusList(v, "list"), n, n - 1);
  if (a === "down") return tail ? scrollTo(v.back - 1) : select(v, len, at + 1);
  if (a === "up") return tail ? scrollTo(v.back + 1) : select(v, len, at - 1);
  if (a === "first") return tail ? scrollTo(maxBack) : select(v, len, 0);
  if (a === "last") return tail ? scrollTo(0) : select(v, len, len - 1);
  if (a === "focus") return v.max ? focusList(v, "list") : v.from && !past ? v : { ...v, max: true, pane: "tail" };
  if (a === "tab" || a === "prev" || a === "right" || a === "left") {
    if (v.max) return a === "right" ? v : focusList(v, "list");
    const ring: Pane[] = past === undefined ? ["list", "tail"] : ["list", "history", "tail"];
    const to = ring[(ring.indexOf(v.pane) + (a === "tab" || a === "right" ? 1 : ring.length - 1)) % ring.length]!;
    if (to !== "tail") return focusList(v, to);
    // A finished task has no transcript, so the transcript pane goes back to the active ticket.
    return { ...(n ? focusList(v, "list") : v), pane: to };
  }
  if (a === "back") return v.help ? { ...v, help: false } : v.max ? focusList(v, "list") : v.filter ? { ...v, filter: undefined } : v;
  if (a === "help") return { ...v, help: !v.help };
  return v;
}

export interface WheelArea {
  treeY: number;
  treeH: number;
  treeOffset: number;
  maxTreeScroll: number;
  tailRect: { x: number; y: number; h: number };
  maxBack: number;
  lists?: ListRect[];
}

export function wheelScroll(
  v: View,
  ev: { x: number; y: number; scroll?: { direction: string; delta?: number } },
  area: WheelArea,
): View {
  if (v.help || v.team || v.intake || v.filter?.editing) return v;
  const dir = ev.scroll?.direction;
  if (dir !== "up" && dir !== "down") return v;
  if (!v.max) {
    const over = area.lists?.find((l) => ev.x < l.w && ev.y >= l.y && ev.y < l.y + l.h);
    if (!over) return v;
    const rows = Math.max(1, Math.round(ev.scroll?.delta ?? 1));
    const at = over.pane === "history" ? v.hist ?? 0 : v.sel;
    return select(focusList(v, over.pane), over.n, at + (dir === "down" ? rows : -rows));
  }
  const step = Math.max(1, (ev.scroll?.delta ?? 1) * 3);
  if (v.tree && area.treeH > 0 && ev.y >= area.treeY && ev.y < area.treeY + area.treeH) {
    return scrollTree(v, { offset: area.treeOffset, max: area.maxTreeScroll }, dir === "down" ? step : -step);
  }
  const { x, y, h } = area.tailRect;
  if (h > 0 && ev.x >= x && ev.y >= y && ev.y < y + h) {
    const back = Math.max(0, Math.min(area.maxBack, v.back + (dir === "up" ? step : -step)));
    return back === v.back ? v : { ...v, back, unseen: back ? v.unseen : undefined };
  }
  return v;
}

export function bindWheel(
  root: { onMouseScroll?: ((ev: MouseEvent) => void) | undefined },
  get: () => { view: View; area: WheelArea; active: boolean },
  apply: (next: View) => void,
) {
  root.onMouseScroll = (ev: MouseEvent) => {
    const { view, area, active } = get();
    if (!active) return;
    const next = wheelScroll(view, ev, area);
    if (next !== view) apply(next);
  };
}

const TICKET_ACTIONS = new Set<Action>(["attach", "open", "copyId", "copyPr", "copyBranch", "copyWorktree", "filter"]);

/** Keys that act on the selected ticket, which the team and intake views hide. */
export const inert = (v: View, a: Action) => !!(v.team || v.intake) && TICKET_ACTIONS.has(a);

const CLONE_ACTIONS = new Set<Action>(["focus", "attach", "copyBranch", "copyWorktree"]);

/** Why `a` does nothing on `i`, a hub task with no clone here; undefined when it can act. */
export const refused = (a: Action, i: Item | undefined) => (i && !isRow(i) && CLONE_ACTIONS.has(a) ? `${clean(i.id, 40)} has no clone on this machine` : undefined);

type TeamView = Team | { error: string };

/** The team view's reads: one on opening, then one per `tick` while open and none is in flight; only the current opening's result reaches `show`. */
export function teamPane(read: (cancel: AbortSignal) => Promise<TeamView>, show: (t: TeamView | undefined) => void) {
  let epoch = 0;
  let ctl: AbortController | undefined;
  let busy = false;
  const load = async () => {
    if (!ctl || busy) return;
    const mine = ++epoch;
    busy = true;
    const t = await read(ctl.signal);
    if (mine !== epoch) return;
    busy = false;
    show(t);
  };
  const reset = (open: boolean) => {
    epoch++;
    busy = false;
    ctl?.abort();
    ctl = open ? new AbortController() : undefined;
    show(undefined);
  };
  return { open: () => (reset(true), load()), close: () => reset(false), tick: load };
}

/** Whether the tree's frame clock runs: maximised with tree shown, help closed, terminal focused, motion on, live ticket with phases. */
export const animates = (v: View, r: Item | undefined, focused: boolean, env: Record<string, string | undefined> = process.env) =>
  v.max && v.tree && !v.help && !v.team && !v.intake && focused && env.TENDER_MOTION !== "off" && isRow(r) && treeLive(r) && hasPhases(r);

// The hub and tender.json may spell a repo in different case.
const key = (r: Item | undefined) => (r ? `${r.repo.toLowerCase()}/${r.id}` : undefined);

/** The index of the previously selected ticket in `next`, else the old index clamped. */
export function reselect(prev: string | undefined, next: Item[], sel: number) {
  const i = next.findIndex((r) => key(r) === prev);
  return i >= 0 ? i : Math.max(0, Math.min(next.length - 1, sel));
}

/** Tickets whose ID, repo, agent or (for a hub task) title contain `text` (case-insensitive substring); empty text returns `rs`. */
export function filtered<T extends Item>(rs: T[], text?: string): T[] {
  const q = text?.toLowerCase() ?? "";
  if (!q) return rs;
  return rs.filter((r) => [r.id, r.repo, ...(isRow(r) ? [r.agent] : [r.cli ?? "", r.title])].some((x) => x.toLowerCase().includes(q)));
}

export interface Lists {
  active: Item[];
  history: BoardTask[];
}

/** The ticket and history lists under the filter `text`: the local tickets, then the hub's tasks with no clone here. */
export function lists(rs: Row[], b: Board | undefined, text?: string): Lists {
  const here = new Set(rs.map(key));
  const away = (ts: BoardTask[] = []) => ts.filter((t) => !here.has(key(t)));
  return { active: filtered([...rs, ...away(b?.queued)], text), history: filtered(away(b?.finished), text) };
}

/** The ticket the detail, transcript and ticket keys act on. */
export const picked = (v: View, l: Lists): Item | undefined => (v.from ? l.history[v.hist ?? 0] : l.active[v.sel]);

/** `next` with each list's selection kept on the ticket it had in `v`, but history at its top while unfocused stays on the newest; the scroll resets when the selected ticket changes. */
function follow(v: View, was: Lists, next: View, now: Lists): View {
  const to = { ...next, sel: reselect(key(was.active[v.sel]), now.active, v.sel), ...((v.from || v.hist) && now.history.length && { hist: reselect(key(was.history[v.hist ?? 0]), now.history, v.hist ?? 0) }) };
  const same = key(picked(v, was)) === key(picked(to, now));
  return { ...to, back: same ? next.back : 0, unseen: same ? next.unseen : undefined, treeScroll: same ? next.treeScroll : undefined };
}

export interface Tasks {
  board?: Board;
  error?: string;
}

/** The hub's lists after a read: a failed one keeps the last good lists. */
export const keepLists = (was: Tasks, got: Board | { error: string }): Tasks => ("error" in got ? { ...was, error: got.error } : { board: got });

export interface KeyLike {
  name: string;
  sequence?: string;
  shift?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

const printable = (k: KeyLike): string | undefined => {
  if (k.ctrl || k.meta) return undefined;
  if (k.name === "space") return " ";
  if (k.sequence && [...k.sequence].length === 1 && !/[\x00-\x1f\x7f-\x9f]/.test(k.sequence)) return k.sequence;
  if ([...k.name].length === 1 && !/[\x00-\x1f\x7f-\x9f]/.test(k.name)) return k.shift && k.name >= "a" && k.name <= "z" ? k.name.toUpperCase() : k.name;
  return undefined;
};

/** Keeps each list's selected ticket after a filter change, resetting scroll if it changes. */
export const reselectFilter = (v: View, next: View, rs: Row[], b?: Board): View => follow(v, lists(rs, b, v.filter?.text), next, lists(rs, b, next.filter?.text));

/** Handles a keypress while the filter input is open; swallows all keys so none trigger actions. */
export function filterKey(v: View, k: KeyLike, rs: Row[], b?: Board): View {
  if (!v.filter?.editing) return v;
  if (k.name === "escape") return reselectFilter(v, { ...v, filter: undefined }, rs, b);
  if (k.name === "return" || k.name === "linefeed") return { ...v, filter: v.filter.text ? { text: v.filter.text, editing: false } : undefined };
  if (k.name === "backspace") {
    const text = [...v.filter.text].slice(0, -1).join("");
    return text === v.filter.text ? v : reselectFilter(v, { ...v, filter: { text, editing: true } }, rs, b);
  }
  const ch = printable(k);
  if (!ch) return v;
  return reselectFilter(v, { ...v, filter: { text: v.filter.text + ch, editing: true } }, rs, b);
}

/** `next` sorted, with the hub's lists going from `was` to `b`, and reselected; a changed ticket resets scroll like a manual selection change. */
export function refreshed(v: View, rs: Row[], next: Row[], was?: Board, b = was): { rs: Row[]; view: View } {
  const sorted = sortRows(next);
  return { rs: sorted, view: follow(v, lists(rs, was, v.filter?.text), v, lists(sorted, b, v.filter?.text)) };
}

/** tmux argv to show window `win` of `session`: a client switch inside tmux, else an attach the dashboard suspends for. */
export function attachCmd(session: string, win: string | null, inTmux: boolean) {
  if (!win || !/^@\d+$/.test(win)) return undefined;
  const pick = ["tmux", "select-window", "-t", win, ";"];
  return inTmux ? { argv: [...pick, "switch-client", "-t", `=${session}`], suspend: false } : { argv: [...pick, "attach-session", "-t", `=${session}`], suspend: true };
}

export const openable = (url: string | null): url is string => !!url && forgeOf().isPrUrl(url);

/** Copies `text` via OSC 52 and flashes the outcome; an empty string is a no-op. */
export function copy(r: { copyToClipboardOSC52(text: string): boolean }, text: string, say: (m: string) => void): boolean {
  if (!text) return false;
  try {
    const ok = r.copyToClipboardOSC52(text);
    say(ok ? `copied ${text.length} ${text.length === 1 ? "char" : "chars"}` : "copy not supported by this terminal");
    return ok;
  } catch {
    say("copy failed");
    return false;
  }
}

/** Copies a field of the selected ticket (`id`, PR URL, branch, or worktree path) via `copy`. */
export function copyTicket(
  r: { copyToClipboardOSC52(text: string): boolean },
  a: CopyAction,
  row: Pick<Row, "id" | "pr"> | undefined,
  wt: string,
  say: (m: string) => void,
): boolean {
  if (!row) return say("no ticket selected"), false;
  if (a === "copyId") return copy(r, row.id, say);
  if (a === "copyPr") return row.pr ? copy(r, row.pr, say) : (say("no PR for this ticket"), false);
  if (a === "copyBranch") return copy(r, agentBranch(row.id), say);
  return wt ? copy(r, wt, say) : (say("no worktree for this ticket"), false);
}

const edgesOf = (sel: { anchor?: { x: number; y: number }; focus?: { x: number; y: number }; behavior?: string }, width?: number) => {
  if (width === undefined || !sel.anchor || !sel.focus || sel.behavior === "line") return { left0: true, rightLast: true };
  const [a, b] = sel.anchor.y < sel.focus.y || (sel.anchor.y === sel.focus.y && sel.anchor.x <= sel.focus.x) ? [sel.anchor, sel.focus] : [sel.focus, sel.anchor];
  const page = pageOf(width);
  const end = page.x + page.w - 1;
  return { left0: a.x <= page.x, rightLast: b.x >= end, skip: Math.max(0, page.x - a.x), pad: Math.max(0, b.x - end) };
};

/** Strips the page margin, box side borders at box edges and trailing padding from a maximised-view mouse selection. */
export function cleanSelection(text: string, edges: { left0: boolean; rightLast: boolean; skip?: number; pad?: number } = { left0: true, rightLast: true }, margin = 0, right = 0, framed = true) {
  const lines = text.split("\n");
  return lines
    .map((l, i) => {
      if (i > 0 || edges.left0) l = l.slice(Math.min(i > 0 ? margin : (edges.skip ?? margin), l.search(/[^ ]|$/)));
      if (framed && (i > 0 || edges.left0)) l = l.replace(/^│ ?/, "");
      if (framed && (i < lines.length - 1 || edges.rightLast)) l = l.replace(new RegExp(` ?│ {${i < lines.length - 1 ? right : (edges.pad ?? right)}}$`), "");
      return l.trimEnd();
    })
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/** Copies a finished mouse selection in the maximised view; ignores drags elsewhere so mixed panes are never copied. */
export function copySelection(
  r: { copyToClipboardOSC52(text: string): boolean; width?: number },
  v: View,
  sel: { isDragging: boolean; anchor?: { x: number; y: number }; focus?: { x: number; y: number }; behavior?: string; getSelectedText(): string } | null | undefined,
  say: (m: string) => void,
  framed = true,
): boolean {
  if (!v.max || v.help || v.team || v.intake || !sel || sel.isDragging) return false;
  const page = pageOf(r.width ?? 0);
  return copy(r, cleanSelection(sel.getSelectedText(), edgesOf(sel, r.width), page.x, (r.width ?? 0) - page.x - page.w, framed), say);
}

/** Applies `lines` to `pool`, returning false without mutating rows while a mouse drag is active. */
export function syncLines<T extends { visible: boolean; content: unknown }>(
  r: { getSelection(): { isDragging: boolean } | null },
  pool: T[],
  shown: WeakMap<object, string>,
  lines: Line[],
  add: (i: number) => T,
  style: (l: Line) => unknown,
): boolean {
  if (r.getSelection()?.isDragging) return false;
  while (pool.length < lines.length) pool.push(add(pool.length));
  // Lines are hidden, not removed: OpenTUI keeps removed renderables registered until destroyed.
  pool.forEach((t, i) => {
    const l = lines[i];
    if (t.visible !== !!l) t.visible = !!l;
    const k = l ? JSON.stringify(l) : "";
    if (l && shown.get(t) !== k) {
      shown.set(t, k);
      t.content = style(l);
    }
  });
  return true;
}

/** Wraps `fn` so a call while one is in flight is skipped (resolves false). */
export function exclusive(fn: () => Promise<void>) {
  let busy = false;
  return async () => {
    if (busy) return false;
    busy = true;
    try {
      await fn();
      return true;
    } finally {
      busy = false;
    }
  };
}

/** The dashboard on a TTY unless `plain`; falls back to `fallback` with one stderr line if it cannot start. */
export async function watch(o: { plain: boolean; tty: boolean; dash: () => Promise<void>; fallback: () => Promise<void>; warn?: (m: string) => void }) {
  if (!o.plain && o.tty)
    try {
      return await o.dash();
    } catch (e) {
      (o.warn ?? console.error)(`tender: dashboard unavailable (${clean(String((e as Error)?.message ?? e), 160)}), using plain output`);
    }
  return o.fallback();
}

const MAX_TAIL = 500;

export interface TailState {
  path: string | null;
  lines: string[];
}

/** Appends new transcript events to `tail`, anchoring `view.back` and counting `view.unseen` while scrolled back. */
export function appendTail(
  tail: TailState,
  view: View,
  path: string | null,
  switched: boolean,
  add: string[],
  tailW: number,
  tailH: number,
  P: Palette = palette({ NO_COLOR: "1" }),
  memo?: Map<string, Line[]>,
  maxTail = MAX_TAIL,
): { tail: TailState; view: View } {
  // events() already clean()s every field; cleaning again would collapse its column padding.
  if (switched) {
    return {
      tail: { path, lines: add.slice(-maxTail) },
      view: view.back || view.unseen ? { ...view, back: 0, unseen: undefined } : view,
    };
  }
  if (!add.length) return { tail, view };
  const lines = [...tail.lines, ...add].slice(-maxTail);
  if (!view.back) return { tail: { path: tail.path, lines }, view };
  const added = tailRowCount(add, tailW, P, memo);
  const maxBack = Math.max(0, tailRowCount(lines, tailW, P, memo) - tailH);
  const back = Math.max(0, Math.min(maxBack, view.back + added));
  const unseen = back > 0 ? (view.unseen ?? 0) + add.length : undefined;
  return { tail: { path: tail.path, lines }, view: { ...view, back, unseen } };
}

const SIGNALS = new Map<NodeJS.Signals, number>([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["SIGQUIT", 131], ["SIGPIPE", 141]]);

// Bun auto-installs (downloads) a bare import when no node_modules exists, so check for the package first.
export function installed(from = import.meta.dir) {
  for (let d = resolve(from); ; d = dirname(d)) {
    try {
      if (statSync(join(d, "node_modules", "@opentui", "core", "package.json")).isFile()) return true;
    } catch {}
    if (dirname(d) === d) return false;
  }
}

/** Full and narrow-header chip sets for the dashboard's hub, intake and local auth state. */
export function headerChips(hub: HubView | undefined, info: IntakeInfo | undefined, auth: Partial<Record<AgentName, AuthState>> | undefined, now: number, P: Palette) {
  return {
    chip: [...hubChip(hub, P), ...intakeChip(info, P), ...authChip(auth, now, P)],
    short: [...hubChip(hub, P, true), ...intakeChip(info, P, true), ...authChip(auth, now, P, true)],
  };
}

/** Runs the OpenTUI dashboard until quit; resolves once it is on screen, rejects if OpenTUI cannot start. */
export async function dashboard(cfg: Config, io: Io, interval: number, node = cfg.node, inProc = false) {
  let exiting = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let anim: ReturnType<typeof setInterval> | undefined;
  let msgTimer: ReturnType<typeof setTimeout> | undefined;
  let child: Bun.Subprocess | undefined;
  if (!installed()) throw new Error("@opentui/core is not installed (run bun install)");
  const { RGBA, StyledText, TextAttributes: A, TextRenderable, createCliRenderer } = await import("@opentui/core");
  const r = await createCliRenderer({ exitOnCtrlC: false, exitSignals: [], targetFps: 30, onDestroy: () => void exit(0) });

  async function exit(code: number, err?: unknown) {
    if (exiting) return;
    exiting = true;
    clearInterval(timer);
    clearInterval(anim);
    clearTimeout(msgTimer);
    setTimeout(() => process.exit(code), 2000);
    // Let an attached tmux client restore its own terminal state before OpenTUI tears down.
    if (child) {
      child.kill();
      await Promise.race([child.exited, Bun.sleep(1000)]);
    }
    r.destroy();
    r.closed.finally(() => {
      if (err !== undefined) console.error(err);
      process.exit(code);
    });
  }
  // OpenTUI's own handlers only open its console overlay and leave the terminal in the alt screen.
  for (const ev of ["uncaughtException", "unhandledRejection"]) process.on(ev, (e) => void exit(1, e));
  for (const [sig, code] of SIGNALS) process.on(sig, () => void exit(code));

  let rs: Row[] = [];
  let view: View = { sel: 0, pane: "list", max: false, tree: true, help: false, back: 0 };
  let maxBack = 0;
  let area: WheelArea = { treeY: 0, treeH: 0, treeOffset: 0, maxTreeScroll: 0, tailRect: { x: 0, y: 0, h: 0 }, maxBack: 0 };
  let at = "--:--:--";
  let msg = "";
  let note: string | undefined;
  let info: IntakeInfo | undefined;
  let warnings: Warnings | undefined;
  let hub: HubView | undefined;
  let tasks: Tasks = {};
  let auth: Partial<Record<AgentName, AuthState>> | undefined;
  let crew: TeamView | undefined;
  const runners = () => (crew && !("error" in crew) && hub && !("error" in hub) ? { ...crew, instances: hub.nodes } : crew);
  let tail: TailState = { path: null, lines: [] };
  let tailW = 80;
  let tailH = 20;
  const read = follower();
  const P = palette();
  const home = homedir();
  const memo = new Map<string, Line[]>();
  const motion = process.env.TENDER_MOTION !== "off";
  let frame = 0;
  let focused = true;
  let held = false;
  let deferred = false;

  r.root.flexDirection = "column";
  const pool: InstanceType<typeof TextRenderable>[] = [];
  const shown = new WeakMap<object, string>();
  const addLine = (i: number) => {
    const t = new TextRenderable(r, { id: `line-${i}`, content: "", height: 1, flexShrink: 0, wrapMode: "none", fg: RGBA.defaultForeground() });
    r.root.add(t);
    return t;
  };
  const rgba = new Map<string, InstanceType<typeof RGBA>>();
  const color = (hex: string | undefined) => (hex === undefined ? undefined : rgba.get(hex) ?? rgba.set(hex, RGBA.fromHex(hex)).get(hex));
  const styled = (l: Line) =>
    new StyledText(
      l.map((x) => ({
        __isChunk: true as const,
        text: x.t,
        fg: color(x.fg),
        bg: color(x.bg),
        attributes: (x.b ? A.BOLD : 0) | (x.d ? A.DIM : 0) | (x.u ? A.UNDERLINE : 0) | (x.r ? A.INVERSE : 0),
      })),
    );

  function say(m: string) {
    msg = clean(m, 300);
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => ((msg = ""), paint()), 4000);
    paint();
  }

  const split = () => !!node && !view.max && isWide(r.width, r.height);
  // Without the history list the queued tasks are hidden too; history still follows its selection.
  const seen = () => tasks.board && (split() ? tasks.board : { ...tasks.board, queued: [] });
  const listed = () => lists(rs, seen(), view.filter?.text);
  const selected = () => picked(view, listed());

  function pump() {
    const sel = selected();
    const p = isRow(sel) ? sel.transcript : null;
    const { switched, events: add } = read(p);
    ({ tail, view } = appendTail(tail, view, p, switched, add, tailW, tailH, P, memo));
  }

  function paint() {
    if (exiting) return;
    if (!split()) view = unsplit(view, listed().active.length);
    pump();
    draw();
  }

  function animate() {
    const on = !exiting && !held && animates(view, selected(), focused);
    if (on && !anim)
      anim = setInterval(() => {
        frame++;
        draw();
      }, 125);
    if (!on && anim) {
      clearInterval(anim);
      anim = undefined;
    }
  }

  const wtOf = (row: Item | undefined) => (isRow(row) ? join(repoDir(cfg, row.repo), row.id) : "");

  function draw() {
    if (exiting) return;
    if (memo.size > 4 * MAX_TAIL) memo.clear();
    const { width, height } = r;
    const l = listed();
    const sel = picked(view, l);
    const all = lists(rs, seen());
    const older = tasks.board ? tasks.board.finished_total - tasks.board.finished.length : 0;
    const history = split() ? { items: tasks.board && l.history, total: all.history.length + (view.filter ? 0 : older), error: tasks.error } : undefined;
    const now = Date.now();
    const { chip, short } = headerChips(hub, info, auth, now, P);
    const model = { ...view, rs: l.active, total: view.filter ? all.active.length : undefined, history, host: cfg.host, at, every: interval, note, chip, short, msg, events: tail.lines, empty: tail.path ? "no events yet" : "no transcript yet", ctx: { now, home, wt: wtOf(sel), auth }, frame: motion ? frame : undefined };
    const overlay = (lines: Line[], which: HelpView) => (view.help ? helpOverlay(lines, width, P, which, msg) : lines);
    let lines: Line[];
    if (view.team) {
      lines = overlay(teamScreen(runners(), view.team.sel, msg, now, width, height, P), "team");
      maxBack = 0;
      area = { treeY: 0, treeH: 0, treeOffset: 0, maxTreeScroll: 0, tailRect: { x: 0, y: 0, h: 0 }, maxBack: 0 };
    } else if (view.intake) {
      const o = intakeScreen(info, view.intake.sel, msg, now, width, height, P, view.intake.detail, warnings);
      lines = overlay(o.lines, "intake");
      maxBack = o.maxBack;
      area = { treeY: 0, treeH: 0, treeOffset: 0, maxTreeScroll: 0, tailRect: { x: 0, y: 0, h: 0 }, maxBack: o.maxBack };
    } else {
      const o = screen(model, width, height, P, memo);
      lines = o.lines;
      maxBack = o.maxBack;
      tailW = o.tailW;
      tailH = o.tailH;
      area = { treeY: o.treeY, treeH: o.treeH, treeOffset: o.treeOffset, maxTreeScroll: o.maxTreeScroll, tailRect: o.tailRect, maxBack: o.maxBack, lists: o.lists };
      if (view.back > o.maxBack) view = { ...view, back: o.maxBack, unseen: o.maxBack ? view.unseen : undefined };
      if (view.treeScroll !== undefined) {
        if (o.maxTreeScroll <= 0) view = { ...view, treeScroll: undefined };
        else if (view.treeScroll > o.maxTreeScroll) view = { ...view, treeScroll: o.maxTreeScroll };
      }
    }
    if (!syncLines(r, pool, shown, lines, addLine, styled)) {
      deferred = true;
      return;
    }
    deferred = false;
    animate();
  }

  const local = exclusive(async () => {
    try {
      const next = await snapshot(cfg, io);
      ({ rs, view } = refreshed(view, rs, next, seen()));
      at = new Date().toTimeString().slice(0, 8);
      note = startLimits(cfg).join("; ");
      info = await intakeInfo(cfg, io);
      warnings = warningInfo(cfg);
      if (node) {
        const [status, got] = await Promise.all([hubStatus(io, node, inProc), board(io, node)]);
        hub = status;
        const was = seen();
        tasks = keepLists(tasks, got);
        ({ view } = refreshed(view, rs, rs, was, seen()));
      }
      const heard = !!hub && !("error" in hub);
      if (hub && !("error" in hub)) hearHub(hub.logins);
      try {
        auth = cfg.runner ? agentLogins(cfg, io.home, undefined, heard) : undefined;
      } catch {
        auth = undefined;
      }
      view = settled(view, errorOf(info, view.intake?.sel ?? 0));
    } catch (e) {
      say(`refresh failed: ${(e as Error).message}`);
    }
    paint();
  });
  // The team read has its own guards, so a slow or failed local refresh never holds it back.
  const refresh = () => (void crewPane.tick(), local());
  const crewPane = teamPane(
    (cancel) => (node ? team(io, node, cancel) : Promise.resolve({ error: "no dev.hub or runner.hub in tender.json" })),
    (t) => ((crew = t), paint()),
  );
  const startTimer = () => (timer = setInterval(refresh, interval * 1000));

  async function attach() {
    const row = selected();
    if (!isRow(row)) return say("no ticket selected");
    const cmd = attachCmd(cfg.tmuxSession, row.window, !!process.env.TMUX);
    if (!cmd) return say(`${clean(row.id)} has no tmux window`);
    if (!cmd.suspend) {
      const res = await io.run(cmd.argv);
      return say(res.code ? `tmux: ${res.err || `exit ${res.code}`}` : `switched to ${row.repo}/${row.id}`);
    }
    clearInterval(timer);
    held = true;
    animate();
    await r.suspend();
    let failed = "";
    try {
      child = Bun.spawn(cmd.argv, { stdio: ["inherit", "inherit", "inherit"] });
      const code = await child.exited;
      if (code) failed = `tmux attach exited ${code}`;
    } catch (e) {
      failed = `tmux: ${(e as Error).message}`;
    } finally {
      child = undefined;
      held = false;
      if (!exiting) {
        await r.resume();
        startTimer();
      }
    }
    if (exiting) return;
    if (failed) say(failed);
    void refresh();
  }

  function open() {
    const url = selected()?.pr ?? null;
    if (!openable(url)) return say("no PR for this ticket");
    try {
      Bun.spawn(["xdg-open", url], { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
      say(`opening ${url}`);
    } catch (e) {
      say(`xdg-open: ${(e as Error).message}`);
    }
  }

  r.keyInput.on("keypress", (k: KeyEvent) => {
    if (view.filter?.editing) {
      view = filterKey(view, k, rs, seen());
      paint();
      return;
    }
    const a = action(k);
    if (!a) return;
    if (a === "quit") return void exit(0);
    if (inert(view, a)) return say(`ticket keys do nothing here; leave the ${view.team ? "team" : "intake"} view first`);
    const visible = listed();
    const sel = picked(view, visible);
    const no = view.team || view.intake ? undefined : refused(a, sel);
    if (no) return say(no);
    if (a === "attach") return void attach();
    if (a === "open") return open();
    if (a === "copyId" || a === "copyPr" || a === "copyBranch" || a === "copyWorktree") return void copyTicket(r, a, sel, wtOf(sel), say);
    if (a === "refresh") return void refresh().then((ran) => ran || say("refresh already running"));
    const wasTeam = !!view.team;
    const rows = view.team ? (crew && !("error" in crew) ? teamLines(runners()!).length : 0) : info?.rules.length ?? 0;
    const tree = { offset: area.treeOffset, max: area.maxTreeScroll, step: Math.max(1, Math.floor(area.treeH / 2)) };
    const next = reduce(view, a, visible.active.length, maxBack, rows, errorOf(info, view.intake?.sel ?? 0), tree, split() ? visible.history.length : undefined);
    view = next.filter?.text !== view.filter?.text ? reselectFilter(view, next, rs, seen()) : next;
    if (view.team && !wasTeam) void crewPane.open();
    if (wasTeam && !view.team) {
      crewPane.close();
      clearTimeout(msgTimer);
      msg = "";
    }
    paint();
  });
  r.on("resize", () => ((view = view.treeScroll !== undefined ? { ...view, treeScroll: undefined } : view), paint()));
  r.on("focus", () => ((focused = true), draw()));
  r.on("blur", () => ((focused = false), draw()));
  bindWheel(r.root, () => ({ view, area, active: !exiting && !held }), (next) => ((view = next), paint()));
  r.on("selection", (sel: Selection) => {
    if (exiting || held) return;
    copySelection(r, view, sel, say, area.tailRect.h >= FRAME_MIN);
    if (deferred) paint();
  });

  paint();
  startTimer();
  void refresh();
}
