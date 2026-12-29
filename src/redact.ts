import { excerpt, printable, real } from "./util";

const REDACTED = "[redacted]";

// After a word boundary or an escaped \n, \r or \t, so a token on a new line of printed JSON is still found; or inside a word where `glued` matches.
const atWord = (re: RegExp, glued?: string) => new RegExp(String.raw`(?:\b|(?<=\\[nrt])${glued ? `|(?=${glued})` : ""})` + re.source, re.flags);

// A token body of at least `n` characters with a digit in it, which an identifier like `keyghp_handler` lacks.
const fullBody = (chars: string, n: number) => `(?=${chars}{0,${n - 1}}\\d)${chars}{${n}}`;

// The credential stops at an escaped \n, \r or \t, where printed JSON may start the next header.
const AUTH_HEADER = atWord(/Authorization(?:\\*["'])?[ \t]*:[ \t]*(?:\\*["'])?(?:Bearer|Basic)[ \t]+(?:(?!\\[nrt])[^\s"'`])+/gi);

const UNTIL_BEGIN = String.raw`(?:(?!-----BEGIN )[\s\S]){0,65536}?`;

// Each shape's shortest match is at least REDACTED's length, so redacting never lengthens text past a cap.
export const TOKEN_SHAPES = [
  // `ghs_<app id>_<JWT>` is one long run of these characters (https://github.blog/changelog/2026-04-24-notice-about-upcoming-new-format-for-github-app-installation-tokens/); `eyJ` tells it from a file name.
  atWord(/ghs_[A-Za-z0-9]{1,40}_eyJ(?![A-Za-z0-9._-]{0,6}-----BEGIN )(?:[A-Za-z0-9._-]{7,}?(?=-----BEGIN )|[A-Za-z0-9._-]{7,})/g, "ghs_[A-Za-z0-9]{1,40}_eyJ"),
  atWord(/gh[pousr]_[A-Za-z0-9]{20,}/g, `gh[pousr]_${fullBody("[A-Za-z0-9]", 36)}`),
  atWord(/github_pat_[A-Za-z0-9_]{20,}/g, `github_pat_${fullBody("[A-Za-z0-9_]", 82)}`),
  // A file or directory name like `sk-learn-pipeline-2024.ts` or `sk-learn-pipeline/` has no uppercase letter or 20-character run and ends in an extension or `/`.
  atWord(/sk-(?:(?=[A-Za-z0-9_-]{0,200}(?:[A-Z]|[a-z0-9_]{20}))|(?![a-z0-9_-]{0,200}(?:\.[a-z]|\/)))(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g),
  atWord(/(?:AKIA|ASIA)[A-Z0-9]{16}\b/g),
  atWord(/AIza(?![A-Za-z0-9_-]{0,34}-----BEGIN )[A-Za-z0-9_-]{35}/g, `AIza${fullBody("[A-Za-z0-9_-]", 35)}`),
  atWord(/xox[abprs]-(?![A-Za-z0-9-]{0,9}-----BEGIN )(?:[A-Za-z0-9-]{10,}?(?=-----BEGIN )|[A-Za-z0-9-]{10,})/g, `xox[abprs]-${fullBody("[A-Za-z0-9-]", 20)}`),
  atWord(/lin_api_[A-Za-z0-9]{20,}/g, `lin_api_${fullBody("[A-Za-z0-9]", 40)}`),
  atWord(/eyJ[A-Za-z0-9_]{7,}\.[A-Za-z0-9_-]{2,}\.(?![A-Za-z0-9_-]{0,6}-----BEGIN )(?:[A-Za-z0-9_-]{7,}?(?=-----BEGIN )|[A-Za-z0-9_-]{7,})/g),
  atWord(/td[rjpo]_(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g, `td(?:[ro]_${fullBody("[A-Za-z0-9_-]", 43)}|j_${fullBody("[A-Za-z0-9_-]", 20)}|p_${fullBody("[A-Za-z0-9_-]", 32)})`),
  // After the prefixed shapes, whose tokens a cut block's base64-like runs would split, and before the header rule, which would take the BEGIN line; the END scan is bounded and stops at the next header, so a long text stays fast.
  // A key with no END of its label runs to the end of the text, as a cut block's headers, short last line or indent have no shape a scan could stop at.
  new RegExp(String.raw`-----BEGIN ([A-Z ]*PRIVATE KEY(?: BLOCK)?)-----(?:${UNTIL_BEGIN}-----END \1-----|[\s\S]*)`, "g"),
  AUTH_HEADER,
];

// Only where no name character precedes, so each name is searched for a keyword once.
const ENV_NAME = /(?<![\w.-])(?=[\w.-]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))[\w.-]+[ \t]*=(?!=)[ \t]*/gi;

const isSpace = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c <= 0x7f ? c === 0x20 || (c >= 0x09 && c <= 0x0d) : /\s/.test(s[i]!);
};

// The newline ending a token shape's line (a key block's own), after any trailing spaces or \r, does not end a quoted value.
function endsShapeLine(s: string, cover: Int32Array, nl: number) {
  let k = nl - 1;
  while (k >= 0 && !cover[k] && (s[k] === " " || s[k] === "\t" || s[k] === "\r")) k--;
  return k >= 0 && cover[k] !== 0;
}

// `cover[i]` is the end of a token shape that covers `i`, or 0: a scan jumps it whole, since a key block holds spaces, newlines and quotes.
function quotedEnd(s: string, start: number, cover: Int32Array, memo: Map<number, number>): number {
  const q = s[start];
  if (q !== '"' && q !== "'") return -1;
  let jumped: number[] | undefined;
  let res = -1;
  for (let j = start + 1; j < s.length; j++) {
    // A header's credential can end in the backslash of an escaped quote, which then still escapes it.
    if (cover[j]) {
      j = cover[j] - (q === '"' && s[cover[j] - 1] === "\\" && s[cover[j]] !== "\n" ? 0 : 1);
      const key = j * 2 + (q === '"' ? 1 : 0);
      const hit = memo.get(key);
      if (hit !== undefined) {
        res = hit;
        break;
      }
      (jumped ??= []).push(key);
    } else if (s[j] === "\n" && !endsShapeLine(s, cover, j)) break;
    else if (q === '"' && s[j] === "\\" && j + 1 < s.length && s[j + 1] !== "\n") j++;
    else if (s[j] === q) {
      if (q === "'" && s[j + 1] === "\\" && s[j + 2] === "'" && s[j + 3] === "'") j += 3;
      else {
        res = j + 1;
        break;
      }
    }
  }
  if (jumped) for (const key of jumped) memo.set(key, res);
  return res;
}

// What a reader does not see: escape sequences, and format and control characters but tab and line breaks.
const UNSEEN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\](?:[^\x07\x1b]*(?:\x07|\x1b\\)|[^\x07\x1b\n]*)|[@-_])?|[\p{Cf}\p{Variation_Selector}\u{e0000}-\u{e007f}\u034f\0-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]+/gu;

const PREFIX = /gh[pousr]_|github_pat_|sk-|AKIA|ASIA|AIza|xox[abprs]-|lin_api_|eyJ|td[rjpo]_|Authorization/iy;
const AWS_END = /(?:AKIA|ASIA)[A-Z0-9]{16}$/;

// The shapes found in the text without its unseen characters, as places in `s` itself, by their start.
function splitSpans(s: string): [start: number, end: number, joined?: boolean][] {
  const parts: string[] = [];
  const at = new Int32Array(s.length + 1);
  const cuts: number[] = [];
  let [n, from] = [0, 0];
  const keep = (to: number) => {
    parts.push(s.slice(from, to));
    while (from < to) at[n++] = from++;
  };
  for (const m of s.matchAll(UNSEEN)) {
    keep(m.index);
    if (cuts.at(-1) !== n) cuts.push(n);
    from = m.index + m[0].length;
  }
  if (!from) return [];
  keep(s.length);
  const seen = parts.join("");
  const find = (text: string, of = (i: number) => i) => TOKEN_SHAPES.flatMap((re) => [...text.matchAll(re)].map((m) => [at[of(m.index)]!, at[of(m.index + m[0].length - 1)]! + 1] as [number, number, boolean?]));
  const spans = find(seen);
  // Leaving out an unseen character can join a token to the word before or after it, so the text is searched again with a space at each such place.
  const edges = cuts.filter((c) => {
    PREFIX.lastIndex = c;
    return c > 0 && c < seen.length && ((/\w/.test(seen[c - 1] ?? "") && PREFIX.test(seen)) || AWS_END.test(seen.slice(Math.max(0, c - 20), c)));
  });
  if (edges.length) {
    const starts = new Int32Array(edges.map((c, i) => c + i));
    const spaced = [0, ...edges].map((c, i) => seen.slice(c, edges[i])).join(" ");
    let k = 0;
    spans.push(...find(spaced, (i) => {
      if (k && starts[k - 1]! > i) k = 0;
      while (k < starts.length && starts[k]! < i) k++;
      return i - k;
    }).map(([a, b]) => [a, b, true] as [number, number, boolean]));
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

function redactSplit(s: string) {
  let [out, end] = ["", 0];
  for (const [a, b] of splitSpans(s)) {
    if (a >= end) out += s.slice(end, a) + REDACTED;
    end = Math.max(end, b);
  }
  return out + s.slice(end);
}

// Noncharacters, which `strip` keeps. They mark a token that stripping would hide for `redactEnv`, which must still read the names and quotes around it.
const [OPEN, CLOSE] = ["\ufdd0", "\ufdd1"];
function markSplit(text: string) {
  const s = text.replace(/[\ufdd0\ufdd1]/g, "\ufffd");
  let [out, end] = ["", 0];
  for (const [a, b, joined] of splitSpans(s)) {
    const t = s.slice(a, b);
    if (b <= end || (!joined && printable(t) === printable(t.replace(UNSEEN, "")))) continue;
    out += s.slice(end, Math.max(a, end)) + OPEN + s.slice(Math.max(a, end), b) + CLOSE;
    end = b;
  }
  return out + s.slice(end);
}

function unmark(s: string): [string, [number, number][]] {
  if (!/[\ufdd0\ufdd1]/.test(s)) return [s, []];
  const spans: [number, number][] = [];
  let out = "";
  let open: number | undefined;
  // The text may be cut inside a token, so one left open runs to the end and one never opened from the last close.
  for (const part of s.split(/([\ufdd0\ufdd1])/)) {
    if (part === OPEN) open ??= out.length;
    else if (part === CLOSE) spans.push([open ?? spans.at(-1)?.[1] ?? 0, out.length]), (open = undefined);
    else out += part;
  }
  if (open !== undefined) spans.push([open, out.length]);
  return [out, spans.filter(([a, b]) => a < b)];
}

// An escape sequence's text, such as a window title.
const TITLE = /(?<=\x1b\])[^\x07\x1b]+/g;

/** Unknown token formats pass. A color code or invisible character inside a token does not hide it, and any other stays in the text. */
export const redact = (s: string) => TOKEN_SHAPES.reduce((t, re) => t.replace(re, REDACTED), redactSplit(s.replace(TITLE, (t) => redactSplit(t))));

/** For text shown stripped: redacted before too, as stripping can join a token to a word or cut it. */
export const redactPlain = (s: string) => redact(printable(redact(s)));

/** For machine output only: it also hides the value of every `NAME=value` with a secret-like name. */
export function redactEnv(text: string, values: string[] = []): string {
  const [s, spans] = unmark(text);
  // Match shapes and assignments against the unmodified string so neither destroys the other's markers; wsEnd keeps unquoted scans O(n).
  const cover = new Int32Array(s.length);
  for (const [a, b] of spans) for (let i = a; i < b; i++) cover[i] = Math.max(cover[i]!, b);
  const headerEnds: number[] = [];
  for (const re of TOKEN_SHAPES) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(s)); ) {
      const end = m.index + m[0].length;
      spans.push([m.index, end]);
      if (re === AUTH_HEADER) headerEnds.push(end);
      for (let i = m.index; i < end; i++) cover[i] = Math.max(cover[i]!, end);
    }
  }
  // Not in `cover`: a value holds no space, quote or newline for a scan to jump.
  for (const v of values) if (v) for (let i = s.indexOf(v); i >= 0; i = s.indexOf(v, i + 1)) spans.push([i, i + v.length]);
  ENV_NAME.lastIndex = 0;
  let wsEnd = 0;
  let lineCovered = 0;
  const wordEnd = (i: number) => {
    if (i < wsEnd) return wsEnd;
    while (i < s.length && (cover[i] || !isSpace(s, i))) i = cover[i] || i + 1;
    return (wsEnd = i);
  };
  // A credential that a key header's space cut, as in `Bearer -----BEGIN PRIVATE KEY-----FAKE`, runs on as a value does.
  for (const end of headerEnds) if (cover[end]) spans.push([end, wordEnd(end)]);
  // wordEnd's memo assumes rising starts, and the assignments below start over from 0.
  wsEnd = 0;
  const quoteMemo = new Map<number, number>();
  for (let m; (m = ENV_NAME.exec(s)); ) {
    const start = m.index + m[0].length;
    if (start >= s.length || isSpace(s, start) || start < lineCovered) continue;
    let end = quotedEnd(s, start, cover, quoteMemo);
    // A quote opened but not reliably closed, as in a cut line, hides the rest of the line: its words may all be the value.
    if (end < 0 && (s[start] === '"' || s[start] === "'" || (s[start] === "\\" && s[start + 1] === '"'))) {
      let eol = start;
      while (eol < s.length && (cover[eol] || s[eol] !== "\n" || endsShapeLine(s, cover, eol))) eol = cover[eol] || eol + 1;
      end = lineCovered = eol;
    } else {
      // A closed quote runs on to the next space, as a shell word does: `"a"b` and `'a'"}` are one value.
      end = wordEnd(end < 0 ? start : end);
    }
    spans.push([start, end]);
  }
  if (!spans.length) return s;
  if (spans.length > 1) spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const parts: string[] = [];
  let pos = 0;
  let [start, end] = spans[0]!;
  for (let i = 1; i < spans.length; i++) {
    const [a, b] = spans[i]!;
    if (a <= end) {
      if (b > end) end = b;
    } else {
      parts.push(s.slice(pos, start), REDACTED);
      pos = end;
      start = a;
      end = b;
    }
  }
  parts.push(s.slice(pos, start), REDACTED, s.slice(end));
  return parts.join("");
}

