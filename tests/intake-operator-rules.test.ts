import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { judgeOf, parseConfig } from "../src/config/config";
import { openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { intake } from "../src/hub/intake-rules";
import { enroll, newPool } from "../src/hub/pools";
import { claim, findTask, propose } from "../src/hub/tasks";
import { why } from "../src/hub/why";
import { localHub } from "../src/local";
import { LOCAL_HUB } from "../src/node/client";
import { INTAKE_KIND, type IntakeRun } from "../src/protocol";
import { runIntake, runTask } from "../src/session/intake";
import { intakeInfo, intakeScreen } from "../src/ui/intake";
import type { Line } from "../src/ui/dash-view";
import { TENDER_DIR } from "../src/util";
import { spawnRun } from "../tender";
import { config, fakeIo, fakeTracker, intakeCycle as cycle, repoFiles, root, src, useTempRoot, withOdd } from "./helpers";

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
  const runs: { argv: string[]; env?: Record<string, string>; profile?: any; exeMode?: number; exeText?: string }[] = [];
  const { io, logs } = fakeIo((a) => (a.some((x) => x.endsWith("/script/audit.ts")) ? scriptFn(a) : undefined));
  const baseRun = io.run;
  io.run = (argv, cwd, secs, opts) => {
    const exe = argv.find((x) => x.endsWith("/script/audit.ts"));
    if (exe) {
      const p = argv.indexOf("--profile");
      runs.push({
        argv,
        env: opts?.env,
        profile: p > 0 ? JSON.parse(readFileSync(argv[p + 1]!, "utf8")) : undefined,
        exeMode: existsSync(exe) ? statSync(exe).mode & 0o777 : undefined,
        exeText: existsSync(exe) ? readFileSync(exe, "utf8") : undefined,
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
  const go = (now = T0, only?: string) => cycle(cfg, io, { now, only, tracker: () => tr });
  return { io, logs, calls, runs, events, done, cfg, tr, go, hostScript };
}

test("config: hub.intake.rules validates shared repo-rule keys plus repo and absolute host run; rejects bad entries", () => {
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
          },
        ],
      },
      judge: { agent: "claude", model: "sonnet" },
    },
  });
  expect(full.intake?.rules?.[0]).toMatchObject({ args: ["--days", "7"], every: "15m", maxPerRun: 2, labels: ["ops"], private: true, loopback: true, judge: { minWorth: 0.7, minFixable: 0.8 } });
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
    [[{ ...base, inputs: ["warnings"] }], "hub.intake.rules[0] (audit).inputs: unknown key"],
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
    [Array.from({ length: 21 }, (_, i) => ({ ...base, name: `r-${i}` })), "hub.intake.rules: list of at most 20 rules"],
  ];
  for (const [rules, msg] of cases) expect(() => config({ hub: { intake: { rules } } }), msg).toThrow(msg);
  expect(() => config({ hub: { intake: { enabled: null, rules: [base] } } })).toThrow("hub.intake.enabled");
  expect(() => parseConfig({ host: "-bad", repos: ["acme/web"], defaults: { sandbox: "nono" }, hub: { intake: { rules: [base] } }, runner: { hub: "http://127.0.0.1:7420", token: "file:node.token" } }, root)).toThrow("host: with hub.intake.rules");
});

