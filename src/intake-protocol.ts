import { type Finding, type IntakeResult, type JudgeResult, MAX_REQUEST } from "./protocol";
import { clean } from "./util";

/** A rule script's bounds: seconds per call, stdout bytes, collect lines. */
export const LIMITS = { secs: 300, bytes: 1024 * 1024, lines: 100 };
/** The most rechecks one intake run asks; the rest wait for the next run. */
export const MAX_RECHECKS = 50;
/** The most bytes of a rule's state the hub keeps between runs. */
export const MAX_STATE = 256 * 1024;
/** The most UTF-8 bytes of JSON a `result` artifact may hold: the hub's request cap less room for the report's other fields. */
export const MAX_RESULT = MAX_REQUEST - 1024;
/** The most UTF-8 bytes of JSON a `verdict` artifact may hold. */
export const MAX_VERDICT = 16_000;
export const DURATION = /^([1-9]\d{0,3})([mhd])$/;
export const DAY = 86_400_000;
/** The intake timer's heartbeat in the workspace, touched by each full `tender intake`; the dashboard reads its mtime. */
export const HEARTBEAT = ".intake.beat";
export const KEY = /^[A-Za-z0-9.:\/-]{1,128}$/;
export const OPERATOR_PREFIX = "host:";
export const operatorRuleId = (repo: string, name: string) => `${OPERATOR_PREFIX}${repo}:${name}`;
export const isOperatorRule = (id: string) => id.startsWith(OPERATOR_PREFIX);
/** The `owner/name` a rule id targets, operator or repo rule. */
export const ruleRepo = (id: string) => id.slice(isOperatorRule(id) ? OPERATOR_PREFIX.length : 0, id.lastIndexOf(":"));
const FACT = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SHORT_ID = /^[A-Z0-9][A-Z0-9_-]{0,63}-[A-Z0-9]{1,32}$/;
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const ms = (d: string) => {
  const [, n, unit] = DURATION.exec(d)!;
  return Number(n) * { m: 60_000, h: 3_600_000, d: DAY }[unit as "m" | "h" | "d"];
};

/** The start of the `every`-long slot `at` falls in, counted from the epoch, so a 1d rule's slot starts at midnight UTC. */
export const slotOf = (at: number, every: string) => Math.floor(at / ms(every)) * ms(every);

export const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