// A whole path only, so `/home/ann2` and `/app/root` stay. An agent CLI can name a project's folder by its path with dashes, `-home-ann-src`; a one-part home such as `/root` names no user, and `-root` may be an option.
// One pass, longest first: a dashed name does not show where a directory ends, so a shorter one would match the start of a longer one.
function hideDirs(s: string, dirs: [dir: string, label: string][]) {
  const labels = new Map<string, string>();
  for (const [dir, label] of dirs)
    for (const d of [dir, real(dir)].map((p) => p.replace(/\/+$/, ""))) {
      if (d.length < 2 || [...labels.keys()].some((p) => `${d}/`.startsWith(`${p}/`))) continue;
      labels.set(d, label);
      if (d.lastIndexOf("/") > 0) labels.set(d.replace(/[^a-zA-Z0-9]/g, "-"), label);
    }
  const names = [...labels.keys()].sort((a, b) => b.length - a.length).map((n) => (n[0] === "/" ? String.raw`${n.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\w-])` : String.raw`${n}(?!\w)`));
  return names.length ? s.replace(new RegExp(String.raw`(?:(?<![\w.-])|(?<=\\[nrt]))(?:${names.join("|")})`, "g"), (n) => labels.get(n)!) : s;
}

// Not a git remote or other URL's user, an ssh error, a package version (`a@1.2.0-rc.next`), a file name with an ending that is no top-level domain (`icon@2x.png`), or a host or address of no person.
const EMAIL = /(?<![\p{L}\p{N}_.%+-]|\/\/)(?!noreply@)[\p{L}\p{N}_.%+-]{1,64}@(?!v?\d+\.\d+\.\d+-(?:alpha|beta|canary|dev|experimental|next|nightly|pre|rc)\b|(?:v?\d+(?:\.\d+){1,3}|[\p{L}\p{N}-]{1,63})\.(?:png|jpe?g|webp|gif|svg|avif|ico|[cm]?js|jsx|tsx?|s?css|html|json|tgz)(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}]))(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?!(?:local|localdomain|internal|lan|invalid)\b)(?:xn--[a-z0-9-]{2,59}|\p{L}{2,24})(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}]|:[\w.~-]{0,100}\/|: Permission denied)/gu;

