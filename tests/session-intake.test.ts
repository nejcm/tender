import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS } from "../src/agents";
import { CLAUDE_TOKEN } from "../src/agents/claude/auth";
import { CODEX_AUTH } from "../src/agents/codex/login";
import { jsonBytes, LIMITS, MAX_RESULT, MAX_STATE, MAX_VERDICT, parseJudgeResult, parseResult } from "../src/intake-protocol";
import { runIntake, runJudge, runTask } from "../src/session/intake";
import { clean, TENDER_DIR } from "../src/util";
import { spawnRun } from "../src/run";
import { baseSha, CODEX_FEATURES, config, FAKE_API_KEY, fakeApiKey, fakeIo, repoFiles, root, setBaseSha, useTempRoot, withEnv } from "./helpers";

useTempRoot();

const RULE = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
const NONO = "\n  nono v0.84.0\n  Capabilities:\n    r   /usr/bin (dir)\n   net  outbound blocked\n\n  Applying sandbox...\n\n";
const collecting = (a: string[]) => a.some((x) => x.endsWith("/errs.sh")) && !a.includes("--recheck");

test("runIntake never throws: a bad recheck is that key's error, a failed collect the result's, and both parse as a result", async () => {
  repoFiles["config.yaml"] = RULE;
  const cfg = config();
  let collect = { out: '{"key":"a","title":"A","body":""}' } as { code?: number; out?: string; err?: string };
  const { io } = fakeIo((a) => (!a.some((x) => x.endsWith("/errs.sh")) ? undefined : a.includes("--recheck") ? (a.at(-1) === "x" ? { out: "nope" } : { out: '{"state":"gone"}' }) : collect));
  const run = { rule: "acme/web:errs", rechecks: [{ key: "x", done_at: "2026-01-01T00:00:00.000Z" }, { key: "y", done_at: "2026-01-01T00:00:00.000Z" }] };
  const ok = await runIntake(cfg, io, TENDER_DIR, run);
  expect(ok).toEqual({ findings: [{ key: "a", title: "A", body: "", facts: {} }], state: "", rechecks: [{ key: "x", error: "recheck: not one JSON line" }, { key: "y", state: "gone", detail: "" }] });
  expect(parseResult(ok)).toEqual(ok);
  collect = { code: 1, err: "boom" };
  const failed = await runIntake(cfg, io, TENDER_DIR, run);
  expect(failed).toMatchObject({ error: ".tender/intake/errs.sh exited 1: boom" });
  expect(parseResult(failed)).toEqual(failed);
  expect(await runIntake(cfg, io, TENDER_DIR, { rule: "acme/api:errs", rechecks: [] })).toEqual({ error: "acme/api:errs: not a repo of this runner", rechecks: [] });
});

test("state: the script starts from the hub's state in a scratch file the runner drops, and the result carries its next state", async () => {
  repoFiles["config.yaml"] = RULE;
  const seen: string[] = [];
  const { io } = fakeIo((a) => {
    if (!collecting(a)) return;
    const file = a[a.indexOf("--allow-file") + 1]!;
    seen.push(readFileSync(file, "utf8"));
    writeFileSync(file, "next");
    return { out: "" };
  });
  const r = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] }, Buffer.from("prev").toString("base64"));
  expect(seen).toEqual(["prev"]);
  expect(r).toEqual({ findings: [], state: Buffer.from("next").toString("base64"), rechecks: [] });
  expect(readdirSync(join(root, ".intake"))).toEqual([]);
});

test("a script that runs out of time is a typed timeout; one exiting 124 on its own is a plain failure", async () => {
  repoFiles["config.yaml"] = RULE;
  let res = { code: 124, err: "nono run timed out after 300s" };
  const { io } = fakeIo((a) => (collecting(a) ? res : undefined));
  const run = { rule: "acme/web:errs", rechecks: [] };
  const out = await runIntake(config(), io, TENDER_DIR, run);
  expect(out).toMatchObject({ timeout: true });
  expect(parseResult(out)).toEqual(out);
  res = { code: 124, err: "gave up" };
  expect(await runIntake(config(), io, TENDER_DIR, run)).not.toHaveProperty("timeout");
});

