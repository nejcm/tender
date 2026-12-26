import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { originRepo } from "../src/config/config";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { OBSERVED_MS } from "../src/hub/areas";
import { join as redeem, newAgent, ownerToken } from "../src/hub/auth";
import { findTask, propose } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { linkState } from "../src/node/link";
import { observe, reportObserved } from "../src/node/observe";
import { ancestors, bind, enqueue, hook, inLiveSession, installHooks, presence, pull, reap, register, sessionProcess, sessions, taskOf, TENDER_HOOK, withHooks } from "../src/node/registry";
import { nodeHooks } from "../src/agents/agent";
import { AGENTS } from "../src/agents";
import type { Config } from "../src/types";
import { GIT, psStat, TENDER_DIR } from "../src/util";
import { spawnRun, TIMEOUT } from "../src/run";
import { CLI_TIMEOUT, BARE, config, fakeIo, raw, root, useTempRoot, nodeStore, liveCheckoutEnv, noSessionSecrets, repoSecret, SESSION_SECRETS, withEnv } from "./helpers";

useTempRoot();

const NOW = 1_000_000;
const T0 = Date.UTC(2026, 10, 1);
const SID = "0b9c1d6e-4f3a-4e2b-9a51-7d2c8e6f1a30";
const db = () => nodeStore(join(root, NODE_DB));
const self = sessionProcess(process.pid)!;
const event = (hook_event_name: string, o: object = {}) => ({ session_id: SID, cwd: "/w/web", hook_event_name, permission_mode: "bypassPermissions", ...o });
const repoOf = (cwd: string) => (cwd === "/w/web" ? "acme/web" : undefined);
const tender = (args: string[], stdin?: Buffer) => Bun.spawnSync([process.execPath, join(TENDER_DIR, "tender.ts"), ...args], { env: { ...process.env, HOME: root }, stdin, stdout: "pipe", stderr: "pipe" });

test("a session registers with CLI, id, native address (none for Claude), repo and mode, and SessionEnd removes it", () => {
  const d = db();
  expect(hook(d, NOW, "claude", event("SessionStart"), self, { CLAUDE_CODE_MESSAGING_SOCKET: "/run/user/1/cc-socks/9.sock" }, repoOf)).toBe("");
  expect(hook(d, NOW + 1, "codex", event("SessionStart", { cwd: "/elsewhere", permission_mode: "default" }), self, {}, repoOf)).toBe("");
  expect(sessions(d).map(({ cli, id, address, repo, mode, pid, dead_at }) => ({ cli, id, address, repo, mode, pid, dead_at }))).toEqual([
    { cli: "claude", id: SID, address: null, repo: "acme/web", mode: "bypassPermissions", pid: process.pid, dead_at: null },
    { cli: "codex", id: SID, address: SID, repo: null, mode: "default", pid: process.pid, dead_at: null },
  ]);
  hook(d, NOW + 2, "claude", event("UserPromptSubmit", { permission_mode: "plan" }), self, {}, repoOf);
  expect(sessions(d)[0]).toMatchObject({ address: null, mode: "plan", registered_at: NOW });
  hook(d, NOW + 3, "claude", event("SessionEnd"), self, {}, repoOf);
  expect(sessions(d).map((s) => s.cli)).toEqual(["codex"]);
  for (const bad of [{}, null, event("SessionStart", { session_id: "../x" }), event("SessionStart", { session_id: 7 })]) expect(hook(d, NOW, "claude", bad, self, {}, repoOf)).toBe("");
  expect(sessions(d)).toHaveLength(1);
});

test("the presence payload carries a session's repo without a branch, as on a detached HEAD", () => {
  const d = db();
  register(d, NOW, { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: null });
  register(d, NOW, { cli: "claude", id: "s2", address: null, repo: "acme/web", mode: null });
  d.run("UPDATE sessions SET head = 'feat/x' WHERE id = 's2'");
  expect(presence(d, true)).toEqual([
    { session_ref: "claude:s1", state: "idle", repo: "acme/web" },
    { session_ref: "claude:s2", state: "idle", branch: "feat/x", repo: "acme/web" },
  ]);
  expect(presence(d)).toEqual([
    { session_ref: "claude:s1", state: "idle" },
    { session_ref: "claude:s2", state: "idle" },
  ]);
});

test("a claim made from inside a session binds its task to that live session only", () => {
  const d = db();
  hook(d, NOW, "claude", event("SessionStart"), self, {}, repoOf);
  hook(d, NOW, "codex", event("SessionStart", { session_id: "other" }), { pid: 1, start: "0" }, {}, repoOf);
  expect(bind(d, "T-3", self)).toBe(true);
  expect(sessions(d).map((s) => [s.id, s.task])).toEqual([[SID, "T-3"], ["other", null]]);
  expect(bind(d, "T-4", { pid: self.pid, start: "recycled" })).toBe(false);
  d.run("UPDATE sessions SET dead_at = ?", [NOW]);
  expect(bind(d, "T-5", self)).toBe(false);
  expect(sessions(d)[0]!.task).toBe("T-3");
});

