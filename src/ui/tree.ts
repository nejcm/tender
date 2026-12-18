import { AGENTS } from "../agents";
import { bar, barTone, box, clip, GLYPH, put, s, spread, TONE, type Line, type Look, type Palette, type Tone } from "./dash-view";
import { label, prLabel, sessionLook, type Row } from "./status";
import { clean } from "../util";

export interface TreeNode {
  id: string;
  children: TreeNode[];
}

interface TreeCard extends TreeNode {
  name: string;
  subtitle: string;
  status: Look | "done";
  phase: boolean;
  noState?: boolean;
  motion?: "spin" | "pulse";
  activity: string;
  progress: { done: number; total: number } | null;
  bar: Tone;
  pr: string;
  children: TreeCard[];
}

interface Point {
  x: number;
  y: number;
}

interface CardRect extends Point {
  id: string;
  width: number;
  height: number;
}

interface ConnectorPath {
  from: string;
  to: string;
  points: Point[];
}

export function treeLayout(root: TreeNode, width: number, roomy = false) {
  let maxLevel = 1;
  for (let lv: TreeNode[] = [root]; lv.length; lv = lv.flatMap((n) => n.children)) maxLevel = Math.max(maxLevel, lv.length);
  const margin = width >= 10 ? 2 : 0;
  const room = Math.max(0, width - margin * 2);
  const gapX = roomy || width >= 100 ? 3 : 2;
  const fullCols = Math.floor((room + gapX) / (34 + gapX));
  const maxCols = roomy
    ? Math.max(1, Math.floor((room + 3) / 31))
    : Math.max(1, fullCols >= 3 ? fullCols : Math.floor((room + gapX) / (23 + gapX)));
  const columns = Math.min(maxCols, maxLevel);
  const cardW = Math.min(34, Math.floor((room - (columns - 1) * gapX) / columns));
  const cardH = roomy && cardW >= 26 ? 7 : 4;
  const step = cardH === 7 ? 2 : 1;
  const gapY = cardH === 7 ? 3 : 1;
  const cards: CardRect[] = [];
  const connectors: ConnectorPath[] = [];
  let level: { node: TreeNode; parent?: CardRect }[] = [{ node: root }];
  let y = 0;
  while (level.length) {
    const next: typeof level = [];
    for (let start = 0; start < level.length; start += columns) {
      const row = level.slice(start, start + columns);
      const left = Math.floor((width - row.length * cardW - (row.length - 1) * gapX) / 2);
      row.forEach(({ node, parent }, i) => {
        const rect = { id: node.id, x: left + i * (cardW + gapX), y, width: cardW, height: cardH };
        cards.push(rect);
        if (parent) {
          const a = { x: parent.x + Math.floor(parent.width / 2), y: parent.y + parent.height - 1 };
          const b = { x: rect.x + Math.floor(cardW / 2), y };
          const bus = a.y + step;
          connectors.push({
            from: parent.id,
            to: node.id,
            points: [a, { x: a.x, y: bus }, ...(bus === y - step ? [] : [{ x: 0, y: bus }, { x: 0, y: y - step }]), { x: b.x, y: y - step }, b],
          });
        }
        next.push(...node.children.map((child) => ({ node: child, parent: rect })));
      });
      y += cardH + gapY;
    }
    level = next;
  }
  return { cards, connectors, height: y - gapY };
}

/** `treeLayout` inset one column from each edge, as `treeView` draws it. */
export function treeFit(root: TreeNode, width: number, roomy = false) {
  const g = width >= 10 ? 1 : 0;
  const L = treeLayout(root, width - 2 * g, roomy);
  const at = <T extends Point>(p: T) => ({ ...p, x: p.x + g });
  return { ...L, cards: L.cards.map(at), connectors: L.connectors.map((c) => ({ ...c, points: c.points.map(at) })) };
}

export const hasPhases = (r: Row | undefined) => !!r?.phases?.items.length;

/** Whether the ticket's tree has motion: a working, waiting or question session, parked or not. */
export const treeLive = (r: Row) => ["working", "waiting", "question"].includes(sessionLook(r));

const PHASE = { done: ["✓", "Done", "ok"], working: ["◐", "Active", "accent"], idle: ["○", "Todo", "dim"] } as const;
const STATUS: Record<Look, string> = { working: "Working", idle: "Idle", waiting: "Waiting", question: "Question", parked: "Parked", unknown: "Unknown", handoff: "Handoff", orphan: "Orphan", ended: "Ended" };
const face = (n: TreeCard): readonly [string, string, Tone] => (n.phase ? PHASE[n.status as keyof typeof PHASE] : n.noState ? [GLYPH.unknown, "No state", "idle"] : [GLYPH[n.status as Look], STATUS[n.status as Look], TONE[n.status as Look]]);