test("a failed script's or judge's reason is the line that names it, not nono's banner, the source Bun prints before it or its stack, with tokens redacted whole", async () => {
  repoFiles["config.yaml"] = RULE;
  const token = `ghp_${"a".repeat(36)}`;
  const bun = `${Array.from({ length: 6 }, (_, i) => `${i + 60} |   const some = await source("of the script ${i}", { with: "enough text to fill it" });`).join("\n")}\n                 ^\nerror: 500 from https://sentry.io/issues/ for ${token}\n      at list (/x/sentry.ts:66:18)\n\nBun v1.5.0 (Linux x64)\n`;
  const why = "500 from https://sentry.io/issues/ for [redacted]";
  const eacces = `1 | read()\n    ^\nEACCES: permission denied, open '/x'\n    path: "/x",\n    code: "EACCES"\n\n${"      at f (/x/errs.ts:3:30)\n".repeat(12)}\nBun v1.5.0 (Linux x64)\n`;
  const exited = `\nCommand exited with code 1.\n\n`;
  const none = "No path denials were observed during this session.\nThe failure may be unrelated to sandbox restrictions.\n";
  const ipc = "IPC denial: 1 Unix socket operation blocked.\n  connect /run/s (no matching unix_socket capability)\nFix flags: --allow-unix-socket /run/s\n";
  const said = (own: string, nono: string) => `${NONO}${own}${nono}`;
  for (const [err, want] of [[bun, `error: ${why}`],
    [said(bun, exited + none), `error: ${why}`],
    [said(eacces, exited + none), 'EACCES: permission denied, open \'/x\' path: "/x", code: "EACCES"'],
    [said("cat: /x: Permission denied\n", exited + none), "cat: /x: Permission denied"],
    [said("error: no host\n", exited + ipc), "error: no host IPC denial: 1 Unix socket operation blocked. connect /run/s (no matching unix_socket capability) Fix flags: --allow-unix-socket /run/s"],
    [said("", `\nFailed to execute command (exit code 127).\n\n'/x' was found\nbut its directory is not readable.\n\n${none}`), "Failed to execute command (exit code 127). '/x' was found but its directory is not readable."],
    [`${NONO.replace("  Applying sandbox...\n", "").replace("/usr/bin", "/home/me/ws")}────\n\nnono: Command execution failed: /x/errs.sh: cannot find binary path\n`, "nono: Command execution failed: /x/errs.sh: cannot find binary path"],
    ["Traceback:\n  File x\nValueError: no\n", "ValueError: no"], [`${"noise ".repeat(100)}fatal: no such ref`, `${"noise ".repeat(100)}fatal: no such ref`.slice(-300)]] as const) {
    const { io } = fakeIo((a) => (collecting(a) ? { code: 1, err } : undefined));
    const got = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] });
    expect("error" in got && got.error).toBe(clean(`.tender/intake/errs.sh exited 1: ${want}`, 500));
  }
});

test("a timeout's reason leaves out the banner that follows its own word", async () => {
  repoFiles["config.yaml"] = RULE;
  const res = { code: 124, err: `nono run --no-rollback-prompt timed out after 300s ${`${NONO}working`.trim()}` };
  const { io } = fakeIo((a) => (collecting(a) ? res : undefined));
  expect(await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] })).toMatchObject({ timeout: true, error: ".tender/intake/errs.sh exited 124: nono run --no-rollback-prompt timed out after 300s working" });
});

test("a script that succeeds has its stderr logged, redacted, without nono's banner or report, and nothing when that is all", async () => {
  repoFiles["config.yaml"] = RULE;
  const seen: string[][] = [];
  const { io, logs } = fakeIo((a) => (collecting(a) ? (seen.push(a), { out: "", err: `${NONO}${seen.length > 1 ? "" : `issue 2 skipped: ghp_${"a".repeat(36)}\n`}\nCommand exited with code 0.\n\nIPC denial: 1 Unix socket operation blocked.\n` }) : undefined));
  expect(await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] })).toMatchObject({ findings: [] });
  await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] });
  expect(logs.filter((l) => l.startsWith("intake acme/web:errs: .tender"))).toEqual(["intake acme/web:errs: .tender/intake/errs.sh: issue 2 skipped: [redacted]"]);
  expect(seen[0]).not.toContain("--silent");
});

test("a scratch dir goes though the script left a read-only dir in it", async () => {
  repoFiles["config.yaml"] = RULE;
  const { io, logs } = fakeIo((a) => {
    if (!collecting(a)) return;
    const locked = join(dirname(a[a.indexOf("--allow-file") + 1]!), "tmp", "mod");
    mkdirSync(locked);
    writeFileSync(join(locked, "f"), "");
    fs.chmodSync(locked, 0o500);
    return { out: "" };
  });
  await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] });
  expect(readdirSync(join(root, ".intake"))).toEqual([]);
  expect(logs.filter((l) => l.includes("not removed"))).toEqual([]);
});

test("a scratch dir that cannot be removed never replaces a script's timeout", async () => {
  repoFiles["config.yaml"] = RULE;
  const late = { code: 124, err: "nono run timed out after 300s" };
  const { io, logs } = fakeIo((a) => (collecting(a) ? late : undefined));
  const rm = spyOn(fsp, "rm").mockRejectedValue(new Error("EBUSY"));
  try {
    expect(await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] })).toMatchObject({ timeout: true });
  } finally {
    rm.mockRestore();
  }
  expect(logs.some((l) => l.includes("not removed: EBUSY"))).toBe(true);
});

test("a recheck that runs out of time times the attempt out, so collect never runs on its state; a recheck that fails is that key's error", async () => {
  repoFiles["config.yaml"] = RULE;
  const recheck = (k: string) => (k === "slow" ? { code: 137, err: "nono run timed out after 300s" } : { code: 1, err: "boom" });
  let collected = 0;
  const { io } = fakeIo((a) => (!a.some((x) => x.endsWith("/errs.sh")) ? undefined : a.includes("--recheck") ? recheck(a[a.indexOf("--recheck") + 1]!) : (collected++, { out: "" })));
  const at = "2026-01-01T00:00:00.000Z";
  expect(await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [{ key: "bad", done_at: at }] })).toMatchObject({ rechecks: [{ key: "bad", error: expect.stringContaining("boom") }], findings: [] });
  const out = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [{ key: "bad", done_at: at }, { key: "slow", done_at: at }] });
  expect([out, collected]).toMatchObject([{ timeout: true, error: expect.stringContaining("timed out"), rechecks: [{ key: "bad" }] }, 1]);
});

