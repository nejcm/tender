import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bench, judge, parseBench, report, SCENARIOS, spread } from "../scripts/bench-hub";
import { openHubDb } from "../src/db";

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
    pace: { poll: 1500, renew: 1000, observe: 2000, sample: 200, scaler: 500, offset: 200, session: [1000, 2500], launch: [50, 200], slowLaunch: 1500, history: 20 },
  });
  if (!run || !("raw" in run)) throw new Error(JSON.stringify(run));
  expect({ ok: run.ok, invalid: run.invalid, doubles: run.doubles }).toEqual({ ok: true, invalid: undefined, doubles: [] });
  expect(run.unexpected).toEqual([]);
  expect(run.missedRenewals).toBe(0);
  const tasks = run.raw.grants.map((g) => g.task);
  expect(tasks.length).toBeGreaterThan(2);
  expect(new Set(tasks).size).toBe(tasks.length);
  expect(new Set(run.raw.grants.map((g) => g.worker)).size).toBe(2);
  expect(run.renewals).toBeGreaterThan(0);
  expect(run.reports).toBeGreaterThan(0);
  expect(run.routes["POST /v1/ack"]?.n).toBeGreaterThan(0);
  expect(run.routes["GET /v1/feed (events)"]?.max).toBeGreaterThan(0);
  expect(run.raw.hub.length).toBeGreaterThan(0);
  expect(report({ cpu: "", ramGb: 1, os: "", bun: "", fdLimit: 1, proxy: "none", store: "" }, { minutes: 1, seed: 1 }, [run, { ok: false, scenario: "idle", workers: 2, failed: "hub exited with 1" }])).toContain("| idle | 2 | failed: hub exited with 1 |");

  const file = join(mkdtempSync(join(tmpdir(), "tender-bench-judge-")), "hub.db");
  try {
    const db = openHubDb(file);
    const lapsed = db.query("INSERT INTO attempts (task_id, fence, agent_id, started_at, ended_at, end_reason) VALUES (1, 1, 1, 0, 210000, 'never_started')");
    db.run("PRAGMA foreign_keys = OFF");
    lapsed.run();
    db.run("INSERT INTO events (at, host, repo, ticket, kind, subject_type, subject_id, data) VALUES (?, '', '', '', 'task.created', 'task', 1, '{}')", [new Date(50).toISOString()]);
    db.close();
    const verdict = (more: object) => judge({ ...run.raw, grants: [], failures: [], ...more }, file, { who: [], samples: [] });
    expect(verdict({})).toMatchObject({ ok: true, missedRenewals: 1 });
    expect(verdict({}).leases.longestHeldMs).toBe(null);
    const grant = (task: string, at: number) => ({ task, attempt: at, worker: "w0", group: "all", due: 0, at });
    const tracked = (tickets: number) =>
      judge({ ...run.raw, failures: [], begin: 0, end: 60_000, grants: [grant("T-1", 5000), grant("T-1", 9000), grant("T-2", 60_000)] }, file, { who: [{ name: "w0", group: "all" }], samples: [], tracker: { latencyMs: 0, perMinute: 0 }, plane: { readyAt: 0, requests: 0, throttled: 0, commentReads: 0 }, tickets });
    expect(tracked(1).tracker).toMatchObject({ limit: "backlog ran dry after 60 s", readyToGrantMs: { n: 2, p50: 5000, max: 60_000 }, firstListedMs: null });
    const text = report({ cpu: "", ramGb: 1, os: "", bun: "", fdLimit: 1, proxy: "none", store: "" }, { minutes: 1, seed: 1 }, [{ ...tracked(3), scenario: "tracker", workers: 1, seeded: { history: 0, waiting: 0 }, loadavgBefore: 0 }]);
    expect(text).toContain("| 2 of 3 | 2 | 60 / over 60 / over 60 |");
    expect(text).not.toContain("### Dispatch");
    const burst = judge({ ...run.raw, failures: [], begin: 0, end: 300, grants: [grant("T-1", 90), grant("T-1", 150), grant("T-1", 260)], feed: [[50, 90], [50, 150], [50, 260]] }, file, { who: [{ name: "w0", group: "all" }], samples: [], outage: { down: 80, queued: 100, up: 200, added: 1 } });
    expect([burst.raw.taskWait, burst.afterOutageMs?.n, burst.feedLagMs.max]).toEqual([[40, 0, 60], 2, 60]);
    expect(verdict({ doubles: ["T-1"] }).ok).toBe(false);
    expect(verdict({ failures: [{ at: 0, route: "runner loop", status: 0, code: "boom" }] })).toMatchObject({ ok: false, invalid: "1 simulated workers crashed: boom" });
  } finally {
    rmSync(dirname(file), { recursive: true, force: true });
  }
}, 30_000);
