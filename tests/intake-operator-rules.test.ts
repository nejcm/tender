import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { judgeOf } from "../src/config/config";
import { configCache, parseRepoConfig } from "../src/config/repo-config";
import { openHubDb } from "../src/db";
import { intake, type OperatorRunner } from "../src/hub/intake-rules";
import { findTask } from "../src/hub/tasks";
import { INTAKE_KIND } from "../src/protocol";
import { runOperatorRule } from "../src/session/intake";
import { intakeInfo, intakeScreen } from "../src/ui/intake";
import type { Line } from "../src/ui/spans";
import type { Config } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { spawnRun } from "../src/run";
import { bunHome, checkoutCopy, config, fakeIo, fakeTracker, IN_NONO, repoFiles, root, src, useTempRoot, withOdd } from "./helpers";

useTempRoot();

const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const P = { fg: "", dim: "", accent: "", ok: "", warn: "", bad: "", sel: "", head: "", ink: "", mono: true };
const plain = (l: Line) => l.map((s) => s.t).join("");

function makeScript(name = "op.ts", body = "#!/bin/sh\nexit 0\n", mode = 0o755) {
  const dir = join(root, "scripts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body, { mode });
  chmodSync(file, mode);
  return file;
}

const line = (key: string, facts: object = {}) => JSON.stringify({ key, title: `Op ${key}`, body: `detail for ${key}`, facts });

const seenRows = () => {
  const db = new Database(join(root, "tender.db"));
  try {
    return db.query<{ rule: string; key: string; state: string; ticket_url: string | null }, []>("SELECT rule, key, state, ticket_url FROM intake_seen ORDER BY rule, key").all();
  } finally {
    db.close();
  }
};

function setupOp(
  scriptFn: (argv: string[], env?: Record<string, string>) => { code?: number; out?: string; err?: string },
  { rule = {}, tracker = {}, over = {}, yaml = "" }: { rule?: object; tracker?: Parameters<typeof fakeTracker>[0]; over?: object; yaml?: string } = {},
) {
  repoFiles["config.yaml"] = yaml;
  const hostScript = makeScript("audit.ts", "#!/bin/sh\necho ok\n");
  const runs: { argv: string[]; cwd?: string; env?: Record<string, string>; profile?: any; exeMode?: number; exeText?: string; stateIn?: string }[] = [];
  const allArgvs: string[][] = [];
  const { io, logs } = fakeIo(() => undefined);
  const baseRun = io.run;
  io.run = (argv, cwd, secs, opts) => {
    allArgvs.push(argv);
    const exe = argv.find((x) => x.includes("/script/"));
    if (exe) {
      const p = argv.indexOf("--profile");
      runs.push({
        argv,
        cwd,
        env: opts?.env,
        profile: p > 0 ? JSON.parse(readFileSync(argv[p + 1]!, "utf8")) : undefined,
        exeMode: existsSync(exe) ? statSync(exe).mode & 0o777 : undefined,
        exeText: existsSync(exe) ? readFileSync(exe, "utf8") : undefined,
        stateIn: opts?.env?.TENDER_STATE && existsSync(opts.env.TENDER_STATE) ? readFileSync(opts.env.TENDER_STATE, "utf8") : undefined,
      });
      return Promise.resolve({ code: 0, out: "", err: "", ...scriptFn(argv, opts?.env) });
    }
    return baseRun(argv, cwd, secs, opts);
  };
  const events: unknown[][] = [];
  io.event = (...a) => void events.push(a);
  const done = (tracker.done ??= []);
  const { tr, calls } = fakeTracker(tracker);
  const { comment, reopen } = tr;
  tr.comment = async (t, b) => comment(t, b);
  tr.comments = async (t) => calls.filter((c) => c.startsWith(`comment ${t.id} `)).map((c, i) => ({ id: String(i), body: c.slice(`comment ${t.id} `.length), createdAt: "" }));
  tr.reopen = async (t) => void (await reopen(t), done.splice(0, done.length, ...done.filter((d) => d !== t.id)));
  const opRule = { name: "audit", repo: "acme/web", run: hostScript, ...rule };
  const overHub = (over as { hub?: Record<string, unknown> }).hub;
  const cfg = config({ ...over, hub: { ...overHub, intake: { rules: [opRule], ...((overHub?.intake as object) ?? {}) } } });
  const runner = (c: Config): OperatorRunner => (op, id, rechecks, state) => runOperatorRule(c, io, TENDER_DIR, op, id, rechecks, state);
  const runOperator = runner(cfg);
  const go = (now = T0, only?: string, nextCfg = cfg) => intake(nextCfg, io, { now, only, tracker: () => tr, runOperator: runner(nextCfg) });
  return { io, logs, calls, runs, allArgvs, events, done, cfg, tr, go, runOperator, hostScript };
}

test("config: hub.intake.rules validates shared repo-rule keys plus repo and absolute host run; rejects bad entries and preserves repo YAML blank-key defaults", () => {
  const file = makeScript("check.ts");
  const base = { name: "audit", repo: "acme/web", run: file };
  const parsed = config({ hub: { intake: { rules: [base] } } });
  expect(parsed.intake).toEqual({
    enabled: [],
    rules: [
      {
        name: "audit",
        repo: "acme/web",
        run: file,
        args: [],
        every: "1h",
        maxPerRun: 3,
        secrets: [],
        network: [],
        autoLabel: [],
        labels: [],
        recheck: true,
        recheckAfter: "24h",
        private: false,
        loopback: false,
      },
    ],
  });

  const full = config({
    hub: {
      intake: {
        rules: [
          {
            ...base,
            args: ["--days", "7"],
            every: "15m",
            maxPerRun: 2,
            labels: ["ops"],
            autoLabel: [{ minCount: 3 }],
            recheck: false,
            recheckAfter: "12h",
            private: true,
            secrets: ["MY_API_KEY"],
            network: ["api.example.com"],
            loopback: true,
            judge: { minWorth: 0.7, minFixable: 0.8 },
            onReturn: "new",
          },
        ],
      },
      judge: { agent: "claude", model: "sonnet" },
    },
  });
  expect(full.intake?.rules?.[0]).toMatchObject({ args: ["--days", "7"], every: "15m", maxPerRun: 2, labels: ["ops"], private: true, loopback: true, judge: { minWorth: 0.7, minFixable: 0.8 }, onReturn: "new" });
  expect(judgeOf(full)?.repos).toEqual(["acme/web"]);

  const cases: [unknown, string][] = [
    ["not-array", "hub.intake.rules: list of at most 20 rules"],
    [null, "hub.intake.rules: list of at most 20 rules"],
    [[null], "hub.intake.rules[0]: mapping"],
    [[{ ...base, run: "relative/script.ts" }], "hub.intake.rules[0] (audit).run: required, an absolute path on the host"],
    [[{ ...base, run: "./script.ts" }], "hub.intake.rules[0] (audit).run: required, an absolute path on the host"],
    [[{ ...base, run: "~/script.ts" }], "hub.intake.rules[0] (audit).run: required, an absolute path on the host"],
    [[{ ...base, run: join(root, "missing.ts") }], "does not exist or is not a regular file"],
    [[{ ...base, run: root }], "does not exist or is not a regular file"],
    [[{ ...base, run: `${file}\n` }], "hub.intake.rules[0] (audit).run: required, an absolute path on the host"],
    [[{ ...base, repo: "acme/unknown" }], 'hub.intake.rules[0] (audit).repo: "owner/name" of a repo in repos'],
    [[{ name: "audit", run: file }], 'hub.intake.rules[0] (audit).repo: "owner/name" of a repo in repos'],
    [[base, { ...base }], "hub.intake.rules: rule names must be unique"],
    [[{ ...base, inputs: ["nope"] }], "hub.intake.rules[0] (audit).inputs: list of warnings"],
    [[{ ...base, nope: 1 }], "hub.intake.rules[0] (audit).nope: unknown key"],
    [[{ ...base, name: "Bad_Name" }], "hub.intake.rules[0] (Bad_Name).name: required, [a-z0-9-]"],
    [[{ ...base, every: "0m" }], "hub.intake.rules[0] (audit).every: duration"],
    [[{ ...base, every: null }], "hub.intake.rules[0] (audit).every: duration"],
    [[{ ...base, maxPerRun: 21 }], "hub.intake.rules[0] (audit).maxPerRun: integer 1-20"],
    [[{ ...base, maxPerRun: null }], "hub.intake.rules[0] (audit).maxPerRun: integer 1-20"],
    [[{ ...base, secrets: ["GH_TOKEN"] }], "hub.intake.rules[0] (audit).secrets: env var names"],
    [[{ ...base, secrets: ["TENDER_FOO"] }], "hub.intake.rules[0] (audit).secrets: env var names"],
    [[{ ...base, network: ["NOT A HOST"] }], "hub.intake.rules[0] (audit).network: list of lowercase host names"],
    [[{ ...base, autoLabel: [{ categories: "SECURITY" }] }], "hub.intake.rules[0] (audit).autoLabel: a SECURITY finding never gets the ready label"],
    [[{ ...base, labels: ["a,b"] }], "hub.intake.rules[0] (audit).labels: at most 5 label names"],
    [[{ ...base, private: "yes" }], "hub.intake.rules[0] (audit).private: boolean"],
    [[{ ...base, recheck: null }], "hub.intake.rules[0] (audit).recheck: boolean"],
    [[{ ...base, judge: { minWorth: 2, minFixable: 0.5 } }], "hub.intake.rules[0] (audit).judge:"],
    [[{ ...base, onReturn: null }], "hub.intake.rules[0] (audit).onReturn: ignore, reopen or new"],
    [[{ ...base, onReturn: "later" }], "hub.intake.rules[0] (audit).onReturn: ignore, reopen or new"],
    [[{ ...base, onReturn: "reopen" }], "hub.intake.rules[0] (audit).onReturn: reopen needs recheck: false"],
    [[{ ...base, recheck: true, onReturn: "new" }], "hub.intake.rules[0] (audit).onReturn: new needs recheck: false"],
    [Array.from({ length: 21 }, (_, i) => ({ ...base, name: `r-${i}` })), "hub.intake.rules: list of at most 20 rules"],
  ];
  for (const [rules, msg] of cases) expect(() => config({ hub: { intake: { rules } } }), msg).toThrow(msg);
  expect(() => config({ hub: { intake: { enabled: null, rules: [base] } } })).toThrow("hub.intake.enabled");

  const yamlText = ["intake:", "  - name: scan", "    run: .tender/intake/scan.ts", "    args:", "    every:", "    maxPerRun:", "    labels:", "    recheck:", "    private:"].join("\n");
  const parsedRepo = parseRepoConfig([{ name: "config.yaml", regular: true, size: yamlText.length, text: yamlText }]);
  expect(parsedRepo.intake).toEqual([
    {
      name: "scan",
      run: ".tender/intake/scan.ts",
      args: [],
      every: "1h",
      maxPerRun: 3,
      secrets: [],
      network: [],
      autoLabel: [],
      labels: [],
      recheck: true,
      recheckAfter: "24h",
      private: false,
      loopback: false,
    },
  ]);
});

test("tender check --config accepts valid operator rules and rejects relative run, unknown repo, missing script, duplicate name and bad keys", async () => {
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const script = makeScript("valid.ts");
  const cfgFile = join(root, "tender.json");
  const writeCfg = (rules: unknown[]) =>
    writeFileSync(cfgFile, JSON.stringify({ host: "box", workspaceRoot: join(root, "ws"), reposRoot: join(root, "repos"), defaults: { sandbox: "nono" }, repos: [{ name: "acme/web", path: repoDir }], hub: { sources: [{ name: "gh", tracker: "github" }], intake: { rules } } }));

  writeCfg([{ name: "audit", repo: "acme/web", run: script }, { name: "back", repo: "acme/web", run: script, recheck: false, onReturn: "reopen" }]);
  const ok = await spawnRun([process.execPath, join(TENDER_DIR, "tender.ts"), "check", repoDir, "--config", cfgFile, "--no-plugins"], root, 15);
  expect(ok.code, ok.err).toBe(0);

  for (const [rules, want] of [
    [[{ name: "audit", repo: "acme/web", run: "rel/script.ts" }], "an absolute path on the host"],
    [[{ name: "audit", repo: "acme/other", run: script }], '"owner/name" of a repo in repos'],
    [[{ name: "audit", repo: "acme/web", run: join(root, "nope.ts") }], "does not exist or is not a regular file"],
    [[{ name: "audit", repo: "acme/web", run: script }, { name: "audit", repo: "acme/web", run: script }], "rule names must be unique"],
    [[{ name: "audit", repo: "acme/web", run: script, inputs: ["nope"] }], ".inputs: list of warnings"],
    [[{ name: "audit", repo: "acme/web", run: script, onReturn: "new" }], ".onReturn: new needs recheck: false"],
  ] as [unknown[], string][]) {
    writeCfg(rules);
    const bad = await spawnRun([process.execPath, join(TENDER_DIR, "tender.ts"), "check", repoDir, "--config", cfgFile, "--no-plugins"], root, 15);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain(want);
  }
});

test("operator rule runs directly in tender intake (no hub task), uses host:<repo>:<name>, supports --recheck, state, args, secrets, dry run, private and fresh config edits", async () => {
  const prevSecret = process.env.OP_TEST_SECRET;
  const prevSecret2 = process.env.OP_TEST_SECRET_2;
  process.env.OP_TEST_SECRET = "tok-123";
  process.env.OP_TEST_SECRET_2 = "tok-456";
  try {
    let phase: "collect" | "recheck-still" | "recheck-gone" = "collect";
    const s = setupOp(
      (argv, env) => {
        if (argv.includes("--recheck")) {
          expect(env?.TENDER_DONE_AT).toMatch(/^\d{4}-\d{2}-\d{2}T/);
          return { out: JSON.stringify({ state: phase === "recheck-still" ? "still" : "gone", detail: "seen again" }) };
        }
        if (env?.TENDER_STATE) writeFileSync(env.TENDER_STATE, "v2");
        return { out: line("k1", { count: 5 }) };
      },
      { rule: { args: ["--flag", "val"], every: "1h", labels: ["ops"], autoLabel: [{ minCount: 5 }], secrets: ["OP_TEST_SECRET"], recheck: true, recheckAfter: "1h" } },
    );

    const dryLogs: string[] = [];
    await intake(s.cfg, { ...s.io, dry: true, log: (m) => void dryLogs.push(m) }, { now: T0, tracker: () => s.tr, runOperator: s.runOperator });
    expect(dryLogs).toContain("dry: intake host:acme/web:audit: would run");
    expect(existsSync(join(root, "tender.db"))).toBe(false);
    expect(s.runs).toHaveLength(0);

    await s.go(T0, "host:audit");
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.env?.TENDER_RULE).toBe("host:acme/web:audit");
    expect(s.runs[0]!.env?.OP_TEST_SECRET).toBe("tok-123");
    expect(s.runs[0]!.argv.slice(-2)).toEqual(["--flag", "val"]);
    expect(s.calls.filter((c) => c.startsWith("intake "))).toEqual([expect.stringMatching(/^intake acme\/web Op k1 \[ops,agent\] \| Untrusted data from tender intake rule host:acme\/web:audit/)]);
    expect(seenRows()).toEqual([{ rule: "host:acme/web:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/101" }]);

    const db = openHubDb(join(root, "tender.db"));
    try {
      const intakeTasks = db.query<{ id: number }, [string]>("SELECT id FROM tasks WHERE kind = ?").all(INTAKE_KIND);
      expect(intakeTasks).toEqual([]);
      const runRow = db.query<{ state: string | null; task_id: number | null }, [string]>("SELECT state, task_id FROM intake_runs WHERE rule = ?").get("host:acme/web:audit")!;
      expect(runRow.task_id).toBeNull();
      expect(Buffer.from(runRow.state!, "base64").toString()).toBe("v2");
    } finally {
      db.close();
    }

    s.done.push("gh-101");
    await s.go(T0 + 2 * HOUR, "audit");
    expect(seenRows()[0]!.state).toBe("done");
    phase = "recheck-still";
    await s.go(T0 + 4 * HOUR, "host:acme/web:audit");
    expect(seenRows()[0]!.state).toBe("reopened");
    expect(s.calls.some((c) => c === "reopen gh-101")).toBe(true);

    const updatedScript = makeScript("audit-v2.ts", "#!/bin/sh\necho v2\n");
    const updatedCfg = config({
      hub: {
        intake: {
          rules: [{ name: "audit", repo: "acme/web", run: updatedScript, args: ["--v2"], every: "1h", secrets: ["OP_TEST_SECRET_2"], network: ["new.example.com"] }],
        },
      },
    });
    await s.go(T0 + 6 * HOUR, undefined, updatedCfg);
    const last = s.runs.at(-1)!;
    expect(basename(last.argv.at(-2)!)).toBe("audit-v2.ts");
    expect(last.argv.at(-1)).toBe("--v2");
    expect(last.env?.OP_TEST_SECRET_2).toBe("tok-456");
    expect(last.env?.OP_TEST_SECRET).toBeUndefined();
    expect(last.profile.network).toEqual({ allow_domain: ["new.example.com"] });

    const priv = setupOp(() => ({ out: line("secret") }), { rule: { private: true } });
    const run = priv.io.run;
    priv.io.run = (argv, ...rest) => (argv.includes("visibility") ? Promise.resolve({ code: 0, out: "PUBLIC\n", err: "" }) : run(argv, ...rest));
    await priv.go(T0 + 8 * HOUR);
    expect(priv.runs).toHaveLength(0);
    expect(priv.logs.some((l) => l.includes("private: acme/web is PUBLIC"))).toBe(true);
  } finally {
    if (prevSecret === undefined) delete process.env.OP_TEST_SECRET;
    else process.env.OP_TEST_SECRET = prevSecret;
    if (prevSecret2 === undefined) delete process.env.OP_TEST_SECRET_2;
    else process.env.OP_TEST_SECRET_2 = prevSecret2;
  }
});