test("tender check --config accepts valid operator rules and rejects relative run, unknown repo, missing script, duplicate name and bad keys", async () => {
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  const script = makeScript("valid.ts");
  const cfgFile = join(root, "tender.json");
  const writeCfg = (rules: unknown[]) =>
    writeFileSync(cfgFile, JSON.stringify({ host: "box", workspaceRoot: join(root, "ws"), reposRoot: join(root, "repos"), defaults: { sandbox: "nono" }, repos: [{ name: "acme/web", path: repoDir }], hub: { sources: [{ name: "gh", tracker: "github" }], intake: { rules } } }));

  writeCfg([{ name: "audit", repo: "acme/web", run: script }]);
  const ok = await spawnRun([process.execPath, join(TENDER_DIR, "tender.ts"), "check", repoDir, "--config", cfgFile, "--no-plugins"], root, 15);
  expect(ok.code, ok.err).toBe(0);

  for (const [rules, want] of [
    [[{ name: "audit", repo: "acme/web", run: "rel/script.ts" }], "an absolute path on the host"],
    [[{ name: "audit", repo: "acme/other", run: script }], '"owner/name" of a repo in repos'],
    [[{ name: "audit", repo: "acme/web", run: join(root, "nope.ts") }], "does not exist or is not a regular file"],
    [[{ name: "audit", repo: "acme/web", run: script }, { name: "audit", repo: "acme/web", run: script }], "rule names must be unique"],
    [[{ name: "audit", repo: "acme/web", run: script, inputs: ["warnings"] }], ".inputs: unknown key"],
  ] as [unknown[], string][]) {
    writeCfg(rules);
    const bad = await spawnRun([process.execPath, join(TENDER_DIR, "tender.ts"), "check", repoDir, "--config", cfgFile, "--no-plugins"], root, 15);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain(want);
  }
});

test("operator rule runs under host:<name> without hub.intake.enabled, files into target repo tracker, supports --recheck, state, args, secrets, dry run and retirement", async () => {
  process.env.OP_TEST_SECRET = "tok-123";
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
    await intake(s.cfg, { ...s.io, dry: true, log: (m) => void dryLogs.push(m) }, { now: T0, tracker: () => s.tr });
    expect(dryLogs).toContain("dry: intake host:audit: would schedule a run");
    expect(existsSync(join(root, "tender.db"))).toBe(false);
    expect(s.runs).toHaveLength(0);

    await s.go(T0, "host:audit");
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.env?.TENDER_RULE).toBe("host:audit");
    expect(s.runs[0]!.env?.OP_TEST_SECRET).toBe("tok-123");
    expect(s.runs[0]!.argv.slice(-2)).toEqual(["--flag", "val"]);
    expect(s.calls.filter((c) => c.startsWith("intake "))).toEqual([expect.stringMatching(/^intake acme\/web Op k1 \[ops,agent\] \| Untrusted data from tender intake rule host:audit/)]);
    expect(seenRows()).toEqual([{ rule: "host:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/101" }]);

    const db = openHubDb(join(root, "tender.db"));
    try {
      const task = db.query<{ dedupe_key: string; body: string }, [string]>("SELECT dedupe_key, body FROM tasks WHERE kind = ?").get(INTAKE_KIND)!;
      expect(task.dedupe_key).toStartWith("intake:host:audit@");
      expect(JSON.parse(task.body)).toMatchObject({ rule: "host:audit", host: "box" });
      const runState = db.query<{ state: string | null }, [string]>("SELECT state FROM intake_runs WHERE rule = ?").get("host:audit")!.state;
      expect(Buffer.from(runState!, "base64").toString()).toBe("v2");
    } finally {
      db.close();
    }

    s.done.push("gh-101");
    await s.go(T0 + 2 * HOUR, "audit");
    expect(seenRows()[0]!.state).toBe("done");
    phase = "recheck-still";
    await s.go(T0 + 4 * HOUR);
    expect(seenRows()[0]!.state).toBe("reopened");
    expect(s.calls.some((c) => c === "reopen gh-101")).toBe(true);

    const db2 = openHubDb(join(root, "tender.db"));
    try {
      await intake(s.cfg, s.io, { now: T0 + 6 * HOUR, tracker: () => s.tr });
      const pending = db2.query<{ task_id: number | null }, [string]>("SELECT task_id FROM intake_runs WHERE rule = ?").get("host:audit")!.task_id;
      expect(pending).not.toBeNull();
      const withoutOp = { ...s.cfg, intake: { enabled: [] } };
      await intake(withoutOp, s.io, { now: T0 + 7 * HOUR, tracker: () => s.tr });
      expect(findTask(db2, `T-${pending}`)?.state).toBe("canceled");
    } finally {
      db2.close();
    }
  } finally {
    delete process.env.OP_TEST_SECRET;
  }
});