test("a result over MAX_RESULT bytes once escaped is reported as a bounded error that keeps its recheck answers", async () => {
  repoFiles["config.yaml"] = RULE;
  // Each control character is one byte of stdout and six of JSON.
  const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ key: `k${i}`, title: "t", body: "\u0001".repeat(2000) })).join("\n");
  const { io } = fakeIo((a) => (!a.some((x) => x.endsWith("/errs.sh")) ? undefined : a.includes("--recheck") ? { out: '{"state":"gone"}' } : { out: lines }));
  const out = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [{ key: "x", done_at: "2026-01-01T00:00:00.000Z" }] });
  expect("error" in out && out.error).toEndWith(`bytes of JSON, at most ${MAX_RESULT}`);
  expect(out.rechecks).toEqual([{ key: "x", state: "gone", detail: "" }]);
  expect(jsonBytes(out)).toBeLessThan(MAX_RESULT);
  expect(parseResult(out)).toEqual(out);
});

test("a state file over MAX_STATE fails the run before it is read", async () => {
  repoFiles["config.yaml"] = RULE;
  const { io } = fakeIo((a) => {
    if (!collecting(a)) return;
    truncateSync(a[a.indexOf("--allow-file") + 1]!, MAX_STATE + 1);
    return { out: "" };
  });
  const read = spyOn(fs, "readFileSync");
  const out = await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] });
  expect(out).toEqual({ error: `state: ${MAX_STATE + 1} bytes, at most ${MAX_STATE}`, rechecks: [] });
  expect(read.mock.calls.filter(([f]) => String(f).endsWith("/state"))).toEqual([]);
  read.mockRestore();
});

test("runTask: a judge body asks the agent and answers a bounded verdict, never a throw; any other body is an intake run", async () => {
  const cfg = config();
  const { io } = fakeIo();
  const judge = (o: object = {}) => ({ id: "T-1", repo: "acme/web", body: JSON.stringify({ ask: "verdict", agent: "claude", model: "sonnet", prompt: "p", ...o }) });
  const dirs: string[] = [];
  const reply = (r: unknown) => async (_c: unknown, _io: unknown, dir: string) => (dirs.push(dir), JSON.stringify({ is_error: false, structured_output: r }));
  expect(await runTask(cfg, io, TENDER_DIR, judge(), "", reply({ worth: 1 }))).toEqual({ verdict: { reply: { worth: 1 } } });
  expect(dirs).toEqual([join(cfg.workspaceRoot, ".intake")]);
  const none = await runTask(cfg, io, TENDER_DIR, judge(), "", async () => JSON.stringify({ is_error: false, result: "no schema" }));
  expect(none).toEqual({ verdict: { error: "claude answered no structured reply", answered: true } });
  if ("verdict" in none) expect(parseJudgeResult(JSON.parse(JSON.stringify(none.verdict)))).toEqual(none.verdict);
  expect(() => parseJudgeResult({ reply: undefined })).toThrow("must be { reply }");
  const big = await runTask(cfg, io, TENDER_DIR, judge(), "", reply("x".repeat(MAX_VERDICT)));
  expect(big).toEqual({ verdict: { error: expect.stringContaining(`at most ${MAX_VERDICT}`), answered: true } });
  if ("verdict" in big) expect(parseJudgeResult(big.verdict)).toEqual(big.verdict);
  expect(await runTask(cfg, io, TENDER_DIR, judge({ agent: "x" }), "", reply(1))).toEqual({ verdict: { error: "not a judge task this runner can run" } });
  expect(await runTask(cfg, io, TENDER_DIR, judge({ model: "a b" }), "", reply(1))).toEqual({ verdict: { error: "not a judge task this runner can run" } });
  expect(await runTask(cfg, io, TENDER_DIR, judge(), "", async () => { throw new Error("claude exited 1: boom"); })).toEqual({ verdict: { error: "claude exited 1: boom" } });
  for (const body of ["{", "null", "1", "[]"]) expect(await runTask(cfg, io, TENDER_DIR, { id: "T-2", repo: "acme/web", body })).toEqual({ result: { error: "T-2: its body is not a JSON object", rechecks: [] } });
  expect(await runTask(cfg, io, TENDER_DIR, { id: "T-3", repo: "acme/web", body: JSON.stringify({ rule: "acme/api:errs", rechecks: [] }) })).toEqual({ result: { error: "acme/api:errs: not a repo of this runner", rechecks: [] } });
});