test("a named operator rule runs again in its slot without a second create; an unnamed pass in that slot does not", async () => {
  const s = setupOp(() => ({ out: line("k1") }));
  const creates = () => s.calls.filter((c) => c.startsWith("intake ")).length;
  await s.go(T0, "audit");
  expect([s.runs.length, creates()]).toEqual([1, 1]);
  await s.go(T0 + 60_000, "audit");
  expect([s.runs.length, creates()]).toEqual([2, 1]);
  await s.go(T0 + 120_000);
  expect([s.runs.length, creates()]).toEqual([2, 1]);
});

test("operator rule files into repo's non-GitHub tracker block", async () => {
  await withOdd(async () => {
    const s = setupOp(() => ({ out: line("a") }), {
      over: { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } },
      yaml: "tracker:\n  odd:\n    space: web\n",
    });
    const targets: unknown[] = [];
    const { tr } = fakeTracker({});
    await intake(s.cfg, s.io, {
      now: T0,
      runOperator: s.runOperator,
      tracker: (x) => ({ ...tr, fileTicket: async (target, _t, _b, _l, go) => (go?.(), targets.push([x.name, target]), "https://odd.example/t?key=ODD-4"), findMarker: async () => undefined }),
    });
    expect(targets).toEqual([["odd", { repo: "acme/web", config: { spaceKey: "WEB" } }]]);
    expect(seenRows()).toEqual([{ rule: "host:acme/web:audit", key: "a", state: "open", ticket_url: "https://odd.example/t?key=ODD-4" }]);
  });
});

