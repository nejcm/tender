import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS } from "../src/agents";
import { type Agent, openTool, readTail } from "../src/agents/agent";
import { claudeDir, claudeHome } from "../src/agents/claude";
import { codexHome, codexState } from "../src/agents/codex";
import { resolve, STALE_MS, UNKNOWN } from "../src/session/state";
import { rows, snapshot, table } from "../src/ui/status";
import { claudeFile, config, fakeIo, root, session, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();

const T = 1_000_000;
const NOW = T * 1000;
const wt = (id: string) => join(root, "acme/web", id);
const launched = (id: string) => (worktree(id), writeFileSync(join(root, "acme/web", `${id}.agent`), "codex"), writeFileSync(join(root, "acme/web", `${id}.sh`), ""), utimesSync(join(root, "acme/web", `${id}.sh`), T - 60, T - 60));
const stateAt = (id: string) => join(wt(id), ".tender/run", "codex-state.json");
const hookFile = (id: string, o: unknown) => {
  mkdirSync(join(wt(id), ".tender/run"), { recursive: true });
  writeFileSync(stateAt(id), typeof o === "string" ? o : JSON.stringify(o));
};

test("resolve: ended/orphan first, then the feed, stale working is unknown unless a tool call is open", () => {
  const working = { state: "working" as const, since: NOW - STALE_MS - 1, waitingFor: null };
  const withTool = { ...working, tool: { name: "Bash", since: NOW - STALE_MS - 1 } };
  expect(resolve("ended", working, 0, NOW).state).toBe("ended");
  expect(resolve("ended", withTool, 0, NOW)).toEqual({ state: "ended", since: null, waitingFor: null });
  expect(resolve("handoff", withTool, 0, NOW)).toEqual({ state: "ended", since: null, waitingFor: null });
  expect(resolve("orphan", working, 0, NOW).state).toBe("ended");
  expect(resolve("orphan", withTool, 0, NOW)).toEqual({ state: "ended", since: null, waitingFor: null });
  expect(resolve("running", undefined, 0, NOW)).toEqual(UNKNOWN);
  expect(resolve("running", working, 1000, NOW)).toBe(working);
  expect(resolve("running", working, null, NOW)).toEqual(UNKNOWN);
  expect(resolve("running", working, STALE_MS + 1, NOW)).toEqual(UNKNOWN);
  expect(resolve("running", withTool, STALE_MS + 1, NOW)).toBe(withTool);
  expect(resolve("running", { ...working, state: "idle" }, null, NOW).state).toBe("idle");
  expect(resolve("running", { ...working, since: null }, null, NOW).state).toBe("working");
});

test("snapshot reads each running ticket's own session records, maps rows by exact cwd, and shows state in table and JSON", async () => {
  for (const id of ["PER-1", "PER-2", "PER-3"]) worktree(id);
  session(`${wt("PER-1")}.claude`, { cwd: wt("PER-1"), status: "waiting", waitingFor: "permission" });
  session(`${wt("PER-2")}.claude`, { cwd: `${wt("PER-2")}/sub`, status: "busy" });
  session(`${wt("PER-3")}.claude`, { cwd: wt("PER-3"), status: "busy" });
  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(["acme/web/PER-1", "acme/web/PER-2"]) : undefined));
  const rs = await snapshot(config(), io, root, NOW);
  const none = await snapshot(config(), fakeIo().io, root, NOW);
  expect(rs.map((r) => [r.id, r.session, r.state, r.waitingFor])).toEqual([["PER-1", "running", "waiting", "permission"], ["PER-2", "running", "unknown", null], ["PER-3", "orphan", "ended", null]]);
  expect(JSON.parse(JSON.stringify(rs))[0]).toMatchObject({ state: "waiting", waitingFor: "permission", stateSince: null });
  expect(table(rs).split("\n")[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+running\s+waiting: permission\s+/);

  expect(none.every((r) => r.state === "ended")).toBe(true);
  const broken = await snapshot(config(), io, root, NOW, async () => () => undefined);
  expect(broken[0]!.state).toBe("unknown");
});

test("codex rows read the hook file; one from before the launch is ignored", async () => {
  launched("PER-4");
  launched("PER-5");
  hookFile("PER-4", { state: "idle", ts: NOW - 10_000 });
  hookFile("PER-5", { state: "working", ts: (T - 120) * 1000 });
  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(["acme/web/PER-4", "acme/web/PER-5"]) : undefined));
  const rs = await snapshot(config(), io, root, NOW, (a) => (a === "claude" ? Promise.reject(new Error("not for codex")) : AGENTS[a].live(root, [])));
  expect(rs.map((r) => [r.state, r.stateSince])).toEqual([["idle", NOW - 10_000], ["unknown", null]]);
});

