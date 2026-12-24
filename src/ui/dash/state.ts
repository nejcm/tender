import { isRow, type Item, type ListPane, type ListRect, type Pane, sortRows } from "./view";
import type { Board, BoardTask } from "../../protocol";
import type { Row } from "../status";
import { clean } from "../../util";
import { hasPhases, treeLive } from "../tree";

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

const TICKET_ACTIONS = new Set<Action>(["attach", "open", "copyId", "copyPr", "copyBranch", "copyWorktree", "filter"]);

/** Keys that act on the selected ticket, which the team and intake views hide. */
export const inert = (v: View, a: Action) => !!(v.team || v.intake) && TICKET_ACTIONS.has(a);

const CLONE_ACTIONS = new Set<Action>(["focus", "attach", "copyBranch", "copyWorktree"]);

/** Why `a` does nothing on `i`, a hub task with no clone here; undefined when it can act. */
export const refused = (a: Action, i: Item | undefined) => (i && !isRow(i) && CLONE_ACTIONS.has(a) ? `${clean(i.id, 40)} has no clone on this machine` : undefined);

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