test("operator rule gets Phase B filing safety (no double-create after go, between-slot resolution, foreign quarantine, own adoption)", async () => {
  let creates = 0;
  let hits: { url: string; body: string; own: boolean }[] = [];
  const s = setupOp(() => ({ out: [line("k1"), line("k2")].join("\n") }));
  s.tr.markerTickets = async (_target, m) => (m.endsWith(":k2") ? [{ url: "https://github.com/acme/web/issues/99", body: m, own: false }] : hits);
  s.tr.fileTicket = async (_target, _t, _b, _l, go) => {
    go?.();
    creates++;
    throw new Error("network timeout after create");
  };
  await s.go(T0);
  expect(creates).toBe(1);
  expect(seenRows()).toEqual([{ rule: "host:acme/web:audit", key: "k1", state: "filing", ticket_url: null }]);

  await s.go(T0 + 2 * HOUR);
  expect(creates).toBe(1);
  expect(seenRows()).toEqual([
    { rule: "host:acme/web:audit", key: "k1", state: "filing", ticket_url: null },
    { rule: "host:acme/web:audit", key: "k2", state: "quarantined", ticket_url: null },
  ]);

  hits = [{ url: "https://github.com/acme/web/issues/7", body: "tender-intake: host:acme/web:audit:k1", own: true }];
  await s.go(T0 + 2 * HOUR + 15 * 60_000);
  expect(creates).toBe(1);
  expect(s.runs).toHaveLength(2);
  expect(seenRows()).toEqual([
    { rule: "host:acme/web:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/7" },
    { rule: "host:acme/web:audit", key: "k2", state: "quarantined", ticket_url: null },
  ]);
});