test("the pull returns each pending message once, as additionalContext or Codex's Stop continuation", () => {
  const d = db();
  enqueue(d, "claude", SID, "first");
  enqueue(d, "claude", SID, "second");
  enqueue(d, "codex", SID, "for codex");
  const out = (cli: "claude" | "codex", name: string) => hook(d, NOW, cli, event(name), self, {}, repoOf);
  expect(JSON.parse(out("claude", "UserPromptSubmit"))).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "first\n\nsecond" } });
  expect(out("claude", "Stop")).toBe("");
  expect(out("claude", "SessionStart")).toBe("");
  enqueue(d, "claude", SID, "third");
  expect(JSON.parse(out("claude", "Stop"))).toEqual({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "third" } });
  expect(JSON.parse(out("codex", "Stop"))).toEqual({ decision: "block", reason: "for codex" });
  expect(out("codex", "UserPromptSubmit")).toBe("");
});

test("a large inbox is pulled in hook-sized parts, in order, with nothing lost or repeated", () => {
  const d = db();
  const sent = Array.from({ length: 7 }, (_, i) => `${i}`.repeat(3000));
  enqueue(d, "claude", "big", "x".repeat(25_000));
  for (const m of sent) enqueue(d, "claude", "big", m);
  expect(pull(d, "claude", "big")).toEqual(["x".repeat(25_000)]);
  const got: string[][] = [];
  for (let part; (part = pull(d, "claude", "big")).length; ) got.push(part);
  expect(got.map((p) => p.length)).toEqual([3, 3, 1]);
  expect(got.flat()).toEqual(sent);
});

test("a session whose process is gone without SessionEnd is marked dead; a live or re-registered one is not", () => {
  const d = db();
  register(d, NOW, { cli: "claude", id: "live", address: null, repo: null, mode: null }, self);
  register(d, NOW, { cli: "claude", id: "gone", address: null, repo: null, mode: null }, { pid: process.pid, start: "0" });
  register(d, NOW, { cli: "codex", id: "nopid", address: null, repo: null, mode: null });
  reap(d, NOW + 5);
  expect(sessions(d).map((s) => [s.id, s.dead_at])).toEqual([["gone", NOW + 5], ["live", null], ["nopid", null]]);
  reap(d, NOW + 9);
  expect(sessions(d).find((s) => s.id === "gone")!.dead_at).toBe(NOW + 5);
  register(d, NOW + 10, { cli: "claude", id: "gone", address: null, repo: null, mode: null }, self);
  expect(sessions(d).find((s) => s.id === "gone")!.dead_at).toBeNull();
});

test("a session re-registered while reap checks it stays live", () => {
  const d = db();
  register(d, NOW, { cli: "claude", id: "s", address: null, repo: null, mode: null }, { pid: process.pid, start: "0" });
  reap(d, NOW + 5, () => (register(d, NOW + 5, { cli: "claude", id: "s", address: null, repo: null, mode: null }, self), false));
  expect(sessions(d)[0]).toMatchObject({ pid: self.pid, proc_start: self.start, dead_at: null });
});

test("tender hook creates a missing workspace root", () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ workspaceRoot: join(root, "new") })));
  const r = tender(["hook", "codex", "--config", cfg], Buffer.from(JSON.stringify(event("SessionStart"))));
  expect(r.exitCode).toBe(0);
  expect(sessions(nodeStore(join(root, "new", NODE_DB)))).toHaveLength(1);
}, CLI_TIMEOUT);

test("tender hook, run by a CLI through the printed command, registers the CLI's process and is reaped after it exits", () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const project = join(root, "web");
  mkdirSync(project);
  for (const a of [["init", "-q"], ["remote", "add", "origin", "git@github.com:acme/web.git"]]) expect(Bun.spawnSync(["git", "-C", project, ...a]).exitCode).toBe(0);
  const printed = JSON.parse(tender(["hook", "claude", "--print", "--config", cfg]).stdout.toString());
  expect(printed).toEqual({ hooks: nodeHooks(printed.hooks.Stop[0].hooks[0].command) });
  const command: string = printed.hooks.Stop[0].hooks[0].command;
  expect(command).toContain(`hook claude --config '${cfg}'`);
  // A stand-in CLI: runs the hook command through `sh -c` as Claude Code does, and exits.
  const cli = (payload: object) => {
    const p = Bun.spawnSync([process.execPath, "-e", "const r = Bun.spawnSync(['sh', '-c', process.argv[1]], { stdin: Buffer.from(process.argv[2]), stderr: 'inherit' }); console.log(JSON.stringify({ pid: process.pid, code: r.exitCode, out: r.stdout.toString() }))", command, JSON.stringify(payload)], { cwd: project, env: { ...process.env, HOME: root, CLAUDE_CODE_MESSAGING_SOCKET: "/run/cc.sock" } });
    return JSON.parse(p.stdout.toString());
  };
  const start = cli(event("SessionStart", { cwd: project }));
  expect(start).toMatchObject({ code: 0, out: "" });
  const d = db();
  expect(sessions(d)).toEqual([expect.objectContaining({ cli: "claude", id: SID, address: null, repo: "acme/web", mode: "bypassPermissions", pid: start.pid, dead_at: null })]);
  enqueue(d, "claude", SID, '<hub-message from="nejc">hi</hub-message>');
  const stop = cli(event("Stop", { cwd: project }));
  expect(JSON.parse(stop.out).hookSpecificOutput.additionalContext).toBe('<hub-message from="nejc">hi</hub-message>');
  expect(cli(event("Stop", { cwd: project })).out).toBe("");
  reap(d, NOW);
  expect(sessions(d)[0]!.dead_at).toBe(NOW);
  expect(cli(event("SessionEnd", { cwd: project })).code).toBe(0);
  expect(sessions(d)).toEqual([]);
  const bad = tender(["hook", "claude", "--config", cfg], Buffer.from("{"));
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toStartWith("tender hook: ");
  expect(tender(["hook", "gemini", "--config", cfg]).exitCode).toBe(2);
}, CLI_TIMEOUT);

