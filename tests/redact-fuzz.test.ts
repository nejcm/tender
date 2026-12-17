import { expect, test } from "bun:test";
import { exitLines, redactEnv } from "../src/redact";

const SEEDS = [0x7e4d3a, 0x1b2c, 0xc0ffee];
const CASES = 8000;

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ALNUM = `${UPPER}abcdefghijklmnopqrstuvwxyz0123456789`;
const B64 = `${ALNUM}+/`;
const KEYWORDS = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL"];
const INVISIBLE = ["​", "­", "⁠", "﻿"];
const FILLER = ["build", "ok", "running", "src/app.ts", "PATH=/usr/bin", "--verbose", "x=1", "done.", "[env]", "error:", "42", "0.5s", "https://example.test/a?b=1&c=2", "mode: fast", "warning", "npm", "install", "->", "{}", "a,b", "HOME=/home/u", "exit", "#3", "v1.2.3", "0123456789abcdef0123456789abcdef01234567", "ask:12:0f3c", "task-management-service-for-everyone", "[redacted]", "if x == y", "‮", "​", "(cached)", "user@example.test"];
const SEPARATORS = [" ", " ", "\n", "\n", "\t", "; ", " | ", ", ", "\r\n", " && ", "\n\n", " ‮", "​ ", "\\n"];

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Gen {
  readonly marks: string[] = [];
  private readonly rand: () => number;
  constructor(
    private readonly id: string,
    seed: number,
    readonly invisible = false,
  ) {
    this.rand = mulberry32(seed);
  }
  int = (n: number) => Math.floor(this.rand() * n);
  chance = (p: number) => this.rand() < p;
  pick = <T>(xs: readonly T[]) => xs[this.int(xs.length)]!;
  fill = (chars: string, n: number) => Array.from({ length: n }, () => chars[this.int(chars.length)]).join("");
  mark(upper = false) {
    const m = `FZ${this.id}n${this.marks.length}q7Z`;
    this.marks.push(upper ? m.toUpperCase() : m);
    return this.marks.at(-1)!;
  }
  // Only for cases checked through exitLines, whose per-line strip removes these.
  inv(s: string) {
    if (!this.invisible || !this.chance(0.4)) return s;
    const at = this.int(s.length + 1);
    return s.slice(0, at) + this.pick(INVISIBLE) + s.slice(at);
  }
}

const words = (g: Gen, n: number) => Array.from({ length: n }, () => g.pick(FILLER)).join(" ");

function kase(g: Gen, w: string) {
  return g.pick([w, w.toLowerCase(), w[0] + w.slice(1).toLowerCase(), [...w].map((c) => (g.chance(0.5) ? c.toLowerCase() : c)).join("")]);
}

function secretName(g: Gen) {
  const before = g.pick(["", "", "BUILD_", "npm_", "access_", "x-api-", "--", "DB_", "BUILD_tdj_20261215_release_", "OPENAI_API_", "app.", "SERVICE_", "a"]);
  const after = g.pick(["", "", "S", "_VALUE", "_FILE", ".prod", "-2", "_ID", "_tdj_20261215_release"]);
  return g.inv(before + kase(g, g.pick(KEYWORDS)) + after);
}

const TOKENS: [prefixes: string[], body: string, anchored: number, glued?: number][] = [
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], ALNUM, 20, 36],
  [["github_pat_"], `${ALNUM}_`, 20, 82],
  [["sk-", "sk-ant-api03-", "sk-proj-"], `${ALNUM}_-`, 20],
  [["xoxa-", "xoxb-", "xoxp-"], `${ALNUM}-`, 10, 20],
  [["lin_api_"], ALNUM, 20, 40],
  [["tdr_"], `${ALNUM}_-`, 20, 43],
  [["tdj_"], `${ALNUM}_-`, 20, 20],
  [["tdp_"], `${ALNUM}_-`, 20, 32],
];

