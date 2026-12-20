import { expect, test } from "bun:test";
import { AGENTS } from "../src/agents";
import { resetAt } from "../src/agents/failure";
import { PROVIDER_ERRORS as E } from "./helpers";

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

test("Codex keys on codex_error_info alone: a usage limit resets when the turn's last token_count says", () => {
  const resets = Date.parse("2026-12-15T09:00:00Z") / 1000;
  expect(codex(E.codexQuota, [E.codexTokens(resets)])).toEqual({ cause: "quota", until: resets * 1000 });
  expect(codex(E.codexQuota, [E.codexTokens(resets, 60)])).toEqual({ cause: "quota", until: (resets + 86_400) * 1000 });
  expect(codex(E.codexQuota, [E.live.codexNetwork, E.codexTokens(resets)])).toEqual({ cause: "quota", until: undefined });
  expect(codex(E.codexQuota)).toEqual({ cause: "quota", until: undefined });
  expect(codex(E.codexRateLimit)).toEqual({ cause: "rate_limit" });
  expect(codex(E.codexContext)).toEqual({ cause: "context" });
  expect(codex(E.codexStream)).toBeUndefined();
  expect(codex(E.codexRetries)).toBeUndefined();
  expect(codex({ ...E.live.codexNetwork, payload: { ...E.live.codexNetwork.payload, error: { message: "usage_limit_exceeded: Connection failed", codex_error_info: "other" } } })).toBeUndefined();
  expect(codex({ ...E.live.codexNetwork, payload: { ...E.live.codexNetwork.payload, error: null } })).toBeUndefined();
  expect(codex({ ...E.codexStream, payload: { ...E.codexStream.payload, error: { message: "x", codex_error_info: "constructor" } } })).toBeUndefined();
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
