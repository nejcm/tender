import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, recordedAgent, recordedAgentConfig } from "../src/agents";
import { claudeDir, claudeSessions, INBOX_HOOK, INBOX_WAITER, parseAgents } from "../src/agents/claude";
import { CLAUDE_TOKEN } from "../src/agents/claude/auth";
import { codexHome, codexState } from "../src/agents/codex";
import { fakeIo, root, session, useTempRoot } from "./helpers";

useTempRoot();

const NOW = 1_000_000_000;
const wt = (id: string) => join(root, "acme/web", id);
const agent = (o: object) => ({ pid: 1, cwd: "/w/a", kind: "interactive", startedAt: 1, sessionId: "s", name: "n", status: "busy", ...o });
const stateAt = (id: string) => join(wt(id), ".tender/run", "codex-state.json");
const hookFile = (id: string, o: unknown) => {
  mkdirSync(join(wt(id), ".tender/run"), { recursive: true });
  writeFileSync(stateAt(id), typeof o === "string" ? o : JSON.stringify(o));
};

test("claude transcript dir is in the ticket's own config dir and mirrors the cwd with non-alphanumerics as -", () => {
  expect(claudeDir("/home/u/agent-ws/acme/web.js/PER-10")).toBe("/home/u/agent-ws/acme/web.js/PER-10.claude/projects/-home-u-agent-ws-acme-web-js-PER-10");
  expect(claudeDir("/w/a-b").split("/").at(-1)).toBe(claudeDir("/w/a.b").split("/").at(-1));
});

test("transcripts lists regular .jsonl files only, never walking a symlinked dir", () => {
  const cd = claudeDir(wt("PER-1"));
  const sd = join(codexHome(wt("PER-1")), "sessions/2026/11");
  for (const d of [cd, sd]) mkdirSync(d, { recursive: true });
  for (const f of [join(cd, "a.jsonl"), join(cd, "b.txt"), join(sd, "r.jsonl")]) writeFileSync(f, "");
  symlinkSync(join(cd, "a.jsonl"), join(cd, "link.jsonl"));
  symlinkSync(root, join(sd, "loop"));
  expect(AGENTS.claude.transcripts(wt("PER-1"), root)).toEqual([join(cd, "a.jsonl")]);
  expect(AGENTS.codex.transcripts(wt("PER-1"), root)).toEqual([join(sd, "r.jsonl")]);
  expect(AGENTS.claude.transcripts(wt("PER-2"), root)).toEqual([]);
});

test("codex live state is the hook file lookup", async () => {
  hookFile("A", { state: "idle", ts: NOW });
  expect((await AGENTS.codex.live(root, []))(wt("A"), 0, NOW)).toEqual({ state: "idle", since: NOW, waitingFor: null });
});

test("parseAgents maps busy/waiting/idle by exact cwd, newest session wins", () => {
  const m = parseAgents([agent({ cwd: "/w/a", status: "idle", startedAt: 5 }), agent({ cwd: "/w/a", status: "busy", startedAt: 9 }), agent({ cwd: "/w/b", status: "waiting", waitingFor: "permission" }), agent({ cwd: "/w/c", status: "idle" })]);
  expect(Object.fromEntries(m)).toEqual({
    "/w/a": { state: "working", since: null, waitingFor: null },
    "/w/b": { state: "waiting", since: null, waitingFor: "permission" },
    "/w/c": { state: "idle", since: null, waitingFor: null },
  });
  expect(parseAgents([]).size).toBe(0);
});

test("parseAgents skips malformed records and neutralizes hostile strings", () => {
  const m = parseAgents(([1, null, "x", { cwd: 5, status: "busy" }, agent({ cwd: "/w/p", status: "__proto__" }), agent({ cwd: "/w/q", status: "waiting", waitingFor: "\x1b]52;c;ZXZpbA==\x07ok‮" + "y".repeat(500) }), agent({ cwd: "/w/r", status: "idle", waitingFor: "ignored" })]));
  expect([...m.keys()]).toEqual(["/w/p", "/w/q", "/w/r"]);
  expect(m.get("/w/p")!.state).toBe("unknown");
  expect(m.get("/w/q")!.waitingFor).toMatch(/^ok y+$/);
  expect(m.get("/w/q")!.waitingFor!.length).toBe(60);
  expect(m.get("/w/r")!.waitingFor).toBeNull();
});