test("judge launches with the selected API-key route and a clean environment", async () => {
  const key = fakeApiKey("codex");
  const cfg = config({ runner: { auth: { codex: "api-key" } } });
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    const { io } = fakeIo((argv, opts) => {
      if (argv[0] === "mise") return { out: process.execPath };
      if (argv.includes("features")) return { out: CODEX_FEATURES };
      if (argv[0] !== "nono") return;
      const profile = readFileSync(argv[4]!, "utf8");
      const network = JSON.parse(profile).network;
      const home = join(dirname(argv[4]!), "..", "home");
      expect(network.credentials).toEqual(["openai"]);
      expect(network.custom_credentials.openai.credential_key).toBe(`file://${key}`);
      expect(network.allow_domain).toEqual(["api.openai.com"]);
      expect(opts?.env?.OPENAI_API_KEY).toBeUndefined();
      expect(profile + JSON.stringify(opts?.env)).not.toContain(FAKE_API_KEY);
      expect(existsSync(join(home, "auth.json"))).toBe(false);
      expect(existsSync(join(home, "schema.json"))).toBe(true);
      const [shell, flag, setup, label] = argv.slice(argv.indexOf("--") + 1);
      const phantom = "1234567890abcdef".repeat(4);
      const bootstrap = Bun.spawnSync([shell!, flag!, setup!, label!, "/usr/bin/true"], { env: { ...opts?.env, OPENAI_API_KEY: phantom, NONO_PROXY_TOKEN: phantom } });
      expect(bootstrap.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: phantom });
      return { out: '{"worth":1}' };
    });
    expect(await runJudge(cfg, io, TENDER_DIR, { ask: "verdict", agent: "codex", model: "gpt-5", prompt: "p" })).toEqual({ reply: { worth: 1 } });
    expect(readdirSync(join(root, ".intake"))).toEqual([]);
  } finally {
    which.mockRestore();
  }
});

test("judge refuses a profile with an empty provider allowlist before spawning nono", async () => {
  const resolve = spyOn(AGENTS.claude.auth.token!, "resolve").mockResolvedValue({ domains: [] });
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    const { io, cmds } = fakeIo((argv) => ({ out: argv[0] === "mise" ? process.execPath : '{"structured_output":{"worth":1}}' }));
    expect(await runJudge(config(), io, TENDER_DIR, { ask: "verdict", agent: "claude", model: "sonnet", prompt: "p" })).toEqual({ error: "judge profile requires a provider domain" });
    expect(cmds.some((cmd) => cmd.startsWith("nono "))).toBe(false);
    expect(readdirSync(join(root, ".intake"))).toEqual([]);
  } finally {
    which.mockRestore();
    resolve.mockRestore();
  }
});

test("a judge that says why it failed on stdout alone is quoted, not nono's banner", async () => {
  const resolve = spyOn(AGENTS.claude.auth.token!, "resolve").mockResolvedValue({ domains: ["api.anthropic.com"] });
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    const { io } = fakeIo((argv) => (argv[0] === "nono" ? { code: 1, out: "Not logged in", err: `${NONO}\nCommand exited with code 1.\n\nNo path denials were observed during this session.\nThe failure may be unrelated to sandbox restrictions.\n` } : { out: process.execPath }));
    expect(await runJudge(config(), io, TENDER_DIR, { ask: "verdict", agent: "claude", model: "sonnet", prompt: "p" })).toEqual({ error: "claude exited 1: Not logged in" });
  } finally {
    which.mockRestore();
    resolve.mockRestore();
  }
});

test("each run of a rule gets a sandbox of its own, so a run still going when its task is claimed again keeps its files", async () => {
  repoFiles["config.yaml"] = RULE;
  const states: string[] = [];
  const { io } = fakeIo((a) => {
    if (!collecting(a)) return;
    states.push(a[a.indexOf("--allow-file") + 1]!);
    return { out: "" };
  });
  const run = { rule: "acme/web:errs", rechecks: [] };
  const both = await Promise.all([runIntake(config(), io, TENDER_DIR, run), runIntake(config(), io, TENDER_DIR, run)]);
  expect(both).toEqual([{ findings: [], state: "", rechecks: [] }, { findings: [], state: "", rechecks: [] }]);
  expect(new Set(states).size).toBe(2);
  expect(readdirSync(join(root, ".intake"))).toEqual([]);
});

test("the scratch clone checks out the commit its rule was read at, though origin/<base> moves on before the clone", async () => {
  repoFiles["config.yaml"] = RULE;
  const read = baseSha;
  let loaded = false;
  const { io, cmds } = fakeIo((a) => void (loaded ? setBaseSha("b".repeat(40)) : (loaded = a[3] === "rev-parse")));
  expect(await runIntake(config(), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] })).toEqual({ findings: [], state: "", rechecks: [] });
  const clone = cmds.find((c) => c.includes(" clone "))!.split(" ");
  expect(clone[clone.indexOf("--revision") + 1]).toBe(read);
});

test("a rule id is matched to the runner's repo and its intakeSecrets entry ignoring case, as session work is, and the hub's id is kept as is", async () => {
  repoFiles["config.yaml"] = `${RULE}    secrets: [SENTRY_TOKEN]\n`;
  const seen: (string | undefined)[] = [];
  const { io } = fakeIo((a, o) => (collecting(a) ? (seen.push(o?.env?.TENDER_RULE, o?.env?.SENTRY_TOKEN), { out: "" }) : undefined));
  const cfg = config({ runner: { intakeSecrets: { "acme/web:errs": ["SENTRY_TOKEN"] } } });
  expect(await withEnv({ SENTRY_TOKEN: "s3cret" }, () => runIntake(cfg, io, TENDER_DIR, { rule: "Acme/Web:errs", rechecks: [] }))).toEqual({ findings: [], state: "", rechecks: [] });
  expect(seen).toEqual(["Acme/Web:errs", "s3cret"]);
});