function token(g: Gen) {
  const kind = g.int(TOKENS.length + 2);
  if (kind === TOKENS.length) {
    const m = g.mark(true);
    return g.pick(["AKIA", "ASIA"]) + m + g.fill(`${UPPER}0123456789`, Math.max(0, 16 - m.length));
  }
  if (kind === TOKENS.length + 1) return `eyJ${g.fill(`${ALNUM}_`, 7 + g.int(10))}.${g.fill(`${ALNUM}_-`, 2 + g.int(8))}.${g.mark()}${g.fill(`${ALNUM}_-`, g.int(20))}`;
  const [prefixes, body, anchored, glued] = TOKENS[kind]!;
  const m = g.mark();
  if (glued && g.chance(0.4)) return g.pick(["x", "key", "TOKEN_", "9", "build"]) + g.pick(prefixes) + m + g.fill(body, glued - m.length + g.int(5));
  return g.pick(prefixes) + m + g.fill(body, Math.max(0, anchored - m.length) + g.int(20));
}

// `inside` is the quote around the header, which it must not hold; "bare" is an unquoted value, which a space outside the header would end.
function header(g: Gen, inside: "" | '"' | "'" | "bare" = "") {
  const cred = g.mark() + g.fill(`${ALNUM}.-_~+/=`, g.int(12));
  const word = g.inv(g.pick(["Authorization", "authorization", "AUTHORIZATION"]));
  const scheme = g.pick(["Bearer", "Basic", "bearer"]);
  const forms = [`${word}: ${scheme} ${cred}`, `${word}:${scheme} ${cred}`];
  if (inside !== '"' && inside !== "bare") forms.push(`"${word}": "${scheme} ${cred}"`);
  if (inside !== "'" && inside !== "bare") forms.push(`'${word}': '${scheme} ${cred}'`);
  if (inside === "" || inside === "'") forms.push(`-H "${word}: ${scheme} ${cred}"`);
  if (inside === '"') forms.push(`-H \\"${word}: ${scheme} ${cred}\\"`);
  if (inside !== "bare") forms.push(`{\\"${word}\\": \\"${scheme} ${cred}\\"}`);
  if (inside === "" || inside === '"') forms.push(`{\\'${word}\\': \\'${scheme} ${cred}\\'}`);
  return g.pick(forms);
}

type Block = { escaped?: boolean; truncated?: boolean; quoteFree?: boolean; trail?: boolean };

// A cut block is only redacted through its armour headers and unbroken run of 20+ character base64 lines, so its marker goes in one of those.
function keyBlock(g: Gen, { escaped = false, truncated = false, quoteFree = false, trail = true }: Block = {}) {
  const type = g.pick(["", "RSA ", "OPENSSH ", "EC ", "ENCRYPTED ", "PGP "]);
  const label = `${type}PRIVATE KEY${type === "PGP " ? " BLOCK" : ""}`;
  const nl = escaped ? "\\n" : g.pick(["\n", "\n", "\r\n", ...(truncated ? [] : [""])]);
  const m = g.mark();
  const lines = Array.from({ length: 1 + g.int(4) }, () => g.fill(B64, 20 + g.int(45)));
  const at = g.int(lines.length);
  lines[at] = m + g.fill(B64, 20 + g.int(40));
  const begin = `-----BEGIN ${label}-----`;
  if (type === "PGP " && g.chance(0.6)) lines.unshift("Version: GnuPG v2", ...(g.chance(0.5) ? [g.pick(["Comment: https://example.test/key", "Comment: C:\\new\\key\\", ...(quoteFree ? [] : ['Comment: "prod" C:\\keys'])])] : []), "");
  if (truncated) return begin + nl + lines.join(nl) + (g.chance(0.5) ? nl + g.fill(B64, 1 + g.int(19)) : "");
  if (type !== "PGP " && g.chance(0.3)) lines.unshift("Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,ABCDEF0123456789", "");
  if (!quoteFree && g.chance(0.2)) lines.splice(g.int(lines.length + 1), 0, g.pick(['"x"', "'y'", '\\"', "a b c"]));
  return begin + nl + lines.join(nl) + nl + `-----END ${label}-----` + (trail && g.chance(0.4) ? nl : "");
}

const jsonPem = (g: Gen) => JSON.stringify(keyBlock(g, { truncated: g.chance(0.3) })).slice(1, -1);

function nested(g: Gen, quote: "" | '"' | "'" | '\\"') {
  const name = g.pick(["--password", "DB_PASSWORD", "NPM_TOKEN", "access_token", "--api-key", "INNER_SECRET"]);
  const m = g.mark();
  if (!quote) return `${name}=${m}`;
  const close = quote === '\\"' && g.chance(0.5) ? "" : quote;
  return `${name}=${quote}two ${m}${close}`;
}