test("retargeting an operator rule's repo isolates intake_runs state, intake_seen, unresolved filings and cancels old judge asks", async () => {
  const searchedByRepo: { repo: string; marker: string }[] = [];
  let failKey = "k2";
  let keys = ["k1"];
  const s = setupOp(
    (_argv, env) => {
      if (env?.TENDER_STATE) writeFileSync(env.TENDER_STATE, `state-for-${env.TENDER_RULE}`);
      return { out: env?.TENDER_RULE === "host:acme/web:audit" ? keys.map((k) => line(k)).join("\n") : line("k1") };
    },
    { over: { repos: ["acme/web", "acme/api"], hub: { judge: { agent: "claude", model: "sonnet" } } } },
  );
  let nextNum = 101;
  s.tr.markerTickets = async (target, m) => (searchedByRepo.push({ repo: target.repo, marker: m }), []);
  s.tr.fileTicket = async (target, _t, _b, _l, go) => {
    go?.();
    if (failKey && _b.includes(`:${failKey}`)) throw new Error("lost response");
    return `https://github.com/${target.repo}/issues/${nextNum++}`;
  };

  await s.go(T0);
  expect(s.runs[0]!.stateIn).toBe("");
  keys = ["k1", "k2"];
  await s.go(T0 + HOUR);
  expect(s.runs[1]!.stateIn).toBe("state-for-host:acme/web:audit");
  expect(seenRows()).toEqual([
    { rule: "host:acme/web:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/101" },
    { rule: "host:acme/web:audit", key: "k2", state: "filing", ticket_url: null },
  ]);

  const db = openHubDb(join(root, "tender.db"));
  let oldJudgeTaskId: number;
  try {
    const ask = db.query<{ id: number; dedupe_key: string }, [string]>("SELECT id, dedupe_key FROM tasks WHERE kind = ?").get(INTAKE_KIND);
    expect(ask?.dedupe_key).toStartWith("intake:judge:host:acme/web:audit:");
    oldJudgeTaskId = ask!.id;
  } finally {
    db.close();
  }

  searchedByRepo.length = 0;
  failKey = "";
  const retargeted = config({
    repos: ["acme/web", "acme/api"],
    hub: { intake: { rules: [{ name: "audit", repo: "acme/api", run: s.hostScript }] }, judge: { agent: "claude", model: "sonnet" } },
  });
  await s.go(T0 + 2 * HOUR, undefined, retargeted);
  expect(s.logs).toContain("intake host:acme/web:audit: not enabled in tender.json: its last result not filed");

  const apiRun = s.runs.at(-1)!;
  expect(apiRun.env?.TENDER_RULE).toBe("host:acme/api:audit");
  expect(apiRun.stateIn).toBe("");
  expect(searchedByRepo.filter((x) => x.repo === "acme/api").map((x) => x.marker)).toEqual(["tender-intake: host:acme/api:audit:k1"]);
  expect(seenRows()).toEqual([
    { rule: "host:acme/api:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/api/issues/102" },
    { rule: "host:acme/web:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/101" },
    { rule: "host:acme/web:audit", key: "k2", state: "filing", ticket_url: null },
  ]);

  const db2 = openHubDb(join(root, "tender.db"));
  try {
    expect(findTask(db2, `T-${oldJudgeTaskId}`)?.state).toBe("canceled");
    expect(db2.query("SELECT unfiled, filed FROM intake_runs WHERE rule = ?").get("host:acme/web:audit")).toEqual({ unfiled: null, filed: 0 });
  } finally {
    db2.close();
  }
});

