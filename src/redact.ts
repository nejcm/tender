import { excerpt, strip } from "./util";

const REDACTED = "[redacted]";

// After a word boundary or an escaped \n, \r or \t, so a token on a new line of printed JSON is still found; or inside a word where `glued` matches.
const atWord = (re: RegExp, glued?: string) => new RegExp(String.raw`(?:\b|(?<=\\[nrt])${glued ? `|(?=${glued})` : ""})` + re.source, re.flags);

// A token body of at least `n` characters with a digit in it, which an identifier like `keyghp_handler` lacks.
const fullBody = (chars: string, n: number) => `(?=${chars}{0,${n - 1}}\\d)${chars}{${n}}`;

// Each shape's shortest match is at least REDACTED's length, so redacting never lengthens text past a cap.
export const TOKEN_SHAPES = [
  atWord(/gh[pousr]_[A-Za-z0-9]{20,}/g, `gh[pousr]_${fullBody("[A-Za-z0-9]", 36)}`),
  atWord(/github_pat_[A-Za-z0-9_]{20,}/g, `github_pat_${fullBody("[A-Za-z0-9_]", 82)}`),
  // A file or directory name like `sk-learn-pipeline-2024.ts` or `sk-learn-pipeline/` has no uppercase letter or 20-character run and ends in an extension or `/`.
  atWord(/sk-(?:(?=[A-Za-z0-9_-]{0,200}(?:[A-Z]|[a-z0-9_]{20}))|(?![a-z0-9_-]{0,200}(?:\.[a-z]|\/)))(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g),
  atWord(/(?:AKIA|ASIA)[A-Z0-9]{16}\b/g),
  atWord(/xox[abprs]-(?![A-Za-z0-9-]{0,9}-----BEGIN )(?:[A-Za-z0-9-]{10,}?(?=-----BEGIN )|[A-Za-z0-9-]{10,})/g, `xox[abprs]-${fullBody("[A-Za-z0-9-]", 20)}`),
  atWord(/lin_api_[A-Za-z0-9]{20,}/g, `lin_api_${fullBody("[A-Za-z0-9]", 40)}`),
  atWord(/eyJ[A-Za-z0-9_]{7,}\.[A-Za-z0-9_-]{2,}\.(?![A-Za-z0-9_-]{0,6}-----BEGIN )(?:[A-Za-z0-9_-]{7,}?(?=-----BEGIN )|[A-Za-z0-9_-]{7,})/g),
  atWord(/td[rjp]_(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g, `td(?:r_${fullBody("[A-Za-z0-9_-]", 43)}|j_${fullBody("[A-Za-z0-9_-]", 20)}|p_${fullBody("[A-Za-z0-9_-]", 32)})`),
  // After the prefixed shapes, whose tokens a cut block's base64-like runs would split, and before the header rule, which would take the BEGIN line; the END scan is bounded and stops at the next header, so a long text stays fast.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:(?!-----BEGIN )[\s\S]){0,65536}?-----END [A-Z ]*PRIVATE KEY-----|(?:[\s\\]*[A-Za-z0-9+/=]{20,})*)/g,
  atWord(/Authorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic)[ \t]+[^\s"'`]+/gi),
];

// Only where no name character precedes, so each name is searched for a keyword once.
const ENV_NAME = /(?<![\w.-])(?=[\w.-]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))[\w.-]+[ \t]*=(?!=)[ \t]*/gi;

const isSpace = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c <= 0x7f ? c === 0x20 || (c >= 0x09 && c <= 0x0d) : /\s/.test(s[i]!);
};

function quotedEnd(s: string, start: number): number {
  const q = s[start];
  if (q === '"') {
    for (let j = start + 1; j < s.length && s[j] !== "\n"; j++) {
      if (s[j] === "\\" && j + 1 < s.length && s[j + 1] !== "\n") j++;
      else if (s[j] === '"') return j + 1;
    }
    return -1;
  }
  if (q === "'") {
    for (let j = start + 1; j < s.length && s[j] !== "\n"; j++) {
      if (s[j] === "'") {
        if (s[j + 1] === "\\" && s[j + 2] === "'" && s[j + 3] === "'") j += 3;
        else return j + 1;
      }
    }
    return -1;
  }
  if (q === "\\" && s[start + 1] === '"') {
    for (let j = start + 2; j < s.length && s[j] !== "\n"; j++) {
      if (s[j] === '"') return -1;
      if (s[j] !== "\\") continue;
      let k = j;
      while (s[k] === "\\") k++;
      const bs = k - j;
      if (s[k] === '"') {
        if (bs === 1) return k + 1;
        if (bs % 2 === 0) return -1;
        j = k;
      } else {
        j = bs % 2 === 1 && k < s.length && s[k] !== "\n" ? k : k - 1;
      }
    }
    return -1;
  }
  return -1;
}

/** `s` with every known token shape replaced by `[redacted]`; unknown formats pass. */
export const redact = (s: string) => TOKEN_SHAPES.reduce((t, re) => t.replace(re, REDACTED), s);

/** `redact`, plus the value of every `NAME=value` whose name holds KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL: for machine output only. */
export function redactEnv(s: string): string {
  // Match shapes and assignments against the unmodified string so neither destroys the other's markers; wsEnd keeps unquoted scans O(n).
  const spans: [number, number][] = [];
  for (const re of TOKEN_SHAPES) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(s)); ) spans.push([m.index, m.index + m[0].length]);
  }
  ENV_NAME.lastIndex = 0;
  let wsEnd = 0;
  let lineCovered = 0;
  for (let m; (m = ENV_NAME.exec(s)); ) {
    const start = m.index + m[0].length;
    if (start >= s.length || isSpace(s, start) || start < lineCovered) continue;
    let end = quotedEnd(s, start);
    // A quote opened but not reliably closed, as in a cut line, hides the rest of the line: its words may all be the value.
    if (end < 0 && (s[start] === '"' || s[start] === "'" || (s[start] === "\\" && s[start + 1] === '"'))) {
      const eol = s.indexOf("\n", start);
      end = lineCovered = eol < 0 ? s.length : eol;
    }
    if (end < 0) {
      if (start >= wsEnd) {
        let i = start;
        while (i < s.length && !isSpace(s, i)) i++;
        wsEnd = i;
      }
      end = wsEnd;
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

/** A session note as `excerpt` cuts it: stripped, then `redactEnv`, then cut, so neither an escape code nor the cut can split a secret from its name. */
export const noteExcerpt = (s: string | undefined) => excerpt(redactEnv(excerpt(s, Infinity) ?? ""));

const KEY_MARK = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;

/** A launch's `<ID>.exit` (raw joined pane history, then its status line) as note lines, or "" for a file cut short: less the first line, which may have begun in history tmux dropped, a key body cut from its BEGIN or END, redacted while blocks are whole, then the last 20 non-blank lines and the status. */
export function exitLines(raw: string) {
  const at = raw.search(/(?:^|\n)exit status \d+\n$/);
  if (at < 0) return "";
  // Stripped per line first, so an invisible character cannot hide a name from redaction; the first-line drop needs the lines kept.
  const pane = raw.slice(0, at).split("\n").map(strip).join("\n");
  const lineEnd = (i: number) => pane.indexOf("\n", i) + 1 || pane.length;
  // Markers in order, as the key rule pairs them: an END whose BEGIN is not kept (lost history, the dropped first line) goes with all before it, and a BEGIN not closed by the next marker runs to the end.
  const marks = [...pane.matchAll(KEY_MARK)];
  let [from, to] = [lineEnd(0), pane.length];
  for (const [i, m] of marks.entries()) {
    if (m[1] === "BEGIN" && marks[i + 1]?.[1] !== "END") {
      to = m.index;
      break;
    }
    if (m[1] === "END" && m.index >= from && !(marks[i - 1]?.[1] === "BEGIN" && marks[i - 1].index >= from)) from = lineEnd(m.index);
  }
  return [...redactEnv(pane.slice(from, to)).split("\n").filter((l) => l.trim()).slice(-20), raw.slice(at).trim()].join("\n");
}

/** A parsed JSON value with `redact` applied to each string, so it stays valid; throws, naming the key's path under `at` but not the key, when an object key holds a token. */
export const redactLeaves = <T>(v: T, at = "body"): T => {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map((x, i) => redactLeaves(x, `${at}[${i}]`)) as T;
  if (!v || typeof v !== "object") return v;
  if (Object.keys(v).some((k) => redact(k) !== k)) throw new Error(`a key of ${at} holds a token shape`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactLeaves(x, `${at}.${k}`)])) as T;
};
