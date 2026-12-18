import { expect, test } from "bun:test";
import { checkWarning, WARNINGS } from "../src/warnings";

test("every registry code has closed string enums of at most 8 combinations, a title, a hint and a trust class", () => {
  for (const [code, w] of Object.entries(WARNINGS)) {
    expect(code).toMatch(/^[a-z_]+\.[a-z_]+$/);
    expect(Object.keys(w).sort()).toEqual(["data", "hint", "title", "trust"]);
    const enums: readonly (readonly string[])[] = Object.values(w.data);
    expect(enums.length).toBeGreaterThan(0);
    for (const values of enums) {
      expect(values.length).toBeGreaterThan(0);
      expect(new Set(values).size).toBe(values.length);
    }
    expect(enums.reduce((n, values) => n * values.length, 1)).toBeLessThanOrEqual(8);
    expect(w.title.length).toBeGreaterThan(0);
    expect(w.hint.length).toBeGreaterThan(0);
    expect(w.trust).toBe("trusted");
  }
});

test("checkWarning accepts each registered value and answers the code with its data", () => {
  for (const file of WARNINGS["run_file.invalid"].data.file) expect(checkWarning({ code: "run_file.invalid", data: { file } })).toEqual({ code: "run_file.invalid", data: { file } });
});

test("checkWarning refuses an unknown or inherited code, a missing or extra key, an off-enum value and a non-object", () => {
  const bad: unknown[] = [
    undefined,
    null,
    "run_file.invalid",
    [],
    {},
    { code: "nope", data: {} },
    { code: "__proto__", data: {} },
    { code: "constructor", data: {} },
    { code: "toString", data: {} },
    { code: 1, data: { file: "parked" } },
    { code: "run_file.invalid" },
    { code: "run_file.invalid", data: [] },
    { code: "run_file.invalid", data: "parked" },
    { code: "run_file.invalid", data: {} },
    { code: "run_file.invalid", data: { file: "other" } },
    { code: "run_file.invalid", data: { file: 1 } },
    { code: "run_file.invalid", data: { file: "parked", path: "/etc/passwd" } },
    { code: "run_file.invalid", data: { file: "parked", constructor: "x" } },
    { code: "run_file.invalid", data: { file: "parked" }, note: "free text" },
    { code: "run_file.invalid", data: { file: "parked" }, attempt_id: 1 },
  ];
  for (const v of bad) expect(() => checkWarning(v), JSON.stringify(v)).toThrow();
});
