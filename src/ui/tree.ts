import { clip, s, type Line, type Palette, type Tone } from "./dash-view";
import { sessionLook, type Row } from "./status";
import { clean } from "../util";

export const hasPhases = (r: Row | undefined) => !!r?.phases?.items.length;

/** What moves in the maximised view: a working session spins, a waiting or question one pulses, parked or not. */
export const motionOf = (r: Row): "spin" | "pulse" | undefined => {
  const live = sessionLook(r);
  return live === "working" ? "spin" : live === "waiting" || live === "question" ? "pulse" : undefined;
};

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
export const spinner = (frame: number) => SPIN[frame % SPIN.length]!;

const PHASE = { done: ["✓", "ok", "fg"], "in-progress": ["◐", "accent", "accent"], todo: ["○", "faint", "dim"] } as const satisfies Record<string, readonly [string, Tone, Tone]>;

/** The phases of `r` as branches under the ticket's title, one row each, in `width`×(at most `maxH`); scrolled to the active phase unless `scroll` is set. */
export function treeView(r: Row | undefined, width: number, maxH: number, P: Palette, frame?: number, scroll?: number): { lines: Line[]; offset: number; maxScroll: number } {
  if (!r || !hasPhases(r) || width <= 0 || maxH <= 0) return { lines: [], offset: 0, maxScroll: 0 };
  const items = r.phases!.items;
  const h = Math.min(items.length, maxH);
  const maxScroll = items.length - h;
  const active = items.findIndex((p) => p.status === "in-progress");
  const at = active >= 0 ? active : items.findLastIndex((p) => p.status === "done");
  const offset = Math.max(0, Math.min(scroll ?? at - Math.floor((h - 1) / 2), maxScroll));
  const spin = frame !== undefined && active >= 0 && motionOf(r) === "spin";
  // The dot runs down the visible trunk, then along the active phase's branch.
  const dot = spin && active >= offset ? offset + (frame % (active - offset + 2)) : -1;
  const lines = items.slice(offset, offset + h).map((p, k): Line => {
    const i = offset + k;
    const [glyph, tone, text] = PHASE[p.status];
    const edge = (t: string, lit: boolean) => (lit ? s(P, "fg", "•", { b: true }) : s(P, tone, t));
    const trunk = edge(i === items.length - 1 ? "╰" : "├", dot === i && dot <= active);
    const steps = p.steps ?? [];
    const done = p.status === "done" ? steps.length : steps.filter((x) => x.status === "done").length;
    const step = p.status === "done" ? undefined : (steps.find((x) => x.status === "in-progress") ?? steps.find((x) => x.status === "todo"));
    return clip(
      [
        trunk,
        edge("─", i === active && dot === active + 1),
        s(P, tone, ` ${i === active && spin ? spinner(frame) : glyph} `),
        s(P, text, clean(p.title, 120), { b: i === active }),
        ...(steps.length ? [s(P, "dim", `  ${done}/${steps.length}${step ? `  ${clean(step.title, 80)}` : ""}`)] : []),
      ],
      width,
    );
  });
  const more = (k: number, mark: string, n: number) => (lines[k] = clip([s(P, "faint", "│  "), s(P, "dim", `${mark} ${n} more`)], width));
  if (h >= 3 && offset > 0) more(0, "↑", offset + 1);
  if (h >= 2 && offset < maxScroll) more(h - 1, "↓", maxScroll - offset + 1);
  return { lines, offset, maxScroll };
}
