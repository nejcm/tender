import { expect, test } from "bun:test";
import { AGENTS } from "../src/agents";
import { resetAt } from "../src/agents/failure";
import { claudeNotice, PROVIDER_ERRORS as E, withEnv } from "./helpers";

const SINCE = Date.parse("2026-12-15T06:00:00Z");
const claude = (o: object, since = SINCE) => AGENTS.claude.failure!(o, since, () => []);
const codex = (o: object, earlier: object[] = [], since = SINCE) => AGENTS.codex.failure!(o, since, () => earlier);

test("the owner's live captures classify: Codex connect failure and unknown model, Claude unknown model and connection refused", () => {
  expect(codex(E.live.codexNetwork)).toEqual({ cause: "network" });
  expect(codex(E.live.codexModel)).toEqual({ cause: "model" });
  expect(claude(E.live.claudeModel)).toEqual({ cause: "model" });
  expect(claude(E.live.claudeNetwork)).toEqual({ cause: "network" });
  expect(claude(E.live.claudeRetry)).toBeUndefined();
  expect(claude({ ...E.live.claudeNetwork, apiError: "other" })).toBeUndefined();
  expect(claude(E.claudeUnknown)).toBeUndefined();
});

test("Claude keys on the error field first and its text second", () => {
  expect(claude(E.claudeAuth)).toEqual({ cause: "auth" });
  expect(claude(E.claudeQuota)).toEqual({ cause: "quota", until: Date.UTC(2026, 11, 15, 18) });
  expect(claude(E.claudeWeekly)).toEqual({ cause: "quota", until: Date.UTC(2027, 9, 12, 15) });
  expect(claude(E.claudeCredits)).toEqual({ cause: "quota", until: undefined });
  expect(claude(E.claudeRateLimit)).toEqual({ cause: "rate_limit" });
  expect(claude(E.claudeRefused)).toEqual({ cause: "refused" });
  expect(claude(E.claudeUnknown)).toBeUndefined();
  expect(claude({ ...E.claudeRefused, error: "unknown" })).toBeUndefined();
  expect(claude({ ...E.claudeUnknown, error: "invalid_request" })).toBeUndefined();
});

test("plain assistant text that names a limit is no failure, nor is a line older than the session", () => {
  const { isApiErrorMessage: _, ...plain } = E.claudeQuota;
  expect(claude(plain)).toBeUndefined();
  expect(claude({ type: "assistant", timestamp: E.claudeQuota.timestamp, message: { content: [{ type: "text", text: "We hit your rate limit; resets 2am (UTC)" }] } })).toBeUndefined();
  expect(claude(E.claudeAuth, Date.parse(E.claudeAuth.timestamp) + 1)).toBeUndefined();
  expect(codex(E.live.codexModel, [], Date.parse(E.live.codexModel.timestamp) + 1)).toBeUndefined();
  expect(codex({ type: "response_item", timestamp: E.codexQuota.timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "usage_limit_exceeded" }] } })).toBeUndefined();
});

const codexLimit = (retry: string) => ({ ...E.codexQuota, payload: { ...E.codexQuota.payload, error: { ...E.codexQuota.payload.error, message: `You’ve hit your usage limit. Upgrade to Pro, or ${retry}.` } } });

