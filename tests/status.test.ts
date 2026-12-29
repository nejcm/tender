import { expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS } from "../src/agents";
import { antigravityHome } from "../src/agents/antigravity";
import { codexHome } from "../src/agents/codex";
import { resetAt } from "../src/agents/failure";
import { NODE_DB, openNodeDb } from "../src/db";
import { cloneTarget } from "../src/session/windows";
import type { State } from "../src/session/state";
import { agentLogins, authLines, authWord, forgeLogin, label, rows, table } from "../src/ui/status";
import { claudeFile, claudeNotice, config, phase, root, useTempRoot, worktree, writePhases } from "./helpers";

useTempRoot();

const T = 1_000_000;
const at = (p: string, s: number) => (writeFileSync(p, ""), utimesSync(p, s, s));
const dir = () => join(root, "acme/web");
const wins = (...ids: string[]) => new Map(ids.map((id, i) => [`acme/web/${id}`, `@${i}`]));

test("running, ended and orphan rows with runtime, idle, phases and PR", () => {
  worktree("PER-1");
  worktree("PER-2");
  worktree("PER-3");
  at(join(dir(), "PER-1.sh"), T - 3600);
  at(join(dir(), "PER-2.sh"), T - 600);
  at(join(dir(), "PER-2.ended"), T - 60);
  writeFileSync(join(dir(), "PER-2.merge"), "abc123");
  const s = claudeFile(join(dir(), "PER-1"), "s.jsonl", '{"type":"assistant"}');
  writeFileSync(join(dir(), "PER-1.pr"), "https://github.com/acme/web/pull/4");
  utimesSync(s, T - 30, T - 30);
  writePhases("PER-1", [phase("a", "done", { title: "Fix ‮ bidi" }), phase("b", "in-progress"), phase("c", "todo")]);

  const rs = rows(config(), wins("PER-1"), root, T * 1000);
  expect(rs.map((r) => [r.id, r.session, r.state])).toEqual([["PER-1", "running", "unknown"], ["PER-2", "ended", "ended"], ["PER-3", "orphan", "ended"]]);
  const [a, b, c] = rs;
  expect(a).toMatchObject({ repo: "acme/web", agent: "claude", startedAt: (T - 3600) * 1000, runtimeMs: 3_600_000, idleMs: 30_000, phases: { done: 1, total: 3, items: [{ key: "a", title: "Fix bidi", status: "done" }, { key: "b", title: "Do b", status: "in-progress" }, { key: "c", title: "Do c", status: "todo" }] }, pr: "https://github.com/acme/web/pull/4", merge: null, window: "@0" });
  expect(b).toMatchObject({ runtimeMs: 540_000, idleMs: null, phases: null, pr: null, merge: "held", transcript: null, window: null });
  expect(c!.runtimeMs).toBeGreaterThanOrEqual(0);
  expect(JSON.parse(JSON.stringify(rs))).toEqual(rs);

  const t = table(rs).split("\n");
  expect(t[0]).toMatch(/^ID\s+REPO\s+AGENT\s+SESSION\s+STATE\s+RUNTIME\s+IDLE\s+PHASES\s+PR$/);
  expect(t[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+running\s+unknown\s+1h00m\s+30s\s+1\/3\s+#4$/);
  expect(t[2]).toMatch(/^PER-3\s+acme\/web\s+claude\s+orphan\s+process gone\s/);
  expect(t.slice(3)).toEqual(["", "1 ended row hidden; tender status --all shows it"]);
  const all = table(rs, { all: true }).split("\n");
  expect(all[2]).toMatch(/^PER-2\s+acme\/web\s+claude\s+ended\s+ended\s+9m\s+-\s+-\s+held$/);
  expect(all[3]).toMatch(/^PER-3\s+acme\/web\s+claude\s+orphan\s+process gone\s/);
  expect(table([])).toBe("no worktrees");
});

test("idle counts a write to the session's subagent transcript", () => {
  worktree("PER-1");
  at(join(dir(), "PER-1.sh"), T - 3600);
  const s = claudeFile(join(dir(), "PER-1"), "s.jsonl", '{"type":"assistant"}');
  utimesSync(s, T - 1200, T - 1200);
  const sub = join(s.replace(/\.jsonl$/, ""), "subagents");
  mkdirSync(sub, { recursive: true });
  at(join(sub, "agent-a.jsonl"), T - 5);
  const working = () => ({ state: "working" as const, since: (T - 1800) * 1000, waitingFor: null });
  const [r] = rows(config(), wins("PER-1"), root, T * 1000, { claude: working });
  expect([r!.transcript, r!.idleMs, r!.state]).toEqual([s, 5_000, "working"]);
});

test("a running antigravity session with a .db transcript reads unknown, with no transcript or idle time", async () => {
  worktree("PER-1");
  writeFileSync(join(dir(), "PER-1.agent"), "antigravity");
  at(join(dir(), "PER-1.sh"), T - 3600);
  const conv = join(antigravityHome(join(dir(), "PER-1")), ".gemini/antigravity-cli/conversations");
  mkdirSync(conv, { recursive: true });
  at(join(conv, "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e.db"), T - 5);
  const [r] = rows(config(), wins("PER-1"), root, T * 1000, { antigravity: await AGENTS.antigravity.live(root, [join(dir(), "PER-1")]) });
  expect(r).toMatchObject({ agent: "antigravity", session: "running", state: "unknown", idleMs: null, transcript: null });
  expect(table([r!]).split("\n")[1]).toMatch(/^PER-1\s+acme\/web\s+antigravity\s+running\s+unknown\s+1h00m\s+-\s/);
});

test("a handed-off ticket shows as handoff, not orphan; a window or an end marker still wins", () => {
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4"]) worktree(id);
  for (const id of ["PER-1", "PER-2", "PER-3"]) writeFileSync(join(dir(), `${id}.handoff`), "claude\n");
  writeFileSync(join(dir(), "PER-3.ended"), "");
  const rs = rows(config(), wins("PER-2"), root, T * 1000);
  expect(rs.map((r) => [r.id, r.session, label(r)])).toEqual([["PER-1", "handoff", "handoff"], ["PER-2", "running", "unknown"], ["PER-3", "ended", "ended"], ["PER-4", "orphan", "orphan"]]);
  expect(table(rs).split("\n")[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+handoff\s+handoff\s/);
});

test("a non-running session whose clone the runner kept shows cleanup blocked in STATE and how to resolve it; a window wins", () => {
  for (const id of ["PER-1", "PER-2", "PER-3"]) {
    worktree(id);
    writeFileSync(join(dir(), `${id}.kept`), "2 local commits not on any remote branch");
  }
  writeFileSync(join(dir(), "PER-3.ended"), "");
  const rs = rows(config(), wins("PER-2"), root, T * 1000);
  expect(rs.map((r) => [r.id, r.session, r.kept, r.reason])).toEqual([
    ["PER-1", "orphan", "2 local commits not on any remote branch", "cleanup blocked: 2 local commits not on any remote branch"],
    ["PER-2", "running", "2 local commits not on any remote branch", null],
    ["PER-3", "ended", "2 local commits not on any remote branch", "cleanup blocked: 2 local commits not on any remote branch"],
  ]);
  const lines = table(rs).split("\n");
  expect(lines[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+orphan\s+cleanup blocked: 2 local commits not on any remote branch\s/);
  expect(lines[2]).toMatch(/^PER-2\s+acme\/web\s+claude\s+running\s+unknown\s/);
  expect(lines[3]).toMatch(/^PER-3\s+acme\/web\s+claude\s+ended\s+cleanup blocked: 2 local commits not on any remote branch\s/);
  expect(lines.slice(4)).toEqual(["", "kept clones: push or discard the work, then delete <ID>.kept to retry cleanup at the next poll (else hourly), or rm -rf the clone and its <ID>.* files"]);
  expect(table(rs.slice(1, 2))).not.toContain("kept clones");
});

test("a kept reason with control characters is cleaned and capped in the row", () => {
  worktree("PER-1");
  writeFileSync(join(dir(), "PER-1.kept"), `\x1b[2J\x07${"x".repeat(200)}`);
  const [r] = rows(config(), wins(), root, T * 1000);
  expect(r.reason).not.toMatch(/[\x00-\x1f\x7f]/);
  expect(r.reason!.length).toBeLessThanOrEqual(100);
});

test("the PR comes from <ID>.pr for any agent; a forged or oversize one is ignored", () => {
  writePhases("PER-5", "[not json");
  for (const id of ["PER-4", "PER-6", "PER-8"]) worktree(id);
  writeFileSync(join(dir(), "PER-4.pr"), "https://github.com/acme/web/pull/4\n");
  writeFileSync(join(dir(), "PER-5.pr"), "https://evil.example/\x1b[2J");
  writeFileSync(join(dir(), "PER-6.pr"), `https://github.com/acme/web/pull/6${" ".repeat(600)}`);
  symlinkSync(join(dir(), "PER-4.pr"), join(dir(), "PER-8.pr"));
  for (const id of ["PER-4", "PER-5", "PER-6", "PER-8"]) writeFileSync(join(dir(), `${id}.agent`), "codex");
  const c = config();
  expect(rows(c, new Map(), root, T * 1000).map((r) => [r.id, r.agent, r.pr])).toEqual([
    ["PER-4", "codex", "https://github.com/acme/web/pull/4"],
    ["PER-5", "codex", null],
    ["PER-6", "codex", null],
    ["PER-8", "codex", null],
  ]);
});

test("the type comes from <ID>.type; a malformed, oversize or symlinked one is ignored", () => {
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5"]) worktree(id);
  writeFileSync(join(dir(), "PER-1.type"), JSON.stringify({ name: "bug", instructions: "/p/instructions/bug.md" }));
  writeFileSync(join(dir(), "PER-2.type"), "{not json");
  writeFileSync(join(dir(), "PER-3.type"), JSON.stringify({ name: "bug", instructions: "x".repeat(128 * 1024) }));
  symlinkSync(join(dir(), "PER-1.type"), join(dir(), "PER-4.type"));
  expect(rows(config(), new Map(), root, T * 1000).map((r) => r.type)).toEqual([{ name: "bug", instructions: "/p/instructions/bug.md" }, null, null, null, null]);
});

test("status skips a FIFO transcript and sanitizes table cells", () => {
  worktree("PER-6");
  worktree("PER-7");
  const fifo = claudeFile(join(dir(), "PER-6"), "s.jsonl");
  rmSync(fifo);
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const s7 = claudeFile(join(dir(), "PER-7"), "s.jsonl");
  const [r6, r7] = rows(config(), new Map(), root, T * 1000);
  expect(r6!.transcript).toBeNull();
  expect(r7!.transcript).toBe(s7);
  const t = table([{ ...r7!, repo: "\x1b]52;c;ZXZpbA==\x07acme/web" }]);
  expect(t).not.toMatch(/[\x00-\x09\x0b-\x1f]/);
});

test("an open question shows over idle only, and not once the ticket has a PR", () => {
  const states: Record<string, State> = { "PER-1": "idle", "PER-2": "unknown", "PER-3": "working", "PER-4": "waiting", "PER-5": "idle", "PER-6": "idle", "PER-7": "idle", "PER-8": "idle", "PER-9": "idle" };
  for (const id of Object.keys(states)) worktree(id);
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4", "PER-7", "PER-8", "PER-9"]) writeFileSync(join(dir(), `${id}.question`), JSON.stringify({ hash: "h", postedAt: 1 }));
  writeFileSync(join(dir(), "PER-5.question"), JSON.stringify({ hash: "h", postedAt: 1, answerId: "c1" }));
  writeFileSync(join(dir(), "PER-6.question"), "{broken");
  at(join(dir(), "PER-7.ended"), T);
  writeFileSync(join(dir(), "PER-8.pr"), "https://github.com/acme/web/pull/8");
  const feed = (wt: string) => ({ state: states[wt.slice(wt.lastIndexOf("/") + 1)]!, since: null, waitingFor: null });
  const rs = rows(config(), wins(...Object.keys(states).filter((id) => id !== "PER-7" && id !== "PER-9")), root, T * 1000, { claude: feed });
  expect(rs.map((r) => `${r.id}:${r.state}`)).toEqual(["PER-1:question", "PER-2:unknown", "PER-3:working", "PER-4:waiting", "PER-5:idle", "PER-6:idle", "PER-7:ended", "PER-8:idle", "PER-9:ended"]);
  expect(table(rs, { all: true }).split("\n").at(-1)).toMatch(/^PER-9\s+acme\/web\s+claude\s+orphan\s+process gone\s/);
});

test("status reads each selected or installed agent's auth and the forge login locally, printing no secret", async () => {
  const cfg = config({ runner: { auth: { codex: "api-key" } }, hub: { githubApp: { id: 7, key: "file:app.pem" } } });
  expect(agentLogins(cfg, root, () => false)).toEqual({ codex: { source: "api-key", status: "broken", reason: expect.stringContaining(".codex-tender/api-key") } });
  const agents = agentLogins(cfg, root, () => true);
  const viaHub = config({ runner: { hub: "http://hub", token: "file:node.token", auth: { codex: "hub" } }, hub: undefined });
  expect([Object.keys(agentLogins(viaHub, root, () => true)), Object.keys(agentLogins(viaHub, root, () => true, false))]).toEqual([["claude", "codex"], ["claude"]]);
  expect(Object.keys(agents)).toEqual(["claude", "codex"]);
  expect(agentLogins(config({ runner: { auth: { antigravity: "api-key" } } }), root, () => false)).toEqual({ antigravity: { source: "api-key", status: "broken", reason: expect.stringContaining(".antigravity-tender/api-key") } });
  const argvs: string[][] = [];
  const io = (code: number) => ({ dry: false, home: root, log: () => {}, fetch, run: async (argv: string[]) => (argvs.push(argv), { code, out: "", err: code ? "X Failed to log in to github.com account a (keyring)\n  - Token: gho_****" : "" }) });
  const ok = await forgeLogin(cfg, io(0));
  expect([argvs, ok]).toEqual([[["gh", "auth", "status"]], { name: "github", ok: true, app: 7 }]);
  const lines = authLines({ agents, forge: await forgeLogin(config(), io(1)) });
  expect(lines[0]).toBe("auth claude token  ok");
  expect(lines[1]).toStartWith("auth codex api-key  broken (");
  expect(lines[2]).toStartWith("forge github  not logged in (gh auth status: X Failed to log in");
  expect(authLines({ agents: { claude: { source: "token", status: "expiry", expires_at: Date.parse("2027-01-01") } }, forge: ok })).toEqual(["auth claude token  expires 2027-01-01", "forge github  logged in  App 7"]);
  expect([8.64e15, -8.64e15].map((expires_at) => authLines({ agents: { claude: { source: "token", status: "expiry", expires_at } }, forge: ok })[0])).toEqual(["auth claude token  expires +275760-09-13", "auth claude token  expires -271821-04-20"]);
  expect([1e20, NaN, Infinity].map((expires_at) => authWord({ source: "hub", status: "expiry", expires_at }))).toEqual(["expires ?", "expires ?", "expires ?"]);
  expect([1e20, -1e20, Date.parse("2027-01-01T09:30:00Z")].map((until) => authWord({ source: "hub", status: "paused", until }))).toEqual(["paused", "paused", "paused until 2027-01-01 09:30 UTC"]);
});

test("status lists an installed Antigravity that hub.judge.agent names, as one runner.auth names", () => {
  const judged = config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "m" } } });
  expect(Object.keys(agentLogins(judged, root, () => true))).toEqual(["claude", "codex", "antigravity"]);
  expect(Object.keys(agentLogins(judged, root, (a) => a !== "antigravity"))).toEqual(["claude", "codex"]);
});