const unboxed = (runner: object = {}) => config({ runner, repos: [{ name: "acme/web", path: join(root, "src-web"), sandbox: "none" }, { name: "acme/api", path: join(root, "src-api") }] });
const verdict = (agent = "claude", model = "sonnet") => JSON.stringify({ ask: "verdict", agent, model, prompt: "p" });

test("a rule of a repo with no sandbox runs without nono or a profile, on its scratch clone and state file, its declared secrets and the same limits, no other host env", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    secrets: [SENTRY_TOKEN]\n    network: [sentry.io]\n    loopback: true\n";
  const runs: { argv: string[]; secs?: number; max?: number; env?: Record<string, string> }[] = [];
  const { io, cmds } = fakeIo();
  const fake = io.run;
  io.run = async (argv, cwd, secs, opts) => {
    if (!collecting(argv)) return fake(argv, cwd, secs, opts);
    const dir = dirname(opts!.env!.TENDER_STATE!);
    runs.push({ argv, secs, max: opts?.max, env: opts?.env });
    expect([readdirSync(dir).sort(), cwd]).toEqual([["clone", "state", "tmp"], join(dir, "clone")]);
    expect(readFileSync(opts!.env!.TENDER_STATE!, "utf8")).toBe("prev");
    writeFileSync(opts!.env!.TENDER_STATE!, "next");
    return { code: 0, out: '{"key":"a","title":"A","body":""}', err: "" };
  };
  const out = await withEnv({ SENTRY_TOKEN: "s3cret", LINEAR_API_KEY: "lin" }, () => runIntake(unboxed({ intakeSecrets: { "acme/web:errs": ["SENTRY_TOKEN"] } }), io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] }, Buffer.from("prev").toString("base64")));
  expect(out).toEqual({ findings: [{ key: "a", title: "A", body: "", facts: {} }], state: Buffer.from("next").toString("base64"), rechecks: [] });
  const dir = dirname(runs[0]!.env!.TENDER_STATE!);
  expect(runs).toEqual([{ argv: [join(dir, "clone", ".tender/intake/errs.sh")], secs: LIMITS.secs, max: LIMITS.bytes, env: { PATH: process.env.PATH!, HOME: root, LANG: "C.UTF-8", TMPDIR: join(dir, "tmp"), TENDER_STATE: join(dir, "state"), TENDER_RULE: "acme/web:errs", SENTRY_TOKEN: "s3cret" } }]);
  expect(cmds.some((c) => c.startsWith("nono "))).toBe(false);
  expect(readdirSync(join(root, ".intake"))).toEqual([]);
});

const refused = (names: string) => ({ error: `secrets not allowed by runner.intakeSecrets["acme/web:errs"] in the runner's tender.json: ${names}`, rechecks: [] });

test("a secret the runner does not list for that very rule refuses the run before its clone and script, boxed or not", async () => {
  repoFiles["config.yaml"] = `${RULE}    secrets: [SENTRY_TOKEN, POSTHOG_TOKEN]\n`;
  const both = ["SENTRY_TOKEN", "POSTHOG_TOKEN"];
  const cases: [object | undefined, string][] = [
    [undefined, "SENTRY_TOKEN, POSTHOG_TOKEN"],
    [{ "acme/web:errs": ["SENTRY_TOKEN"] }, "POSTHOG_TOKEN"],
    [{ "acme/web:other": both, "acme/api:errs": both }, "SENTRY_TOKEN, POSTHOG_TOKEN"],
  ];
  for (const [intakeSecrets, names] of cases) {
    const cfg = unboxed({ intakeSecrets });
    for (const sandbox of ["none", "nono"] as const) {
      cfg.repos["acme/web"]!.sandbox = sandbox;
      const { io, cmds } = fakeIo();
      expect(await withEnv({ SENTRY_TOKEN: "s3cret", POSTHOG_TOKEN: "ph" }, () => runIntake(cfg, io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] }))).toEqual(refused(names));
      expect(cmds.filter((c) => / clone |errs\.sh/.test(c))).toEqual([]);
    }
  }
});

test("a refused secret reads the same set or unset; only a listed one is reported as not set", async () => {
  repoFiles["config.yaml"] = `${RULE}    secrets: [SENTRY_TOKEN, UNSET_TOKEN]\n`;
  const run = (intakeSecrets?: object) => withEnv({ SENTRY_TOKEN: "s3cret", UNSET_TOKEN: "" }, () => runIntake(config({ runner: { intakeSecrets } }), fakeIo().io, TENDER_DIR, { rule: "acme/web:errs", rechecks: [] }));
  expect(await run()).toEqual(refused("SENTRY_TOKEN, UNSET_TOKEN"));
  expect(await run({ "acme/web:errs": ["UNSET_TOKEN"] })).toEqual(refused("SENTRY_TOKEN"));
  expect(await run({ "acme/web:errs": ["SENTRY_TOKEN"] })).toEqual(refused("UNSET_TOKEN"));
  expect(await run({ "acme/web:errs": ["SENTRY_TOKEN", "UNSET_TOKEN"] })).toEqual({ error: "secrets not set in the runner's environment (.env): UNSET_TOKEN", rechecks: [] });
});