// An agent CLI's start banner names the plan of the runner's own login.
const PLAN = /\b(?:Google AI (?:Pro|Ultra|Plus)|Antigravity Starter Quota|Claude (?:Pro|Max|Team|Enterprise)|ChatGPT (?:Free|Go|Plus|Pro|Team|Business|Enterprise|Edu))\b/g;

const flat = (s: string) => s.replace(/\s+/g, " ");

// A TUI wraps a line and frames it, so a row is compared by what is between the frame's sides; a short one proves nothing.
function dropKnown(s: string, known: "" | string[]) {
  if (!known) return s;
  const texts = known.map(flat);
  return s.split("\n").filter((l) => {
    const row = flat(l.replace(/^[\s│┃|>❯›]+/u, "").replace(/[\s│┃|]+$/u, ""));
    return row.length < 12 || !texts.some((x) => x.includes(row));
  }).join("\n");
}

function hideMarked(marked: string, values?: string[], dirs: [dir: string, label: string][] = [], known = "") {
  const cleaned = (x: string) => redactEnv(excerpt(x, Infinity) ?? "", values).replace(EMAIL, REDACTED);
  // As written too: a wrapped row can hold half of what `known` has redacted.
  return hideDirs(dropKnown(cleaned(marked), known && [known, cleaned(markSplit(known.replace(PLAN, REDACTED)))]), dirs);
}

