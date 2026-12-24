import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseRepoConfig } from "../src/config/repo-config";
import { hubFile, openHubDb } from "../src/db";
import { intake, ticketId } from "../src/hub/intake-rules";
import { record } from "../src/hub/runs";
import { parseCollect } from "../src/intake-protocol";
import { INTAKE_KIND } from "../src/protocol";
import { runOperatorRule } from "../src/session/intake";
import type { Config } from "../src/types";
import { TENDER_DIR } from "../src/util";
import * as warnings from "../src/warnings";
import { SNAPSHOT_MAX, WARNINGS, warningsSnapshot } from "../src/warnings";
import { check } from "../tender";
import { spawnRun } from "../src/run";
import { config, fakeIo, fakeTracker, IN_NONO, repoFiles, root, useTempRoot } from "./helpers";

useTempRoot();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-06-01T00:00:00Z");
const parked = { code: "run_file.invalid", data: { file: "parked" } };
const iso = (t: number) => new Date(t).toISOString();

function snapshotOf(cfg: Config, now: number) {
  const db = openHubDb(hubFile(cfg));
  try {
    return warningsSnapshot(db, now, ticketId);
  } finally {
    db.close();
  }
}

function seed(cfg: Config, rows: { at: number; repo?: string; ticket?: string; data?: object; taskId?: number; host?: string }[]) {
  const db = openHubDb(hubFile(cfg));
  try {
    db.transaction(() => {
      for (const [i, r] of rows.entries()) record(db, r.at, r.host ?? "box", null, { kind: "warning", repo: r.repo ?? "acme/web", ticket: r.ticket ?? "-", data: r.data ?? { ...parked, attempt_id: null }, once: `w${i}`, taskId: r.taskId });
    })();
  } finally {
    db.close();
  }
}