const script = join(import.meta.dir, "..", "scripts", "codex-hooks.sh");
const hooks = (file: string) => Bun.spawnSync(["bash", script, file]);

test("codex-hooks.sh adds one tender block, is idempotent, keeps user content and refuses damaged markers", () => {
  const file = join(root, "config.toml");
  const user = 'model = "x"\n\n[projects."/p"]\ntrust_level = "trusted"\n';
  writeFileSync(file, user);
  expect(hooks(file).exitCode).toBe(0);
  const once = readFileSync(file, "utf8");
  expect(once.startsWith(user)).toBe(true);
  expect(hooks(file).stdout.toString()).toMatch(/^ok /);
  expect(readFileSync(file, "utf8")).toBe(once);
  const parsed = Bun.TOML.parse(once) as any;
  expect(Object.keys(parsed.hooks).sort()).toEqual(["PermissionRequest", "PostToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
  expect(parsed.projects["/p"].trust_level).toBe("trusted");

  writeFileSync(file, once.replace("timeout = 2", "timeout = 9") + 'extra = "kept"\n');
  expect(hooks(file).exitCode).toBe(0);
  const again = readFileSync(file, "utf8");
  expect(again).toContain('extra = "kept"');
  expect(again.match(/>>> tender state hooks/g)!.length).toBe(1);
  expect(again).not.toContain("timeout = 9");

  const [b, e] = ["# >>> tender state hooks (managed by scripts/codex-hooks.sh)", "# <<< tender state hooks"];
  for (const bad of [user + `${b}\nmine = 1\n`, user + `${e}\nkeep = 2\n${b}\nmine = 1\n`, user + `${b}\n${e}\n${b}\n${e}\n`, `hooks = {}\n${user}`]) {
    writeFileSync(file, bad);
    expect(hooks(file).exitCode).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(bad);
  }
  expect(readdirSync(root).filter((f) => f.startsWith("config.toml."))).toEqual([]);
});

test("the installed hook command writes only into a real <cwd>/.tender/run and tender accepts it", () => {
  const file = join(root, "config.toml");
  hooks(file);
  const parsed = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  const run = (event: string, cwd: string) => Bun.spawnSync(["sh", "-c", parsed.hooks[event][0].hooks[0].command], { cwd, stdin: Buffer.from('{"session_id":"s"}') }).exitCode;
  mkdirSync(join(wt("PER-9"), ".tender/run"), { recursive: true });
  for (const [event, state] of [["UserPromptSubmit", "working"], ["PermissionRequest", "waiting"]]) {
    expect(run(event!, wt("PER-9"))).toBe(0);
    expect(codexState(wt("PER-9"), Date.now() - 5000, Date.now())?.state).toBe(state as any);
  }
  expect(readdirSync(join(wt("PER-9"), ".tender/run"))).toEqual(["codex-state.json"]);

  mkdirSync(wt("PER-10"), { recursive: true });
  expect(run("Stop", wt("PER-10"))).toBe(0);
  expect(existsSync(join(wt("PER-10"), ".tender/run"))).toBe(false);
  const outside = join(root, "outside");
  mkdirSync(outside);
  mkdirSync(join(wt("PER-10"), ".tender"));
  symlinkSync(outside, join(wt("PER-10"), ".tender/run"));
  expect(run("Stop", wt("PER-10"))).toBe(0);
  expect(readdirSync(outside)).toEqual([]);
  mkdirSync(join(outside, "run"));
  mkdirSync(wt("PER-11"), { recursive: true });
  symlinkSync(outside, join(wt("PER-11"), ".tender"));
  expect(run("Stop", wt("PER-11"))).toBe(0);
  expect(readdirSync(join(outside, "run"))).toEqual([]);
});

test("claude running with an open tool call in its transcript shows working (tool running <age>), not unknown", async () => {
  const toolAt = (T - 360) * 1000;
  const toolTs = new Date(toolAt).toISOString();
  const laterTs = new Date((T - 60) * 1000).toISOString();
  const toolUse = (id: string, name = "Bash", at = toolTs, msgId?: string) => JSON.stringify({ type: "assistant", timestamp: at, message: { ...(msgId && { id: msgId }), role: "assistant", content: [{ type: "tool_use", id, name, input: { command: "codex exec review" } }] } });
  const toolRes = (id: string, at = laterTs) => JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: false }] } });
  const progress = JSON.stringify({ type: "progress", timestamp: laterTs, data: { type: "bash_progress" } });
  const launchClaude = (id: string, ...lines: string[]) => {
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
    utimesSync(join(root, "acme/web", `${id}.sh`), T - 1200, T - 1200);
    const f = claudeFile(wt(id), "s.jsonl", ...lines);
    utimesSync(f, T - 60, T - 60);
  };

  launchClaude("PER-1", toolUse("toolu_01"), progress);
  session(`${wt("PER-1")}.claude`, { cwd: wt("PER-1") });
  launchClaude("PER-2", toolUse("toolu_01"), toolUse("toolu_02", "Bash", laterTs), toolRes("toolu_02"));
  launchClaude("PER-3", toolUse("toolu_01"), toolRes("toolu_01"));
  launchClaude("PER-4", toolUse("toolu_01"));
  session(`${wt("PER-4")}.claude`, { cwd: wt("PER-4"), status: "waiting", waitingFor: "permission" });
  launchClaude("PER-5", toolUse("toolu_01"));
  session(`${wt("PER-5")}.claude`, { cwd: wt("PER-5"), status: "idle" });
  launchClaude("PER-6", toolUse("toolu_01"));
  session(`${wt("PER-6")}.claude`, { cwd: wt("PER-6"), status: "busy" });
  launchClaude("PER-7", toolUse("toolu_01"));

  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(["PER-1", "PER-2", "PER-3", "PER-4", "PER-5", "PER-6"].map((id) => `acme/web/${id}`)) : undefined));
  const rs = await snapshot(config(), io, root, NOW);
  expect(rs.map((r) => [r.id, r.state, r.tool])).toEqual([
    ["PER-1", "working", { name: "Bash", since: toolAt, ageMs: 360_000 }],
    ["PER-2", "working", { name: "Bash", since: toolAt, ageMs: 360_000 }],
    ["PER-3", "unknown", null],
    ["PER-4", "waiting", null],
    ["PER-5", "idle", null],
    ["PER-6", "working", { name: "Bash", since: toolAt, ageMs: 360_000 }],
    ["PER-7", "ended", null],
  ]);
  const lines = table(rs).split("\n");
  expect(lines[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+running\s+working \(tool running 6m\)\s+/);
  expect(lines[2]).toMatch(/^PER-2\s+acme\/web\s+claude\s+running\s+working \(tool running 6m\)\s+/);
  expect(lines[3]).toMatch(/^PER-3\s+acme\/web\s+claude\s+running\s+unknown\s+/);
  expect(lines[4]).toMatch(/^PER-4\s+acme\/web\s+claude\s+running\s+waiting: permission\s+/);
  expect(lines[5]).toMatch(/^PER-5\s+acme\/web\s+claude\s+running\s+idle\s+/);
  expect(lines[6]).toMatch(/^PER-6\s+acme\/web\s+claude\s+running\s+working \(tool running 6m\)\s+/);
  expect(lines[7]).toMatch(/^PER-7\s+acme\/web\s+claude\s+orphan\s+process gone\s+/);

  const missingFeed = rows(config(), new Map([["acme/web/PER-1", "@0"]]), root, NOW);
  expect(missingFeed.find((r) => r.id === "PER-1")!.state).toBe("unknown");
});