type HideArgs = [values?: string[], dirs?: [dir: string, label: string][], known?: string];
/** Stripped, redacted and labeled, for a caller that then cuts it. A row of `known` text is left out. */
export const hide = (s: string | undefined, ...a: HideArgs) => hideMarked(markSplit(s ?? ""), ...a);
/** Cut last, so neither an escape code, a label nor the cut can split a secret from its name. */
export const noteExcerpt = (s: string | undefined, ...a: HideArgs) => excerpt(hide(s, ...a));
/** `noteExcerpt` of a captured pane, which can start inside a line. */
export const paneExcerpt = (rows: string, ...a: HideArgs) => excerpt(hideMarked(paneText(rows), ...a));

/** Redacted before any cut; stripped first, as an invisible character inside a token hides its shape. */
export const redactedFirstLine = (s: string, values: string[]) => redact(redactEnv(excerpt(markSplit(s), Infinity) ?? "", values)).split("\n").find((l) => l.trim());

const KEY_MARK = /-----(BEGIN|END) ([A-Z ]*PRIVATE KEY(?: BLOCK)?)-----/g;

// nono 0.81.0's capability banner, before the agent starts; `--silent` would also hide its failure diagnostics (exit 127's unreadable binary dir).
const NONO_VERSION = /^ {2}nono v\S+ *$/gm;
const NONO_WARN = /^(?:(?:\d{4}-\d{2}-\d{2}[T ]\S+ +)? *\[?WARN\]?(?:[: ]|$)| {2}warning:)/;
const NONO_CAPS = /^ {2}Capabilities: *$/;
// A whole line, so no token shape can end on it and carry an opened quote past the banner, and `Applying sandbox... failed` stays.
const NONO_BANNER_END = /\n {2}Applying sandbox\.\.\.([^\n]*)/gm;