test("codex-hooks.sh with the printed node hook adds it at session start and end and at each turn boundary", () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const command = tender(["hook", "codex", "--print", "--config", cfg]).stdout.toString().trim();
  expect(command).toMatch(/^cd \/ && exec '.+' --no-env-file '.+\/tender\.ts' hook codex --config '.+'$/);
  const file = join(root, "config.toml");
  const tricky = `${command} --x "a\\b"`;
  expect(Bun.spawnSync(["bash", join(TENDER_DIR, "scripts/codex-hooks.sh"), file, tricky]).exitCode).toBe(0);
  const hooks = (Bun.TOML.parse(readFileSync(file, "utf8")) as any).hooks;
  for (const e of ["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop"]) expect(hooks[e].map((h: any) => h.hooks[0].command).slice(1)).toEqual([tricky]);
  expect(hooks.PostToolUse).toHaveLength(1);
  expect(Bun.spawnSync(["bash", join(TENDER_DIR, "scripts/codex-hooks.sh"), file]).exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).not.toContain("hook codex");
}, CLI_TIMEOUT);

test("a registered interactive session's uncommitted changes refuse an overlapping cloud claim until the node stops reporting them", async () => {
  let clock = T0;
  const hubDb = memoryDb();
  ownerToken(hubDb, T0, "nejc");
  const laptop = redeem(hubDb, T0, newAgent(hubDb, T0, "laptop")).token;
  const cloud = redeem(hubDb, T0, newAgent(hubDb, T0, "cloud")).token;
  for (const title of ["api", "web"]) propose(hubDb, T0, 1, { repo: "acme/web", title });
  const api = hub(hubDb, () => clock);
  writeFileSync(join(root, "token"), laptop);
  const cfg = config({ runner: { hub: "http://hub", token: `file:${join(root, "token")}` } });
  const project = join(root, "web");
  mkdirSync(join(project, "src", "api"), { recursive: true });
  writeFileSync(join(project, "src", "api", "x.ts"), "a\n");
  for (const a of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]]) expect(Bun.spawnSync(["git", "-C", project, ...a]).exitCode).toBe(0);
  writeFileSync(join(project, "src", "api", "x.ts"), "b\n");
  const d = db();
  hook(d, NOW, "claude", event("SessionStart", { cwd: join(project, "src") }), self, {}, () => "acme/web");
  const logs: string[] = [];
  const io = { run: spawnRun, fetch: api.fetch as typeof fetch, dry: false, log: (m: string) => void logs.push(m), home: root };
  const claim = async (task: string, paths: string[]) => {
    const res = await api.fetch(new Request(`http://hub/v1/tasks/${task}/claim`, { method: "POST", headers: { authorization: `Bearer ${cloud}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ paths }) }));
    const body = (await res.json()) as { error?: string; message?: string };
    return [res.status, body.error ?? "ok", body.message];
  };

  await reportObserved(cfg as Config & { node: NonNullable<Config["node"]> }, io, d);
  expect(hubDb.query("SELECT holder_type, source, mode, paths FROM areas").all()).toEqual([{ holder_type: "session", source: "observed", mode: "exclusive", paths: '["/src/api/x.ts"]' }]);
  expect(await claim("T-1", ["src/api/**"])).toEqual([409, "scope_conflict", "T-1: its area overlaps changes in a session on laptop"]);
  expect(findTask(hubDb, "T-1")!.state).toBe("open");
  expect(await claim("T-2", ["src/web/**"])).toEqual([200, "ok", undefined]);
  clock += OBSERVED_MS - 1;
  expect((await claim("T-1", ["src/api/**"]))[1]).toBe("scope_conflict");
  clock += 1;
  expect(await claim("T-1", ["src/api/**"])).toEqual([200, "ok", undefined]);
  expect(logs).toEqual([]);
});

test("observed paths: a held worker clone is read under the tender-check profile on nono lanes, plain on others; over the cap a session reports directories, then the repo", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), sandbox: "none" }], ...BARE });
  const d = db();
  for (const [repo, ticket] of [["acme/web", "gh-1"], ["acme/api", "gh-2"], ["acme/web", "gh-3"]]) {
    mkdirSync(join(root, repo!, ticket!, ".git"), { recursive: true });
    d.run("INSERT INTO attempts VALUES (?, ?, ?, 1, 1, ?, NULL, NULL)", [repo!, ticket!, "T-1", ticket === "gh-3" ? "ended" : "held"]);
  }
  register(d, NOW, { cli: "codex", id: "big", address: null, repo: "acme/web", mode: null, cwd: "/w/big" });
  register(d, NOW, { cli: "codex", id: "huge", address: null, repo: "acme/web", mode: null, cwd: "/w/huge" });
  register(d, NOW, { cli: "codex", id: "dead", address: null, repo: "acme/web", mode: null, cwd: "/w/dead" });
  d.run("UPDATE sessions SET dead_at = 1 WHERE id = 'dead'");
  const files = (n: number, dir: (i: number) => string) => Array.from({ length: n }, (_, i) => ` M ${dir(i)}/f${i}.ts\0`).join("");
  const f = fakeIo((argv) => {
    const at = argv.join(" ");
    if (at.includes("diff --name-only")) return at.includes("/w/big") ? { out: "lib/c.ts\0" } : { code: 128 };
    if (at.includes("/w/big")) return { out: files(150, (i) => (i % 2 ? "a" : "b")) };
    if (at.includes("/w/huge")) return { out: files(150, (i) => `d${i}`) };
    return { out: /acme\/web\/gh-1(?![\w.])/.test(at) ? " M src/x.ts\0?? new/\0" : "M  y.md\0" };
  });
  const seen = await observe(cfg, f.io, d);
  expect(seen).toEqual([
    { repo: "acme/web", paths: ["b/", "a/", "lib/"] },
    { repo: "acme/web", paths: ["**"] },
    { repo: "acme/web", paths: ["src/x.ts", "new/"] },
    { repo: "acme/api", paths: ["y.md"] },
  ]);
  const wt = join(root, "acme/web", "gh-1");
  const status = "status --porcelain -z --no-renames --untracked-files=normal";
  expect(f.cmds.filter((c) => c.includes("gh-"))).toEqual([
    `nono run --no-rollback-prompt --profile ${join(TENDER_DIR, "nono", "tender-check.json")} --read ${wt} --read ${join(root, "src-web", ".git", "objects")} -- ${[...GIT, "--no-optional-locks", "-c", "core.commitGraph=false", `--git-dir=${wt}/.git`, `--work-tree=${wt}`, "-C", wt].join(" ")} ${status}`,
    `git --no-optional-locks -c core.commitGraph=false --git-dir=${join(root, "acme/api", "gh-2")}/.git --work-tree=${join(root, "acme/api", "gh-2")} -C ${join(root, "acme/api", "gh-2")} ${status}`,
  ]);
  expect(f.cmds).toContain(`git --no-optional-locks -C /w/big ${status}`);
  expect(f.cmds.some((c) => c.includes("/w/dead"))).toBe(false);
});

test("observed paths: a held worker clone's git reads never lazy-fetch; a live session's checkout may, and neither gets a tracker, agent or repo secret", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), sandbox: "none" }, { name: "acme/api", path: join(root, "src-api"), sandbox: "none" }], ...BARE });
  const d = db();
  mkdirSync(join(root, "acme/web", "gh-1", ".git"), { recursive: true });
  d.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-1', 1, 1, 'held', NULL, NULL)");
  register(d, NOW, { cli: "codex", id: "live", address: null, repo: "acme/web", mode: null, cwd: "/w/live" });
  const envs = new Map<string, Record<string, string> | undefined>();
  const f = fakeIo((argv, o) => (envs.set(argv.includes("/w/live") ? "live" : "held", o?.env && { ...o.env }), { out: "" }));
  cfg.repos["acme/api"]!.secrets = repoSecret;
  await withEnv(SESSION_SECRETS, () => observe(cfg, f.io, d));
  noSessionSecrets(envs.get("held"));
  liveCheckoutEnv(envs.get("live"));
});

test("tender task status and msg use the given task, else the one bound to this live session, else refuse", () => {
  const d = db();
  expect(() => taskOf(undefined, undefined, self)).toThrow("no <task> given and none bound to this session");
  expect(taskOf(undefined, "T-9", self)).toBe("T-9");
  register(d, NOW, { cli: "claude", id: SID, address: null, repo: "acme/web", mode: "default" }, self);
  expect(() => taskOf(d, undefined, self)).toThrow("none bound");
  bind(d, "T-3", self);
  expect(taskOf(d, undefined, self)).toBe("T-3");
  expect(taskOf(d, "T-4", self)).toBe("T-4");
  expect(() => taskOf(d, undefined, { pid: self.pid, start: "recycled" })).toThrow("none bound");
  expect(() => taskOf(d, undefined, undefined)).toThrow("none bound");
});

test("hook install merges the node hooks into existing Claude Code settings once, keeping the developer's own hooks", () => {
  const cmd = "cd / && exec '/bin/tender' hook claude --config '/x/tender.json'";
  const own = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-send done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }] } };
  const once = withHooks(JSON.stringify(own), cmd);
  const s = JSON.parse(once);
  expect(s.model).toBe("opus");
  expect(s.hooks.PreToolUse).toEqual(own.hooks.PreToolUse);
  expect(s.hooks.Stop).toEqual([...own.hooks.Stop, ...nodeHooks(cmd).Stop!]);
  for (const e of ["SessionStart", "SessionEnd", "UserPromptSubmit"]) expect(s.hooks[e]).toEqual(nodeHooks(cmd)[e]);
  expect(withHooks(once, cmd)).toBe(once);
  expect(JSON.parse(withHooks("", cmd))).toEqual({ hooks: nodeHooks(cmd) });
  expect(() => withHooks("[]", cmd)).toThrow("not a JSON object");
  expect(() => withHooks('{"hooks":{"Stop":{}}}', cmd)).toThrow("hooks.Stop is not an array");
  expect(() => withHooks("{", cmd)).toThrow();
});

test("hook install merges the Codex node hooks into hooks.json, keeping the developer's own and replacing an older tender path", () => {
  const old = "cd / && exec '/old/tender' hook codex --config '/x/tender.json'";
  const cmd = "cd / && exec '/new/tender' hook codex --config '/x/tender.json'";
  const own = { description: "mine", hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-send done", timeout: 30 }] }], SessionStart: [{ matcher: "startup|resume", hooks: [{ type: "command", command: "python3 s.py" }] }] } };
  const s = JSON.parse(withHooks(withHooks(JSON.stringify(own), old), cmd));
  expect(s.description).toBe("mine");
  expect(s.hooks.Stop).toEqual([...own.hooks.Stop, ...nodeHooks(cmd).Stop!]);
  expect(s.hooks.SessionStart).toEqual([...own.hooks.SessionStart, ...nodeHooks(cmd).SessionStart!]);
  expect(JSON.stringify(s)).not.toContain("/old/tender");
});

test("hook install sets one named tender hook in Antigravity's hooks.json, keeping the developer's own and replacing an older tender path", () => {
  const merge = (text: string, command: string) => AGENTS.antigravity.hooks.merge!(text, command, TENDER_HOOK);
  const old = "cd / && exec '/old/tender' hook antigravity --config '/x/tender.json'";
  const cmd = "cd / && exec '/new/tender' hook antigravity --config '/x/tender.json'";
  const own = { guard: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "guard" }] }] }, hi: { enabled: false, SessionStart: [{ type: "command", command: "notify-send hi" }] } };
  const once = merge(merge(JSON.stringify(own), old), cmd);
  const s = JSON.parse(once);
  expect(s).toEqual({ ...own, tender: JSON.parse(AGENTS.antigravity.hooks.print(cmd)).tender });
  expect(s.tender.Stop).toEqual([{ type: "command", command: cmd, timeout: 10 }]);
  expect(once).not.toContain("/old/tender");
  expect(merge(once, cmd)).toBe(once);
  const compact = JSON.stringify({ tender: s.tender, ...own });
  expect(merge(compact, cmd)).toBe(compact);
  expect(JSON.parse(merge(JSON.stringify({ ...own, tender: { Stop: [{ type: "command", command: old }] } }), cmd))).toEqual(s);
  expect(JSON.parse(merge("", cmd))).toEqual(JSON.parse(AGENTS.antigravity.hooks.print(cmd)));
  for (const foreign of ["my own thing", { PreInvocation: [{ type: "command", command: "mine" }] }, { Stop: [{ type: "command", command: old }, { type: "command", command: "mine" }] }, {}])
    expect(() => merge(JSON.stringify({ ...own, tender: foreign }), cmd)).toThrow(`its "tender" hook is not tender's: rename or remove it`);
  expect(() => merge("[]", cmd)).toThrow("not a JSON object");
  expect(() => merge("{", cmd)).toThrow();
});

// Key for key what agy 1.5.32 sends; paths shortened.
const agyPayload = (hookEventName: string, o: object = {}) => ({ conversationId: SID, rootConversationId: SID, workspacePaths: ["/w/web"], transcriptPath: `/h/.gemini/antigravity-cli/brain/${SID}/.system_generated/logs/transcript_full.jsonl`, artifactDirectoryPath: `/h/.gemini/antigravity-cli/brain/${SID}`, modelName: "claude-sonnet-5-5-low", lastUserInput: "say hi", hookEventName, cwd: "/w/web", ...o });

test("an Antigravity session registers on SessionStart from agy's camelCase payload, re-registers on Stop, and Stop takes its inbox as a continue decision", () => {
  const d = db();
  expect(hook(d, NOW, "antigravity", agyPayload("SessionStart"), self, {}, repoOf)).toBe("");
  expect(sessions(d).map(({ cli, id, address, repo, mode, busy }) => ({ cli, id, address, repo, mode, busy }))).toEqual([{ cli: "antigravity", id: SID, address: null, repo: "acme/web", mode: null, busy: 0 }]);
  const stop = agyPayload("Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true, continuationActive: false });
  expect(hook(d, NOW + 1, "antigravity", stop, self, {}, repoOf)).toBe("");
  enqueue(d, "antigravity", SID, "<hub-message>hi</hub-message>");
  expect(JSON.parse(hook(d, NOW + 2, "antigravity", stop, self, {}, repoOf))).toEqual({ decision: "continue", reason: "<hub-message>hi</hub-message>" });
  expect(pull(d, "antigravity", SID)).toEqual([]);
  expect(sessions(d)).toHaveLength(1);
  reap(d, NOW + 3, () => false);
  expect(sessions(d)[0]!.dead_at).toBe(NOW + 3);
});

test("an Antigravity Stop past agy's 10-continuation cap leaves the inbox for the next turn; other CLIs pull regardless", () => {
  const d = db();
  const stop = (executionNum: number) => hook(d, NOW, "antigravity", agyPayload("Stop", { executionNum }), self, {}, repoOf);
  enqueue(d, "antigravity", SID, "ninth");
  expect(JSON.parse(stop(9))).toEqual({ decision: "continue", reason: "ninth" });
  enqueue(d, "antigravity", SID, "kept");
  d.run("UPDATE sessions SET busy = 1");
  expect(stop(10)).toBe("");
  expect(sessions(d)[0]!.busy).toBe(0);
  expect(stop(11)).toBe("");
  expect(JSON.parse(stop(0))).toEqual({ decision: "continue", reason: "kept" });
  const bare = (o: object) => hook(d, NOW, "antigravity", agyPayload("Stop", o), self, {}, repoOf);
  enqueue(d, "antigravity", SID, "no count");
  expect(JSON.parse(bare({}))).toEqual({ decision: "continue", reason: "no count" });
  enqueue(d, "antigravity", SID, "text count");
  expect(JSON.parse(bare({ executionNum: "10" }))).toEqual({ decision: "continue", reason: "text count" });
  enqueue(d, "claude", SID, "for claude");
  expect(JSON.parse(hook(d, NOW, "claude", event("Stop", { executionNum: 10 }), self, {}, repoOf))).toEqual({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "for claude" } });
});

test("an Antigravity Stop that ended in ERROR leaves the inbox for a turn that finished", () => {
  const d = db();
  const stop = (o: object) => hook(d, NOW, "antigravity", agyPayload("Stop", { executionNum: 0, ...o }), self, {}, repoOf);
  enqueue(d, "antigravity", SID, "waits");
  expect(stop({ terminationReason: "ERROR", error: "Error 400" })).toBe("");
  expect(stop({ executionNum: 1, terminationReason: "ERROR" })).toBe("");
  expect(JSON.parse(stop({ terminationReason: "NO_TOOL_CALL" }))).toEqual({ decision: "continue", reason: "waits" });
});

test("hook install writes the CLI's own config, under CLAUDE_CONFIG_DIR, CODEX_HOME or ~/.gemini/config, and is idempotent", () => {
  const file = join(root, "claude", "settings.json");
  expect(installHooks(file, "c")).toBe(true);
  expect(installHooks(file, "c")).toBe(false);
  const cfgFile = join(root, "tender.json");
  writeFileSync(cfgFile, JSON.stringify(raw({ runner: { hub: "http://h:1", token: `file:${join(root, "t")}` } })));
  const env = { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: join(root, "cc"), CODEX_HOME: join(root, "cx") };
  const run = (cli: string) => Bun.spawnSync([process.execPath, join(TENDER_DIR, "tender.ts"), "hook", "install", cli, "--config", cfgFile], { env, stdout: "pipe", stderr: "pipe" });
  for (const [cli, out] of [["claude", join(root, "cc", "settings.json")], ["codex", join(root, "cx", "hooks.json")], ["antigravity", join(root, ".gemini", "config", "hooks.json")]] as const) {
    const first = run(cli);
    expect(first.exitCode).toBe(0);
    expect(first.stderr.toString()).toStartWith(`write ${out}`);
    expect(readFileSync(out, "utf8")).toContain(`hook ${cli} --config '${cfgFile}'`);
    expect(run(cli).stderr.toString()).toStartWith(`ok    ${out}`);
  }
  expect(Object.keys(JSON.parse(readFileSync(join(root, ".gemini", "config", "hooks.json"), "utf8")).tender)).toEqual(["SessionStart", "Stop"]);
  for (const [cli, file] of [["claude", join(root, "cc", "settings.json")], ["antigravity", join(root, ".gemini", "config", "hooks.json")]] as const) {
    writeFileSync(file, "{");
    const bad = run(cli);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toStartWith(`skip ${file}: `);
  }
  const agyFile = join(root, ".gemini", "config", "hooks.json");
  for (const mine of ['{"tender":"my own thing"}', '{"tender":{"Stop":[{"type":"command","command":"mine"}]}}']) {
    writeFileSync(agyFile, mine);
    const foreign = run("antigravity");
    expect([foreign.exitCode, foreign.stderr.toString(), readFileSync(agyFile, "utf8")]).toEqual([1, `skip ${agyFile}: its "tender" hook is not tender's: rename or remove it\n`, mine]);
  }
}, CLI_TIMEOUT);

test("the node's observed report asks the hub to drop sessions outside its token's repos", async () => {
  const bodies: unknown[] = [];
  const fetch = (async (r: Request) => (bodies.push(await r.json()), Response.json({ ok: true }))) as typeof globalThis.fetch;
  writeFileSync(join(root, "t"), "tdr_x");
  const cfg = config({ runner: { hub: "http://h:1", token: `file:${join(root, "t")}` } });
  await reportObserved(cfg as Config & { node: NonNullable<Config["node"]> }, { ...fakeIo().io, fetch }, db());
  expect(bodies).toEqual([{ sessions: [], partial: true }]);
});

test("the node's observed report stays within what the hub takes: 100 sessions, 1024 characters a path, 1 MiB", async () => {
  const h = memoryDb();
  const token = ownerToken(h, NOW, "nejc");
  propose(h, NOW, 1, { repo: "acme/web", title: "x" });
  const api = hub(h, () => NOW);
  writeFileSync(join(root, "t"), token);
  const cfg = config({ runner: { hub: "http://h:1", token: `file:${join(root, "t")}` } }) as Config & { node: NonNullable<Config["node"]> };
  const stored = () => h.query<{ ref: string; paths: string; truncated: number | null }, []>("SELECT session_ref AS ref, paths, truncated FROM areas WHERE source = 'observed' ORDER BY id").all().map((r) => [r.ref, JSON.parse(r.paths), r.truncated]);
  const report = async (sessions: Record<string, string[]>) => {
    const d = db();
    d.run("DELETE FROM sessions");
    for (const id of Object.keys(sessions)) register(d, NOW, { cli: "codex", id, address: null, repo: "acme/web", mode: null, cwd: `/w/${id}` });
    const f = fakeIo((argv) => (argv.includes("status") ? { out: sessions[argv[argv.indexOf("-C") + 1]!.slice(3)]!.map((p) => ` M ${p}\0`).join("") } : { code: 128 }));
    await reportObserved(cfg, { ...f.io, fetch: api.fetch as typeof fetch }, d);
    return f.logs;
  };
  const long = `src/${"d/".repeat(600)}x.ts`;
  await report({ a: [long, "lib/a.ts"], b: ["y".repeat(1025)], c: ["z.ts"] });
  expect(stored()).toEqual([["codex:a", ["/src/", "/lib/"], 1], ["codex:b", ["/**"], 1], ["codex:c", ["/z.ts"], null]]);

  const many = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`s${String(i).padStart(3, "0")}`, [`f${i}.ts`]]));
  expect(await report(many)).toEqual(["observe: 101 sessions have changed files; the last 100 are reported"]);
  expect(stored()).toHaveLength(100);

  const deep = Array.from({ length: 100 }, (_, i) => `src/${i}/${"\u0001/".repeat(490)}x`);
  await report({ ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`big${i}`, deep])), small: ["lib/a.ts"] });
  expect(stored()).toHaveLength(21);
  expect(stored()).toContainEqual(["codex:big0", ["/src/"], 1]);
  expect(stored()).toContainEqual(["codex:small", ["/lib/a.ts"], null]);
});

