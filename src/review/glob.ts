const SLASH = 47;

// Case as a regex's `i` flag folds it: one UTF-16 unit at a time, never from outside ASCII into it.
const folds = new Uint16Array(65536);
function fold(c: number) {
  if (folds[c]) return folds[c]!;
  const upper = String.fromCharCode(c).toUpperCase();
  const u = upper.charCodeAt(0);
  return (folds[c] = upper.length > 1 || (u < 128 && c > 127) ? c : u);
}

export function trimSlashes(s: string) {
  let end = s.length;
  while (s.charCodeAt(end - 1) === SLASH) end--;
  return s.slice(0, end);
}

const ANY = -1;
const END = -2;

// The globs share one row of states, 32 to a word, all advanced together, so a path is read once whatever the list. In state i the path has matched its glob up to `units[i]` (a literal, `?` as ANY, or END); `gaps[i]` is the wildcard before that unit.
function compile(globs: readonly string[], under = true): (path: string) => boolean {
  const units: number[] = [];
  const gaps: string[] = [];
  const starts = new Set<number>();
  const ends = new Set<number>();
  let least = Infinity;
  for (const glob of globs) {
    const g = trimSlashes(glob);
    const start = units.length;
    starts.add(start);
    gaps.push(g.includes("/") ? "" : "**/");
    for (let i = g.startsWith("/") ? 1 : 0; i < g.length; ) {
      const t = ["**/", "**", "*"].find((w) => g.startsWith(w, i));
      i += t?.length ?? 1;
      if (!t) units.push(g[i - 1] === "?" ? ANY : fold(g.charCodeAt(i - 1))), gaps.push("");
      // Two different wildcards in a row match anything; `*` is never followed by another.
      else gaps[units.length] = ["", t].includes(gaps[units.length]!) ? t : "**";
    }
    least = Math.min(least, units.length - start);
    ends.add(units.length);
    // A literal last segment also covers everything under it.
    if (under && !/[*?]/.test(g.slice(g.lastIndexOf("/") + 1))) units.push(SLASH), gaps.push("**"), ends.add(units.length);
    units.push(END);
  }
  const words = (units.length + 31) >> 5;
  const bits = (on: (state: number) => boolean) => {
    const b = new Int32Array(words);
    for (let i = 0; i < units.length; i++) if (on(i)) b[i >> 5]! |= 1 << i;
    return b;
  };
  const build = () => {
    const seen = [...new Set([SLASH, ...units.filter((u) => u >= 0)])];
    // Row 0 is for a unit no glob names.
    const takes = new Int32Array((seen.length + 1) * words);
    const wild = bits((i) => units[i] === ANY);
    takes.set(wild);
    seen.forEach((u, n) => u !== SLASH && takes.set(wild, (n + 1) * words));
    const rows = new Map(seen.map((u, n) => [u, (n + 1) * words]));
    units.forEach((u, i) => u >= 0 && (takes[rows.get(u)! + (i >> 5)]! |= 1 << i));
    return { takes, rows, ascii: Int32Array.from({ length: 128 }, (_, c) => rows.get(fold(c)) ?? 0), any: bits((i) => gaps[i] === "**"), segment: bits((i) => gaps[i] === "**" || gaps[i] === "*"), dirs: bits((i) => gaps[i] === "**/"), start: bits((i) => starts.has(i)), end: bits((i) => ends.has(i)) };
  };
  let table: ReturnType<typeof build> | undefined;
  return (path) => {
    // Also skips building a table when every glob needs more characters than the path has.
    if (path.length < least) return false;
    const { takes, rows, ascii, any, segment, dirs, start, end } = (table ??= build());
    const at = start.slice();
    // States at a `**/`: open again after each later slash, not in between.
    const open = start.map((b, w) => b & dirs[w]!);
    for (let i = 0; i < path.length; i++) {
      const c = path.charCodeAt(i);
      const row = c < 128 ? ascii[c]! : (rows.get(fold(c)) ?? 0);
      const stay = c === SLASH ? any : segment;
      let carry = 0;
      let alive = 0;
      for (let w = 0; w < words; w++) {
        const was = at[w]!;
        const took = was & takes[row + w]!;
        const next = (took << 1) | carry | (was & stay[w]!) | (c === SLASH ? open[w]! : 0);
        carry = took >>> 31;
        at[w] = next;
        alive |= next | (open[w]! |= next & dirs[w]!);
      }
      if (!alive) return false;
    }
    return at.some((b, w) => b & end[w]!);
  };
}

const compiled = new WeakMap<readonly string[], ReturnType<typeof compile>>();

/** Compiled once per list, so never change a list after its first use. */
export function matchesAny(globs: readonly string[], path: string) {
  let test = compiled.get(globs);
  if (!test) compiled.set(globs, (test = compile(globs)));
  return test(path);
}

/** The glob's segments before its first wildcard, each ended by "/" and uppercased so units matchesAny folds together stay equal; a glob without "/" matches at any depth, so it fixes none. */
export function fixed(glob: string) {
  const g = trimSlashes(glob);
  if (!g.includes("/")) return "";
  const path = `${g.startsWith("/") ? g.slice(1) : g}/`;
  const wild = path.search(/[*?]/);
  return (wild < 0 ? path : path.slice(0, path.lastIndexOf("/", wild) + 1)).toUpperCase();
}

// The directories a glob names on its way down; one that is all wildcard, as in `docs/*/x`, would take in every path beside it.
function parents(glob: string) {
  const names = trimSlashes(glob).replace(/^\//, "").split("/");
  return names.slice(1).flatMap((_, i) => (/^[*?]+$/.test(names[i]!) ? [] : `/${names.slice(0, i + 1).join("/")}`));
}

const above = new WeakMap<readonly string[], ReturnType<typeof compile>>();

/** Whether a glob reaches into a directory at `path`, so a changed file, symlink or submodule of that very name stands in for it. */
export function standsIn(globs: readonly string[], path: string) {
  let test = above.get(globs);
  if (!test) above.set(globs, (test = compile(globs.flatMap(parents), false)));
  return !matchesAny(globs, path) && (matchesAny(globs, `${path}/`) || test(path));
}
