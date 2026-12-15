import { excerpt } from "./util";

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
const ENV_SECRET = /(?<![\w.-])(?=[\w.-]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))([\w.-]+[ \t]*=(?!=)[ \t]*)("[^"\n]*"|'[^'\n]*'|\S+)/gi;

// A glued token shape can take a name's KEY or TOKEN, so a name the token rules cut is treated as secret too.
const REDACTED_NAME = /(?<![\w.-])(?<!\[redacted\])([\w.-]*(?:\[redacted\][\w.-]*)+[ \t]*=(?!=)[ \t]*)("[^"\n]*"|'[^'\n]*'|\S+)/g;

/** `s` with every known token shape replaced by `[redacted]`; unknown formats pass. */
export const redact = (s: string) => TOKEN_SHAPES.reduce((t, re) => t.replace(re, REDACTED), s);

/** `redact`, plus the value of every `NAME=value` whose name holds KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL: for machine output only. */
export const redactEnv = (s: string) => redact(s).replace(ENV_SECRET, `$1${REDACTED}`).replace(REDACTED_NAME, `$1${REDACTED}`);

/** A session note as `excerpt` cuts it: stripped, then `redactEnv`, then cut, so neither an escape code nor the cut can split a secret from its name. */
export const noteExcerpt = (s: string | undefined) => excerpt(redactEnv(excerpt(s, Infinity) ?? ""));

const KEY_MARK = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;

/** A launch's `<ID>.exit` (raw joined pane history, then its status line) as note lines, or "" for a file cut short: less the first line, which may have begun in history tmux dropped, a key body cut from its BEGIN or END, redacted while blocks are whole, then the last 20 non-blank lines and the status. */
export function exitLines(raw: string) {
  const at = raw.search(/(?:^|\n)exit status \d+\n$/);
  if (at < 0) return "";
  const pane = raw.slice(0, at);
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