test("without /proc, as on macOS, ps gives a process's parent, start time and name", () => {
  const me = psStat(process.pid);
  expect(me.ppid).toBe(process.ppid);
  expect(me.start).toMatch(/^\w{3} \w{3} \d{1,2} \d\d:\d\d:\d\d \d{4}$/);
  expect(psStat(process.pid).start).toBe(me.start);
  expect(() => psStat(2 ** 22 + 1)).toThrow("no process");
});

test("hook install replaces tender's Claude hook from an older path, and a filtered group with the same command does not count", () => {
  const old = "cd / && exec '/old/tender' hook claude --config '/x/tender.json'";
  const cmd = "cd / && exec '/new/tender' hook claude --config '/x/tender.json'";
  const mine = { hooks: [{ type: "command", command: "notify-send done" }] };
  const filtered = { matcher: "startup", hooks: [{ type: "command", command: cmd }] };
  const before = JSON.parse(withHooks(JSON.stringify({ hooks: { Stop: [mine] } }), old));
  before.hooks.SessionStart.unshift(filtered);
  const s = JSON.parse(withHooks(JSON.stringify(before), cmd));
  expect(s.hooks.Stop).toEqual([mine, ...nodeHooks(cmd).Stop!]);
  expect(s.hooks.SessionStart).toEqual([filtered, ...nodeHooks(cmd).SessionStart!]);
  expect(JSON.stringify(s)).not.toContain("/old/tender");
});

