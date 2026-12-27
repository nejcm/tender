import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bench, parseBench, report, SCENARIOS, spread } from "../scripts/bench-hub";

test("arguments are strict and default to the recorded run", () => {
  expect(parseBench([])).toEqual({ workers: [10, 50, 200], scenarios: [...SCENARIOS], minutes: 8, seed: 1 });
  expect(parseBench(["--workers", "2,4", "--scenario", "burst", "--minutes", "3", "--seed", "7"])).toEqual({ workers: [2, 4], scenarios: ["burst"], minutes: 3, seed: 7 });
  for (const bad of [["--workers", "0"], ["--workers", "2,"], ["--workers"], ["--minutes", "1"], ["--minutes", "2.5"], ["--seed", "-1"], ["--scenario", "nope"], ["--scenario"], ["--fast", "1"]]) expect(() => parseBench(bad)).toThrow(bad[0]);
});

test("a spread is made of recorded samples", () => {
  expect(spread([5, 1, 3, 2, 4])).toEqual({ n: 5, p50: 3, p95: 5, p99: 5, max: 5 });
  expect(spread([])).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null });
});

test("two workers claim, renew, report and ack against a real hub, with no task granted twice", async () => {
  const [run] = await bench({
    workers: [2],
    scenarios: ["backlog"],
    ms: 5000,
    seed: 1,
    hub: [process.execPath, "--no-env-file", join(import.meta.dir, "..", "tender.ts")],
    tmp: tmpdir(),
    workersTmp: tmpdir(),
    pace: { poll: 1500, renew: 1000, observe: 2000, sample: 200, scaler: 500, offset: 200, session: [1000, 2500], history: 20 },
  });
  if (!run || !("raw" in run)) throw new Error(JSON.stringify(run));
  expect(run.doubles).toEqual([]);
  expect(run.unexpected).toEqual([]);
  expect(run.missedRenewals).toBe(0);
  const attempts = run.raw.grants.map((g) => g.attempt);
  expect(attempts.length).toBeGreaterThan(2);
  expect(new Set(attempts).size).toBe(attempts.length);
  expect(new Set(run.raw.grants.map((g) => g.worker)).size).toBe(2);
  expect(run.renewals).toBeGreaterThan(0);
  expect(run.reports).toBeGreaterThan(0);
  expect(run.routes["POST /v1/ack"]?.n).toBeGreaterThan(0);
  expect(run.raw.hub.length).toBeGreaterThan(0);
  expect(report({ cpu: "", ramGb: 1, os: "", bun: "", fdLimit: 1, proxy: "none", store: "" }, { minutes: 1, seed: 1 }, [run, { ok: false, scenario: "idle", workers: 2, failed: "hub exited with 1" }])).toContain("| idle | 2 | failed: hub exited with 1 |");
}, 30_000);