test("Codex keys on codex_error_info alone: a usage limit resets when the turn's last token_count says", () => {
  const resets = Date.parse("2026-12-15T09:00:00Z") / 1000;
  expect(codex(E.codexQuota, [E.codexTokens(resets)])).toEqual({ cause: "quota", until: resets * 1000 });
  expect(codex(E.codexQuota, [E.codexTokens(resets, 60)])).toEqual({ cause: "quota", until: (resets + 86_400) * 1000 });
  expect(codex(codexLimit("try again later"), [E.live.codexNetwork, E.codexTokens(resets)])).toEqual({ cause: "quota", until: undefined });
  expect(codex(codexLimit("try again later"))).toEqual({ cause: "quota", until: undefined });
  expect(codex(JSON.parse("null"))).toBeUndefined();
  expect(codex(E.codexRateLimit)).toEqual({ cause: "rate_limit" });
  expect(codex(E.codexContext)).toEqual({ cause: "context" });
  expect(codex(E.codexStream)).toBeUndefined();
  expect(codex(E.codexRetries)).toBeUndefined();
  expect(codex({ ...E.live.codexNetwork, payload: { ...E.live.codexNetwork.payload, error: { message: "usage_limit_exceeded: Connection failed", codex_error_info: "other" } } })).toBeUndefined();
  expect(codex({ ...E.live.codexNetwork, payload: { ...E.live.codexNetwork.payload, error: null } })).toBeUndefined();
  expect(codex({ ...E.codexStream, payload: { ...E.codexStream.payload, error: { message: "x", codex_error_info: "constructor" } } })).toBeUndefined();
});

test.each([
  ["Asia/Singapore", "try again at 3:04 PM", "2026-12-15T07:05:00.000Z"],
  ["America/New_York", "try again at 1:09 AM", "2026-12-15T06:11:00.000Z"],
  ["Asia/Singapore", "try again at Dec 22nd, 2026 9:30 AM", "2026-12-22T01:31:00.000Z"],
  ["UTC", "try again at Jan 3rd, 2027 12:00 AM", "2027-01-03T00:01:00.000Z"],
  ["UTC", "try again later", undefined],
  ["UTC", "try again at Foo 3rd, 2027 1:00 AM", undefined],
])("a Codex usage limit whose token_count names no window resets when its message says, in the host's zone: %s %s", async (zone, retry, until) => {
  const none = E.codexTokens(0);
  const tokens = { ...none, payload: { ...none.payload, rate_limits: { primary: null, secondary: null } } };
  expect(await withEnv({ TZ: zone }, async () => codex(codexLimit(retry), [tokens]))).toEqual({ cause: "quota", until: until === undefined ? undefined : Date.parse(until) });
});

test("resetAt reads a wall time in the named zone: the next one, a dateless one past by under 10 minutes as now, December's January in the next year", () => {
  const at = Date.parse("2026-12-15T06:10:00Z");
  expect(resetAt("resets 2am (Asia/Singapore)", at)).toBe(Date.UTC(2026, 11, 15, 18));
  expect(resetAt("resets 2:30pm (Asia/Singapore)", at)).toBe(Date.UTC(2026, 11, 15, 6, 30));
  expect(resetAt("resets 2:05pm (Asia/Singapore)", at)).toBe(at);
  expect(resetAt("resets 2pm (Asia/Singapore)", at)).toBe(Date.UTC(2026, 11, 16, 6));
  expect(resetAt("resets 1pm (Asia/Singapore)", at)).toBe(Date.UTC(2026, 11, 16, 5));
  expect(resetAt("resets 12am (UTC)", at)).toBe(Date.UTC(2026, 11, 16));
  expect(resetAt("resets Oct 12, 11pm (Asia/Singapore)", at)).toBe(Date.UTC(2027, 9, 12, 15));
  expect(resetAt("resets Dec 15, 2:05pm (Asia/Singapore)", at)).toBe(at);
  expect(resetAt("resets Jan 2, 3am (Asia/Singapore)", Date.parse("2026-12-30T12:00:00Z"))).toBe(Date.UTC(2027, 0, 1, 19));
  expect(resetAt("resets 9am (America/New_York)", Date.parse("2027-03-13T15:00:00Z"))).toBe(Date.UTC(2027, 2, 14, 13));
  expect(resetAt("resets 3am (America/New_York)", Date.parse("2027-03-14T05:00:00Z"))).toBe(Date.UTC(2027, 2, 14, 7));
});