function unquoted(g: Gen, afterHeader: boolean): string {
  const pieces: string[] = [];
  const n = 1 + g.int(4);
  let headed = afterHeader;
  for (let i = 0; i < n; i++) {
    const join = i ? g.pick(["", ":", ",", "/", "&", "."]) : "";
    const afterBreak = !i || join !== "";
    const kind = g.int(12);
    if (kind === 0 && afterBreak) {
      pieces.push(join + nested(g, g.pick(["", "", '"', "'"] as const)));
      if (pieces.at(-1)!.endsWith('"') || pieces.at(-1)!.endsWith("'")) break;
    } else if (kind === 1 && afterBreak && !headed) {
      pieces.push(join + header(g, "bare"));
      headed = true;
    }
    else if (kind === 2) pieces.push(join + keyBlock(g, { escaped: g.chance(0.5), quoteFree: true, trail: false }));
    else if (kind === 3) {
      pieces.push(join + keyBlock(g, { escaped: g.chance(0.5), truncated: true }));
      break;
    } else if (kind === 4) pieces.push(join + token(g));
    else if (kind === 5) pieces.push(`${join}-----BEGIN-${g.mark()}`);
    else if (kind === 6 && !i) pieces.push(`{"private_key":"${jsonPem(g)}","client_secret":"${g.mark()}"}`);
    else if (kind === 7) pieces.push(`${join}x\\"abc\\"${g.mark()}`);
    else if (kind === 8) pieces.push(`${join}[redacted]`);
    else if (kind === 9) pieces.push(join + g.pick(["prefix", "abc123", "/usr/bin", "https://x.test/a", "v2"]));
    else pieces.push(join + g.mark());
  }
  return pieces.join("");
}

function doubleContent(g: Gen, last: boolean) {
  const pieces: string[] = [];
  const n = 1 + g.int(5);
  for (let i = 0; i < n; i++) {
    const kind = g.int(14);
    if (kind === 0) pieces.push(`\\"inner ${g.mark()}\\"`);
    else if (kind === 1) pieces.push("\\\\");
    else if (kind === 2) pieces.push(`'inner ${g.mark()}'`);
    else if (kind === 3) pieces.push(token(g));
    else if (kind === 4) pieces.push(header(g, '"'));
    else if (kind === 5) pieces.push(keyBlock(g, { escaped: g.chance(0.4) }));
    else if (kind === 6 && last) {
      pieces.push(keyBlock(g, { escaped: g.chance(0.5), truncated: true }));
      break;
    } else if (kind === 7) pieces.push(nested(g, g.pick(["", "'", '\\"'] as const)));
    else if (kind === 8) pieces.push("'");
    else if (kind === 9) pieces.push(`--password ${g.mark()} --api-key=abc`);
    else if (kind === 10) pieces.push(words(g, 1 + g.int(3)));
    else pieces.push(g.mark());
  }
  return pieces.join(g.pick([" ", " ", ""]));
}

function singleContent(g: Gen) {
  const pieces: string[] = [];
  const n = 1 + g.int(5);
  for (let i = 0; i < n; i++) {
    const kind = g.int(11);
    if (kind === 0) pieces.push(`"inner ${g.mark()}"`);
    else if (kind === 1) pieces.push("'\\''");
    else if (kind === 2) pieces.push("\\");
    else if (kind === 3) pieces.push(token(g));
    else if (kind === 4) pieces.push(header(g, "'"));
    else if (kind === 5) pieces.push(keyBlock(g, { quoteFree: true }));
    else if (kind === 6) pieces.push(nested(g, g.pick(["", '"'] as const)));
    else if (kind === 7) pieces.push('"');
    else if (kind === 8) pieces.push(words(g, 1 + g.int(3)));
    else pieces.push(g.mark());
  }
  return pieces.join(g.pick([" ", " ", ""]));
}

type Seg = { text: string; endsLine?: boolean; jsonSafe?: boolean };