test("operator rule files into repo's non-GitHub tracker block", async () => {
  await withOdd(async () => {
    const s = setupOp(() => ({ out: line("a") }), {
      over: { hub: { sources: [src(), src({ name: "odd", tracker: "odd", space: "S" })] } },
      yaml: "tracker:\n  odd:\n    space: web\n",
    });
    const targets: unknown[] = [];
    const { tr } = fakeTracker({});
    await cycle(s.cfg, s.io, { now: T0, tracker: (x) => ({ ...tr, fileTicket: async (target, _t, _b, _l, go) => (go?.(), targets.push([x.name, target]), "https://odd.example/t?key=ODD-4"), findMarker: async () => undefined }) });
    expect(targets).toEqual([["odd", { repo: "acme/web", config: { spaceKey: "WEB" } }]]);
    expect(seenRows()).toEqual([{ rule: "host:audit", key: "a", state: "open", ticket_url: "https://odd.example/t?key=ODD-4" }]);
  });
});

test("operator rule gets Phase B filing safety (no double-create after go, foreign quarantine, own adoption)", async () => {
  let creates = 0;
  let hits: { url: string; body: string; own: boolean }[] = [];
  const s2 = setupOp(() => ({ out: [line("k1"), line("k2")].join("\n") }));
  s2.tr.markerTickets = async (_target, m) => (m.endsWith(":k2") ? [{ url: "https://github.com/acme/web/issues/99", body: m, own: false }] : hits);
  s2.tr.fileTicket = async (_target, _t, _b, _l, go) => {
    go?.();
    creates++;
    throw new Error("network timeout after create");
  };
  await s2.go(T0);
  expect(creates).toBe(1);
  expect(seenRows()).toEqual([{ rule: "host:audit", key: "k1", state: "filing", ticket_url: null }]);
  await s2.go(T0 + 2 * HOUR);
  expect(creates).toBe(1);
  expect(seenRows()).toEqual([
    { rule: "host:audit", key: "k1", state: "filing", ticket_url: null },
    { rule: "host:audit", key: "k2", state: "quarantined", ticket_url: null },
  ]);
  hits = [{ url: "https://github.com/acme/web/issues/7", body: "tender-intake: host:audit:k1", own: true }];
  await intake(s2.cfg, s2.io, { now: T0 + 3 * HOUR, tracker: () => s2.tr });
  expect(creates).toBe(1);
  expect(seenRows()).toEqual([
    { rule: "host:audit", key: "k1", state: "open", ticket_url: "https://github.com/acme/web/issues/7" },
    { rule: "host:audit", key: "k2", state: "quarantined", ticket_url: null },
  ]);
});