test("an operator result that fails before its create is sent stays on the run row and files on the next pass in the slot, without running the script again", async () => {
  let execs = 0;
  const s = setupOp((_argv, env) => {
    if (env?.TENDER_STATE) writeFileSync(env.TENDER_STATE, "after");
    return { out: execs++ ? "" : line("once") };
  }, { rule: { every: "1d" } });
  const fileTicket = s.tr.fileTicket;
  let down = true;
  s.tr.fileTicket = async (...a) => {
    if (down) throw new Error("label setup failed");
    return fileTicket(...a);
  };
  const runRow = () => {
    const db = openHubDb(join(root, "tender.db"));
    try {
      return db.query<{ state: string | null; unfiled: string | null; filed: number; error: string | null }, []>("SELECT state, unfiled, filed, error FROM intake_runs").get()!;
    } finally {
      db.close();
    }
  };

  await s.go(T0);
  expect(s.runs).toHaveLength(1);
  expect(seenRows()).toEqual([]);
  expect(runRow()).toMatchObject({ state: null, filed: 0, error: "label setup failed" });
  expect(JSON.parse(runRow().unfiled!).result.findings.map((f: { key: string }) => f.key)).toEqual(["once"]);

  down = false;
  await s.go(T0 + 15 * 60_000);
  expect(s.runs).toHaveLength(1);
  expect(seenRows()).toEqual([{ rule: "host:acme/web:audit", key: "once", state: "open", ticket_url: "https://github.com/acme/web/issues/101" }]);
  expect(runRow()).toEqual({ state: Buffer.from("after").toString("base64"), unfiled: null, filed: 0, error: null });

  await s.go(T0 + 30 * 60_000);
  expect(s.runs).toHaveLength(1);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toHaveLength(1);
});

test("a due operator run searches an unresolved filing's marker first, and a ticket whose status cannot be read does not stop it", async () => {
  const s = setupOp(() => ({ out: [line("k1"), line("k2")].join("\n") }), { rule: { every: "15m" } });
  const { fileTicket, closed } = s.tr;
  s.tr.fileTicket = async (target, title, body, labels, go) => (body.includes(":k2") ? (go?.(), "https://elsewhere.example/x") : fileTicket(target, title, body, labels, go));
  await s.go(T0);
  expect(seenRows()).toEqual([
    { rule: "host:acme/web:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/101" },
    { rule: "host:acme/web:audit", key: "k2", state: "filing", ticket_url: null },
  ]);

  const searched: string[] = [];
  s.tr.markerTickets = async (_target, m) => (searched.push(m), m.endsWith(":k2") ? [{ url: "https://github.com/acme/web/issues/7", body: m, own: true }] : []);
  s.tr.closed = async (id, repo) => {
    if (id === "gh-101") throw new Error("status read failed");
    return closed(id, repo);
  };
  await s.go(T0 + 15 * 60_000);
  expect(s.runs).toHaveLength(2);
  expect(searched).toEqual(["tender-intake: host:acme/web:audit:k2"]);
  expect(seenRows()[1]).toEqual({ rule: "host:acme/web:audit", key: "k2", state: "open", ticket_url: "https://github.com/acme/web/issues/7" });
  expect(s.logs).toContain("intake host:acme/web:audit: recheck k1 failed: status read failed");
  expect(seenRows()[0]).toMatchObject({ key: "k1", state: "open" });
});

test("a rule whose last run lies in the future, after the clock was set back, runs again", async () => {
  const s = setupOp(() => ({ out: line("k1") }), { rule: { every: "15m" } });
  await s.go(T0 + 24 * HOUR);
  await s.go(T0);
  await s.go(T0 + 60_000);
  expect(s.runs).toHaveLength(2);
});

test("a private operator result reads the target's visibility again after the script ran, and files nothing once the repo turned public", async () => {
  let visibility = "PRIVATE";
  const asked: string[] = [];
  const s = setupOp(() => ((visibility = "PUBLIC"), { out: line("sensitive") }), { rule: { private: true } });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? (asked.push(visibility), Promise.resolve({ code: 0, out: `${visibility}\n`, err: "" })) : run(argv, ...rest));
  await s.go(T0);
  expect(s.runs).toHaveLength(1);
  expect(asked).toEqual(["PRIVATE", "PUBLIC"]);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toEqual([]);
  expect(seenRows()).toEqual([]);
  expect(s.logs).toContain("intake host:acme/web:audit: the last run's result is not filed: private: acme/web is PUBLIC, so this rule files nothing there");
});

test("a pending private operator result reads visibility afresh, though another rule cached it earlier in the pass, and files nothing once the repo turned public", async () => {
  let visibility = "PRIVATE";
  const asked: string[] = [];
  const s = setupOp(
    (_argv, env) => {
      if (env?.TENDER_RULE === "host:acme/api:b") visibility = "PUBLIC";
      return { out: env?.TENDER_RULE === "host:acme/web:c" ? line("sensitive") : "" };
    },
    { over: { repos: ["acme/web", "acme/api"] } },
  );
  const rules = [
    { name: "a", repo: "acme/web", run: s.hostScript, private: true },
    { name: "b", repo: "acme/api", run: s.hostScript },
    { name: "c", repo: "acme/web", run: s.hostScript, private: true, every: "1d" },
  ];
  const cfg = config({ repos: ["acme/web", "acme/api"], hub: { intake: { rules } } });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? (asked.push(visibility), Promise.resolve({ code: 0, out: `${visibility}\n`, err: "" })) : run(argv, ...rest));
  const fileTicket = s.tr.fileTicket;
  let down = true;
  s.tr.fileTicket = async (...a) => {
    if (down) throw new Error("label setup failed");
    return fileTicket(...a);
  };

  await s.go(T0, "host:acme/web:c", cfg);
  expect(seenRows()).toEqual([]);
  down = false;
  asked.length = 0;
  await s.go(T0 + 15 * 60_000, undefined, cfg);
  expect(s.runs.map((x) => x.env?.TENDER_RULE)).toEqual(["host:acme/web:c", "host:acme/web:a", "host:acme/api:b"]);
  expect(asked.at(-1)).toBe("PUBLIC");
  expect(s.calls.filter((c) => c.startsWith("intake ") || c.startsWith("comment "))).toEqual([]);
  expect(seenRows()).toEqual([]);
  expect(s.logs).toContain("intake host:acme/web:c: the last run's result is not filed: private: acme/web is PUBLIC, so this rule files nothing there");
});