function findNonoBannerStart(s: string) {
  NONO_VERSION.lastIndex = 0;
  for (let m; (m = NONO_VERSION.exec(s)); ) {
    let pos = m.index + m[0].length;
    if (s[pos] !== "\n") return undefined;
    pos++;
    let cont = false;
    let broke = false;
    while (pos < s.length) {
      const nl = s.indexOf("\n", pos);
      const line = s.slice(pos, nl < 0 ? s.length : nl);
      if (NONO_CAPS.test(line)) return { start: m.index, capsEnd: nl < 0 ? s.length : nl };
      if (NONO_WARN.test(line)) cont = line.startsWith("  warning:");
      else if (/^ *$/.test(line)) cont = false;
      else if (!(cont && /^ {4,}\S/.test(line))) {
        NONO_VERSION.lastIndex = pos;
        broke = true;
        break;
      }
      if (nl < 0) return undefined;
      pos = nl + 1;
    }
    if (!broke) return undefined;
  }
  return undefined;
}

// Before redaction, which a short secret value inside the banner's lines would stop it from finding; kept whole if it holds a key marker, as dropping one would split a block.
function dropNonoBanner(s: string) {
  const head = findNonoBannerStart(s);
  if (!head) return s;
  NONO_BANNER_END.lastIndex = head.capsEnd;
  const end = NONO_BANNER_END.exec(s);
  if (!end || /\S/.test(end[1]!)) return s;
  const next = s.indexOf("\n", end.index + 1);
  if (/-----(?:BEGIN|END) /.test(s.slice(head.start, next < 0 ? s.length : next))) return s;
  return s.slice(0, head.start) + (next < 0 ? "" : s.slice(next));
}

