import { expect, test } from "bun:test";
import { next } from "../scripts/version";

test("a breaking change bumps minor before 1.0 and major after", () => {
  expect(next("v0.3.2", ["feat!: drop v1 api"])).toBe("v0.4.0");
  expect(next("v1.3.2", ["fix(hub)!: rename route"])).toBe("v2.0.0");
  expect(next("v1.3.2", ["fix: x\n\nBREAKING CHANGE: config key renamed"])).toBe("v2.0.0");
});

test("feat bumps minor, anything else patch", () => {
  expect(next("v1.3.2", ["feat(cli): add why"])).toBe("v1.4.0");
  expect(next("v1.3.2", ["docs: typo"])).toBe("v1.3.3");
  expect(next("v1.3.2", ["feat/tender v2 supabase (#69)"])).toBe("v1.3.3");
});

test("several commits take the highest bump", () => {
  expect(next("v0.0.0", ["docs: a", "feat: b", "fix: c"])).toBe("v0.1.0");
  expect(next("v1.0.0", ["docs: a", "feat!: b", "feat: c"])).toBe("v2.0.0");
});

test("no commits give no version", () => {
  expect(next("v1.0.0", [])).toBe("");
});