test("codexState reads a fresh, well-formed <wt>/.tender/run/codex-state.json only", () => {
  const ok = { state: "waiting", ts: NOW - 5000 };
  hookFile("A", ok);
  expect(codexState(wt("A"), NOW - 60_000, NOW)).toEqual({ state: "waiting", since: NOW - 5000, waitingFor: "permission" });
  expect(codexState(wt("A"), NOW - 1000, NOW)).toBeUndefined();
  for (const o of [{ ...ok, state: "busy" }, { ...ok, state: "__proto__" }, { ...ok, ts: "1" }, { ...ok, ts: NOW + 3_600_000 }, [ok], "{", JSON.stringify(ok) + " ".repeat(5000)]) {
    hookFile("A", o);
    expect(codexState(wt("A"), NOW - 60_000, NOW)).toBeUndefined();
  }
  expect(codexState(wt("missing"), 0, NOW)).toBeUndefined();
});

test("codexState skips a symlinked .tender or .tender/run, a symlinked or FIFO state file", () => {
  const real = join(root, "real");
  mkdirSync(real);
  writeFileSync(join(real, "codex-state.json"), JSON.stringify({ state: "idle", ts: NOW }));
  mkdirSync(join(wt("L1"), ".tender"), { recursive: true });
  symlinkSync(real, join(wt("L1"), ".tender/run"));
  expect(codexState(wt("L1"), 0, NOW)).toBeUndefined();
  mkdirSync(join(root, "parent/run"), { recursive: true });
  writeFileSync(join(root, "parent/run/codex-state.json"), JSON.stringify({ state: "idle", ts: NOW }));
  mkdirSync(wt("L0"), { recursive: true });
  symlinkSync(join(root, "parent"), join(wt("L0"), ".tender"));
  expect(codexState(wt("L0"), 0, NOW)).toBeUndefined();
  mkdirSync(join(wt("L2"), ".tender/run"), { recursive: true });
  symlinkSync(join(real, "codex-state.json"), stateAt("L2"));
  expect(codexState(wt("L2"), 0, NOW)).toBeUndefined();
  mkdirSync(join(wt("F"), ".tender/run"), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", stateAt("F")]).exitCode).toBe(0);
  expect(codexState(wt("F"), 0, NOW)).toBeUndefined();
});

test("claudeSessions reads live <pid>.json records only, never through a symlink", () => {
  const dir = join(root, "c.claude");
  session(dir, { cwd: "/w/a", status: "idle" });
  const sessions = join(dir, "sessions");
  writeFileSync(join(sessions, "1.json"), JSON.stringify(agent({ pid: 1, procStart: "0" })));
  writeFileSync(join(sessions, "x.json"), JSON.stringify(agent({ pid: process.pid })));
  writeFileSync(join(sessions, "2.json"), "{");
  writeFileSync(join(root, "real.json"), JSON.stringify(agent({ pid: 3 })));
  symlinkSync(join(root, "real.json"), join(sessions, "3.json"));
  expect(claudeSessions(dir)).toEqual([expect.objectContaining({ pid: process.pid, cwd: "/w/a", status: "idle" })]);
  expect(claudeSessions(join(root, "none"))).toEqual([]);
  symlinkSync(sessions, join(root, "sessions"));
  mkdirSync(join(root, "d.claude"));
  symlinkSync(sessions, join(root, "d.claude", "sessions"));
  expect(claudeSessions(join(root, "d.claude"))).toEqual([]);
});


const hook = (dir: string) => Bun.spawn(["sh", "-c", INBOX_HOOK], { stdin: new Blob(["{}"]), stdout: "ignore", stderr: "pipe", env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });

test("inbox hook: exits 2 with the inbox line and consumes it; exits 0 outside a tender clone or once a newer waiter starts", async () => {
  const wt = join(root, "wt");
  mkdirSync(join(wt, ".tender/run"), { recursive: true });
  writeFileSync(join(wt, ".tender/run/inbox"), "read .tender/run/answer.md\n");
  const fire = hook(wt);
  expect(await fire.exited).toBe(2);
  expect(await new Response(fire.stderr).text()).toBe("read .tender/run/answer.md\n");
  expect(existsSync(join(wt, ".tender/run/inbox"))).toBe(false);
  const none = hook(join(root, "none"));
  expect(await none.exited).toBe(0);
  await new Response(none.stderr).text();
  const old = hook(wt);
  while (readFileSync(join(wt, ".tender/run/inbox.pid"), "utf8").trim() !== String(old.pid)) await Bun.sleep(20);
  writeFileSync(join(wt, ".tender/run/inbox.pid"), "1\n");
  expect(await old.exited).toBe(0);
  expect(await new Response(old.stderr).text()).toBe("");
});

test("sandboxed Claude restores a nested shell's phantom by reference, for either auth source", () => {
  const file = join(root, "session env");
  const proxy = "a".repeat(64);
  const env = { PATH: process.env.PATH!, CLAUDE_ENV_FILE: file, NONO_PROXY_TOKEN: proxy };
  const hook = (nono: boolean, source: string) => {
    const argv = AGENTS.claude.launch("/w", "p", nono, { source })[1];
    const settings = Bun.spawnSync(["sh", "-c", `printf %s ${argv[argv.indexOf("--settings") + 1]}`], { env }).stdout.toString();
    expect(settings).not.toContain(proxy);
    return JSON.parse(settings).hooks.SessionStart?.[0].hooks[0].command;
  };
  for (const [source, name] of [["token", "CLAUDE_CODE_OAUTH_TOKEN"], ["api-key", "ANTHROPIC_API_KEY"]] as const) {
    const command = hook(true, source);
    rmSync(file, { force: true });
    expect(Bun.spawnSync(["sh", "-c", command], { env: { ...env, NONO_PROXY_TOKEN: "" } }).exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(Bun.spawnSync(["sh", "-c", command], { env }).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`if [ -n "\${NONO_PROXY_TOKEN:-}" ]; then export ${name}="$NONO_PROXY_TOKEN"; fi\n`);
    const sourceFile = `. "$CLAUDE_ENV_FILE"; sh -c 'test "$${name}" = "$expected"'`;
    expect(Bun.spawnSync(["bash", "-uc", sourceFile], { env: { ...env, expected: proxy } }).exitCode).toBe(0);
    expect(Bun.spawnSync(["bash", "-uc", sourceFile], { env: { PATH: env.PATH, CLAUDE_ENV_FILE: file, [name]: "existing", expected: "existing" } }).exitCode).toBe(0);
  }
});

test("unsandboxed Claude restores a nested shell's credential by reference, for either auth source", () => {
  const file = join(root, "session env");
  const secret = "sk-secret-value";
  for (const [source, name] of [["token", "CLAUDE_CODE_OAUTH_TOKEN"], ["api-key", "ANTHROPIC_API_KEY"]] as const) {
    const [line, argv] = AGENTS.claude.launch("/w", "p", false, { source });
    const settings = Bun.spawnSync(["sh", "-c", `printf %s ${argv[argv.indexOf("--settings") + 1]}`]).stdout.toString();
    const command = JSON.parse(settings).hooks.SessionStart?.[0].hooks[0].command;
    expect(command).toBeString();
    rmSync(file, { force: true });
    const session = (script: string) => Bun.spawnSync(["bash", "-c", `${line}\nenv -u ${name} bash -uc "$0"`, script], { env: { PATH: process.env.PATH!, CLAUDE_ENV_FILE: file, [name]: secret, command } });
    expect(session(`sh -c "$command"`).exitCode).toBe(0);
    const written = readFileSync(file, "utf8");
    expect(written).not.toContain(secret);
    expect(written).toContain(`export ${name}="$`);
    expect(session(`. "$CLAUDE_ENV_FILE"; sh -c 'test "$${name}" = ${secret}'`).exitCode).toBe(0);
    rmSync(file, { force: true });
    expect(Bun.spawnSync(["sh", "-c", command], { env: { PATH: process.env.PATH!, CLAUDE_ENV_FILE: file } }).exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
  }
});

test("inbox waiter pattern matches the hook's shell, not Claude's own argv that carries the hook text", () => {
  const re = new RegExp(INBOX_WAITER);
  expect(re.test(`/bin/sh -c ${INBOX_HOOK}`)).toBe(true);
  const [, argv] = AGENTS.claude.launch("/w", "p", true);
  expect(re.test(`/usr/bin/claude ${argv.slice(1).join(" ")}`)).toBe(false);
  expect(re.test(`/home/u/.local/bin/nono run --profile x -- claude ${argv.slice(1).join(" ")}`)).toBe(false);
});

test("launch passes model and effort as quoted words: claude --model (opus when unset)/--effort, codex -m and -c before -C", () => {
  const [, claude] = AGENTS.claude.launch("'/w'", "P", false, { model: "opus[1m]", effort: "max" });
  expect(claude.slice(-5)).toEqual(["--model", "'opus[1m]'", "--effort", "'max'", "P"]);
  const [, codex] = AGENTS.codex.launch("'/w'", "P", false, { model: "gpt-5", effort: "high" });
  expect(codex.slice(-7)).toEqual(["-m", "'gpt-5'", "-c", `'model_reasoning_effort="high"'`, "-C", "'/w'", "P"]);
  expect(AGENTS.codex.launch("'/w'", "P", false, {})).toEqual(AGENTS.codex.launch("'/w'", "P", false));
  expect(AGENTS.claude.launch("'/w'", "P", true, { model: "sonnet" })[1].slice(-3)).toEqual(["--model", "'sonnet'", "P"]);
  expect(AGENTS.claude.launch("'/w'", "P", true)[1].slice(-3)).toEqual(["--model", "'opus'", "P"]);
  const settingsOf = (a?: { attribution?: boolean }) => {
    const argv = AGENTS.claude.launch("/w", "p", false, a)[1];
    return JSON.parse(Bun.spawnSync(["sh", "-c", `printf %s ${argv[argv.indexOf("--settings") + 1]}`]).stdout.toString());
  };
  expect(settingsOf().attribution).toEqual({ commit: "", pr: "" });
  expect(settingsOf({ attribution: false }).attribution).toEqual({ commit: "", pr: "" });
  expect(settingsOf({ attribution: true }).attribution).toBeUndefined();
  for (const a of [true, false]) {
    const s = settingsOf({ attribution: a });
    expect(s.permissions).toBeDefined();
    expect(s.hooks.Stop).toBeDefined();
  }
});

test("an unsandboxed claude env exports the setup token from the host file, and exits before claude when it is unreadable", async () => {
  const { shellEnv } = await AGENTS.claude.auth.token!.resolve(fakeIo().io, { dir: "/w.claude", nono: false, purpose: "primary" });
  const sh = async () => {
    const p = Bun.spawn(["/bin/bash", "-c", `${shellEnv}\nprintf '%s|' "$CLAUDE_CODE_OAUTH_TOKEN"; printenv CLAUDE_CODE_OAUTH_TOKEN`], { env: { HOME: root, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"] });
    return [await new Response(p.stdout).text(), await p.exited];
  };
  writeFileSync(join(root, CLAUDE_TOKEN), "fake-setup-token\n");
  expect(await sh()).toEqual(["fake-setup-token|fake-setup-token\n", 0]);
  rmSync(join(root, CLAUDE_TOKEN));
  expect(await sh()).toEqual(["", 1]);
  mkdirSync(join(root, CLAUDE_TOKEN));
  expect(await sh()).toEqual(["", 1]);
});

test("recordedAgentConfig reads a plain name or JSON, and nothing invalid", () => {
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  const rec = (s: string) => (writeFileSync(join(dir, "gh-1.agent"), s), recordedAgentConfig(dir, "gh-1"));
  expect(rec("codex\n")).toEqual({ name: "codex", model: undefined, effort: undefined });
  expect(rec('{"name":"claude","model":"opus[1m]","effort":"max"}')).toEqual({ name: "claude", model: "opus[1m]", effort: "max" });
  expect(recordedAgent(dir, "gh-1")).toBe("claude");
  for (const bad of ["gpt", "{", "null", '{"name":"codex","effort":"max"}', '{"name":"claude","model":"a b"}', '{"name":"claude","model":7}']) expect(rec(bad)).toBeUndefined();
  expect(recordedAgentConfig(dir, "gh-2")).toBeUndefined();
});
