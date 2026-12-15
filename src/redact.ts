const REDACTED = "[redacted]";

// After a word boundary or an escaped \n, \r or \t, so a token on a new line of printed JSON is still found.
const atWord = (re: RegExp) => new RegExp(String.raw`(?:\b|(?<=\\[nrt]))` + re.source, re.flags);

// Each shape's shortest match is at least REDACTED's length, so redacting never lengthens text past a cap.
export const TOKEN_SHAPES = [
  ...[
    /gh[pousr]_[A-Za-z0-9]{20,}/g,
    /github_pat_[A-Za-z0-9_]{20,}/g,
    // A file or directory name like `sk-learn-pipeline-2024.ts` or `sk-learn-pipeline/` has no uppercase letter or 20-character run and ends in an extension or `/`.
    /sk-(?:(?=[A-Za-z0-9_-]{0,200}(?:[A-Z]|[a-z0-9_]{20}))|(?![a-z0-9_-]{0,200}(?:\.[a-z]|\/)))(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g,
    /(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    /xox[abprs]-(?![A-Za-z0-9-]{0,9}-----BEGIN )(?:[A-Za-z0-9-]{10,}?(?=-----BEGIN )|[A-Za-z0-9-]{10,})/g,
    /lin_api_[A-Za-z0-9]{20,}/g,
    /eyJ[A-Za-z0-9_]{7,}\.[A-Za-z0-9_-]{2,}\.(?![A-Za-z0-9_-]{0,6}-----BEGIN )(?:[A-Za-z0-9_-]{7,}?(?=-----BEGIN )|[A-Za-z0-9_-]{7,})/g,
    /td[rjp]_(?![A-Za-z0-9_-]{0,19}-----BEGIN )(?:[A-Za-z0-9_-]{20,}?(?=-----BEGIN )|[A-Za-z0-9_-]{20,})/g,
  ].map(atWord),
  // After the prefixed shapes, whose tokens a cut block's base64-like runs would split, and before the header rule, which would take the BEGIN line; the END scan is bounded and stops at the next header, so a long text stays fast.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:(?!-----BEGIN )[\s\S]){0,65536}?-----END [A-Z ]*PRIVATE KEY-----|(?:[\s\\]*[A-Za-z0-9+/=]{20,})*)/g,
  atWord(/Authorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic)[ \t]+[^\s"'`]+/gi),
];

// Only where no name character precedes, so each name is searched for a keyword once.
const ENV_SECRET = /(?<![\w.-])(?=[\w.-]*?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))([\w.-]+[ \t]*=(?!=)[ \t]*)("[^"\n]*"|'[^'\n]*'|\S+)/gi;

/** `s` with every known token shape replaced by `[redacted]`; unknown formats pass. */
export const redact = (s: string) => TOKEN_SHAPES.reduce((t, re) => t.replace(re, REDACTED), s);

/** `redact`, plus the value of every `NAME=value` whose name holds KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL: for machine output only. */
export const redactEnv = (s: string) => redact(s).replace(ENV_SECRET, `$1${REDACTED}`);

/** A parsed JSON value with `redact` applied to each string, so it stays valid; throws, naming the key's path under `at` but not the key, when an object key holds a token. */
export const redactLeaves = <T>(v: T, at = "body"): T => {
  if (typeof v === "string") return redact(v) as T;
  if (Array.isArray(v)) return v.map((x, i) => redactLeaves(x, `${at}[${i}]`)) as T;
  if (!v || typeof v !== "object") return v;
  if (Object.keys(v).some((k) => redact(k) !== k)) throw new Error(`a key of ${at} holds a token shape`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactLeaves(x, `${at}.${k}`)])) as T;
};