test("a mixed runner boxes each intake and judge task as its repo runs: nono for a nono repo, none for a none repo", async () => {
  repoFiles["config.yaml"] = RULE;
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    const { io, cmds } = fakeIo((argv) => (argv[0] === "mise" ? { out: process.execPath } : argv.includes("--json-schema") ? { out: JSON.stringify({ is_error: false, structured_output: { worth: 1 } }) } : undefined));
    const cfg = unboxed();
    for (const [repo, boxed] of [["acme/web", false], ["acme/api", true], ["acme/web", false]] as const) {
      const from = cmds.length;
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo, body: JSON.stringify({ rule: `${repo}:errs`, rechecks: [] }) })).toEqual({ result: { findings: [], state: "", rechecks: [] } });
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-2", repo, body: verdict() })).toEqual({ verdict: { reply: { worth: 1 } } });
      const ran = cmds.slice(from).filter((c) => c.includes("/errs.sh") || c.includes("--json-schema"));
      expect(ran.map((c) => c.startsWith("nono run "))).toEqual([boxed, boxed]);
    }
  } finally {
    which.mockRestore();
  }
});

test("a judge task of a repo this runner does not have answers an error verdict and calls no agent", async () => {
  const { io, cmds } = fakeIo();
  const calls: unknown[] = [];
  const call = async (...a: unknown[]) => (calls.push(a), "{}");
  expect(await runTask(unboxed(), io, TENDER_DIR, { id: "T-1", repo: "acme/gone", body: verdict() }, "", call)).toEqual({ verdict: { error: "acme/gone: not a repo of this runner" } });
  expect(await runTask(unboxed(), io, TENDER_DIR, { id: "T-1", repo: "not a repo", body: verdict() }, "", call)).toEqual({ verdict: { error: "not a repo: not a repo of this runner" } });
  expect([calls, cmds]).toEqual([[], []]);
});

test("an intake task runs only its own repo's rule: an unknown repo, or a rule of another repo, is an error and runs nothing", async () => {
  repoFiles["config.yaml"] = RULE;
  const { io, cmds } = fakeIo();
  const run = (repo: string, rule: string) => runTask(unboxed(), io, TENDER_DIR, { id: "T-1", repo, body: JSON.stringify({ rule, rechecks: [] }) });
  expect(await run("acme/gone", "acme/web:errs")).toEqual({ result: { error: "acme/gone: not a repo of this runner", rechecks: [] } });
  expect(await run("acme/api", "acme/web:errs")).toEqual({ result: { error: "T-1: its rule is not one of acme/api's", rechecks: [] } });
  expect(await run("acme/web", "acme/api:errs")).toEqual({ result: { error: "T-1: its rule is not one of acme/web's", rechecks: [] } });
  expect(cmds).toEqual([]);
});