// The contract hides an unclosed quote's value to its line's end, so such a segment ends its line.
function value(g: Gen, afterHeader: boolean): Seg {
  switch (g.int(6)) {
    case 0:
    case 1:
      return { text: unquoted(g, afterHeader), jsonSafe: true };
    case 2:
      return { text: `"${doubleContent(g, false)}"`, jsonSafe: true };
    case 3:
      return { text: `'${singleContent(g)}'` };
    case 4:
      return g.chance(0.5) ? { text: `"${doubleContent(g, true)}${g.pick(["", "\\\"", "\\"])}`, endsLine: true, jsonSafe: true } : { text: `'${singleContent(g)}${g.pick(["", "'\\''", "\\"])}`, endsLine: true };
    default:
      return { text: `\\"${doubleContent(g, true)}${g.pick(["", "\\\"", " tail"])}`, endsLine: true };
  }
}

function assignment(g: Gen): Seg {
  const lead = g.pick(["", "", "", "[env]", "export ", "+ ", "-e ", "--build-arg=", "?a=1&", "(", "{", "x=1 [env]", "[redacted]", "BUILD_[redacted]", "Authorization: Bearer ", "cmd=", "OPTS="]);
  const eq = g.pick(["=", "=", "=", " = ", "= ", "=\t"]);
  const v = value(g, lead.startsWith("Authorization"));
  return { ...v, text: lead + secretName(g) + eq + g.inv("") + v.text, jsonSafe: v.jsonSafe && !eq.includes("\t") };
}

function segment(g: Gen): Seg {
  const kind = g.int(14);
  if (kind < 3) return { text: words(g, 1 + g.int(6)) };
  if (kind < 8) return assignment(g);
  if (kind < 10) return { text: token(g) };
  if (kind === 10) return { text: header(g) };
  if (kind === 11) return { text: keyBlock(g, { escaped: g.chance(0.3), truncated: g.chance(0.3) }) };
  if (kind === 12) return { text: g.pick([`{"private_key":"${jsonPem(g)}","client_email":"bot@example.test"}`, `{"m":"failed\\n${token(g)}\\t${token(g)}"}`]) };
  for (const planted = g.marks.length; ; g.marks.length = planted) {
    const inner = assignment(g);
    if (inner.jsonSafe) return { text: `{"cmd":${JSON.stringify(inner.text)}}` };
  }
}

function caseAt(seed: number, i: number) {
  const g = new Gen(`${i}`, seed ^ Math.imul(i + 1, 0x9e3779b1), i % 5 === 0);
  const n = 1 + g.int(6);
  let input = g.pick(["", "+ ", "\n"]);
  let endsLine = false;
  for (let k = 0; k < n; k++) {
    const seg = segment(g);
    input += (k ? (endsLine ? "\n" : g.pick(SEPARATORS)) : "") + seg.text;
    endsLine = !!seg.endsLine;
  }
  return { input, marks: g.marks, invisible: g.invisible };
}

const replay = (seed: number, i: number, input: string, out: string) => `caseAt(0x${seed.toString(16)}, ${i}): ${JSON.stringify(input)} -> ${JSON.stringify(out)}`;

test("redactEnv hides every planted secret in generated machine output, and a second pass changes nothing", () => {
  const leaks: string[] = [];
  const unstable: string[] = [];
  for (const seed of SEEDS)
    for (let i = 0; i < CASES; i++) {
      const { input, marks, invisible } = caseAt(seed, i);
      const out = invisible ? exitLines(`\n${input}\nexit status 1\n`) : redactEnv(input);
      if (marks.some((m) => out.includes(m))) leaks.push(replay(seed, i, input, out));
      if (redactEnv(out) !== out) unstable.push(replay(seed, i, input, out));
    }
  expect(leaks.slice(0, 5)).toEqual([]);
  expect(unstable.slice(0, 5)).toEqual([]);
});

test("generated filler lines with no secret name, token shape, quote or key material pass unchanged", () => {
  for (const seed of SEEDS) {
    const g = new Gen("f", seed);
    for (let i = 0; i < CASES; i++) {
      const line = Array.from({ length: 1 + g.int(4) }, () => words(g, 1 + g.int(8))).join(g.pick(SEPARATORS));
      expect(redactEnv(line)).toBe(line);
    }
  }
});

test("a megabyte of generated machine output is redacted in linear time", () => {
  const parts: string[] = [];
  let size = 0;
  for (let i = 0; size < 2 ** 20; i++) {
    const { input } = caseAt(SEEDS[0]!, CASES + i);
    parts.push(input);
    size += input.length + 1;
  }
  const big = parts.join("\n");
  const start = performance.now();
  redactEnv(big);
  expect(performance.now() - start).toBeLessThan(500);
});