export function ticketTree(r: Row): TreeCard {
  const id = `${r.repo}/${r.id}`;
  const items = r.phases?.items ?? [];
  const look = label(r);
  const live = sessionLook(r);
  const pr = prLabel(r);
  return {
    id,
    name: clean(r.id, 40),
    subtitle: `${r.agent} · ${r.type?.name ?? "ticket"}`,
    status: look,
    phase: false,
    noState: look === "unknown" && !!AGENTS[r.agent].noLiveState,
    motion: live === "working" ? "spin" : live === "waiting" || live === "question" ? "pulse" : undefined,
    activity: clean(r.waitingFor ?? items.find((p) => p.status === "in-progress")?.title ?? (r.phases ? "No phase in progress" : "No phases reported"), 120),
    progress: r.phases,
    bar: barTone(r),
    pr: pr === "-" ? "" : pr,
    children: items.map((p) => {
      const status = p.status === "done" ? "done" : p.status === "in-progress" ? "working" : "idle";
      const steps = p.steps ?? [];
      const current = steps.find((x) => x.status === "in-progress") ?? steps.find((x) => x.status === "todo");
      return {
        id: `${id}/${p.key}`,
        name: clean(p.title, 120),
        subtitle: clean(p.key, 40),
        status,
        phase: true,
        motion: status === "working" && live === "working" ? "spin" : undefined,
        activity: p.status === "done" ? "Completed" : clean(current?.title ?? (p.status === "in-progress" ? "In progress" : "Not started"), 80),
        progress: steps.length ? { done: p.status === "done" ? steps.length : steps.filter((x) => x.status === "done").length, total: steps.length } : { done: p.status === "done" ? 1 : 0, total: 1 },
        bar: PHASE[status][2],
        pr: "",
        children: [],
      };
    }),
  };
}

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function card(node: TreeCard, rect: CardRect, P: Palette, frame?: number): Line[] {
  const [glyph, text, color] = face(node);
  const pulse = node.motion === "pulse";
  const lit = !pulse || frame === undefined || frame % 16 < 8;
  const mark = node.motion === "spin" && frame !== undefined ? SPIN[frame % SPIN.length] : glyph;
  const pill = s(P, color, ` ${mark} ${text} `, { bg: P.badge, b: lit, r: pulse && lit && P.mono ? true : undefined });
  const n = Math.max(0, rect.width - 4);
  const name: Line = [s(P, "fg", node.name, { b: true })];
  const pillW = Bun.stringWidth(pill.t);
  let content: Line[];
  if (rect.height >= 7) {
    const title = n >= 22 ? spread(clip(name, Math.max(1, n - pillW - 1)), [pill], n) : clip(name, n);
    const sub = node.phase ? `phase · ${node.subtitle}` : node.subtitle;
    const pr: Line = node.pr ? [s(P, "accent", node.pr)] : [];
    const p = node.progress;
    const progress: Line = p
      ? [s(P, node.bar, bar(p.done, p.total, Math.max(1, n - 8)).replace(/ /g, P.mono ? "░" : " "), { bg: P.track }), s(P, "dim", ` ${p.done} / ${p.total}`)]
      : [s(P, "dim", "Progress unavailable")];
    content = [title, spread([s(P, "dim", sub)], pr, n), [], [s(P, "fg", node.activity)], progress];
  } else if (node.phase) {
    const leftW = n - pillW - 1;
    const second = leftW >= 2 ? spread(clip([s(P, "dim", node.subtitle)], leftW), [pill], n) : clip([pill], n);
    content = [clip(name, n), second];
  } else if (n >= pillW + 4 && node.progress) {
    const title = spread(clip(name, Math.max(1, n - pillW - 1)), [pill], n);
    const p = node.progress;
    const frac = ` ${p.done}/${p.total}`;
    const pr = node.pr ? ` ${node.pr}` : "";
    const withPr = n - Bun.stringWidth(frac) - Bun.stringWidth(pr);
    const showPr = withPr >= 4 && !!pr;
    const bw = showPr ? withPr : Math.max(1, n - Bun.stringWidth(frac));
    const second: Line = [
      s(P, node.bar, bar(p.done, p.total, bw).replace(/ /g, P.mono ? "░" : " "), { bg: P.track }),
      s(P, "dim", frac),
      ...(showPr ? [s(P, "accent", pr)] : []),
    ];
    content = [title, second];
  } else {
    content = [clip(name, n), clip([pill], n)];
  }
  return box({ title: [], focused: false, pad: true, tone: pulse ? (lit ? "warn" : "ember") : undefined }, content, rect.width, rect.height, P);
}

const RANK: Tone[] = ["faint", "faint", "ok", "accent"];
const JOINT: Record<number, string> = { 1: "│", 2: "─", 3: "╰", 4: "│", 5: "│", 6: "╭", 7: "├", 8: "─", 9: "╯", 10: "─", 11: "┴", 12: "╮", 13: "┤", 14: "┬", 15: "┼" };

const ROOMY_H = 17;