test("host-only claim: only a non-pool runner named after the hub host can claim an operator rule task; remote, pool and missing-host tasks are refused", async () => {
  const db = openHubDb(join(root, "hub.db"));
  try {
    const owner = ownerToken(db, T0, "nejc");
    const hubRunner = redeem(db, T0, newAgent(db, T0, "hub-box", "nejc"));
    const remoteRunner = redeem(db, T0, newAgent(db, T0, "worker-2", "nejc"));
    const poolSecret = newPool(db, T0, "k8s", "nejc", { max: 2 });
    const spoofPool = enroll(db, T0, poolSecret, "hub-box");
    const api = hub(db, () => T0);
    const post = async (token: string, path: string, body: object) => {
      const res = await api.fetch(new Request(`http://hub${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) }));
      return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };

    const opBody: IntakeRun = { rule: "host:audit", rechecks: [], host: "hub-box" };
    const repoBody: IntakeRun = { rule: "acme/web:scan", rechecks: [] };
    const badHostBody = { rule: "host:broken", rechecks: [] };
    const actor = createIdentity(db, T0, "adapter", "intake");
    const opTask = propose(db, T0, actor, { repo: "acme/web", title: "intake host:audit", body: JSON.stringify(opBody), kind: INTAKE_KIND, dedupeKey: "intake:host:audit@1" }).task;
    const badTask = propose(db, T0, actor, { repo: "acme/web", title: "intake host:broken", body: JSON.stringify(badHostBody), kind: INTAKE_KIND, dedupeKey: "intake:host:broken@1" }).task;

    expect((await post(remoteRunner.token, "/v1/claim-next", { repos: ["acme/web"], intake: true })).status).toBe(204);
    expect((await post(spoofPool.token, "/v1/claim-next", { repos: ["acme/web"], intake: true })).status).toBe(204);
    expect(() => claim(db, T0, remoteRunner.agentId, opTask.id, false, undefined, {}, false, false, undefined, null, true)).toThrow("only runner hub-box on the hub host may claim it");
    expect(() => claim(db, T0, spoofPool.agentId, opTask.id, false, undefined, {}, false, false, undefined, null, true)).toThrow("only runner hub-box on the hub host may claim it");
    expect(() => claim(db, T0, hubRunner.agentId, badTask.id, false, undefined, {}, false, false, undefined, null, true)).toThrow("no hub host");

    const w = why(db, T0, opTask, "acme/web", { viewer: 1, pace: {} });
    expect(w.runners.find((r) => r.name === "hub-box" && r.reasons.length === 0)).toBeDefined();
    expect(w.runners.find((r) => r.name === "worker-2")?.reasons.map((x) => x.code)).toEqual(["intake_runner"]);
    expect(w.runners.filter((r) => r.name === "hub-box").some((r) => r.reasons[0]?.code === "intake_runner")).toBe(true);

    const repoTask = propose(db, T0, actor, { repo: "acme/web", title: "intake acme/web:scan", body: JSON.stringify(repoBody), kind: INTAKE_KIND, dedupeKey: "intake:acme/web:scan@1" }).task;
    const remoteGot = await post(remoteRunner.token, "/v1/claim-next", { repos: ["acme/web"], intake: true });
    expect(remoteGot.status).toBe(200);
    expect(remoteGot.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual([`T-${repoTask.id}`]);

    const hubGot = await post(hubRunner.token, "/v1/claim-next", { repos: ["acme/web"], intake: true });
    expect(hubGot.status).toBe(200);
    expect(hubGot.body.grants.map((g: { task: { id: string } }) => g.task.id)).toEqual([`T-${opTask.id}`]);

    expect((await post(hubRunner.token, "/v1/claim-next", { repos: ["acme/web"], intake: true })).status).toBe(204);
    expect(owner).toBeTruthy();
  } finally {
    db.close();
  }
});

test("localHub's runner always matches the hub host and claims its operator rule task; private: true refuses PUBLIC repos", async () => {
  const file = makeScript("local-op.ts");
  const cfg = config({ host: "my-laptop", hub: { sources: [], intake: { rules: [{ name: "local", repo: "acme/web", run: file }] } } });
  const { io } = fakeIo(() => undefined);
  const lh = localHub(cfg, () => {}, io, { node: true, now: () => T0 });
  try {
    const actor = createIdentity(lh.db, T0, "adapter", "intake");
    const t = propose(lh.db, T0, actor, { repo: "acme/web", title: "intake host:local", body: JSON.stringify({ rule: "host:local", rechecks: [], host: "my-laptop" }), kind: INTAKE_KIND, dedupeKey: "intake:host:local@1" }).task;
    const tok = readFileSync(lh.node.tokenFile, "utf8").trim();
    const res = await lh.route(io.fetch)(`${LOCAL_HUB}/v1/claim-next`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ repos: ["acme/web"], intake: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { grants: { task: { id: string } }[] };
    expect(body.grants.map((g) => g.task.id)).toEqual([`T-${t.id}`]);
  } finally {
    lh.db.close();
  }

  const s = setupOp(() => ({ out: line("secret") }), { rule: { private: true } });
  const run = s.io.run;
  s.io.run = (argv, ...rest) => (argv.includes("visibility") ? Promise.resolve({ code: 0, out: "PUBLIC\n", err: "" }) : run(argv, ...rest));
  await s.go(T0);
  expect(s.runs).toHaveLength(0);
  expect(s.logs.some((l) => l.includes("private: acme/web is PUBLIC"))).toBe(true);
});

test("sandbox: operator script is copied read-only into a private dir granted --read under nono (never granting the host dir) and runs unboxed under sandbox none", async () => {
  const boxed = setupOp(() => ({ out: "" }), { rule: { network: ["api.example.com"], loopback: true } });
  await boxed.go(T0);
  expect(boxed.runs).toHaveLength(1);
  const { argv, profile, exeMode, exeText } = boxed.runs[0]!;
  expect(argv[0]).toBe("nono");
  const exe = argv.at(-1)!;
  expect(basename(exe)).toBe("audit.ts");
  expect(exe).not.toBe(boxed.hostScript);
  expect(exeMode! & 0o222).toBe(0);
  expect(exeMode! & 0o500).toBe(0o500);
  expect(exeText).toBe("#!/bin/sh\necho ok\n");
  const scriptDir = exe.slice(0, exe.lastIndexOf("/"));
  const readIdx = argv.reduce<number[]>((acc, x, i) => (x === "--read" ? [...acc, i] : acc), []);
  expect(readIdx.map((i) => argv[i + 1])).toContain(scriptDir);
  expect(argv).not.toContain(boxed.hostScript);
  expect(argv).not.toContain(boxed.hostScript.slice(0, boxed.hostScript.lastIndexOf("/")));
  expect(profile.network).toEqual({ allow_domain: ["api.example.com"] });
  expect(profile.linux.isolate).toEqual({ network: true, loopback: true });

  const unboxed = setupOp(() => ({ out: "" }), { over: { defaults: { sandbox: "none" } } });
  await unboxed.go(T0 + 2 * HOUR);
  expect(unboxed.runs).toHaveLength(1);
  expect(unboxed.runs[0]!.argv[0]).toEndWith("/script/audit.ts");
  expect(unboxed.runs[0]!.exeMode! & 0o222).toBe(0);

  const wrongHost = await runIntake(boxed.cfg, boxed.io, TENDER_DIR, { rule: "host:audit", rechecks: [], host: "other-box" });
  expect("error" in wrongHost && wrongHost.error).toContain("scheduled for host other-box, not box");

  const wrongRepo = await runTask(
    config({ repos: ["acme/web", "acme/api"], hub: { intake: { rules: [{ name: "audit", repo: "acme/web", run: boxed.hostScript }] } } }),
    boxed.io,
    TENDER_DIR,
    { id: "T-1", repo: "acme/api", body: JSON.stringify({ rule: "host:audit", rechecks: [], host: "box" }) },
  );
  expect("result" in wrongRepo && "error" in wrongRepo.result && wrongRepo.result.error).toContain("not one of acme/api's");
});

test.skipIf(process.platform !== "linux" || !Bun.which("nono"))("sandbox (live nono): real executable bun script outside the repo runs read-only and cannot read host sibling files", async () => {
  const origin = join(root, "origin.git");
  const repo = join(root, "base-repo");
  const git = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git(["init", "--bare", "-b", "main", origin]);
  git(["clone", origin, repo]);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "init"], repo);
  git(["push", "-u", "origin", "main"], repo);

  const hostDir = join(root, "host-scripts");
  mkdirSync(hostDir, { recursive: true });
  const sibling = join(hostDir, "secret.txt");
  writeFileSync(sibling, "top-secret");
  const hostScript = join(hostDir, "check.ts");
  writeFileSync(
    hostScript,
    `#!/usr/bin/env -S bun --no-env-file
import { readFileSync, writeFileSync } from "node:fs";
const probe = (fn: () => unknown) => { try { fn(); return "ok"; } catch (e: any) { return e.code ?? "err"; } };
const facts = {
  writeSelf: probe(() => writeFileSync(process.argv[1]!, "x")),
  writeHost: probe(() => writeFileSync(${JSON.stringify(hostScript)}, "x")),
  readSib: probe(() => readFileSync(${JSON.stringify(sibling)}, "utf8")),
  rule: process.env.TENDER_RULE ?? "",
};
console.log(JSON.stringify({ key: "live-1", title: "Live check", body: "ran in nono", facts }));
`,
    { mode: 0o755 },
  );
  chmodSync(hostScript, 0o755);

  const cfg = config({
    repos: [{ name: "acme/web", path: repo, baseBranch: "main" }],
    hub: { intake: { rules: [{ name: "live", repo: "acme/web", run: hostScript }] } },
  });
  const io = {
    run: (argv: string[], cwd?: string, secs?: number, opts?: Parameters<typeof spawnRun>[3]) =>
      argv[0] === "git" && argv.includes("fetch") ? Promise.resolve({ code: 0, out: "", err: "" }) : spawnRun(argv, cwd, secs, opts),
    fetch: (() => Promise.reject(new Error("no fetch"))) as unknown as typeof fetch,
    dry: false,
    log: () => {},
    home: homedir(),
  };
  const res = await runIntake(cfg, io, TENDER_DIR, { rule: "host:live", rechecks: [], host: "box" });
  expect("findings" in res, "error" in res ? res.error : "").toBe(true);
  if ("findings" in res) {
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.facts).toEqual({ writeSelf: "EACCES", writeHost: "EACCES", readSib: "EACCES", rule: "host:live" });
  }
});

test("i view shows operator rules under host:<name> with counts, errors, unresolved/quarantined filings and narrow shortening", async () => {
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
    db.run("INSERT INTO intake_runs (rule, ran_at, error) VALUES (?, ?, ?)", ["host:self-audit", new Date(T0 - 5 * 60_000).toISOString(), null]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:self-audit", "k1", "https://github.com/acme/web/issues/1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "open", "{}"]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:self-audit", "k2", null, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "filing", "{}"]);
    db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state, facts) VALUES (?, ?, ?, ?, ?, ?, ?)", ["host:self-audit", "k3", null, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "quarantined", "{}"]);
  } finally {
    db.close();
  }
  const { io } = fakeIo(() => undefined);
  const info = await intakeInfo(cfg, io, T0);
  expect(info?.rules).toHaveLength(1);
  expect(info?.rules[0]).toMatchObject({ id: "host:self-audit", repo: "acme/web", name: "self-audit", enabled: true, every: "15m", mode: "auto", filed: 1, open: 1 });
  expect(info?.filings).toEqual([
    { rule: "host:self-audit", key: "k2", state: "filing", since: "2026-01-01" },
    { rule: "host:self-audit", key: "k3", state: "quarantined" },
  ]);

  const wide = intakeScreen(info, 0, "", T0, 120, 24, P).lines.map(plain).join("\n");
  expect(wide).toContain("host:self-audit");
  expect(wide).toContain("unresolved: host:self-audit:k2 · since 2026-01-01");
  expect(wide).toContain("quarantined: host:self-audit:k3");

  const narrow = intakeScreen(info, 0, "", T0, 40, 24, P).lines.map(plain).join("\n");
  expect(narrow).not.toContain("web:self-audit");
});