test("resetAt gives nothing for an unknown zone or text it cannot read", () => {
  const at = Date.parse("2026-12-15T06:10:00Z");
  for (const text of ["resets 2am (Mars/Base)", "resets 2am", "resets soon", "resets 13pm (UTC)", "resets 2:75am (UTC)", "resets Foo 3, 2am (UTC)", ""]) expect(resetAt(text, at)).toBeUndefined();
});

test("resetAt takes the second of an hour the clocks repeat when the first is past", () => {
  const until = Date.parse("2026-11-01T06:30:00Z");
  expect(resetAt("resets 1:30am (America/New_York)", Date.parse("2026-11-01T05:45:00Z"))).toBe(until);
  expect(resetAt("resets 1:30am (America/New_York)", Date.parse("2026-11-01T06:35:00Z"))).toBe(Date.parse("2026-11-01T06:35:00Z"));
  expect(resetAt("resets 1:30am (America/New_York)", Date.parse("2026-11-01T06:45:00Z"))).toBe(Date.parse("2026-11-02T06:30:00Z"));
});

const wait = (zone: string, at: string, when: string, again = "") => withEnv({ TZ: zone }, async () => claude(claudeNotice(at, `Usage limit reached${again} · set to continue automatically ${when}`), 0));

test.each([
  ["Asia/Singapore", "2026-12-15T17:39:00.000Z", "at 2:20am", "2026-12-15T18:20:00.000Z"],
  ["Asia/Singapore", "2026-12-15T15:30:00.000Z", "at 2am", "2026-12-15T18:00:00.000Z"],
  ["UTC", "2026-12-15T23:50:00.000Z", "at 12:05am", "2026-12-16T00:05:00.000Z"],
  ["UTC", "2026-12-15T02:20:30.000Z", "at 2:20am", "2026-12-15T02:20:30.000Z"],
  ["America/New_York", "2026-03-08T06:30:00.000Z", "at 4:10am", "2026-03-08T08:10:00.000Z"],
  ["America/New_York", "2026-11-01T04:30:00.000Z", "at 3:10am", "2026-11-01T08:10:00.000Z"],
])("Claude waiting for its usage limit reads the next host-local time after the record: %s %s %s", async (zone, at, when, until) => {
  expect(await wait(zone, at, when)).toEqual({ cause: "quota", until: Date.parse(until), waitingSince: Date.parse(at) });
});

test("Claude's wait is read when it hits the limit again, and is over at its reset record", async () => {
  expect(await wait("UTC", "2026-12-15T06:10:00.000Z", "at 9am", " again")).toEqual({ cause: "quota", until: Date.UTC(2026, 11, 15, 9), waitingSince: Date.UTC(2026, 11, 15, 6, 10) });
  expect(claude(E.claudeReset)).toBeNull();
});

test("a usage-limit wait tender cannot read is no failure: other wording, no time, a time ahead of now, older than the session, or not Claude's own record", async () => {
  for (const when of ["shortly", "when the limit resets", "at 25:00", "at 13pm", "at 2:75am", "at Dec 25, 2am", ""]) expect(await wait("UTC", "2026-12-15T06:10:00.000Z", when)).toBeUndefined();
  expect(await wait("UTC", new Date(Date.now() + 3_600_000).toISOString(), "at 2am")).toBeUndefined();
  expect(await wait("UTC", "not a date", "at 2am")).toBeUndefined();
  expect(claude(E.claudeWait, Date.parse(E.claudeWait.timestamp) + 1)).toBeUndefined();
  expect(claude({ ...E.claudeWait, content: [{ type: "text", text: E.claudeWait.content }] })).toBeUndefined();
  expect(claude({ ...E.claudeWait, subtype: "local_command" })).toBeUndefined();
  expect(claude({ type: "assistant", timestamp: E.claudeWait.timestamp, message: { content: [{ type: "text", text: E.claudeWait.content }] } })).toBeUndefined();
});