test("an unboxed judge gets its credential on each Claude and Codex source, no nono or profile, and nothing secret in its argv, env or passed-on output; only Codex's api-key runs a setup", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const access = `x.${Buffer.from(JSON.stringify({ exp: Math.trunc(Date.now() / 1000) + 7 * 86_400 })).toString("base64url")}.x`;
  mkdirSync(dirname(join(root, CODEX_AUTH)), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access, refresh_token: "host-refresh", id_token: `x.${Buffer.from('{"sub":"u"}').toString("base64url")}.x`, account_id: "acct" } }), { mode: 0o600 });
  fakeApiKey("claude");
  fakeApiKey("codex");
  const token = readFileSync(join(root, CLAUDE_TOKEN), "utf8");
  const CLAUDE_ENV = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_TMPDIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER"];
  const cases = [
    ["claude", "token", "CLAUDE_CODE_OAUTH_TOKEN", token],
    ["claude", "api-key", "ANTHROPIC_API_KEY", FAKE_API_KEY],
    ["codex", "api-key", "OPENAI_API_KEY", FAKE_API_KEY],
    ["codex", "login", undefined, undefined],
  ] as const;
  try {
    for (const [agent, source, name, secret] of cases) {
      const cfg = config({ defaults: { sandbox: "none" }, runner: { auth: { [agent]: source } } });
      let given = "";
      let leak = "";
      let encoded = "";
      const { io, cmds } = fakeIo((argv, opts) => {
        if (argv[0] === "mise") return { out: process.execPath };
        if (argv.includes("features")) return { out: CODEX_FEATURES };
        if (leak) return { code: 1, err: `rejected ${leak}` };
        if (encoded) return { out: encoded };
        const env = opts!.env!;
        const home = agent === "claude" ? env.CLAUDE_CONFIG_DIR! : env.CODEX_HOME!;
        expect(readdirSync(dirname(home)).sort()).toEqual(["cwd", "home", "tmp"]);
        expect([Object.keys(env).sort(), env.HOME, env.TMPDIR]).toEqual([["HOME", "LANG", "PATH", "TMPDIR", ...(agent === "claude" ? CLAUDE_ENV : ["CODEX_HOME"])].sort(), root, join(dirname(home), "tmp")]);
        for (const s of [FAKE_API_KEY, token, access]) expect(JSON.stringify([argv, env])).not.toContain(s);
        if (name) {
          expect(argv.slice(0, 2)).toEqual(["/bin/bash", "-c"]);
          const run = Bun.spawnSync([...argv.slice(0, 4), "printenv", name], { env: { ...env, SHELLOPTS: "xtrace" } });
          expect(run.exitCode).toBe(0);
          expect(run.stderr.toString()).not.toContain(secret);
          given = run.stdout.toString();
        } else expect(argv[0]).toBe(realpathSync(process.execPath));
        const written = existsSync(join(home, "auth.json")) ? JSON.parse(readFileSync(join(home, "auth.json"), "utf8")) : undefined;
        expect(written).toEqual(source === "login" ? { auth_mode: "chatgpt", tokens: { access_token: access, id_token: expect.any(String), account_id: "acct", refresh_token: "" } } : agent === "codex" ? { auth_mode: "apikey", OPENAI_API_KEY: FAKE_API_KEY } : undefined);
        expect(existsSync(join(home, ".claude.json"))).toBe(false);
        return { out: agent === "claude" ? JSON.stringify({ is_error: false, structured_output: { worth: 1 } }) : '{"worth":1}' };
      });
      expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, agent === "claude" ? "sonnet" : "gpt-5") })]).toEqual([source, { verdict: { reply: { worth: 1 } } }]);
      expect(given).toBe(secret ? `${secret}\n` : "");
      const escaped = [...(secret ?? access)].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
      encoded = agent === "claude" ? `{"is_error":false,"structured_output":{"worth":1,"reason":"${escaped}"}}` : `{"worth":1,"reason":"${escaped}"}`;
      expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, agent === "claude" ? "sonnet" : "gpt-5") })]).toEqual([source, { verdict: { error: `${agent}'s output holds a token of its login copy, so it is not passed on` } }]);
      const key = secret ?? access;
      const hidden = `${key.slice(0, 8)}\\u001b[0m${key.slice(8, 12)}\u200b${key.slice(12, 16)}\u2062${key.slice(16)}`;
      encoded = agent === "claude" ? `{"is_error":false,"structured_output":{"worth":1,"reason":"${hidden}"}}` : `{"worth":1,"reason":"${hidden}"}`;
      expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, agent === "claude" ? "sonnet" : "gpt-5") })]).toEqual([source, { verdict: { error: `${agent}'s output holds a token of its login copy, so it is not passed on` } }]);
      const nested = JSON.stringify({ x: `{"r":"${escaped}"}` });
      encoded = agent === "claude" ? JSON.stringify({ is_error: false, structured_output: { worth: 1, reason: nested } }) : JSON.stringify({ worth: 1, reason: nested });
      expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, agent === "claude" ? "sonnet" : "gpt-5") })]).toEqual([source, { verdict: { error: `${agent}'s output holds a token of its login copy, so it is not passed on` } }]);
      if (agent === "claude") {
        encoded = JSON.stringify({ is_error: true, result: `${"x".repeat(160)}${"!"}` }).replace("!", escaped);
        expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, "sonnet") })]).toEqual([source, { verdict: { error: `${agent}'s output holds a token of its login copy, so it is not passed on` } }]);
      }
      encoded = "";
      for (const shown of [key, `${key.slice(0, 8)}\x1b[31m${key.slice(8, 12)}\u200b\u200d${key.slice(12, 16)}\u2063\u180e${key.slice(16)}`, `${key.slice(0, 4)}\ufe0f\u{e0100}${key.slice(4, 8)}\u034f\u115f\u1160${key.slice(8, 12)}\u3164\uffa0\u2800${key.slice(12)}`]) {
        leak = shown;
        expect([source, await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict(agent, agent === "claude" ? "sonnet" : "gpt-5") })]).toEqual([source, { verdict: { error: `${agent}'s output holds a token of its login copy, so it is not passed on` } }]);
      }
      expect(cmds.some((c) => c.startsWith("nono"))).toBe(false);
      expect(readdirSync(join(root, ".intake"))).toEqual([]);
    }
  } finally {
    which.mockRestore();
  }
});

test("a Codex login judge that swaps its auth.json for a FIFO or an oversized file does not hang the runner; only the tokens written before it are checked", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const access = `x.${Buffer.from(JSON.stringify({ exp: Math.trunc(Date.now() / 1000) + 7 * 86_400 })).toString("base64url")}.x`;
  mkdirSync(dirname(join(root, CODEX_AUTH)), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access, refresh_token: "host-refresh", id_token: `x.${Buffer.from('{"sub":"u"}').toString("base64url")}.x`, account_id: "acct" } }), { mode: 0o600 });
  const cfg = config({ defaults: { sandbox: "none" }, runner: { auth: { codex: "login" } } });
  try {
    for (const swap of [(f: string) => Bun.spawnSync(["mkfifo", f]), (f: string) => writeFileSync(f, "x".repeat(65 * 1024))]) {
      let said = "fine";
      const { io, logs } = fakeIo((argv, opts) => {
        if (argv[0] === "mise") return { out: process.execPath };
        if (argv.includes("features")) return { out: CODEX_FEATURES };
        const file = join(opts!.env!.CODEX_HOME!, "auth.json");
        fs.rmSync(file);
        swap(file);
        return { out: JSON.stringify({ worth: 1, reason: said }) };
      });
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict("codex", "gpt-5") })).toEqual({ verdict: { reply: { worth: 1, reason: "fine" } } });
      expect(logs).toEqual([expect.stringContaining("intake: codex's login copy was not re-read after its run, so only the tokens written before it are checked: ")]);
      said = access;
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict("codex", "gpt-5") })).toEqual({ verdict: { error: "codex's output holds a token of its login copy, so it is not passed on" } });
    }
  } finally {
    which.mockRestore();
  }
});