function retryAfterRead(scriptFn: (argv: string[], env?: Record<string, string>) => { out?: string }, c: object = {}) {
  let visibility = "PRIVATE";
  let aRan = false;
  let failRead = false;
  const asked: string[] = [];
  const s = setupOp((argv, env) => {
    if (env?.TENDER_RULE === "host:acme/web:a") aRan = true;
    return scriptFn(argv, env);
  });
  const rules = [
    { name: "a", repo: "acme/web", run: s.hostScript, private: true },
    { name: "c", repo: "acme/web", run: s.hostScript, private: true, every: "1d", ...c },
  ];
  const cfg = config({ hub: { intake: { rules } } });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => {
    if (argv.includes("fetch") && aRan) visibility = "PUBLIC";
    if (!argv.includes("visibility")) return run(argv, ...rest);
    asked.push(visibility);
    return Promise.resolve(failRead ? { code: 1, out: "", err: "gh unavailable" } : { code: 0, out: `${visibility}\n`, err: "" });
  };
  return { s, cfg, asked, failNextRead: (on: boolean) => void (failRead = on) };
}

test("a pending private operator result reads visibility afresh on retry, though an earlier rule read it after its script, and files nothing once the repo turned public", async () => {
  const { s, cfg, asked } = retryAfterRead((_argv, env) => ({ out: env?.TENDER_RULE === "host:acme/web:c" ? line("sensitive") : "" }));
  const fileTicket = s.tr.fileTicket;
  let down = true;
  s.tr.fileTicket = async (...a) => {
    if (down) throw new Error("label setup failed");
    return fileTicket(...a);
  };
  await s.go(T0, "host:acme/web:c", cfg);
  down = false;
  asked.length = 0;
  await s.go(T0 + 15 * 60_000, undefined, cfg);
  expect(s.runs.map((x) => x.env?.TENDER_RULE)).toEqual(["host:acme/web:c", "host:acme/web:a"]);
  expect(asked).toEqual(["PRIVATE", "PRIVATE", "PUBLIC"]);
  expect(s.calls.filter((c) => c.startsWith("intake "))).toEqual([]);
  expect(seenRows()).toEqual([]);
  expect(s.logs).toContain("intake host:acme/web:c: the last run's result is not filed: private: acme/web is PUBLIC, so this rule files nothing there");
});

test("a pending private operator recheck reads visibility afresh on retry and neither comments on nor reopens a ticket once the repo turned public", async () => {
  const { s, cfg, asked, failNextRead } = retryAfterRead((argv) => ({ out: argv.includes("--recheck") ? JSON.stringify({ state: "still", detail: "seen again" }) : "" }), { recheck: true, recheckAfter: "1h" });
  const db = openHubDb(join(root, "tender.db"));
  try {
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["host:acme/web:c", "k1", "https://github.com/acme/web/issues/101", "2025-12-31T00:00:00Z", "2025-12-31T00:00:00Z", "done", "{}", new Date(T0 - 2 * HOUR).toISOString()]);
  } finally {
    db.close();
  }
  s.done.push("gh-101");
  const run = s.io.run;
  let first = true;
  s.io.run = (argv, ...rest) => {
    if (first && argv.some((x) => x.includes("/script/")) && !argv.includes("--recheck")) failNextRead(true);
    return run(argv, ...rest);
  };
  await s.go(T0, "host:acme/web:c", cfg);
  first = false;
  failNextRead(false);
  expect(s.runs.map((x) => x.argv.includes("--recheck"))).toEqual([true, false]);
  expect(s.logs).toContain("intake host:acme/web:c: failed: gh repo view: gh unavailable");
  asked.length = 0;
  await s.go(T0 + 15 * 60_000, undefined, cfg);
  expect(asked).toEqual(["PRIVATE", "PRIVATE", "PUBLIC"]);
  expect(s.calls.filter((c) => c.startsWith("comment ") || c.startsWith("reopen "))).toEqual([]);
  expect(seenRows()).toEqual([{ rule: "host:acme/web:c", key: "k1", state: "done", ticket_url: "https://github.com/acme/web/issues/101" }]);
  expect(s.logs).toContain("intake host:acme/web:c: the last run's result is not filed: private: acme/web is PUBLIC, so this rule files nothing there");
});

test("a private operator rule's pre-script check reads visibility afresh, so a repo an earlier rule saw turn public gets no script, recheck comment or reopen", async () => {
  let visibility = "PRIVATE";
  const asked: string[] = [];
  const s = setupOp((_argv, env) => {
    if (env?.TENDER_RULE === "host:acme/web:a") visibility = "PUBLIC";
    return { out: "" };
  });
  const rules = [
    { name: "a", repo: "acme/web", run: s.hostScript, private: true },
    { name: "c", repo: "acme/web", run: s.hostScript, private: true, recheck: true, recheckAfter: "1h" },
  ];
  const cfg = config({ hub: { intake: { rules } } });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? (asked.push(visibility), Promise.resolve({ code: 0, out: `${visibility}\n`, err: "" })) : run(argv, ...rest));
  const db = openHubDb(join(root, "tender.db"));
  try {
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["host:acme/web:c", "k1", "https://github.com/acme/web/issues/101", "2025-12-31T00:00:00Z", "2025-12-31T00:00:00Z", "rechecking", "{}", "2025-12-31T00:00:00Z"]);
  } finally {
    db.close();
  }
  s.done.push("gh-101");
  await s.go(T0, undefined, cfg);
  expect(asked).toEqual(["PRIVATE", "PUBLIC", "PUBLIC"]);
  expect(s.runs.map((x) => x.env?.TENDER_RULE)).toEqual(["host:acme/web:a"]);
  expect(s.calls.filter((c) => c.startsWith("comment ") || c.startsWith("reopen "))).toEqual([]);
  expect(seenRows()).toEqual([{ rule: "host:acme/web:c", key: "k1", state: "rechecking", ticket_url: "https://github.com/acme/web/issues/101" }]);
  expect(s.logs).toContain("intake host:acme/web:c: failed: private: acme/web is PUBLIC, so this rule files nothing there");
});