test("table formats working rows with an open tool call, keeps parked ahead of it, and round-trips tool in JSON", () => {
  for (const id of ["PER-1", "PER-2", "PER-3"]) worktree(id);
  writeFileSync(join(dir(), "PER-3.parked"), JSON.stringify({ reason: "stall", since: (T - 60) * 1000 }));
  const feed = (wt: string) => {
    const id = wt.slice(wt.lastIndexOf("/") + 1);
    if (id === "PER-1") return { state: "working" as const, since: (T - 360) * 1000, waitingFor: null, tool: { name: "Bash", since: (T - 360) * 1000 } };
    if (id === "PER-2") return { state: "working" as const, since: null, waitingFor: null, tool: { name: "Bash", since: null } };
    return { state: "working" as const, since: (T - 360) * 1000, waitingFor: null, tool: { name: "Bash", since: (T - 360) * 1000 } };
  };
  const rs = rows(config(), wins("PER-1", "PER-2", "PER-3"), root, T * 1000, { claude: feed });
  expect(JSON.parse(JSON.stringify(rs))).toEqual(rs);
  const lines = table(rs).split("\n");
  expect(lines[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+running\s+working \(tool running 6m\)\s+/);
  expect(lines[2]).toMatch(/^PER-2\s+acme\/web\s+claude\s+running\s+working \(tool running\)\s+/);
  expect(lines[3]).toMatch(/^PER-3\s+acme\/web\s+claude\s+running\s+parked: stall\s+/);
});

test("rows cleans and caps tool names from the feed and applies the tool feed only to running working sessions", () => {
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5", "PER-6"]) worktree(id);
  writeFileSync(join(dir(), "PER-3.ended"), "");
  writeFileSync(join(dir(), "PER-4.handoff"), "claude\n");
  const called: string[] = [];
  const feed = (wt: string) => {
    const id = wt.slice(wt.lastIndexOf("/") + 1);
    called.push(id);
    if (id === "PER-1") return { state: "working" as const, since: (T - 60) * 1000, waitingFor: null, tool: { name: "\x1b[31mBash\x07\n" + "x".repeat(50), since: (T - 60) * 1000 } };
    if (id === "PER-2") return { state: "working" as const, since: (T - 60) * 1000, waitingFor: null, tool: { name: "\x1b[2J\x07", since: (T - 60) * 1000 } };
    if (id === "PER-6") return { state: "idle" as const, since: (T - 60) * 1000, waitingFor: null, tool: { name: "Bash", since: (T - 60) * 1000 } };
    return { state: "working" as const, since: (T - 60) * 1000, waitingFor: null, tool: { name: "Bash", since: (T - 60) * 1000 } };
  };
  const rs = rows(config(), wins("PER-1", "PER-2", "PER-6"), root, T * 1000, { claude: feed });
  expect(called).toEqual(["PER-1", "PER-2", "PER-6"]);
  expect(rs.map((r) => [r.id, r.session, r.state, r.tool?.name ?? null])).toEqual([
    ["PER-1", "running", "working", ("Bash " + "x".repeat(50)).slice(0, 40)],
    ["PER-2", "running", "working", "tool"],
    ["PER-3", "ended", "ended", null],
    ["PER-4", "handoff", "ended", null],
    ["PER-5", "orphan", "ended", null],
    ["PER-6", "running", "idle", null],
  ]);
});

test("a row names its hub task beside its ticket, and T-<n> finds the clone; two clones of one task are refused", () => {
  worktree("PER-1");
  worktree("PER-2");
  const db = openNodeDb(join(config().workspaceRoot, NODE_DB));
  const holds = (ticket: string, task: string) => db.run("INSERT INTO attempts VALUES ('acme/web', ?, ?, 1, 1, 'held', NULL, NULL)", [ticket, task]);
  holds("PER-1", "T-12");
  const rs = rows(config(), wins(), root, T * 1000);
  expect(rs.map((r) => r.task)).toEqual(["T-12", undefined]);
  expect(table(rs).split("\n").slice(1).map((l) => l.split("  ")[0])).toEqual(["PER-1 (T-12)", "PER-2"]);
  expect(["T-12", "T-9", "PER-1"].map((t) => cloneTarget(config(), t))).toEqual(["acme/web/PER-1", "T-9", "PER-1"]);
  holds("PER-2", "T-12");
  expect(() => cloneTarget(config(), "T-12")).toThrow("T-12 names several clones (acme/web/PER-1, acme/web/PER-2); use one of them");
  db.close();
});

test("status reasons, phases empty vs unreported, and --all filtering", () => {
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5", "PER-6"]) worktree(id);
  at(join(dir(), "PER-1.sh"), T - 180);
  writePhases("PER-1", []);
  writeFileSync(join(dir(), "PER-1.pr"), "https://github.com/acme/web/pull/335");
  at(join(dir(), "PER-2.sh"), T - 600);
  at(join(dir(), "PER-2.ended"), T - 60);
  writeFileSync(join(dir(), "PER-2.pr"), "https://github.com/acme/web/pull/312");
  writePhases("PER-2", [phase("a", "done"), phase("b", "done")]);
  at(join(dir(), "PER-3.sh"), T - 720);
  writeFileSync(join(dir(), "PER-3.pr"), "https://github.com/acme/web/pull/337");
  writeFileSync(join(dir(), "PER-3.kept"), "2 local commits not on any remote branch");
  writePhases("PER-3", [phase("a", "done"), phase("b", "done")]);
  at(join(dir(), "PER-4.sh"), T - 900);
  at(join(dir(), "PER-4.ended"), T - 120);
  at(join(dir(), "PER-5.sh"), T - 300);
  writeFileSync(join(dir(), "PER-5.pr"), "https://github.com/acme/web/pull/340");
  at(join(dir(), "PER-6.sh"), T - 240);

  const working = () => ({ state: "working" as const, since: (T - 60) * 1000, waitingFor: null });
  const rs = rows(config(), wins("PER-1"), root, T * 1000, { claude: working });
  expect(rs.map((r) => [r.id, r.session, r.state, r.reason, r.phases?.total ?? null])).toEqual([
    ["PER-1", "running", "working", null, 0],
    ["PER-2", "ended", "ended", null, 2],
    ["PER-3", "orphan", "ended", "cleanup blocked: 2 local commits not on any remote branch", 2],
    ["PER-4", "ended", "ended", null, null],
    ["PER-5", "orphan", "ended", "session ended, PR #340", null],
    ["PER-6", "orphan", "ended", "process gone", null],
  ]);
  expect(JSON.parse(JSON.stringify(rs))).toEqual(rs);

  const def = table(rs).split("\n");
  expect(def[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+running\s+working\s+3m\s+-\s+0\/0\s+#335$/);
  expect(def[2]).toMatch(/^PER-3\s+acme\/web\s+claude\s+orphan\s+cleanup blocked: 2 local commits not on any remote branch\s+12m\s+-\s+2\/2\s+#337$/);
  expect(def[3]).toMatch(/^PER-5\s+acme\/web\s+claude\s+ended\s+session ended, PR #340\s+5m\s+-\s+-\s+#340$/);
  expect(def[4]).toMatch(/^PER-6\s+acme\/web\s+claude\s+orphan\s+process gone\s+4m\s+-\s+-\s+-$/);
  expect(def.slice(5)).toEqual([
    "",
    "kept clones: push or discard the work, then delete <ID>.kept to retry cleanup at the next poll (else hourly), or rm -rf the clone and its <ID>.* files",
    "2 ended rows hidden; tender status --all shows them",
  ]);
  expect(table(rs)).not.toContain("PER-2");
  expect(table(rs)).not.toContain("PER-4");

  const all = table(rs, { all: true }).split("\n");
  expect(all[2]).toMatch(/^PER-2\s+acme\/web\s+claude\s+ended\s+ended\s+9m\s+-\s+2\/2\s+#312$/);
  expect(all[4]).toMatch(/^PER-4\s+acme\/web\s+claude\s+ended\s+ended\s+13m\s+-\s+-\s+-$/);
  expect(table(rs, { all: true })).not.toContain("ended row");

  const onlyFinished = rs.filter((r) => r.id === "PER-2" || r.id === "PER-4");
  expect(table(onlyFinished)).toBe("no active worktrees (2 ended rows hidden; tender status --all shows them)");
  expect(table(onlyFinished.slice(0, 1))).toBe("no active worktrees (1 ended row hidden; tender status --all shows it)");
});

test("closed tickets read merged #n or closed, an orphan one stays shown; a running session with no plan reads no plan yet", () => {
  for (const id of ["CLO-1", "CLO-2", "CLO-3", "CLO-4", "CLO-5", "CLO-6", "CLO-7"]) worktree(id);
  at(join(dir(), "CLO-1.sh"), T - 60);
  at(join(dir(), "CLO-2.sh"), T - 600);
  at(join(dir(), "CLO-2.ended"), T - 60);
  writeFileSync(join(dir(), "CLO-2.pr"), "https://github.com/acme/web/pull/312");
  writeFileSync(join(dir(), "CLO-2.closed"), "merged");
  writeFileSync(join(dir(), "CLO-3.pr"), "https://github.com/acme/web/pull/337");
  writeFileSync(join(dir(), "CLO-3.closed"), "merged\n");
  writeFileSync(join(dir(), "CLO-3.kept"), "2 local commits not on any remote branch");
  writePhases("CLO-3", [phase("a", "done"), phase("b", "done")]);
  at(join(dir(), "CLO-4.ended"), T - 60);
  writeFileSync(join(dir(), "CLO-5.closed"), "done");
  writeFileSync(join(dir(), "CLO-5.pr"), "https://github.com/acme/web/pull/340");
  at(join(dir(), "CLO-6.ended"), T - 60);
  writeFileSync(join(dir(), "CLO-6.closed"), "canceled");
  writeFileSync(join(dir(), "CLO-7.closed"), "reopened");

  const rs = rows(config(), wins("CLO-1"), root, T * 1000, { claude: () => ({ state: "working", since: (T - 30) * 1000, waitingFor: null }) });
  expect(rs.map((r) => [r.id, r.session, r.closed, r.reason, r.phases])).toEqual([
    ["CLO-1", "running", null, null, null],
    ["CLO-2", "ended", "merged", "merged #312", null],
    ["CLO-3", "orphan", "merged", "merged #337, cleanup blocked: 2 local commits not on any remote branch", expect.objectContaining({ done: 2, total: 2 })],
    ["CLO-4", "ended", null, null, null],
    ["CLO-5", "orphan", "done", "closed", null],
    ["CLO-6", "ended", "canceled", "closed", null],
    ["CLO-7", "orphan", null, "process gone", null],
  ]);
  expect(JSON.parse(JSON.stringify(rs))).toEqual(rs);

  const def = table(rs).split("\n");
  expect(def[1]).toMatch(/^CLO-1\s+acme\/web\s+claude\s+running\s+working\s+1m\s+-\s+no plan yet\s+-$/);
  expect(def[2]).toMatch(/^CLO-3\s+acme\/web\s+claude\s+orphan\s+merged #337, cleanup blocked: 2 local commits not on any remote branch\s+.*\s2\/2\s+#337$/);
  expect(def[3]).toMatch(/^CLO-5\s+acme\/web\s+claude\s+orphan\s+closed\s/);
  expect(def[4]).toMatch(/^CLO-7\s+acme\/web\s+claude\s+orphan\s+process gone\s/);
  expect(def.at(-1)).toBe("3 ended rows hidden; tender status --all shows them");

  const all = table(rs, { all: true }).split("\n");
  expect(all[2]).toMatch(/^CLO-2\s+acme\/web\s+claude\s+ended\s+merged #312\s+9m\s+-\s+-\s+#312$/);
  expect(all[4]).toMatch(/^CLO-4\s+acme\/web\s+claude\s+ended\s+ended\s+.*\s-\s+-$/);
  expect(all[5]).toMatch(/^CLO-5\s+acme\/web\s+claude\s+orphan\s+closed\s/);
  expect(all[6]).toMatch(/^CLO-6\s+acme\/web\s+claude\s+ended\s+closed\s/);
});

test("parked ended rows stay visible by default instead of being hidden as finished", () => {
  worktree("PER-1");
  at(join(dir(), "PER-1.ended"), T - 60);
  writeFileSync(join(dir(), "PER-1.parked"), JSON.stringify({ reason: "stall", since: (T - 120) * 1000 }));
  const rs = rows(config(), new Map(), root, T * 1000);
  expect(table(rs).split("\n")[1]).toMatch(/^PER-1\s+acme\/web\s+claude\s+ended\s+parked: stall\s/);
  expect(table(rs)).not.toContain("ended row");
});

test("status --json carries each phase's startedAt and endedAt from <ID>.phase-times.json", () => {
  writePhases("PER-1", [phase("plan", "done"), phase("clarify", "done"), phase("review", "in-progress"), phase("commit", "todo")]);
  writeFileSync(
    join(dir(), "PER-1.phase-times.json"),
    JSON.stringify({
      plan: { startedAt: null, endedAt: (T - 700) * 1000 },
      clarify: { startedAt: (T - 600) * 1000, endedAt: (T - 540) * 1000 },
      review: { startedAt: (T - 420) * 1000 },
    }),
  );
  worktree("PER-2");
  writeFileSync(join(dir(), "PER-2.phases.json"), JSON.stringify({ clarify: "done", review: "in-progress" }));
  writeFileSync(
    join(dir(), "PER-2.phase-times.json"),
    JSON.stringify({
      clarify: { startedAt: (T - 300) * 1000, endedAt: (T - 240) * 1000 },
      review: { startedAt: (T - 120) * 1000 },
    }),
  );

  const [r1, r2] = rows(config(), wins("PER-1", "PER-2"), root, T * 1000);
  expect(r1!.phases).toEqual({
    done: 2,
    total: 4,
    items: [
      { key: "plan", title: "Do plan", status: "done", startedAt: null, endedAt: (T - 700) * 1000 },
      { key: "clarify", title: "Do clarify", status: "done", startedAt: (T - 600) * 1000, endedAt: (T - 540) * 1000 },
      { key: "review", title: "Do review", status: "in-progress", startedAt: (T - 420) * 1000, endedAt: null },
      { key: "commit", title: "Do commit", status: "todo", startedAt: null, endedAt: null },
    ],
  });
  expect(r2!.phases).toEqual({
    done: 1,
    total: 2,
    items: [
      { key: "clarify", title: "clarify", status: "done", startedAt: (T - 300) * 1000, endedAt: (T - 240) * 1000 },
      { key: "review", title: "review", status: "in-progress", startedAt: (T - 120) * 1000, endedAt: null },
    ],
  });
  expect(JSON.parse(JSON.stringify([r1, r2]))).toEqual([r1, r2]);
});

test("rows populates failure from local claude and codex transcripts and the antigravity state file, clears it after recovery, and round-trips JSON", () => {
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4"]) worktree(id);
  for (const id of ["PER-1", "PER-2", "PER-3", "PER-4"]) at(join(dir(), `${id}.sh`), T - 600);
  const ts = new Date((T - 60) * 1000).toISOString();
  const apiErr = JSON.stringify({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", timestamp: ts, message: { content: [{ type: "text", text: "You've hit your session limit" }] } });
  const okSay = JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "text", text: "resumed" }] } });
  claudeFile(join(dir(), "PER-1"), "s.jsonl", apiErr);
  claudeFile(join(dir(), "PER-2"), "s.jsonl", apiErr, okSay);

  writeFileSync(join(dir(), "PER-3.agent"), "codex");
  const wt3 = join(dir(), "PER-3");
  const sd = join(codexHome(wt3), "sessions/2026/11/12");
  mkdirSync(sd, { recursive: true });
  writeFileSync(
    join(sd, "rollout.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: ts, payload: { cwd: wt3 } }),
      JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: "task_complete", error: { codex_error_info: "usage_limit_exceeded" } } }),
    ].join("\n") + "\n",
  );

  writeFileSync(join(dir(), "PER-4.agent"), "antigravity");
  mkdirSync(join(dir(), "PER-4/.tender/run"), { recursive: true });
  writeFileSync(join(dir(), "PER-4/.tender/run/antigravity-state.json"), JSON.stringify({ state: "idle", ts: (T - 60) * 1000, failed: "network" }));

  const rs = rows(config(), wins("PER-1", "PER-2", "PER-3", "PER-4"), root, T * 1000);
  expect(rs.map((r) => [r.id, r.failure])).toEqual([
    ["PER-1", { cause: "quota" }],
    ["PER-2", null],
    ["PER-3", { cause: "quota" }],
    ["PER-4", { cause: "network" }],
  ]);
  expect(JSON.parse(JSON.stringify(rs))).toEqual(rs);
});

test("a running session waiting for its usage limit says so and until when, until that time or its window is gone", () => {
  worktree("PER-1");
  at(join(dir(), "PER-1.sh"), T - 600);
  const since = (T - 60) * 1000;
  const day = Math.floor(since / 86_400_000) * 86_400_000;
  const until = resetAt(`resets 3pm (${Intl.DateTimeFormat().resolvedOptions().timeZone})`, day)!;
  claudeFile(join(dir(), "PER-1"), "s.jsonl", JSON.stringify(claudeNotice(new Date(until - 3_600_000).toISOString(), "Usage limit reached · set to continue automatically at 3pm")));
  const row = (now: number, w = wins("PER-1")) => rows(config(), w, root, now)[0]!;
  const waiting = row(until - 60_000);
  expect(waiting.failure).toEqual({ cause: "quota", until, waitingSince: until - 3_600_000 });
  expect(table([waiting])).toContain(`usage limit until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  expect(table([{ ...waiting, parked: { reason: "stall", since } }])).toContain("parked: stall");
  expect(row(until).failure).toBeNull();
  expect(row(until - 60_000, wins()).failure).toBeNull();
});

test("status --json carries each phase's steps as reported with titles cleaned, and none when the phase has none", () => {
  writePhases("PER-1", [phase("build", "done", { steps: [{ title: "Build", status: "done" }, { title: "\u009b31mReview\u202e", status: "todo" }] }), phase("docs", "todo"), phase("bad", "todo", { steps: [{ title: "Build", status: "nope" }] }), phase("empty", "todo", { steps: [] })]);
  const [r] = rows(config(), wins("PER-1"), root, T * 1000);
  expect(r!.phases!.items.map((p) => p.steps)).toEqual([[{ title: "Build", status: "done" }, { title: "31mReview", status: "todo" }], undefined, undefined, []]);
  const json = JSON.parse(JSON.stringify(r));
  expect(json.phases.items[0].steps).toEqual([{ title: "Build", status: "done" }, { title: "31mReview", status: "todo" }]);
  expect(Object.hasOwn(json.phases.items[1], "steps")).toBe(false);
  expect(table([r!])).toContain("1/4");
});

test("a session stopped until its answer says so, parked or not; a window, an end marker or a hand-off still wins", () => {
  const ids = ["PER-1", "PER-2", "PER-3", "PER-4", "PER-5"];
  for (const id of ids) {
    worktree(id);
    writeFileSync(join(dir(), `${id}.waiting`), "2026-12-23T00:00:00.000Z");
    writeFileSync(join(dir(), `${id}.question`), JSON.stringify({ hash: "h", postedAt: 1, askId: 1, ...(id === "PER-2" && { answerId: "7" }) }));
  }
  for (const id of ["PER-1", "PER-2"]) writeFileSync(join(dir(), `${id}.parked`), JSON.stringify({ reason: "label", since: 1 }));
  writeFileSync(join(dir(), "PER-4.ended"), "");
  writeFileSync(join(dir(), "PER-5.handoff"), "claude\n");
  const rs = rows(config(), wins("PER-3"), root, T * 1000);
  expect(rs.map((r) => [r.id, r.session, label(r)])).toEqual([["PER-1", "awaiting", "awaiting"], ["PER-2", "answered", "answered"], ["PER-3", "running", "unknown"], ["PER-4", "ended", "ended"], ["PER-5", "handoff", "handoff"]]);
  expect(rs.slice(0, 2).map((r) => [r.parked?.reason, r.reason])).toEqual([["label", "waiting for your answer (session stopped, slot free)"], ["label", "answered, waiting for a slot"]]);
  const [, one, two] = table(rs).split("\n");
  expect(one).toMatch(/^PER-1\s+acme\/web\s+claude\s+awaiting\s+waiting for your answer \(session stopped, slot free\)\s/);
  expect(two).toMatch(/^PER-2\s+acme\/web\s+claude\s+answered\s+answered, waiting for a slot\s/);
});

test("times in a row are whole milliseconds, and columns line up by display width", () => {
  worktree("PER-1");
  worktree("PER-2");
  at(join(dir(), "PER-1.sh"), T - 60.4567);
  const s = claudeFile(join(dir(), "PER-1"), "s.jsonl", '{"type":"assistant"}');
  utimesSync(s, T - 2.4096, T - 2.4096);
  writeFileSync(join(dir(), "PER-1.kept"), "修正 😀");
  const [r, other] = rows(config(), wins(), root, T * 1000);
  expect([r!.idleMs, r!.startedAt, r!.runtimeMs]).toEqual([2410, T * 1000 - 60457, 60457]);
  const lines = table([r!, other!]).split("\n").slice(0, 3);
  const col = (l: string, cell: RegExp) => Bun.stringWidth(l.slice(0, l.search(cell)));
  expect(new Set([col(lines[0]!, /RUNTIME/), col(lines[1]!, /1m/), col(lines[2]!, /\d+m|\d+h|\d+d|\d+s/)]).size).toBe(1);
});