function makeScript(name: string, body: string) {
  const dir = join(root, "scripts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function setup(rule: object = {}, scriptFn: (argv: string[]) => string = () => "") {
  const runs: { argv: string[]; env: Record<string, string>; snapshot?: string; allow?: string[] }[] = [];
  const { io, logs } = fakeIo(() => undefined);
  const baseRun = io.run;
  io.run = (argv, cwd, secs, opts) => {
    if (!argv.some((x) => x.includes("/script/"))) return baseRun(argv, cwd, secs, opts);
    const env = opts?.env ?? {};
    const p = argv.indexOf("--profile");
    const file = env.TENDER_WARNINGS;
    runs.push({ argv, env, snapshot: file && existsSync(file) ? readFileSync(file, "utf8") : undefined, allow: p > 0 ? JSON.parse(readFileSync(argv[p + 1]!, "utf8")).environment.allow_vars : undefined });
    return Promise.resolve({ code: 0, out: scriptFn(argv), err: "" });
  };
  const done: string[] = [];
  const { tr, calls } = fakeTracker({ done });
  tr.comments = async (t) => calls.filter((c) => c.startsWith(`comment ${t.id} `)).map((c, i) => ({ id: String(i), body: c.slice(`comment ${t.id} `.length), createdAt: "" }));
  const cfg = config({ hub: { intake: { rules: [{ name: "audit", repo: "acme/web", run: makeScript("audit.ts", "#!/bin/sh\n"), ...rule }] } } });
  const go = (now: number, dry = false) =>
    intake(cfg, { ...io, dry }, { now, only: "host:audit", tracker: () => tr, runOperator: (op, id, rechecks, state, w) => runOperatorRule(cfg, io, TENDER_DIR, op, id, rechecks, state, w) });
  return { cfg, io, logs, runs, done, go };
}

test("snapshot: 90 days of registry-checked warnings, newest first, only the registry and Q3 fields", () => {
  const cfg = config();
  const db = openHubDb(hubFile(cfg));
  db.run("INSERT INTO external_refs (task_id, system, kind, external_id, url, role, linked_at) VALUES (7, 'github', 'pr', 'acme/web#9', NULL, 'link', 0), (7, 'github', 'ticket', 'acme/web#3', 'https://x', 'origin', 0), (8, 'github', 'ticket', 'private note here', NULL, 'origin', 0), (9, 'linear', 'ticket', 'ENG-12', NULL, 'origin', 0), (10, 'github', 'ticket', 'no such repo/x#4', NULL, 'origin', 0)");
  db.close();
  seed(cfg, [
    { at: T0 - 91 * DAY },
    { at: T0 - 2 * HOUR, ticket: "T-7", taskId: 7, data: { ...parked, attempt_id: 41 }, host: "worker" },
    { at: T0 - HOUR, ticket: "gh-1", repo: "acme/api" },
    { at: T0 - 3 * HOUR, data: { code: "made.up", data: {}, attempt_id: null } },
    { at: T0 - 3 * HOUR, data: { code: "run_file.invalid", data: { file: "free text" }, attempt_id: null } },
    { at: T0 - 3 * HOUR, data: { code: "run_file.invalid", data: { file: "type", note: "free text" }, attempt_id: null } },
    { at: T0 - 4 * HOUR, data: { code: "run_file.invalid", data: { file: "type" }, attempt_id: "x", note: "free text" } },
    { at: T0 - 5 * HOUR, ticket: "T-8", taskId: 8, data: { ...parked, attempt_id: 42 } },
    { at: T0 - 6 * HOUR, ticket: "T-9", taskId: 9, data: { ...parked, attempt_id: 43 } },
    { at: T0 - 7 * HOUR, ticket: "T-10", taskId: 10, data: { ...parked, attempt_id: 44 } },
    { at: T0 - 8 * HOUR, repo: "private note here" },
    { at: T0 - 8 * HOUR, repo: "acme/../web" },
  ]);
  const snap = snapshotOf(cfg, T0);
  expect(snap).toEqual({
    since: iso(T0 - 90 * DAY),
    codes: Object.fromEntries(Object.entries(WARNINGS).map(([c, w]) => [c, { title: w.title, hint: w.hint }])),
    occurrences: [
      { code: "run_file.invalid", data: { file: "parked" }, at: iso(T0 - HOUR), repo: "acme/api", ticket: "-", attempt_id: null, host: "box" },
      { code: "run_file.invalid", data: { file: "parked" }, at: iso(T0 - 2 * HOUR), repo: "acme/web", ticket: "T-7", attempt_id: 41, host: "worker", ref: "github:acme/web#3" },
      { code: "run_file.invalid", data: { file: "type" }, at: iso(T0 - 4 * HOUR), repo: "acme/web", ticket: "-", attempt_id: null, host: "box" },
      { code: "run_file.invalid", data: { file: "parked" }, at: iso(T0 - 5 * HOUR), repo: "acme/web", ticket: "T-8", attempt_id: 42, host: "box" },
      { code: "run_file.invalid", data: { file: "parked" }, at: iso(T0 - 6 * HOUR), repo: "acme/web", ticket: "T-9", attempt_id: 43, host: "box", ref: "linear:ENG-12" },
      { code: "run_file.invalid", data: { file: "parked" }, at: iso(T0 - 7 * HOUR), repo: "acme/web", ticket: "T-10", attempt_id: 44, host: "box" },
    ],
  });
  for (const o of snap.occurrences) expect(Object.keys(o).filter((k) => !["code", "data", "at", "repo", "ticket", "attempt_id", "host", "ref"].includes(k))).toEqual([]);
});

test("snapshot: capped at SNAPSHOT_MAX newest rows with truncated, absent when everything fits", () => {
  const cfg = config();
  seed(cfg, [...Array.from({ length: 3 }, () => ({ at: T0 - 10, repo: "not a repo" })), ...Array.from({ length: SNAPSHOT_MAX }, (_, i) => ({ at: T0 - (i + 1) * 1000 }))]);
  const db = openHubDb(hubFile(cfg));
  const full = warningsSnapshot(db, T0, ticketId);
  expect(full.occurrences).toHaveLength(SNAPSHOT_MAX);
  expect("truncated" in full).toBe(false);
  record(db, T0 - 1, "box", null, { kind: "warning", repo: "acme/web", ticket: "-", data: { ...parked, attempt_id: null }, once: "newest" });
  const cut = warningsSnapshot(db, T0, ticketId);
  db.close();
  expect(cut.truncated).toBe(true);
  expect(cut.occurrences).toHaveLength(SNAPSHOT_MAX);
  expect(cut.occurrences[0]!.at).toBe(iso(T0 - 1));
  expect(cut.occurrences.at(-1)!.at).toBe(iso(T0 - (SNAPSHOT_MAX - 1) * 1000));
});

test("config: inputs is an operator-rule key naming known inputs only; a repo rule declaring it is invalid", () => {
  const run = makeScript("c.ts", "#!/bin/sh\n");
  const base = { name: "audit", repo: "acme/web", run };
  expect(config({ hub: { intake: { rules: [{ ...base, inputs: ["warnings"] }] } } }).intake?.rules?.[0]?.inputs).toEqual(["warnings"]);
  expect(config({ hub: { intake: { rules: [base] } } }).intake?.rules?.[0]).not.toHaveProperty("inputs");
  for (const inputs of [["nope"], ["warnings", "warnings"], "warnings", null]) expect(() => config({ hub: { intake: { rules: [{ ...base, inputs }] } } })).toThrow("hub.intake.rules[0] (audit).inputs: list of warnings");

  const yaml = ["intake:", "  - name: scan", "    run: .tender/intake/scan.ts", "    inputs: [warnings]"].join("\n");
  const msg = "intake[0] (scan).inputs: only an operator rule (hub.intake.rules in tender.json) takes inputs";
  expect(() => parseRepoConfig([{ name: "config.yaml", regular: true, size: yaml.length, text: yaml }])).toThrow(msg);

  const dir = join(root, "checked");
  mkdirSync(join(dir, ".tender"), { recursive: true });
  writeFileSync(join(dir, ".tender", "config.yaml"), yaml);
  const failed: string[] = [];
  expect(check(dir, () => {}, (m) => void failed.push(m))).toBe(false);
  expect(failed.join("\n")).toContain(msg);
});

test("a repo rule declaring inputs fails closed: tender intake logs why and schedules no run", async () => {
  repoFiles["config.yaml"] = ["intake:", "  - name: scan", "    run: .tender/intake/scan.ts", "    inputs: [warnings]"].join("\n");
  const cfg = config({ hub: { intake: { enabled: ["acme/web:scan"] } } });
  const { io, logs } = fakeIo(() => undefined);
  const { tr } = fakeTracker({});
  await intake(cfg, io, { now: T0, tracker: () => tr });
  expect(logs.join("\n")).toContain("inputs: only an operator rule (hub.intake.rules in tender.json) takes inputs");
  const db = openHubDb(hubFile(cfg));
  try {
    expect(db.query("SELECT id FROM tasks WHERE kind = ?").all(INTAKE_KIND)).toEqual([]);
  } finally {
    db.close();
  }
});

test("inputs: [warnings] hands collect and --recheck TENDER_WARNINGS, a file in the run dir, removed after; a dry run builds none", async () => {
  const s = setup({ inputs: ["warnings"], recheck: true, recheckAfter: "1h" }, (argv) => (argv.includes("--recheck") ? JSON.stringify({ state: "gone" }) : JSON.stringify({ key: "k1", title: "Op k1", body: "b", facts: {} })));
  seed(s.cfg, [{ at: T0 - HOUR }]);
  const spy = spyOn(warnings, "warningsSnapshot");
  try {
    await s.go(T0, true);
    expect(s.runs).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }

  await s.go(T0);
  expect(s.runs).toHaveLength(1);
  const first = s.runs[0]!;
  expect(first.env.TENDER_WARNINGS).toMatch(/\/op-audit-[^/]+\/warnings\.json$/);
  expect(first.allow).toContain("TENDER_WARNINGS");
  expect(first.argv[first.argv.indexOf(first.env.TENDER_WARNINGS!) - 1]).toBe("--read-file");
  expect(JSON.parse(first.snapshot!)).toEqual(snapshotOf(s.cfg, T0));
  expect(existsSync(first.env.TENDER_WARNINGS!)).toBe(false);

  s.done.push("gh-101");
  await s.go(T0 + 2 * HOUR);
  await s.go(T0 + 4 * HOUR);
  const recheck = s.runs.find((r) => r.argv.includes("--recheck"))!;
  expect(recheck.env.TENDER_WARNINGS).toBeDefined();
  expect(JSON.parse(recheck.snapshot!).occurrences).toHaveLength(1);
});

test("without inputs the script's env, grants and profile are as before: no TENDER_WARNINGS and no snapshot", async () => {
  const s = setup({}, () => "");
  seed(s.cfg, [{ at: T0 - HOUR }]);
  const spy = spyOn(warnings, "warningsSnapshot");
  try {
    await s.go(T0);
  } finally {
    spy.mockRestore();
  }
  expect(spy).not.toHaveBeenCalled();
  expect(s.runs).toHaveLength(1);
  const { env, argv, allow } = s.runs[0]!;
  expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "TENDER_RULE", "TENDER_STATE", "TMPDIR"]);
  expect(argv).not.toContain("--read-file");
  expect(allow).toEqual(JSON.parse(readFileSync(join(TENDER_DIR, "nono", "tender-intake.json"), "utf8")).environment.allow_vars);
});