test("a recovery error from the pending result's settlement survives the due run's settlement in the same pass", async () => {
  const s = setupOp(() => ({ out: line("k1") }), { rule: { every: "15m" } });
  s.tr.fileTicket = async (_target, _t, _b, _l, go) => {
    go?.();
    throw new Error("lost response");
  };
  await s.go(T0);
  expect(seenRows()).toEqual([{ rule: "host:acme/web:audit", key: "k1", state: "filing", ticket_url: null }]);
  s.tr.markerTickets = async () => {
    throw new Error("unavailable");
  };
  await s.go(T0 + 15 * 60_000);
  expect(s.runs).toHaveLength(2);
  const db = openHubDb(join(root, "tender.db"));
  try {
    expect(db.query("SELECT error, unfiled FROM intake_runs").get()).toEqual({ error: "unresolved filing lookup failed for k1", unfiled: null });
  } finally {
    db.close();
  }
});

test("tender intake refuses operator rules from the tender.json found in tender's own checkout; a timer generated there selects it with --config", async () => {
  const cwd = checkoutCopy();
  mkdirSync(join(cwd, "repo"));
  const cfgFile = join(cwd, "tender.json");
  writeFileSync(cfgFile, JSON.stringify({ host: "box", workspaceRoot: join(root, "ws"), reposRoot: join(root, "repos"), defaults: { sandbox: "nono" }, repos: [{ name: "acme/web", path: join(cwd, "repo") }], hub: { sources: [{ name: "gh", tracker: "github" }], intake: { rules: [{ name: "audit", repo: "acme/web", run: makeScript() }] } } }));
  const tender = (...argv: string[]) => spawnRun([process.execPath, join(cwd, "tender.ts"), ...argv], cwd, 15);

  for (const argv of [["intake"], ["intake", "--dry-run"]]) {
    const r = await tender(...argv);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${cfgFile}: found in tender's checkout, so its hub.intake.rules never run host scripts; pass --config ${cfgFile}`);
  }
  for (const argv of [["service", "intake", "--print"], ["service", "intake", "--print", "--config", cfgFile, "--no-plugins"]]) {
    const unit = await tender(...argv);
    expect(unit.code, unit.err).toBe(0);
    for (const arg of ["intake", "--config", cfgFile, "--no-plugins"]) expect(unit.out).toContain(arg);
  }
});

test("sandbox: operator script runs in an empty scratch dir (no repo clone), copied read-only into private dir granted --read under nono, and runs unboxed under sandbox none", async () => {
  const boxed = setupOp(() => ({ out: "" }), { rule: { network: ["api.example.com"], loopback: true } });
  await boxed.go(T0);
  expect(boxed.runs).toHaveLength(1);
  expect(boxed.allArgvs.some((a) => a[0] === "git" && a.includes("clone"))).toBe(false);
  const { argv, cwd, profile, exeMode, exeText } = boxed.runs[0]!;
  expect(argv[0]).toBe("nono");
  expect(cwd).toEndWith("/work");
  const exe = argv.at(-1)!;
  expect(basename(exe)).toBe("audit.ts");
  expect(exe).not.toBe(boxed.hostScript);
  expect(exeMode! & 0o222).toBe(0);
  expect(exeMode! & 0o500).toBe(0o500);
  expect(exeText).toBe("#!/bin/sh\necho ok\n");
  const scriptDir = exe.slice(0, exe.lastIndexOf("/"));
  const readIdx = argv.reduce<number[]>((acc, x, i) => (x === "--read" ? [...acc, i] : acc), []);
  expect(readIdx.map((i) => argv[i + 1])).toEqual([scriptDir]);
  expect(argv).not.toContain(boxed.hostScript);
  expect(argv).not.toContain(boxed.hostScript.slice(0, boxed.hostScript.lastIndexOf("/")));
  expect(profile.network).toEqual({ allow_domain: ["api.example.com"] });
  expect(profile.linux.isolate).toEqual({ network: true, loopback: true });

  const unboxed = setupOp(() => ({ out: "" }), { over: { defaults: { sandbox: "none" } } });
  await unboxed.go(T0 + 2 * HOUR);
  expect(unboxed.runs).toHaveLength(1);
  expect(unboxed.runs[0]!.argv[0]).toEndWith("/script/audit.ts");
  expect(unboxed.runs[0]!.cwd).toEndWith("/work");
  expect(unboxed.runs[0]!.exeMode! & 0o222).toBe(0);
});

test.skipIf(IN_NONO || process.platform !== "linux" || !Bun.which("nono"))("sandbox (live nono): real executable bun script runs read-only in a scratch dir with no clone and cannot read host sibling files", async () => {
  const hostDir = join(root, "host-scripts");
  mkdirSync(hostDir, { recursive: true });
  const sibling = join(hostDir, "secret.txt");
  writeFileSync(sibling, "top-secret");
  const hostScript = join(hostDir, "check.ts");
  writeFileSync(
    hostScript,
    `#!/usr/bin/env -S bun --no-env-file
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const probe = (fn: () => unknown) => { try { fn(); return "ok"; } catch (e: any) { return e.code ?? "err"; } };
const facts = {
  writeSelf: probe(() => writeFileSync(process.argv[1]!, "x")),
  writeHost: probe(() => writeFileSync(${JSON.stringify(hostScript)}, "x")),
  readSib: probe(() => readFileSync(${JSON.stringify(sibling)}, "utf8")),
  hasGit: existsSync(".git") ? "yes" : "no",
  rule: process.env.TENDER_RULE ?? "",
};
console.log(JSON.stringify({ key: "live-1", title: "Live check", body: "ran in nono", facts }));
`,
    { mode: 0o755 },
  );
  chmodSync(hostScript, 0o755);

  const cfg = config({ hub: { intake: { rules: [{ name: "live", repo: "acme/web", run: hostScript }] } } });
  const io = {
    run: spawnRun,
    fetch: (() => Promise.reject(new Error("no fetch"))) as unknown as typeof fetch,
    dry: false,
    log: () => {},
    home: bunHome(),
  };
  const res = await runOperatorRule(cfg, io, TENDER_DIR, cfg.intake!.rules![0]!, "host:acme/web:live", []);
  expect("findings" in res, "error" in res ? res.error : "").toBe(true);
  if ("findings" in res) {
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.facts).toEqual({ writeSelf: "EACCES", writeHost: "EACCES", readSib: "EACCES", hasGit: "no", rule: "host:acme/web:live" });
  }
});