test("codex running with an open tool call stays working past STALE_MS and without hooks; closed tools clear it", async () => {
  const toolAt = (T - 720) * 1000;
  const toolTs = new Date(toolAt).toISOString();
  const writeCodex = (id: string, ...lines: string[]) => {
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.agent`), "codex");
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
    utimesSync(join(root, "acme/web", `${id}.sh`), T - 1200, T - 1200);
    const sd = join(codexHome(wt(id)), "sessions/2026/12/18");
    mkdirSync(sd, { recursive: true });
    const f = join(sd, "rollout-1.jsonl");
    writeFileSync(f, [JSON.stringify({ type: "session_meta", timestamp: toolTs, payload: { id: "1", cwd: wt(id) } }), ...lines, ""].join("\n"));
    utimesSync(f, T - 720, T - 720);
  };
  const fnCall = JSON.stringify({ type: "response_item", timestamp: toolTs, payload: { type: "function_call", name: "exec_command", call_id: "call_1", arguments: '{"cmd":"bun test"}' } });
  const fnOut = JSON.stringify({ type: "response_item", timestamp: toolTs, payload: { type: "function_call_output", call_id: "call_1", output: "ok" } });
  const customCall = JSON.stringify({ type: "response_item", timestamp: toolTs, payload: { type: "custom_tool_call", name: "exec", call_id: "call_2", status: "completed", input: "x" } });
  const customOut = JSON.stringify({ type: "response_item", timestamp: toolTs, payload: { type: "custom_tool_call_output", call_id: "call_2", output: "ok" } });

  writeCodex("PER-1", fnCall);
  hookFile("PER-1", { state: "working", ts: toolAt });
  writeCodex("PER-2", customCall);
  writeCodex("PER-3", fnCall, fnOut);
  hookFile("PER-3", { state: "working", ts: toolAt });
  writeCodex("PER-4", customCall, customOut);

  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(["PER-1", "PER-2", "PER-3", "PER-4"].map((id) => `acme/web/${id}`)) : undefined));
  const rs = await snapshot(config(), io, root, NOW);
  expect(rs.map((r) => [r.id, r.state, r.tool])).toEqual([
    ["PER-1", "working", { name: "exec_command", since: toolAt, ageMs: 720_000 }],
    ["PER-2", "working", { name: "exec", since: toolAt, ageMs: 720_000 }],
    ["PER-3", "unknown", null],
    ["PER-4", "unknown", null],
  ]);
  const lines = table(rs).split("\n");
  expect(lines[1]).toMatch(/^PER-1\s+acme\/web\s+codex\s+running\s+working \(tool running 12m\)\s+/);
  expect(lines[2]).toMatch(/^PER-2\s+acme\/web\s+codex\s+running\s+working \(tool running 12m\)\s+/);
});

test("open tool lookup refuses a transcript resolving outside the ticket's own config dir", async () => {
  worktree("PER-1");
  writeFileSync(join(root, "acme/web", "PER-1.sh"), "");
  utimesSync(join(root, "acme/web", "PER-1.sh"), T - 1200, T - 1200);
  const f = claudeFile(wt("PER-1"), "s.jsonl", JSON.stringify({ type: "assistant", timestamp: new Date((T - 60) * 1000).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }));
  utimesSync(f, T - 60, T - 60);
  const other = join(root, "acme/web/PER-2.claude");
  mkdirSync(other, { recursive: true });
  renameSync(join(claudeHome(wt("PER-1")), "projects"), join(other, "projects"));
  symlinkSync(join(other, "projects"), join(claudeHome(wt("PER-1")), "projects"));
  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(["acme/web/PER-1"]) : undefined));
  const [r] = await snapshot(config(), io, root, NOW);
  expect(r!.state).toBe("unknown");
});

test("open tool detection clears orphaned calls on turn end, user prompt or new message, keeps same-message text, and falls back to file mtime without timestamp", async () => {
  const toolTs = new Date((T - 180) * 1000).toISOString();
  const toolUse = (msgId?: string) => JSON.stringify({ type: "assistant", timestamp: toolTs, message: { ...(msgId && { id: msgId }), role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } });
  const text = (msgId?: string) => JSON.stringify({ type: "assistant", timestamp: toolTs, message: { ...(msgId && { id: msgId }), role: "assistant", content: [{ type: "text", text: "hi" }] } });
  const mk = (id: string, mtimeSec: number, ...lines: string[]) => {
    worktree(id);
    writeFileSync(join(root, "acme/web", `${id}.sh`), "");
    utimesSync(join(root, "acme/web", `${id}.sh`), T - 1200, T - 1200);
    const f = claudeFile(wt(id), "s.jsonl", ...lines);
    utimesSync(f, mtimeSec, mtimeSec);
  };
  mk("PER-1", T - 60, toolUse("m1"), text("m1"));
  mk("PER-2", T - 60, toolUse("m1"), text("m2"));
  mk("PER-3", T - 60, toolUse(), JSON.stringify({ type: "user", message: { role: "user", content: "next prompt" } }));
  mk("PER-4", T - 60, toolUse(), JSON.stringify({ type: "system", subtype: "turn_duration" }));
  mk("PER-5", T - 240, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }));

  const ids = ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5"];
  const { io } = fakeIo((argv) => (argv[0] === "tmux" ? windowsOut(ids.map((id) => `acme/web/${id}`)) : undefined));
  const rs = await snapshot(config(), io, root, NOW);
  expect(rs.map((r) => [r.id, r.state, r.tool?.ageMs ?? null])).toEqual([
    ["PER-1", "working", 180_000],
    ["PER-2", "unknown", null],
    ["PER-3", "unknown", null],
    ["PER-4", "unknown", null],
    ["PER-5", "working", 240_000],
  ]);
});

test("openTool cleans control chars, caps tool name at 40 chars, and falls back to tool when empty", () => {
  const toolTs = new Date((T - 60) * 1000).toISOString();
  const use = (name: string) => JSON.stringify({ type: "assistant", timestamp: toolTs, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input: {} }] } });
  claudeFile(wt("PER-1"), "s.jsonl", use("\x1b[31mBash\x07\n"));
  claudeFile(wt("PER-2"), "s.jsonl", use("a".repeat(60)));
  claudeFile(wt("PER-3"), "s.jsonl", use("\x1b[2J\x07\n"));
  expect(openTool(AGENTS.claude, wt("PER-1"), 0)?.name).toBe("Bash");
  expect(openTool(AGENTS.claude, wt("PER-2"), 0)?.name).toBe("a".repeat(40));
  expect(openTool(AGENTS.claude, wt("PER-3"), 0)?.name).toBe("tool");
});

test("claude openTool clears on API error and array user text, and a tool close without an id clears all open tools", () => {
  const toolTs = new Date((T - 60) * 1000).toISOString();
  const use = (id: string, msgId?: string) => JSON.stringify({ type: "assistant", timestamp: toolTs, message: { ...(msgId && { id: msgId }), role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
  claudeFile(wt("PER-1"), "s.jsonl", use("t1", "m1"), JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", message: { id: "m1", role: "assistant", content: [] } }));
  claudeFile(wt("PER-2"), "s.jsonl", use("t1"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "stop that" }] } }));
  claudeFile(wt("PER-3"), "s.jsonl", use("t1"), use("t2"), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }));
  expect(openTool(AGENTS.claude, wt("PER-1"), 0)).toBeUndefined();
  expect(openTool(AGENTS.claude, wt("PER-2"), 0)).toBeUndefined();
  expect(openTool(AGENTS.claude, wt("PER-3"), 0)).toBeUndefined();
});

test("codex openTool clears on task_complete, turn_aborted, user_message, user/assistant message, and id-less output", () => {
  const toolTs = new Date((T - 60) * 1000).toISOString();
  const fnCall = (id: string) => JSON.stringify({ type: "response_item", timestamp: toolTs, payload: { type: "function_call", name: "exec_command", call_id: id, arguments: "{}" } });
  const writeCodex = (id: string, ...lines: string[]) => {
    const sd = join(codexHome(wt(id)), "sessions/2026/12/18");
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, "rollout-1.jsonl"), [JSON.stringify({ type: "session_meta", timestamp: toolTs, payload: { id: "1", cwd: wt(id) } }), ...lines, ""].join("\n"));
  };
  writeCodex("PER-1", fnCall("c1"), JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }));
  writeCodex("PER-2", fnCall("c1"), JSON.stringify({ type: "event_msg", payload: { type: "turn_aborted" } }));
  writeCodex("PER-3", fnCall("c1"), JSON.stringify({ type: "event_msg", payload: { type: "user_message" } }));
  writeCodex("PER-4", fnCall("c1"), JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }));
  writeCodex("PER-5", fnCall("c1"), JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } }));
  writeCodex("PER-6", fnCall("c1"), fnCall("c2"), JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "ok" } }));
  writeCodex("PER-7", fnCall("c1"), JSON.stringify({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "sys" }] } }));
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5", "PER-6"]) expect(openTool(AGENTS.codex, wt(id), 0)).toBeUndefined();
  expect(openTool(AGENTS.codex, wt("PER-7"), 0)?.name).toBe("exec_command");
});

test("readTail re-checks cwd on the opened fd and refuses a file swapped after lookup", () => {
  const f = claudeFile(wt("PER-1"), "s.jsonl", JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }));
  expect(readTail(AGENTS.claude, wt("PER-1"), 0)).toBeDefined();
  const swap = join(claudeDir(wt("PER-1")), "swap.tmp");
  writeFileSync(swap, `${JSON.stringify({ type: "user", cwd: "/elsewhere" })}\n${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hijacked" }] } })}\n`);
  const swapped: Agent = {
    ...AGENTS.claude,
    store: (w) => {
      renameSync(swap, f);
      return AGENTS.claude.store(w);
    },
  };
  expect(readTail(swapped, wt("PER-1"), 0)).toBeUndefined();
});