/** Phase tree for `r` drawn into `width`×(at most `maxH`), using full 7-row cards when room allows and compact 4-row cards otherwise, auto-scrolled to the active phase unless `scroll` is set. */
export function treeView(
  r: Row | undefined,
  width: number,
  maxH: number,
  P: Palette,
  frame?: number,
  scroll?: number,
): { lines: Line[]; offset: number; maxScroll: number } {
  if (!r || !hasPhases(r) || width <= 0 || maxH <= 0) return { lines: [], offset: 0, maxScroll: 0 };
  const root = ticketTree(r);
  const L = treeFit(root, width, maxH >= ROOMY_H);
  const nodes = [root];
  for (const node of nodes) nodes.push(...node.children);
  const h = Math.min(L.height, maxH);
  const maxScroll = Math.max(0, L.height - h);
  let offset = 0;
  if (maxScroll > 0) {
    if (scroll !== undefined) {
      offset = Math.max(0, Math.min(scroll, maxScroll));
    } else {
      const items = r.phases!.items;
      const active = items.findIndex((p) => p.status === "in-progress");
      const done = active < 0 ? items.findLastIndex((p) => p.status === "done") : -1;
      const targetIdx = active >= 0 ? active + 1 : done >= 0 ? done + 1 : 0;
      const target = L.cards[targetIdx];
      if (target && target.y + target.height > h) {
        offset = Math.max(0, Math.min(target.y - Math.floor((h - target.height) / 2), maxScroll));
      }
    }
  }
  const body: Line[] = Array.from({ length: h }, () => clip([], width));
  const masks = new Map<string, number>();
  const ranks = new Map<string, number>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let dot: string | undefined;
  for (const path of L.connectors) {
    const child = byId.get(path.to)!;
    const rank = child.status === "working" ? 3 : child.status === "done" ? 2 : 1;
    const add = (x: number, y: number, bit: number) => {
      const key = `${x},${y}`;
      masks.set(key, (masks.get(key) ?? 0) | bit);
      ranks.set(key, Math.max(ranks.get(key) ?? 0, rank));
      return key;
    };
    const cells: string[] = [];
    for (let i = 1; i < path.points.length; i++) {
      const a = path.points[i - 1]!;
      const b = path.points[i]!;
      const dx = Math.sign(b.x - a.x);
      const dy = Math.sign(b.y - a.y);
      for (let x = a.x, y = a.y; x !== b.x || y !== b.y; x += dx, y += dy) {
        cells.push(add(x, y, dx > 0 ? 2 : dx < 0 ? 8 : dy > 0 ? 4 : 1));
        add(x + dx, y + dy, dx > 0 ? 8 : dx < 0 ? 2 : dy > 0 ? 1 : 4);
      }
    }
    if (child.motion === "spin" && frame !== undefined && cells.length > 1) dot = cells[1 + (frame % (cells.length - 1))];
  }
  for (let y = 0; y < h; y++) {
    const line: Line = [];
    let run = "";
    let tone: Tone = "faint";
    for (let x = 0; x < width; x++) {
      const key = `${x},${y + offset}`;
      const mask = masks.get(key);
      const next: Tone = key === dot ? "fg" : mask ? RANK[ranks.get(key)!]! : tone;
      if (next !== tone || key === dot) {
        if (run) line.push(s(P, tone, run, tone === "fg" ? { b: true } : {}));
        run = "";
        tone = next;
      }
      run += key === dot ? "•" : mask ? JOINT[mask]! : " ";
    }
    if (run) line.push(s(P, tone, run, tone === "fg" ? { b: true } : {}));
    body[y] = line;
  }
  L.cards.forEach((rect, i) => {
    const lines = card(nodes[i]!, rect, P, frame);
    if (rect.width >= 6) {
      for (const y of [0, rect.height - 1]) {
        const key = `${rect.x + Math.floor(rect.width / 2)},${rect.y + y}`;
        const mask = masks.get(key);
        if (mask) put(lines, Math.floor(rect.width / 2), y, [[s(P, RANK[ranks.get(key)!]!, JOINT[mask | 10]!)]]);
      }
    }
    put(body, rect.x, rect.y - offset, lines);
  });
  const hiddenBelow = L.cards.filter((c) => c.y + c.height > offset + h).length;
  const hiddenAbove = offset > 0 ? L.cards.slice(1).filter((c) => c.y < offset + 1).length : 0;
  const p = root.progress;
  if (offset > 0 && h >= 3) {
    body[0] = clip(
      [
        s(P, "dim", ` ↑ ${hiddenAbove ? `${hiddenAbove} more · ` : ""}`, { bg: P.head }),
        s(P, "fg", root.name, { b: true, bg: P.head }),
        s(P, "dim", ` · ${face(root)[1]}${p ? ` · ${p.done}/${p.total}` : ""} `, { bg: P.head }),
      ],
      width,
      { bg: P.head },
    );
  }
  if (hiddenBelow > 0 && h >= 2) {
    body[h - 1] = clip([s(P, "warn", ` ↓ ${hiddenBelow} more `, { b: true })], width);
  }
  return { lines: body.map((l) => clip(l, width)), offset, maxScroll };
}