// Without the first row, which may have begun above the capture, cut from its name, and the plan an agent's banner names; its tokens still marked.
function paneText(rows: string) {
  // Stripped per line first, so an invisible character cannot hide a name from redaction; the first-line drop needs the lines kept.
  const pane = printable(markSplit(rows));
  const lineEnd = (i: number) => pane.indexOf("\n", i) + 1 || pane.length;
  // Markers in order, as the key rule pairs them: an END whose BEGIN is not kept (lost history, the dropped first line) goes with all before it, and a BEGIN not closed by the next marker runs to the end.
  const marks = [...pane.matchAll(KEY_MARK)];
  let [from, to] = [lineEnd(0), pane.length];
  const pair = (begin: RegExpExecArray | undefined, end: RegExpExecArray | undefined) =>
    begin?.[1] === "BEGIN" && end?.[1] === "END" && begin[2] === end[2];
  for (const [i, m] of marks.entries()) {
    if (m[1] === "BEGIN" && !pair(m, marks[i + 1])) {
      to = m.index;
      break;
    }
    if (m[1] === "END" && m.index >= from && !(pair(marks[i - 1], m) && marks[i - 1]!.index >= from)) from = lineEnd(m.index);
  }
  return pane.slice(from, to).replace(PLAN, REDACTED);
}

export function exitLines(raw: string, values?: string[]) {
  const at = raw.search(/(?:^|\n)exit status \d+\n(?:memory: .*\n)?$/);
  if (at < 0) return "";
  return [...redactEnv(dropNonoBanner(paneText(raw.slice(0, at))), values).split("\n").filter((l) => l.trim()).slice(-20), raw.slice(at).trim()].join("\n");
}

/** By string, so it stays valid JSON; throws, naming the path but not the key, when an object key holds a token. */
export const redactLeaves = <T>(v: T, at = "body"): T => {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map((x, i) => redactLeaves(x, `${at}[${i}]`)) as T;
  if (!v || typeof v !== "object") return v;
  if (Object.keys(v).some((k) => redact(k) !== k)) throw new Error(`a key of ${at} holds a token shape`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactLeaves(x, `${at}.${k}`)])) as T;
};