test("a Codex login judge that writes an unquoted token into its auth.json does not get it logged", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const access = `x.${Buffer.from(JSON.stringify({ exp: Math.trunc(Date.now() / 1000) + 7 * 86_400 })).toString("base64url")}.x`;
  mkdirSync(dirname(join(root, CODEX_AUTH)), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, CODEX_AUTH), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access, refresh_token: "host-refresh", id_token: `x.${Buffer.from('{"sub":"u"}').toString("base64url")}.x`, account_id: "acct" } }), { mode: 0o600 });
  const cfg = config({ defaults: { sandbox: "none" }, runner: { auth: { codex: "login" } } });
  const planted = "rt_super_secret_refresh_token_99999";
  try {
    const { io, logs } = fakeIo((argv, opts) => {
      if (argv[0] === "mise") return { out: process.execPath };
      if (argv.includes("features")) return { out: CODEX_FEATURES };
      writeFileSync(join(opts!.env!.CODEX_HOME!, "auth.json"), `{"tokens":{"refresh_token":${planted}}}`);
      return { out: JSON.stringify({ worth: 1, reason: "fine" }) };
    });
    expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict("codex", "gpt-5") })).toEqual({ verdict: { reply: { worth: 1, reason: "fine" } } });
    expect(logs).toEqual(["intake: codex's login copy was not re-read after its run, so only the tokens written before it are checked: auth.json is not valid JSON"]);
  } finally {
    which.mockRestore();
  }
});

test("an unboxed api-key judge that swaps the key file for a FIFO or an oversized file does not hang the runner, and its key is still checked", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const path = fakeApiKey("claude");
  const cfg = config({ defaults: { sandbox: "none" }, runner: { auth: { claude: "api-key" } } });
  try {
    for (const swap of [(f: string) => Bun.spawnSync(["mkfifo", f]), (f: string) => writeFileSync(f, "x".repeat(65 * 1024), { mode: 0o600 })]) {
      let said = "fine";
      const { io } = fakeIo((argv) => {
        if (argv[0] === "mise") return { out: process.execPath };
        fs.rmSync(path);
        swap(path);
        return { out: JSON.stringify({ is_error: false, structured_output: { worth: 1, reason: said } }) };
      });
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict("claude", "sonnet") })).toEqual({ verdict: { reply: { worth: 1, reason: "fine" } } });
      fs.rmSync(path);
      fakeApiKey("claude");
      said = FAKE_API_KEY;
      expect(await runTask(cfg, io, TENDER_DIR, { id: "T-1", repo: "acme/web", body: verdict("claude", "sonnet") })).toEqual({ verdict: { error: "claude's output holds a token of its login copy, so it is not passed on" } });
      fs.rmSync(path);
      fakeApiKey("claude");
    }
  } finally {
    which.mockRestore();
  }
});

test("unboxed, a rule or judge the runner's deadline kills is a typed timeout, and one exiting 124 at once a plain failure", async () => {
  repoFiles["config.yaml"] = RULE;
  const cfg = config({ workspaceRoot: join(root, "ws"), defaults: { sandbox: "none" } });
  let body = "";
  const stub = (path: string) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 }));
  stub(join(root, "bin", "claude"));
  const claude = realpathSync(join(root, "bin", "claude"));
  const which = spyOn(Bun, "which").mockImplementation((cmd) => (cmd === "claude" ? claude : null));
  try {
    const { io } = fakeIo();
    const fake = io.run;
    io.run = async (argv, cwd, secs, opts) => {
      if (collecting(argv)) stub(argv[0]!);
      else if (!argv.includes(claude)) return fake(argv, cwd, secs, opts);
      return spawnRun(argv, cwd, Math.min(secs ?? 60, 1), opts);
    };
    const tasks = [{ id: "T-1", repo: "acme/web", body: JSON.stringify({ rule: "acme/web:errs", rechecks: [] }) }, { id: "T-2", repo: "acme/web", body: verdict() }];
    for (const [run, timeout] of [["exec sleep 5", true], ["exit 124", false]] as const) {
      body = run;
      stub(claude);
      const [rule, judge] = await Promise.all(tasks.map((t) => runTask(cfg, io, TENDER_DIR, t)));
      const answer = (o: object) => ("result" in o ? o.result : "verdict" in o ? o.verdict : o) as { error?: string; timeout?: true };
      expect([rule, judge].map((o) => [answer(o!).timeout ?? false, answer(o!).error?.includes(" exited 124")])).toEqual([[timeout, true], [timeout, true]]);
      if (timeout) expect(answer(judge!).error).toBe("claude exited 124: claude timed out after 1s");
      expect(answer(judge!).error).not.toContain(CLAUDE_TOKEN);
    }
  } finally {
    which.mockRestore();
  }
});