test("i view shows operator rules under host:<repo>:<name> with counts, unresolved/quarantined filings, narrow shortening and target repo config problems", async () => {
  const file = makeScript("ui.ts");
  const cfg = config({
    hub: {
      intake: {
        enabled: [],
        rules: [{ name: "self-audit", repo: "acme/web", run: file, every: "15m", autoLabel: [{ minCount: 2 }] }],
      },
    },
  });
  const db = openHubDb(join(root, "tender.db"));
  try {
    db.run("INSERT INTO intake_runs (rule, ran_at, error) VALUES (?, ?, ?)", ["host:acme/web:self-audit", new Date(T0 - 5 * 60_000).toISOString(), null]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:acme/web:self-audit", "k1", "https://github.com/acme/web/issues/1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "open", "{}"]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:acme/web:self-audit", "k2", null, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "filing", "{}"]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:acme/web:self-audit", "k3", null, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "quarantined", "{}"]);
  } finally {
    db.close();
  }
  repoFiles["config.yaml"] = "";
  const { io } = fakeIo(() => undefined);
  const info = await intakeInfo(cfg, io, T0);
  expect(info?.rules).toHaveLength(1);
  expect(info?.rules[0]).toMatchObject({ id: "host:acme/web:self-audit", repo: "acme/web", name: "self-audit", enabled: true, every: "15m", mode: "auto", filed: 1, open: 1 });
  expect(info?.filings).toEqual([
    { rule: "host:acme/web:self-audit", key: "k2", state: "filing", since: "2026-01-01" },
    { rule: "host:acme/web:self-audit", key: "k3", state: "quarantined" },
  ]);

  const wide = intakeScreen(info, 0, "", T0, 120, 24, P).lines.map(plain).join("\n");
  expect(wide).toContain("host:acme/web:self-audit");
  expect(wide).toContain("unresolved: host:acme/web:self-audit:k2 · since 2026-01-01");
  expect(wide).toContain("quarantined: host:acme/web:self-audit:k3");

  const mid = intakeScreen(info, 0, "", T0, 72, 24, P).lines.map(plain).find((l) => l.startsWith("▌"))!;
  expect(mid).toContain("host:web:self-audit");
  const narrow = intakeScreen(info, 0, "", T0, 40, 24, P).lines.map(plain).find((l) => l.startsWith("▌"))!;
  expect(narrow).not.toContain("web:self-audit");

  configCache.clear();
  repoFiles["config.yaml"] = "unknownKey: true\n";
  const broken = await intakeInfo(cfg, io, T0);
  expect(broken?.errors).toBe(1);
  expect(broken?.rules[0]).toMatchObject({ id: "host:acme/web:self-audit", every: "15m", mode: "auto" });
  expect(broken?.rules[0]?.problem).toContain(".tender/ invalid:");
  const brokenView = intakeScreen(broken, 0, "", T0, 120, 24, P).lines.map(plain).join("\n");
  expect(brokenView).toContain("✕");
  expect(brokenView).toContain(".tender/ invalid:");
});

test("an operator rule's returned problem reopens its ticket or files a new one, with happened kept on its pending result", async () => {
  const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
  const query = <T>(sql: string) => {
    const db = new Database(join(root, "tender.db"));
    try {
      return db.query<T, []>(sql).all();
    } finally {
      db.close();
    }
  };
  for (const onReturn of ["reopen", "new"]) {
    let out = line("k1");
    const s = setupOp(() => ({ out }), { rule: { name: `on-${onReturn}`, recheck: false, onReturn, recheckAfter: "1h" } });
    const id = `host:acme/web:on-${onReturn}`;
    await s.go(T0);
    s.done.push("gh-101");
    await s.go(T0 + 2 * HOUR);
    out = [JSON.stringify({ ...JSON.parse(line("k1")), happened: "2026-01-01T04:00:00Z" }), line("k2")].join("\n");
    const { fileTicket } = s.tr;
    s.tr.fileTicket = async (_t, title, ...a) => (title === "Op k2" ? Promise.reject(new Error("label failed")) : fileTicket(_t, title, ...a));
    await s.go(T0 + 5 * HOUR);
    const [{ unfiled }] = query<{ unfiled: string }>(`SELECT unfiled FROM intake_runs WHERE rule = '${id}'`) as [{ unfiled: string }];
    expect(JSON.parse(unfiled).result.findings[0].happened).toBe(at(4));
    s.tr.fileTicket = fileTicket;
    await s.go(T0 + 5 * HOUR + 1000);
    const k1 = `SELECT state, seq FROM intake_seen WHERE rule = '${id}' AND key = 'k1'`;
    if (onReturn === "reopen") {
      expect(query(k1)).toEqual([{ state: "reopened", seq: 1 }]);
      expect(s.calls.filter((c) => /^(comment|reopen) /.test(c))).toEqual([expect.stringMatching(new RegExp(`\n\ntender-intake-return: ${id}:k1 ${at(2)}$`)), "reopen gh-101"]);
    } else {
      expect(query(k1)).toEqual([{ state: "open", seq: 2 }]);
      expect(s.calls.filter((c) => c.endsWith(`\n\ntender-intake: ${id}:k1 2`))).toHaveLength(1);
      expect(query("SELECT dedupe_key FROM tasks WHERE dedupe_key LIKE '%:k1 2'")).toEqual([{ dedupe_key: `${id}:k1 2` }]);
    }
  }
});