function parseFacts(v: unknown, at: string): Finding["facts"] {
  if (v === undefined) return {};
  const ok = obj(v) && Object.keys(v).length <= 20 && Object.entries(v).every(([k, x]) => FACT.test(k) && (typeof x === "string" || Number.isFinite(x)));
  if (!ok) throw new Error(`${at}.facts: flat map of at most 20 numbers and strings`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" ? clean(x, 200) : x]));
}

// The round trip refuses what `Date` rolls over to another day, such as February 30 or 24:00.
function parseTime(v: unknown, at: string) {
  const full = typeof v === "string" && UTC.test(v) ? v.replace(/:(\d\d)Z$/, ":$1.000Z") : "";
  if (!Number.isFinite(Date.parse(full)) || new Date(full).toISOString() !== full) throw new Error(`${at}: a UTC time like 2026-01-31T12:00:00Z`);
  return full;
}

function parseFinding(o: unknown, at: string, keys: Set<string>): Finding {
  if (!obj(o) || !Object.keys(o).every((k) => ["key", "title", "body", "facts", "fixes", "happened"].includes(k))) throw new Error(`${at}: must be { key, title, body, facts?, fixes?, happened? }`);
  if (typeof o.key !== "string" || !KEY.test(o.key)) throw new Error(`${at}.key: [A-Za-z0-9.:/-], at most 128`);
  if (keys.has(o.key)) throw new Error(`${at}.key: ${o.key} repeated`);
  keys.add(o.key);
  if (typeof o.title !== "string" || !o.title.trim() || typeof o.body !== "string") throw new Error(`${at}: title must be a non-empty string, body a string`);
  if (o.fixes !== undefined && !(typeof o.fixes === "string" && SHORT_ID.test(o.fixes))) throw new Error(`${at}.fixes: an issue short ID like WEB-1A2`);
  return { key: o.key, title: o.title, body: o.body, facts: parseFacts(o.facts, at), ...(o.fixes !== undefined && { fixes: o.fixes }), ...(o.happened !== undefined && { happened: parseTime(o.happened, `${at}.happened`) }) };
}

/** A script's collect output: at most 100 JSON lines of `{ key, title, body, facts?, fixes?, happened? }`; anything else throws. */
export function parseCollect(out: string): Finding[] {
  const lines = out.split("\n").filter((l) => l.trim());
  if (lines.length > LIMITS.lines) throw new Error(`${lines.length} lines, at most ${LIMITS.lines}`);
  const keys = new Set<string>();
  return lines.map((l, i) => {
    let o: unknown;
    try {
      o = JSON.parse(l);
    } catch {
      throw new Error(`line ${i + 1}: not JSON`);
    }
    return parseFinding(o, `line ${i + 1}`, keys);
  });
}

/** A script's `--recheck <key>` output: one JSON line `{ state: "gone" | "still", detail? }`. */
export function parseRecheck(out: string) {
  let o: unknown;
  try {
    o = JSON.parse(out.trim());
  } catch {
    throw new Error("recheck: not one JSON line");
  }
  if (!obj(o) || !["gone", "still"].includes(o.state) || !(o.detail === undefined || typeof o.detail === "string") || !Object.keys(o).every((k) => k === "state" || k === "detail"))
    throw new Error(`recheck: must be { "state": "gone" | "still", "detail"? }`);
  return { state: o.state as "gone" | "still", detail: clean(o.detail ?? "", 500) };
}

/** A `result` artifact as a runner reported it, checked as strictly as the script's own output; anything else throws. */
export function parseResult(v: unknown): IntakeResult {
  const keys = ["rechecks", ...(obj(v) && v.error !== undefined ? ["error", "timeout"] : ["findings", "state"])];
  if (!obj(v) || !Object.keys(v).every((k) => keys.includes(k)) || (v.findings === undefined) === (v.error === undefined)) throw new Error("result: must be { findings, state?, rechecks } or { error, timeout?, rechecks }");
  if (jsonBytes(v) > MAX_RESULT) throw new Error(`result: at most ${MAX_RESULT} bytes of JSON`);
  if (!Array.isArray(v.rechecks) || v.rechecks.length > MAX_RECHECKS) throw new Error(`result.rechecks: an array of at most ${MAX_RECHECKS}`);
  const asked = new Set<string>();
  const rechecks = v.rechecks.map((r: unknown, i: number) => {
    const at = `result.rechecks[${i}]`;
    if (!obj(r) || typeof r.key !== "string" || !KEY.test(r.key) || asked.has(r.key)) throw new Error(`${at}.key: a key, once`);
    asked.add(r.key);
    if (r.error !== undefined) {
      if (typeof r.error !== "string" || Object.keys(r).length !== 2) throw new Error(`${at}: must be { key, error }`);
      return { key: r.key, error: clean(r.error, 500) };
    }
    if (!Object.keys(r).every((k) => ["key", "state", "detail"].includes(k))) throw new Error(`${at}: must be { key, state, detail? }`);
    return { key: r.key, ...parseRecheck(JSON.stringify({ state: r.state, detail: r.detail })) };
  });
  if (v.error !== undefined) {
    if (typeof v.error !== "string" || !v.error.trim()) throw new Error("result.error: a non-empty string");
    if (v.timeout !== undefined && v.timeout !== true) throw new Error("result.timeout: true or absent");
    return { error: clean(v.error, 500), ...(v.timeout && { timeout: true as const }), rechecks };
  }
  if (!Array.isArray(v.findings) || v.findings.length > LIMITS.lines) throw new Error(`result.findings: an array of at most ${LIMITS.lines}`);
  if (v.state !== undefined && !(typeof v.state === "string" && BASE64.test(v.state) && Buffer.from(v.state, "base64").length <= MAX_STATE)) throw new Error(`result.state: base64 of at most ${MAX_STATE} bytes`);
  const found = new Set<string>();
  return { findings: v.findings.map((f: unknown, i: number) => parseFinding(f, `result.findings[${i}]`, found)), ...(v.state !== undefined && { state: v.state }), rechecks };
}

/** A judge task's `verdict` as a runner reported it: `{ reply }` or `{ error, timeout? }`, at most `MAX_VERDICT` bytes; anything else throws. The reply itself is checked by the hub when it files it. */
export function parseJudgeResult(v: unknown): JudgeResult {
  if (!obj(v) || !(("reply" in v && v.reply !== undefined && Object.keys(v).length === 1) || (typeof v.error === "string" && v.error.trim() && Object.keys(v).every((k) => k === "error" || k === "timeout") && (v.timeout === undefined || v.timeout === true))))
    throw new Error("verdict: must be { reply } or { error, timeout? }");
  if (jsonBytes(v) > MAX_VERDICT) throw new Error(`verdict: at most ${MAX_VERDICT} bytes of JSON`);
  return "reply" in v ? { reply: v.reply } : { error: clean(v.error, 500), ...(v.timeout && { timeout: true as const }) };
}

export type Spec = { schema: object; system: string };
export const GUARDRAIL_KINDS = ["lint", "type", "test", "api"] as const;
export const MAX_TITLE = 120;
export const MAX_PROPOSAL_BODY = 2000;

/** What a judge task asks the agent for: the verdict on a filed ticket, a guardrail proposal from a PR's feedback, or a session's findings matched to existing issues. Both CLIs' strict structured output wants every key required, so an absent value is null. */
export const SPECS: Record<"verdict" | "proposal" | "triage", Spec> = {
  verdict: {
    system: "You score tickets. Reply only with the JSON object asked for.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["worth", "fixable", "size", "duplicateOf", "reason"],
      properties: {
        worth: { type: "number", minimum: 0, maximum: 1 },
        fixable: { type: "number", minimum: 0, maximum: 1 },
        size: { type: "string", enum: ["s", "m", "l"] },
        duplicateOf: { type: ["string", "null"] },
        reason: { type: "string" },
      },
    },
  },
  proposal: {
    system: "You turn review feedback into one deterministic check. Reply only with the JSON object asked for.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["propose", "kind", "title", "body", "reason"],
      properties: {
        propose: { type: "boolean" },
        kind: { type: ["string", "null"], enum: [...GUARDRAIL_KINDS, null] },
        title: { type: ["string", "null"] },
        body: { type: ["string", "null"] },
        reason: { type: "string" },
      },
    },
  },
  triage: {
    system: "You match bug reports to existing issues. Reply only with the JSON object asked for.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["decisions"],
      properties: {
        decisions: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["finding", "action", "ref", "reason"],
            properties: {
              finding: { type: "integer" },
              action: { type: "string", enum: ["new", "update", "skip"] },
              ref: { type: ["string", "null"] },
              reason: { type: "string" },
            },
          },
        },
      },
    },
  },
};