const reader = `#!/usr/bin/env -S bun --no-env-file
import { readFileSync } from "node:fs";
const snap = JSON.parse(readFileSync(process.env.TENDER_WARNINGS!, "utf8"));
console.log(JSON.stringify({ key: "w", title: "Read warnings", body: "ok", facts: { n: snap.occurrences.length, code: snap.occurrences[0].code } }));
`;

const realIo = () => ({ run: spawnRun, fetch: (() => Promise.reject(new Error("no fetch"))) as unknown as typeof fetch, dry: false, log: () => {}, home: homedir() });

for (const sandbox of ["none", "nono"] as const)
  test.skipIf(sandbox === "nono" && (IN_NONO || process.platform !== "linux" || !Bun.which("nono")))(`a real script reads $TENDER_WARNINGS (sandbox ${sandbox})`, async () => {
    const cfg = config({ defaults: { sandbox }, hub: { intake: { rules: [{ name: "live", repo: "acme/web", run: makeScript("reader.ts", reader), inputs: ["warnings"] }] } } });
    seed(cfg, [{ at: T0 - HOUR }, { at: T0 - 2 * HOUR }]);
    const snap = JSON.stringify(snapshotOf(cfg, T0));
    const res = await runOperatorRule(cfg, realIo(), TENDER_DIR, cfg.intake!.rules![0]!, "host:acme/web:live", [], "", snap);
    expect("findings" in res, "error" in res ? res.error : "").toBe(true);
    if ("findings" in res) expect(res.findings[0]!.facts).toEqual({ n: 2, code: "run_file.invalid" });
  });

test("the docs/intake.md warnings example emits a collect-valid key for every registry code", () => {
  const snippet = readFileSync(join(import.meta.dir, "../docs/intake.md"), "utf8").split("## Building on warnings")[1]!.match(/```ts\n([\s\S]*?)```/)![1]!;
  const codes = { ...Object.fromEntries(Object.entries(WARNINGS).map(([c, w]) => [c, { title: w.title, hint: w.hint }])), "odd code_with spaces!": { title: "t", hint: "h" } };
  const at = new Date().toISOString();
  const occurrences = Object.keys(codes).flatMap((code) => [1, 2, 3].map((attempt_id) => ({ code, at, attempt_id })));
  writeFileSync(join(root, "warnings.json"), JSON.stringify({ since: at, codes, occurrences }));
  writeFileSync(join(root, "example.ts"), snippet);
  const out = Bun.spawnSync(["bun", "--no-env-file", join(root, "example.ts")], { env: { ...process.env, TENDER_WARNINGS: join(root, "warnings.json") } });
  expect(out.exitCode, out.stderr.toString()).toBe(0);
  expect(parseCollect(out.stdout.toString())).toHaveLength(Object.keys(codes).length);
});