test("the ps start key does not change with the caller's timezone", () => {
  const tz = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    const utc = psStat(process.pid).start;
    process.env.TZ = "Asia/Singapore";
    expect(psStat(process.pid).start).toBe(utc);
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("a checkout's repo is its origin's only on the code host, so a same-named repo elsewhere is no repo", () => {
  const d = db();
  const at = (id: string, url: string) => {
    const dir = join(root, id);
    mkdirSync(dir);
    expect(Bun.spawnSync([...GIT, "-C", dir, "init", "-q"]).exitCode).toBe(0);
    expect(Bun.spawnSync([...GIT, "-C", dir, "remote", "add", "origin", url]).exitCode).toBe(0);
    hook(d, NOW, "claude", { ...event("SessionStart"), session_id: id, cwd: dir }, self, {}, (dir) => originRepo(dir, { sshAliases: ["github-work"] }));
  };
  at("gh-ssh", "git@github.com:acme/web.git");
  at("gh-https", "https://github.com/acme/web");
  at("lab", "ssh://git@git.personal.example/acme/web.git");
  at("lab-scp", "git@gitlab.com:acme/web.git");
  at("lookalike", "https://github.com.evil.example/acme/web.git");
  at("relative", "github.com/acme/web.git");
  at("alias", "git@github-work:acme/web.git");
  at("alias-unknown", "git@github-home:acme/web.git");
  at("alias-lookalike", "ssh://git@github-work.evil.example/acme/web.git");
  expect(sessions(d).map((s) => [s.id, s.repo])).toEqual([["alias", "acme/web"], ["alias-lookalike", null], ["alias-unknown", null], ["gh-https", "acme/web"], ["gh-ssh", "acme/web"], ["lab", null], ["lab-scp", null], ["lookalike", null], ["relative", null]]);
});

test("a directory laid out as a bare repository is no checkout, whatever origin its config names", () => {
  const dir = join(root, "planted");
  expect(Bun.spawnSync([...GIT, "init", "-q", "--bare", dir]).exitCode).toBe(0);
  writeFileSync(join(dir, "config"), '[core]\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/acme/web\n');
  expect(originRepo(dir)).toBeUndefined();
});

test("re-registering a session in another checkout forgets the branch read from the old one", () => {
  const d = db();
  const at = (cwd: string, repo: string) => register(d, NOW, { cli: "claude", id: SID, address: null, repo, mode: "default", cwd }, self);
  at("/w/web", "acme/web");
  d.run("UPDATE sessions SET head = 'eng-1-x'");
  at("/w/web", "acme/web");
  expect(presence(d, true)).toEqual([{ session_ref: `claude:${SID}`, state: "idle", branch: "eng-1-x", repo: "acme/web" }]);
  at("/w/api", "acme/api");
  expect(presence(d, true)).toEqual([{ session_ref: `claude:${SID}`, state: "idle", repo: "acme/api" }]);
});

test("inLiveSession walks the full ancestor chain up to PID 1, through non-shell wrappers, and ignores dead or recycled sessions", () => {
  const tree = new Map<number, { ppid: number; start: string }>([
    [500, { ppid: 400, start: "s500" }],
    [400, { ppid: 300, start: "s400" }],
    [300, { ppid: 200, start: "s300" }],
    [200, { ppid: 1, start: "s200" }],
    [1, { ppid: 0, start: "s1" }],
  ]);
  const readStat = (pid: number) => {
    const p = tree.get(pid);
    if (!p) throw new Error(`no ${pid}`);
    return p;
  };
  expect(ancestors(500, readStat)).toEqual([
    { pid: 500, start: "s500" },
    { pid: 400, start: "s400" },
    { pid: 300, start: "s300" },
    { pid: 200, start: "s200" },
    { pid: 1, start: "s1" },
  ]);
  const cyclic = (pid: number) => ({ ppid: pid === 10 ? 11 : 10, start: `s${pid}` });
  expect(ancestors(10, cyclic)).toEqual([{ pid: 10, start: "s10" }, { pid: 11, start: "s11" }]);
  expect(ancestors(999, readStat)).toEqual([]);

  const d = db();
  expect(inLiveSession(undefined, ancestors(500, readStat))).toBe(false);
  expect(inLiveSession(d, ancestors(500, readStat))).toBe(false);
  register(d, NOW, { cli: "claude", id: SID, address: null, repo: "acme/web", mode: "default" }, { pid: 200, start: "s200" });
  expect(inLiveSession(d, ancestors(500, readStat))).toBe(true);
  expect(inLiveSession(d, [{ pid: 200, start: "recycled" }])).toBe(false);
  expect(inLiveSession(d, [{ pid: 999, start: "s999" }])).toBe(false);
  d.run("UPDATE sessions SET dead_at = ?", [NOW]);
  expect(inLiveSession(d, ancestors(500, readStat))).toBe(false);

  const probe = `import { ancestors, sessionProcess } from ${JSON.stringify(join(TENDER_DIR, "src/node/registry.ts"))}; console.log(JSON.stringify({ proc: sessionProcess(), chain: ancestors() }));`;
  const r = Bun.spawnSync([TIMEOUT, "10", "env", "FOO=1", process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  const { proc, chain } = JSON.parse(r.stdout.toString()) as { proc?: { pid: number; start: string }; chain: { pid: number; start: string }[] };
  expect(proc?.pid).not.toBe(process.pid);
  expect(chain).toContainEqual(self);
});

test("a re-registration's effect on the link columns decodes to a named state, for the same repo, another one and none", () => {
  const d = db();
  const pending = { branch: "gh-1", repo: "acme/web", key: "k", paths: [] };
  const link = JSON.stringify(pending);
  const old = { ...pending, repo: "acme/old" };
  const after = (repo: string | null, columns: { task?: string; attempt_id?: number; branch?: string; link?: string; dead_at?: number; share?: string }) => {
    const c = { task: null, attempt_id: null, branch: null, link: null, dead_at: null, share: null, ...columns };
    d.run("DELETE FROM sessions");
    const s = { cli: "claude", id: SID, address: null, mode: null } as const;
    register(d, NOW, { ...s, repo: "acme/web" });
    d.run("UPDATE sessions SET task = ?, attempt_id = ?, branch = ?, link = ?, dead_at = ?, share = ?", [c.task, c.attempt_id, c.branch, c.link, c.dead_at, c.share]);
    register(d, NOW, { ...s, repo });
    return linkState(d.query<Parameters<typeof linkState>[0], []>("SELECT * FROM sessions").get()!);
  };
  const each = (columns: Parameters<typeof after>[1]) => ["acme/web", "acme/api", null].map((repo) => after(repo, columns));
  const all = (state: string) => [{ state }, { state }, { state }];
  expect(each({})).toEqual(all("unlinked") as any);
  expect(each({ branch: "gh-1" })).toEqual([{ state: "skipped" }, { state: "unlinked" }, { state: "unlinked" }]);
  expect(each({ link, branch: "gh-2" })).toEqual([{ state: "pending", sent: pending }, { state: "unlinked" }, { state: "pending", sent: pending }]);
  expect(each({ link: JSON.stringify(old) })).toEqual([{ state: "unlinked" }, { state: "unlinked" }, { state: "pending", sent: old }]);
  expect(each({ link: '{"mine":5}' })).toEqual([{ state: "lost", mine: 5 }, { state: "unlinked" }, { state: "lost", mine: 5 }]);
  expect(each({ task: "T-1" })).toEqual(all("linked") as any);
  expect(each({ task: "T-1", attempt_id: 5, dead_at: NOW })).toEqual(all("claimed") as any);
  expect(each({ task: "T-1", share: "private" })).toEqual(all("releasing") as any);
  expect(each({ share: "private" })).toEqual(all("inactive") as any);
});
