import { generateKeyPairSync } from "node:crypto";
import { closeSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { execHandoff, holdLock, hubPolicy, lockFd, sourceLines, startLine } from "../tender";
import { configPath, parseArgs } from "../src/args";
import { spawnRun } from "../src/run";
import { cursor, NODE_DB, openNodeDb } from "../src/node/client";
import { task } from "../src/node/cli";
import { register } from "../src/trackers";
import { agentSecrets } from "../src/agents";
import { NO_APP, parseConfig } from "../src/config/config";
import { openDb, openHubDb, SCHEMA } from "../src/db";
import { ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import { insert, storeV20 } from "./fixtures/store-v20";
import { CLI_TIMEOUT, config, fakeIo, flockHolder, raw, root, SECRETS, SETSID, src, useTempRoot, inode, openFds } from "./helpers";

useTempRoot();

test("parseArgs accepts known commands and flags", () => {
  expect(parseArgs(["status", "--json"])).toMatchObject({ cmd: "status", interval: 2, n: 20 });
  expect(parseArgs(["status", "--all"])).toMatchObject({ cmd: "status", interval: 2, n: 20 });
  expect(parseArgs(["status", "--all", "--json"])).toMatchObject({ cmd: "status", interval: 2, n: 20 });
  expect(parseArgs(["watch", "--interval", "2", "--config", "x.json"])).toMatchObject({ cmd: "watch", interval: 2, path: resolve("x.json") });
  expect(parseArgs(["watch", "--plain"])).toMatchObject({ cmd: "watch", interval: 2 });
  expect(parseArgs(["watch", "--plain", "--interval", "7"])).toMatchObject({ cmd: "watch", interval: 7 });
  expect(parseArgs(["runner", "tail", "acme/web/PER-1", "-n", "5", "--no-follow"])).toMatchObject({ cmd: "runner", id: "tail", name: "acme/web/PER-1", n: 5 });
  expect(parseArgs(["runner", "doctor"])).toMatchObject({ cmd: "runner", id: "doctor", name: undefined });
  expect(parseArgs(["runner", "open", "PER-1"])).toMatchObject({ cmd: "runner", id: "open", name: "PER-1", tool: undefined });
  expect(parseArgs(["runner", "open", "acme/web/PER-1", "--tool", "editor", "--exec"])).toMatchObject({ cmd: "runner", id: "open", name: "acme/web/PER-1", tool: "editor" });
  expect(parseArgs(["runner", "resume", "PER-1"])).toMatchObject({ cmd: "runner", id: "resume", name: "PER-1" });
  expect(parseArgs(["intake"])).toMatchObject({ cmd: "intake", id: undefined });
  expect(parseArgs(["intake", "acme/web:errs", "--dry-run"])).toMatchObject({ cmd: "intake", id: "acme/web:errs" });
  expect(parseArgs(["prs", "--dry-run"])).toMatchObject({ cmd: "prs", id: undefined });
  expect(parseArgs(["stats", "--json"])).toMatchObject({ cmd: "stats", days: 90 });
  expect(parseArgs(["stats", "--days", "30"])).toMatchObject({ cmd: "stats", days: 30 });
});

test("without --config, ./tender.json is the config only in tender's own checkout; elsewhere it is reported as ignored and the user config is used", () => {
  const dir = (name: string, ...files: string[]) => {
    mkdirSync(join(root, name), { recursive: true });
    for (const f of files) writeFileSync(join(root, name, f), "{}");
    return join(root, name);
  };
  const own = dir("own", "tender.ts", "tender.json");
  const link = join(root, "link");
  symlinkSync(own, link);
  const project = dir("project", "tender.ts", "tender.json");
  const sub = dir("own/sub", "tender.json");
  // Such as the directory above a binary copied out of dist/.
  const unpacked = dir("unpacked", "tender.json");
  const dangling = dir("dangling", "tender.ts");
  symlinkSync(join(root, "gone"), join(dangling, "tender.json"));
  const pick = (cwd: string, tenderDir: string, ...flags: [string, string][]) => configPath(new Map(flags), cwd, tenderDir);
  const user = { path: join(homedir(), ".config/tender/tender.json"), configured: false, found: false, plugins: true };

  expect(pick(own, own)).toEqual({ path: join(own, "tender.json"), configured: false, found: true, plugins: false, ignored: false });
  expect(pick(link, own)).toMatchObject({ path: join(link, "tender.json"), found: true });
  expect(pick(own, link)).toMatchObject({ path: join(own, "tender.json"), found: true });
  expect(pick(project, own)).toEqual({ ...user, ignored: true });
  expect(pick(sub, own)).toEqual({ ...user, ignored: true });
  expect(pick(unpacked, unpacked)).toEqual({ ...user, ignored: true });
  expect(pick(dangling, dangling)).toEqual({ ...user, ignored: false });
  expect(pick(project, own, ["--config", "/etc/tender.json"])).toEqual({ path: "/etc/tender.json", configured: true, found: false, plugins: true, ignored: false });
});

test("parseArgs rejects unknown flags, stray args and out-of-range numbers", () => {
  for (const argv of [
    [],
    ["nope"],
    ["status", "--jsno"],
    ["runner", "run", "-x"],
    ["status", "PER-1"],
    ["runner", "tail"],
    ["runner", "tail", "PER-1", "PER-2"],
    ["runner", "open"],
    ["runner", "resume"],
    ["verify", "acme/web"],
    ["runner", "open", "PER-1", "--tool", "vim"],
    ["runner", "open", "PER-1", "--tool"],
    ["runner", "resume", "PER-1", "--tool", "claude"],
    ["runner", "open", "PER-1", "--dry-run"],
    ["runner", "open", "PER-1", "--dry-run", "--exec"],
    ["runner", "resume", "PER-1", "--dry-run"],
    ["watch", "--interval", "0"],
    ["watch", "--interval", "0.5"],
    ["watch", "--interval", "Infinity"],
    ["watch", "--interval", "NaN"],
    ["watch", "--interval"],
    ["watch", "--plan"],
    ["watch", "--plain=1"],
    ["watch", "plain"],
    ["runner", "tail", "PER-1", "-n", "0"],
    ["runner", "tail", "PER-1", "-n", "1.5"],
    ["runner", "tail", "PER-1", "-n", "100000"],
    ["runner", "tail", "PER-1", "-n", "-3"],
    ["status", "--config"],
    ["stats", "--days", "0"],
    ["stats", "--days", "1.5"],
    ["stats", "--days"],
    ["stats", "--dry-run"],
    ["stats", "acme/web"],
    ["prs", "--days", "7"],
    ["intake", "a", "b"],
    ["prs", "acme/web"],
    ["watch", "--json"],
    ["watch", "--all"],
    ["status", "-n", "5"],
    ["status", "--interval", "5"],
    ["status", "--plain"],
    ["runner", "tail", "PER-1", "--exec"],
    ["runner", "run", "--no-follow"],
    ["runner"],
    ["runner", "serve"],
    ["runner", "doctor", "x"],
  ])
    expect(parseArgs(argv)).toHaveProperty("error");
});

test("parseArgs says why the arguments are invalid", () => {
  expect(parseArgs(["status", "--bogus"])).toEqual({ error: "unknown flag --bogus" });
  expect(parseArgs(["task", "new", "--body=secret x"])).toEqual({ error: "use `--body <value>`; `=` values are not supported" });
  expect(parseArgs(["status", "--bogus=x"])).toEqual({ error: "unknown flag --bogus" });
  expect(parseArgs(["status", "--json=secret"])).toEqual({ error: "use `--json`; `=` values are not supported" });
  expect(parseArgs(["runner", "tail"])).toEqual({ error: "usage: runner tail <ID>" });
  expect(parseArgs(["stats", "--days", "0"])).toEqual({ error: "--days must be an integer from 1 to 3650" });
  expect(parseArgs(["watch", "--json"])).toEqual({ error: "watch does not take --json" });
  expect(parseArgs(["status", "PER-1"])).toEqual({ error: "unexpected argument PER-1" });
  expect(parseArgs(["nope"])).toEqual({ error: "unknown command nope" });
  expect(parseArgs(["runner", "open", "PER-1", "--tool"])).toEqual({ error: "--tool needs a value" });
  expect(parseArgs(["pool", "new", "p", "--max", "--config", "x.json"])).toEqual({ error: "--max needs a value" });
  expect(parseArgs(["pool", "new", "p", "--max", "--config=x.json"])).toEqual({ error: "--max needs a value" });
  expect(parseArgs(["runner", "run", "--tool", "t3"])).toEqual({ error: "runner run does not take --tool" });
  for (const cmd of ["run", "open", "resume", "tail", "doctor"]) expect(parseArgs([cmd, "PER-1"])).toEqual({ error: `unknown command ${cmd}` });
});

test("-- ends the flags, and text that starts with a dash without it is refused, never dropped", () => {
  expect(parseArgs(["task", "status", "--", "- did x"])).toMatchObject({ cmd: "task", id: "status", args: ["- did x"] });
  expect(parseArgs(["msg", "T-1", "finding", "--reply-to", "3", "--", "--help"])).toMatchObject({ cmd: "msg", args: ["finding", "--help"], opts: { "--reply-to": "3" } });
  expect(parseArgs(["task", "new", "acme/web", "Fix it", "--body", "--help"])).toMatchObject({ opts: { "--body": "--help" } });
  expect(parseArgs(["task", "status", "- did x"])).toEqual({ error: "unknown flag - did x; put -- before text that starts with a dash" });
  expect(parseArgs(["msg", "--help"])).toEqual({ help: true, cmd: "msg" });
});

test("a message or status with a task and no text is refused, not sent as the text", () => {
  expect(parseArgs(["msg", "T-1", "finding"])).toEqual({ error: "usage: msg [<task>] <kind> <body> | msg ls [<task>]" });
  for (const id of ["T-1", "t-1"]) expect(parseArgs(["task", "status", id])).toEqual({ error: "usage: task status [<task>] <text>" });
  expect(parseArgs(["task", "status", "blocked: waiting"])).toMatchObject({ args: ["blocked: waiting"] });
});

test("an argument error shows no escape sequence of an argument, and object built-ins are no commands", () => {
  expect(parseArgs(["\x1b[31mred"])).toEqual({ error: "unknown command red" });
  expect(parseArgs(["status", "\x1b]0;t\x07x\ny"])).toEqual({ error: "unexpected argument x y" });
  for (const cmd of ["constructor", "__proto__", "task ls", "runner tail"]) expect(parseArgs([cmd])).toEqual({ error: `unknown command ${cmd}` });
});

test("number flags take plain decimal digits only", () => {
  for (const v of ["0x10", "1e2", "+5", " 7", "5.", "2147484"]) {
    expect(parseArgs(["stats", "--days", v])).toEqual({ error: "--days must be an integer from 1 to 3650" });
    expect(parseArgs(["runner", "tail", "PER-1", "-n", v])).toEqual({ error: "-n must be an integer from 1 to 10000" });
    expect(parseArgs(["watch", "--interval", v])).toEqual({ error: "--interval must be a number of seconds from 1 to 2147483" });
  }
  expect(parseArgs(["watch", "--interval", "2.5"])).toMatchObject({ interval: 2.5 });
  expect(parseArgs(["watch", "--interval", "2147483"])).toMatchObject({ interval: 2147483 });
});

test("help prints usage to stdout and exits 0; bad arguments print a reason and exit 2", () => {
  const tender = resolve(import.meta.dir, "../tender.ts");
  for (const argv of [["--help"], ["-h"], ["help"], ["status", "--help"], ["runner", "tail", "--help"], ["--config", "x.json", "--help"]]) {
    const r = Bun.spawnSync(["bun", tender, ...argv]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toStartWith("usage: bun tender.ts");
  }
  for (const cmd of ["run", "open", "resume", "tail", "doctor"]) {
    const old = Bun.spawnSync(["bun", tender, cmd, "--help"]);
    expect([old.exitCode, old.stderr.toString()]).toEqual([2, expect.stringMatching(new RegExp(`^unknown command ${cmd}\n`))]);
  }
  const bad = Bun.spawnSync(["bun", tender, "status", "--bogus"]);
  expect(bad.exitCode).toBe(2);
  expect(bad.stderr.toString()).toStartWith("unknown flag --bogus\nusage: bun tender.ts");
  expect(bad.stderr.toString()).toEndWith("\n  status [--all] [--json]\n");
  const valued = Bun.spawnSync(["bun", tender, "--config", "hub", "status", "--bogus"]);
  expect(valued.stderr.toString()).toEndWith("\n  status [--all] [--json]\n");
  const proto = Bun.spawnSync(["bun", tender, "constructor"]);
  expect([proto.exitCode, proto.stderr.toString()]).toEqual([2, expect.stringMatching(/^unknown command constructor\nusage: /)]);
  expect(Bun.spawnSync(["bun", tender, "--version"], { env: { ...process.env, TENDER_VERSION: "1.2.3" } }).stdout.toString()).toBe("tender 1.2.3\n");
}, CLI_TIMEOUT);

test("watch --plain exits quietly once its reader is gone", () => {
  const path = join(root, "tender.json");
  writeFileSync(path, JSON.stringify({ host: "box", workspaceRoot: join(root, "ws"), dev: { hub: "http://127.0.0.1:1", token: `file:${join(root, "token")}` } }));
  writeFileSync(join(root, "token"), "t", { mode: 0o600 });
  const r = Bun.spawnSync(["bash", "-c", 'bun "$1" watch --plain --interval 1 --config "$2" | head -n 1 >/dev/null; exit "${PIPESTATUS[0]}"', "bash", resolve(import.meta.dir, "../tender.ts"), path], { env: { ...process.env, HOME: root }, timeout: CLI_TIMEOUT });
  expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
}, CLI_TIMEOUT);

// A sleep only this test run starts, so the cleanup of a concurrent run's tests cannot kill it.
const sleepMark = (secs: number) => `${secs}.${process.pid}`;
const exactSleep = (mark: string) => `sleep ${mark.replace(".", "\\.")}`;

test("spawnRun kills the whole process group at the deadline and keeps output", async () => {
  const mark = sleepMark(10_025);
  const t0 = performance.now();
  const r = await spawnRun(["sh", "-c", `sleep ${mark} & echo partial; sleep ${mark}`], undefined, 1);
  expect(performance.now() - t0).toBeLessThan(4000);
  expect(r).toMatchObject({ code: 124, out: "partial\n", err: `sh -c sleep ${mark} & echo partial; sleep ${mark} timed out after 1s` });
  expect(Bun.spawnSync(["pgrep", "-fx", exactSleep(mark)]).exitCode).toBe(1);
});

test("spawnRun leaves normal commands unchanged", async () => {
  expect(await spawnRun(["sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({ code: 3, out: "out\n", err: "err\n" });
});

test("spawnRun returns at the deadline even when a TERM-ignoring grandchild holds the pipes", async () => {
  const mark = sleepMark(10_075);
  const t0 = performance.now();
  try {
    const r = await spawnRun(["sh", "-c", `(trap '' TERM; sleep ${mark}) & echo partial; sleep ${mark}`], undefined, 1);
    expect(performance.now() - t0).toBeLessThan(8000);
    expect(r).toMatchObject({ code: 124, err: `sh -c (trap '' TERM; sleep ${mark}) & echo partial; sleep ${mark} timed out after 1s` });
  } finally {
    Bun.spawnSync(["pkill", "-9", "-fx", exactSleep(mark)]);
  }
}, 15_000);

// Bun closes a finished pipe's fd a tick or two after its stream ends.
const leftOpen = async (before: string[]) => {
  for (let tries = 0; ; tries++) {
    const opened = [...openFds()].filter((fd) => !before.includes(fd));
    if (!opened.length || tries === 100) return opened;
    await Bun.sleep(10);
  }
};

test("spawnRun kills a finished command's group, gives up on output a child that left the group holds open, and releases its pipes", async () => {
  // Bun opens spawnSync's own event loop fds on its first call, which the pgrep below would count as left open.
  Bun.spawnSync(["true"]);
  for (const [mark, prefix] of [[sleepMark(10_005), ""], [sleepMark(10_006), `${SETSID} `]]) {
    const before = openFds();
    const t0 = performance.now();
    try {
      // The group is killed once sh exits, so it waits for setsid to take its child out.
      const left = prefix ? `until [ "$(ps -o pgid= -p $! | tr -d ' ')" = "$!" ]; do sleep 0.01; done; ` : "";
      const r = await spawnRun(["sh", "-c", `${prefix}sleep ${mark} & echo partial; ${left}exit 0`]);
      expect(performance.now() - t0).toBeLessThan(7000);
      if (prefix) expect(r).toMatchObject({ code: 1, err: `sh -c ${prefix}sleep ${mark} & echo partial; ${left}exit 0 exited 0 but left its output open` });
      else expect(r).toEqual({ code: 0, out: "partial\n", err: "" });
      expect(Bun.spawnSync(["pgrep", "-fx", exactSleep(mark)]).exitCode).toBe(prefix ? 0 : 1);
      expect(await leftOpen(before)).toEqual([]);
    } finally {
      Bun.spawnSync(["pkill", "-fx", exactSleep(mark)]);
    }
  }
}, 20_000);

test("status shows the worktrees alone when the local hub's lock cannot even be set up", async () => {
  const t = localCli();
  writeFileSync(join(root, "afile"), "");
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [], db: join(root, "afile", "tender.db") } })));
  const p = t.tender("status", "--json");
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect([code, JSON.parse(out)]).toEqual([0, []]);
  expect(err).toContain("local hub not shown");
}, 20_000);

test("status CLI hides ended rows by default, shows them with --all, and lists all with reason in --json", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [] } })));
  mkdirSync(join(root, "acme/web/PER-1"), { recursive: true });
  writeFileSync(join(root, "acme/web/PER-1.ended"), "");
  writeFileSync(join(root, "acme/web/PER-1.pr"), "https://github.com/acme/web/pull/312");
  mkdirSync(join(root, "acme/web/PER-2"), { recursive: true });
  writeFileSync(join(root, "acme/web/PER-2.kept"), "2 local commits not on any remote branch");
  const run = async (...argv: string[]) => {
    const p = t.tender(...argv);
    return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
  };
  const def = await run("status");
  expect(def.code).toBe(0);
  expect(def.out).toContain("PER-2");
  expect(def.out).toContain("cleanup blocked: 2 local commits not on any remote branch");
  expect(def.out).not.toContain("PER-1");
  expect(def.out).toContain("1 ended row hidden; tender status --all shows it");

  const all = await run("status", "--all");
  expect(all.code).toBe(0);
  expect(all.out).toContain("PER-1");
  expect(all.out).toContain("PER-2");
  expect(all.out).not.toContain("ended row hidden");

  const json = await run("status", "--json");
  expect(json.code).toBe(0);
  const parsed = JSON.parse(json.out);
  expect(parsed.worktrees.map((r: any) => [r.id, r.session, r.reason])).toEqual([
    ["PER-1", "ended", null],
    ["PER-2", "orphan", "cleanup blocked: 2 local commits not on any remote branch"],
  ]);

  const w = t.tender("watch", "--plain");
  let frame = "";
  for await (const chunk of w.stdout) if ((frame += new TextDecoder().decode(chunk)).includes("PER-2")) break;
  w.kill();
  await w.exited;
  expect(frame).not.toContain("PER-1");
  expect(frame).toContain("1 ended row hidden; tender status --all shows it");
}, 20_000);

test("a refused lock leaves no descriptor open", async () => {
  const file = join(root, "x.lock");
  const release = await flockHolder(file);
  try {
    expect([lockFd(file), lockFd(file, true), openFds()]).toEqual([undefined, undefined, expect.not.arrayContaining([inode(statSync(file))])]);
  } finally {
    await release();
  }
});

test("a second run on the same workspace is refused; the lock dies with its holder, SIGKILL included", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const tender = resolve(import.meta.dir, "../tender.ts");
  const holder = Bun.spawn(["bun", "-e", `import { holdLock } from ${JSON.stringify(tender)}; console.log(holdLock(${JSON.stringify(join(root, ".lock"))})); await Bun.sleep(60_000);`], { stdout: "pipe" });
  try {
    expect((await holder.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("true\n"));
    const second = Bun.spawnSync(["bun", tender, "runner", "run", "--config", cfg]);
    expect(second.exitCode).toBe(1);
    expect(second.stderr.toString()).toBe(`another tender runner run holds ${join(root, ".lock")}; stop it first\n`);
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  expect(holdLock(join(root, ".lock"))).toBe(true);
}, 15_000);

test("spawnRun drops repository-local GIT_* variables", () => {
  const script = `import { spawnRun } from "./src/run"; console.log((await spawnRun(["sh", "-c", "echo \${GIT_DIR:-unset} \${GIT_INDEX_FILE:-unset} \${HOME:+home} \${GIT_CONFIG_COUNT:-unset}"])).out.trim());`;
  const r = Bun.spawnSync(["bun", "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, GIT_DIR: "/x", GIT_INDEX_FILE: "/y", GIT_CONFIG_COUNT: "1" }, stdout: "pipe" });
  expect(r.stdout.toString().trim()).toBe("unset unset home 1");
});

test("parseArgs takes the hub bootstrap commands", () => {
  expect(parseArgs(["hub", "owner-token", "nejc"])).toMatchObject({ cmd: "hub", id: "owner-token", name: "nejc", owner: undefined });
  expect(parseArgs(["agent", "new", "claude", "--owner", "nejc", "--force"])).toMatchObject({ cmd: "agent", id: "new", name: "claude", owner: "nejc" });
  for (const argv of [["hub"], ["hub", "owner-token"], ["hub", "token", "nejc"], ["hub", "owner-token", "a", "b"], ["hub", "owner-token", "a", "--force"], ["agent", "new"], ["agent", "add", "claude"], ["agent", "new", "claude", "--owner"], ["status", "--owner", "nejc"]])
    expect(parseArgs(argv)).toHaveProperty("error");
  expect(parseArgs(["agent", "new"])).toEqual({ error: "usage: agent new <name>" });
});

test("parseArgs takes hub serve, join, task and feed and rejects malformed ones", () => {
  expect(parseArgs(["hub", "serve"])).toMatchObject({ cmd: "hub", id: "serve" });
  expect(parseArgs(["join", "abc"])).toMatchObject({ cmd: "join", id: "abc" });
  expect(parseArgs(["task", "new", "acme/web", "Fix it", "--body", "b", "--ref", "github:acme/web#12"])).toMatchObject({ cmd: "task", id: "new", args: ["acme/web", "Fix it"], opts: { "--body": "b", "--ref": "github:acme/web#12" } });
  for (const t of ["20", "#20", "ENG-4"]) expect(parseArgs(["task", "new", "acme/web", "Fix it", "--ticket", t])).toMatchObject({ opts: { "--ticket": t } });
  expect(parseArgs(["task", "new", "acme/web", "Fix it", "--ticket", "github:acme/web#20"])).toMatchObject({ opts: { "--ticket": "github:acme/web#20" } });
  expect(parseArgs(["task", "ls", "--state", "open", "--repo", "acme/web"])).toMatchObject({ id: "ls", args: [], opts: { "--state": "open", "--repo": "acme/web" } });
  for (const t of ["T-12", "github:acme/web#12", "linear:ENG-1"]) expect(parseArgs(["task", "show", t])).toMatchObject({ id: "show", args: [t] });
  expect(parseArgs(["task", "report", "T-1", "in_review", "--attempt", "3", "--fence", "2", "--pr", "https://x/1"])).toMatchObject({ args: ["T-1", "in_review"], opts: { "--attempt": "3", "--fence": "2" } });
  expect(parseArgs(["task", "renew", "T-1", "--attempt", "3", "--fence", "2"])).toMatchObject({ id: "renew" });
  expect(parseArgs(["feed", "--after", "0", "--no-follow"])).toMatchObject({ cmd: "feed", opts: { "--after": "0" } });
  for (const argv of [
    ["hub", "serve", "x"],
    ["join"],
    ["join", "a", "b"],
    ["task"],
    ["task", "rm", "T-1"],
    ["task", "new", "acme/web"],
    ["task", "new", "web", "Title"],
    ["task", "new", "acme/web", " "],
    ["task", "new", "acme/web", "T", "--ref", "nocolon"],
    ["task", "show"],
    ["task", "show", "a b"],
    ["task", "show", "T-1", "--state", "open"],
    ["task", "claim", "T-1", "extra"],
    ["task", "renew", "T-1"],
    ["task", "renew", "T-1", "--attempt", "1"],
    ["task", "renew", "T-1", "--attempt", "0", "--fence", "1"],
    ["task", "renew", "T-1", "--attempt", "1", "--fence", "x"],
    ["task", "report", "T-1", "done", "--attempt", "1", "--fence", "1"],
    ["task", "report", "T-1", "--attempt", "1", "--fence", "1"],
    ["feed", "--after", "-1"],
    ["feed", "--after", "x"],
    ["feed", "T-1"],
    ["status", "--after", "1"],
  ])
    expect(parseArgs(argv)).toHaveProperty("error");
  expect(parseArgs(["join"])).toEqual({ error: "join needs a <code>" });
  expect(parseArgs(["task", "renew", "T-1"])).toEqual({ error: "task renew needs --attempt and --fence" });
  expect(parseArgs(["task", "show", "1 2"])).toEqual({ error: "1 2: a task is T-<n>, its ticket's ID as status shows it (ENG-12, or owner/repo/ENG-12) or <system>:<external id>" });
});

test("open --exec runs the command in the clone without any tracker secret, repo secret or the pool secret, keeps agent keys and returns the command's exit code", async () => {
  const out = join(root, "env");
  const dropped = [...SECRETS, "REPO_TOKEN", "TENDER_POOL_SECRET"];
  const env = { PATH: process.env.PATH, KEEP: "1", ...Object.fromEntries([...dropped, ...agentSecrets()].map((k) => [k, "s3cret"])) };
  const cfg = config();
  cfg.repos["acme/web"]!.secrets = { REPO_TOKEN: { file: "/unused", url: "https://api.example.com" } };
  expect(await execHandoff(cfg, "x", root, ["sh", "-c", '{ pwd; env; } > "$1"', "sh", out], env)).toBe(0);
  const seen = readFileSync(out, "utf8");
  expect(seen).toStartWith(`${root}\n`);
  expect(seen).toContain("KEEP=1");
  expect(dropped.filter((k) => seen.includes(`${k}=`))).toEqual([]);
  expect(agentSecrets().filter((k) => !seen.includes(`${k}=s3cret`))).toEqual([]);
  expect(await execHandoff(cfg, "x", root, ["sh", "-c", "exit 7"], env)).toBe(7);
});

test("--ticket: a key a registered tracker takes passes as written, even with a leading digit; only a bare number gets its #", async () => {
  const off = register({ apiVersion: 1, system: "lead", ticket: () => undefined, ownsId: (id) => /^\d+-[a-z]+$/.test(id), label: (t) => t.id, secretEnv: [] });
  try {
    expect(parseArgs(["task", "new", "acme/web", "Fix it", "--ticket", "7-odd"])).toMatchObject({ opts: { "--ticket": "7-odd" } });
    const sent: unknown[] = [];
    const io = { fetch: (async (r: Request) => (sent.push((await r.json()).ticket), Response.json({ task: {} }))) as unknown as typeof fetch };
    const node = { hub: "http://hub.test", tokenFile: join(root, "t.token") };
    writeFileSync(node.tokenFile, "tok\n");
    for (const t of ["7-odd", "12", "ENG-4"]) await task(io, node, "new", ["acme/web", "Fix it"], { "--ticket": t });
    expect(sent).toEqual(["7-odd", "#12", "ENG-4"]);
  } finally {
    off();
  }
});

test("status lists the built-in tender source first on a host with repos, a node host or a local hub, and only there", () => {
  const node = { hub: "http://h:1", token: "file:node.token" };
  const { io } = fakeIo();
  expect(sourceLines(config({ runner: node }), io)).toEqual(["source tender  hub tasks in the repos this host serves", "source web  github (all repos)"]);
  expect(sourceLines(config(), io)).toEqual(["source tender  hub tasks in the repos this host serves", "source web  github (all repos)"]);
  expect(sourceLines(config({ repos: [], hub: undefined, runner: undefined, dev: node }), io)).toEqual([]);
});

test("status lists the built-in tender source on a host with repos and no sources, its local hub", () => {
  const { io } = fakeIo();
  expect(sourceLines(config({ hub: { sources: [] } }), io)).toEqual(["source tender  hub tasks in the repos this host serves"]);
});

const LOCAL_FILES = ["tender.db", "owner.token", "node.token", ".lock", "tender.db.lock"];
const localCli = (sources: object[] = [], tmux = "exit 1", vars: Record<string, string> = {}) => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ hub: { sources } })));
  mkdirSync(join(root, "src-web"));
  Bun.spawnSync(["git", "init", "-q", join(root, "src-web")]);
  // No tmux or gh reaches the real ones; gh logs its calls and, with sources, names each repo itself.
  const bin = join(root, "bin");
  const ghLog = join(root, "gh.log");
  mkdirSync(bin);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\n${tmux}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> ${ghLog}\n${sources.length ? `[ "$1 $2" = "repo view" ] && echo '{"nameWithOwner":"'$3'"}' && exit 0\n` : ""}exit 1\n`, { mode: 0o755 });
  writeFileSync(join(bin, "nono"), "#!/bin/sh\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...vars };
  const tender = (...argv: string[]) => Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), ...argv, "--config", cfg], { env, stdout: "pipe", stderr: "pipe" });
  const done = async (p: ReturnType<typeof tender>) => ({ code: await p.exited, err: await new Response(p.stderr).text() });
  const written = () => LOCAL_FILES.filter((f) => existsSync(join(root, f)));
  const gh = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "");
  return { tender, done, written, gh, env, cfg };
};

test("a hub-only host: check names the store for hub serve, status shows no runner cap and reads the hub in-process", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [] } })));
  const check = await t.done(t.tender("check"));
  expect(check.err).toContain(`hub local  for tender hub serve, store ${join(root, "tender.db")}`);
  expect(check.err).not.toContain("tender runner run");
  const p = t.tender("status");
  expect(await p.exited).toBe(0);
  const out = await new Response(p.stdout).text();
  expect(out).toContain("hub local  for tender hub serve");
  expect(out).not.toContain("sessions");
  expect(out).toContain("hub http://tender.local  0 nodes  0 areas");
}, 20_000);

test("store admin commands and the hub and backup services refuse a config with no hub section before touching a store", async () => {
  const t = localCli();
  for (const shape of [{ hub: undefined, runner: undefined, dev: { hub: "https://hub.example", token: "file:node.token" } }, { hub: undefined, runner: { hub: "https://hub.example", token: "file:node.token" } }]) {
    writeFileSync(join(root, "tender.json"), JSON.stringify(raw(shape)));
    for (const [argv, said] of [[["hub", "owner-token", "nejc"], "hub owner-token"], [["hub", "backup"], "hub backup"], [["hub", "restore", "x.bak"], "hub restore"], [["agent", "new", "vps"], "agent new"], [["pool", "ls"], "pool ls"], [["service", "hub", "--print"], "service hub"], [["service", "backup", "--print"], "service backup"]] as const)
      expect(await t.done(t.tender(...argv))).toEqual({ code: 1, err: `${join(root, "tender.json")}: ${said} needs a "hub" section\n` });
  }
  expect(t.written()).toEqual([]);
  expect(existsSync(join(root, "tender.db.admin.lock"))).toBe(false);
}, 30_000);

test("service refuses node without a hub URL, reports a config path no unit can hold, and runs a checkout's unit with its .env", async () => {
  const t = localCli();
  const cfg = join(root, "tender.json");
  expect(await t.done(t.tender("service", "node", "--print"))).toEqual({ code: 1, err: `${cfg}: service node needs a hub URL: runner.hub and runner.token, or dev.hub and dev.token\n` });
  const p = t.tender("service", "hub", "--print");
  expect(await new Response(p.stdout).text()).not.toContain("--no-env-file");
  const tabbed = join(root, "a\tb.json");
  writeFileSync(tabbed, readFileSync(cfg));
  const r = Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), "service", "hub", "--print", "--config", tabbed]);
  expect([r.exitCode, r.stderr.toString()]).toEqual([1, expect.stringMatching(/^service hub: control or non-XML character in .*\n$/)]);
}, 30_000);

test("team exits with the code of a refused token, as task and feed do", async () => {
  const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "token_revoked", message: "revoked" }, { status: 401 }) });
  try {
    writeFileSync(join(root, "node.token"), "tdr_x\n");
    writeFileSync(join(root, "tender.json"), JSON.stringify({ host: "h", workspaceRoot: join(root, "ws"), dev: { hub: `http://127.0.0.1:${api.port}`, token: "file:node.token" } }));
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "team", "--config", join(root, "tender.json")], { stdout: "pipe", stderr: "pipe" });
    expect([await p.exited, await new Response(p.stderr).text()]).toEqual([4, "hub: token_revoked: revoked\n"]);
  } finally {
    await api.stop(true);
  }
}, 30_000);

test("intake naming a rule that is not enabled exits 1", async () => {
  const t = localCli();
  expect((await t.done(t.tender("intake", "nope"))).code).toBe(1);
}, 30_000);

test("startLine names the process, its hub or local store, config and workspace", () => {
  const cfg = parseConfig(raw({ runner: { hub: "https://hub.example", token: "file:node.token" } }), root);
  expect(startLine("runner", cfg, "/c/tender.json", "1.2.3")).toBe(`runner as ${cfg.host}, hub https://hub.example, config /c/tender.json, workspace ${cfg.workspaceRoot}, tender 1.2.3`);
  expect(startLine("runner", parseConfig(raw(), root), "/c/tender.json")).toContain(`hub local, store ${join(root, "tender.db")}, config `);
});

test("status on a hub-only host reads the store with the GitHub App's key missing", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [], githubApp: { id: 1, key: "file:missing.pem" } } })));
  const p = t.tender("status");
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect([code, err]).toEqual([0, ""]);
  expect(out).toContain("hub http://tender.local  0 nodes  0 areas");
}, 20_000);

test("on a hub serve host, status and task ls leave its one human alone, so agent new still needs no --owner", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [] } })));
  for (const argv of [["hub", "owner-token", "alice"], ["agent", "new", "m1"], ["status"], ["task", "ls"], ["agent", "new", "m2"]]) expect(await t.done(t.tender(...argv))).toMatchObject({ code: 0 });
}, CLI_TIMEOUT);

test("on a hub serve host with several owners, status lists the worktrees without the hub and task refuses, naming dev.hub", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: undefined, hub: { sources: [] } })));
  for (const name of ["alice", "bob"]) await t.done(t.tender("hub", "owner-token", name));
  mkdirSync(join(root, "acme", "web", "gh-1", ".git"), { recursive: true });
  const p = t.tender("status");
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect([code, err, out]).toEqual([0, expect.stringMatching(/local hub not shown: this hub has several owners \(alice, bob\)/), expect.stringMatching(/^gh-1 +acme\/web /m)]);
  expect(await t.done(t.tender("task", "ls"))).toEqual({ code: 1, err: expect.stringMatching(/several owners \(alice, bob\).*dev\.hub.*dev\.token/) });
}, CLI_TIMEOUT);

test("with no sources, doctor writes no store, token or lock, and fails on the gh login", async () => {
  const t = localCli();
  expect(await t.done(t.tender("runner", "doctor"))).toMatchObject({ code: 1 });
  expect([t.written(), t.gh()]).toEqual([[], "auth status\nrepo view acme/web --json nameWithOwner,defaultBranchRef\n"]);
}, 20_000);

test("a local run holds the store: a second run and hub serve are refused, and a run is refused before it writes while another holds .lock", async () => {
  const t = localCli();
  const release = await flockHolder(join(root, ".lock"));
  try {
    expect(await t.done(t.tender("runner", "run"))).toEqual({ code: 1, err: `another tender runner run holds ${join(root, ".lock")}; stop it first\n` });
    expect(t.written()).toEqual([".lock"]);
  } finally {
    await release();
  }
  const run = t.tender("runner", "run");
  try {
    for (let i = 0; !existsSync(join(root, "node.token")); i++) {
      if (i > 1000) throw new Error(`no local hub: ${await t.done(run)}`);
      await Bun.sleep(10);
    }
    expect(t.written()).toEqual(LOCAL_FILES);
    expect(await t.done(t.tender("runner", "run"))).toEqual({ code: 1, err: `another tender runner run holds ${join(root, ".lock")}; stop it first\n` });
    expect(await t.done(t.tender("hub", "serve"))).toEqual({ code: 1, err: `another hub serve, restore or local tender runner run holds ${join(root, "tender.db")}.lock; stop it first\n` });
  } finally {
    run.kill("SIGKILL");
    await run.exited;
  }
}, 30_000);

test("with tracker sources and no node, a run is local: it holds the store, its hub polls the source, and no pass lists the tracker; doctor reads its changes and writes nothing", async () => {
  const t = localCli([src()], "exit 0");
  expect(await t.done(t.tender("runner", "doctor"))).toMatchObject({ code: 1 });
  expect(t.written()).toEqual([]);
  expect(t.gh()).toContain("api --paginate repos/acme/web/issues?state=open");
  expect(t.gh()).not.toMatch(/clone|issue edit|-X POST/);
  rmSync(join(root, "gh.log"));
  expect(await t.done(t.tender("task", "new", "acme/web", "Native work"))).toMatchObject({ code: 0 });
  const attempts = () => {
    const db = new Database(join(root, "tender.db"), { readonly: true });
    try {
      return db.query<{ n: number }, []>("SELECT count(*) AS n FROM attempts").get()!.n;
    } finally {
      db.close();
    }
  };
  const run = t.tender("runner", "run");
  try {
    // The pass claims the native task only after listing every source, so a claim means it got past them.
    for (let i = 0; !t.gh().includes("api --paginate repos/acme/web/issues") || !attempts(); i++) {
      if (i > 1000) throw new Error(`no hub poll or pass claim: ${t.gh()}`);
      await Bun.sleep(10);
    }
    expect(t.written()).toEqual(LOCAL_FILES);
    expect(await t.done(t.tender("hub", "serve"))).toEqual({ code: 1, err: `another hub serve, restore or local tender runner run holds ${join(root, "tender.db")}.lock; stop it first\n` });
  } finally {
    run.kill("SIGKILL");
    await run.exited;
  }
  expect(t.gh()).not.toContain("issue list");
}, 30_000);

test("runner doctor and a local run's start each warn once that no second hub may poll its sources", async () => {
  const t = localCli([src()], "exit 0");
  const warning = "local hub: this machine is the only hub for web (github); a second machine on the same tracker must join it (runner.hub), or both will work the same tickets";
  const doctor = t.tender("runner", "doctor");
  expect((await new Response(doctor.stdout).text()).split(warning)).toHaveLength(2);
  const run = t.tender("runner", "run");
  try {
    for (let i = 0; !existsSync(join(root, NODE_DB)); i++) {
      if (i > 1000) throw new Error(`no local hub: ${await t.done(run)}`);
      await Bun.sleep(10);
    }
  } finally {
    run.kill("SIGKILL");
    await run.exited;
  }
  expect((await new Response(run.stdout).text()).split(warning)).toHaveLength(2);
}, 30_000);

test("a run whose pass fails logs it and tries again at the next poll", async () => {
  const t = localCli();
  writeFileSync(t.cfg, JSON.stringify(raw({ hub: { sources: [] }, runner: { pollIntervalMs: 5000 } })));
  mkdirSync(join(root, ".pass.lock"));
  const run = t.tender("runner", "run");
  let out = "";
  try {
    for await (const chunk of run.stdout) if ((out += new TextDecoder().decode(chunk)).split("pass failed: EISDIR").length > 2) break;
  } finally {
    run.kill("SIGKILL");
    await run.exited;
  }
  expect(out.split("pass failed: EISDIR").length).toBeGreaterThan(2);
}, 30_000);

test("with no sources, task, asks and msg work the local hub through the CLI, and a run's start follows its feed into node.db", async () => {
  const t = localCli();
  const out = async (...argv: string[]) => {
    const p = t.tender(...argv);
    return { ...(await t.done(p)), out: await new Response(p.stdout).text() };
  };
  expect(await out("task", "new", "acme/web", "Native work")).toMatchObject({ code: 0 });
  expect(t.written()).toEqual(["tender.db", "owner.token"]);
  expect(await out("task", "ls")).toMatchObject({ code: 0, out: expect.stringContaining("Native work") });
  expect(await out("asks")).toMatchObject({ code: 0 });
  expect(await out("msg", "T-1", "status", "hello")).toMatchObject({ code: 0 });
  expect(await out("msg", "ls", "T-1")).toMatchObject({ code: 0, out: expect.stringContaining("hello") });
  const run = t.tender("runner", "run");
  try {
    const feed = () => {
      if (!existsSync(join(root, NODE_DB))) return false;
      const ndb = openNodeDb(join(root, NODE_DB));
      try {
        return cursor(ndb);
      } finally {
        ndb.close();
      }
    };
    for (let i = 0; !feed(); i++) {
      if (i > 1000) throw new Error(`no feed: ${await t.done(run)}`);
      await Bun.sleep(10);
    }
  } finally {
    run.kill("SIGKILL");
    await run.exited;
  }
}, 30_000);

test("runner run shows the first task's progress on a local hub until a review, and nothing with runner.hub set", async () => {
  // The first pass waits for `go`; unlisted windows then end each pass before it claims or starts anything.
  const go = join(root, "go");
  const t = localCli([], `[ "$1" = has-session ] || exit 1\nfor i in $(seq 200); do [ -e "${go}" ] && exit 0; sleep 0.05; done`, { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "home/.config"), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  const record = (kind: string) => {
    const db = openHubDb(join(root, "tender.db"));
    db.run("INSERT INTO events (at, host, repo, ticket, kind, subject_type, subject_id) VALUES (?, 'box', 'acme/web', 'T-1', ?, 'run', 1)", [new Date().toISOString(), kind]);
    db.close();
  };
  const run = async (steps: [said: string, then: () => void][]) => {
    const p = t.tender("runner", "run");
    const late = setTimeout(() => p.kill("SIGKILL"), 15_000);
    let out = "";
    try {
      for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
        out += chunk;
        while (steps[0] && out.includes(steps[0][0])) steps.shift()![1]();
        if (!steps.length) break;
      }
    } finally {
      clearTimeout(late);
      p.kill("SIGKILL");
      await p.exited;
    }
    expect([steps, out]).toEqual([[], out]);
    return out;
  };
  expect(await t.done(t.tender("task", "new", "acme/web", "Native work"))).toMatchObject({ code: 0 });
  const nothing = () => {};
  const out = await run([["  ..  claimed", () => (record("start"), writeFileSync(go, ""))], ["  ok  session started     tender runner tail T-1", nothing]]);
  expect(out).toContain("First task: T-1 Native work");

  // Before the review, which would silence a printer wired here by mistake.
  const revoked = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "token_revoked", message: "revoked" }, { status: 401 }) });
  try {
    writeFileSync(join(root, "remote.token"), "tdn_fake\n");
    writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: undefined, runner: { hub: `http://127.0.0.1:${revoked.port}`, token: "file:remote.token" } })));
    const p = t.tender("runner", "run");
    const late = setTimeout(() => p.kill("SIGKILL"), 15_000);
    try {
      const [code, said] = await Promise.all([p.exited, new Response(p.stdout).text()]);
      expect([code, said.includes("First task")]).toEqual([4, false]);
    } finally {
      clearTimeout(late);
      p.kill("SIGKILL");
    }
  } finally {
    await revoked.stop(true);
  }

  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: { sources: [] } })));
  record("review");
  expect(await run([["this pass is skipped", nothing]])).not.toContain("First task");
  expect(t.gh()).not.toMatch(/clone|issue|-X POST/);
}, 60_000);

test("auth takes one agent name, or --env and at most one, and never echoes an operand", () => {
  const usage = { error: "usage: auth claude | codex | antigravity | auth codex --device-auth | auth --env [claude | codex | antigravity]" };
  expect(parseArgs(["auth", "claude"])).toMatchObject({ cmd: "auth", id: "claude" });
  expect(parseArgs(["auth", "codex"])).toMatchObject({ cmd: "auth", id: "codex" });
  expect(parseArgs(["auth", "--env"])).toMatchObject({ cmd: "auth", id: undefined, opts: { "--env": "" } });
  expect(parseArgs(["auth", "--env", "claude"])).toMatchObject({ cmd: "auth", id: "claude", opts: { "--env": "" } });
  expect(parseArgs(["auth", "codex", "--env"])).toMatchObject({ cmd: "auth", id: "codex", opts: { "--env": "" } });
  const key = "sk-fake-openai-env-key";
  for (const argv of [["auth"], ["auth", "gemini"], ["auth", key], ["auth", "claude", key], ["auth", "--env", key], ["auth", "--env", "claude", key]]) expect(parseArgs(argv)).toEqual(usage);
});

test("auth --device-auth takes only codex, without --env", () => {
  expect(parseArgs(["auth", "codex", "--device-auth"])).toMatchObject({ cmd: "auth", id: "codex", opts: { "--device-auth": "" } });
  for (const argv of [["auth", "claude", "--device-auth"], ["auth", "--env", "--device-auth"], ["auth", "codex", "--env", "--device-auth"]]) expect(parseArgs(argv)).toEqual({ error: "--device-auth takes only `auth codex`, without --env" });
});

test("auth --expires takes only claude, without --env", () => {
  expect(parseArgs(["auth", "claude", "--expires", "2027-01-01"])).toMatchObject({ cmd: "auth", id: "claude", opts: { "--expires": "2027-01-01" } });
  for (const argv of [["auth", "codex", "--expires", "2027-01-01"], ["auth", "--env", "--expires", "2027-01-01"], ["auth", "claude", "--env", "--expires", "2027-01-01"]]) expect(parseArgs(argv)).toEqual({ error: "--expires takes only `auth claude`, without --env, which reads the end date from env" });
});

test("auth --device-auth refuses a selected source without a device login and leaves its stored key alone", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ runner: { auth: { codex: "api-key" } } })));
  const file = join(root, ".codex-tender/api-key");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "sk-fake-old-key", { mode: 0o600 });
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", "codex", "--device-auth", "--config", cfg], { env: { ...process.env, HOME: root, OPENAI_API_KEY: "sk-fake-new-key" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  expect([await p.exited, out]).toEqual([1, "auth codex api-key: this source has no device login: --device-auth needs a login source\n"]);
  expect(readFileSync(file, "utf8")).toBe("sk-fake-old-key");
});

test("auth stores env secrets as private files on the host, never echoing them", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ runner: { auth: { codex: "api-key" } } })));
  const token = `sk-ant-oat01-fake-env-token${"f".repeat(80)}`;
  const key = "sk-fake-openai-env-key";
  const run = async (agent: string, env: Record<string, string>, stdin?: string) => {
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", agent, "--config", cfg], { env: { ...process.env, HOME: root, ...env }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: (await new Response(p.stdout).text()) + (await new Response(p.stderr).text()) };
  };
  const undated = await run("claude", { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN_MINTED: "" });
  expect([undated.code, existsSync(join(root, ".claude-tender/oauth-token.minted"))]).toEqual([0, false]);
  expect(undated.out).toContain("expiry unknown");
  const malformed = await run("claude", { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN_MINTED: "next week" });
  expect([malformed.code, malformed.out]).toEqual([1, expect.stringContaining("CLAUDE_CODE_OAUTH_TOKEN_MINTED must be the token's mint date as YYYY-MM-DD")]);
  const claude = await run("claude", { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN_MINTED: "2026-03-04" });
  expect(claude.code).toBe(0);
  expect(claude.out).toContain(`claude token: stored ${join(root, ".claude-tender/oauth-token")}, expires 2027-03-04`);
  expect(readFileSync(join(root, ".claude-tender/oauth-token"), "utf8")).toBe(token);
  expect(statSync(join(root, ".claude-tender/oauth-token")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(root, ".claude-tender/oauth-token.minted"), "utf8")).minted).toBe("2026-03-04T00:00:00.000Z");
  // A stand-in `claude` that fails, so a piped token never reaches setup-token.
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ntouch ${join(root, "claude-ran")}\nexit 1\n`, { mode: 0o755 });
  const pipedClaude = await run("claude", { CLAUDE_CODE_OAUTH_TOKEN: "", PATH: `${bin}:${process.env.PATH}` }, `${token}-piped\n`);
  expect(pipedClaude.code).toBe(0);
  expect(existsSync(join(root, "claude-ran"))).toBe(false);
  expect(readFileSync(join(root, ".claude-tender/oauth-token"), "utf8")).toBe(`${token}-piped`);
  const codex = await run("codex", { OPENAI_API_KEY: key });
  expect(codex.code).toBe(0);
  expect(statSync(join(root, ".codex-tender/api-key")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(root, ".codex-tender/api-key"), "utf8")).toBe(key);
  const piped = await run("codex", { OPENAI_API_KEY: "" }, `${key}-piped\n`);
  expect(piped.code).toBe(0);
  expect(readFileSync(join(root, ".codex-tender/api-key"), "utf8")).toBe(`${key}-piped`);
  const bad = await run("codex", { OPENAI_API_KEY: "two words" });
  expect(bad.code).toBe(1);
  for (const r of [undated, malformed, claude, pipedClaude, codex, piped, bad]) for (const s of [token, key, "two words"]) expect(r.out).not.toContain(s);
}, CLI_TIMEOUT);

test("auth --env imports each agent's selected source from env, never runs a login or reads stdin, and names every agent with nothing; an opt-in agent only when runner.auth names it or it is named", async () => {
  const cfg = join(root, "tender.json");
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const cli of ["claude", "codex", "agy"]) writeFileSync(join(bin, cli), `#!/bin/sh\ntouch ${join(root, "ran")}\n`, { mode: 0o755 });
  const token = `sk-ant-oat01-fake-env-token${"f".repeat(80)}`;
  const key = "sk-fake-openai-env-key";
  const gemini = "fake-gemini-env-key";
  const empty = { CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN_MINTED: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "" };
  const run = async (auth: Record<string, string>, env: Record<string, string>, runner = {}, agent?: string) => {
    writeFileSync(cfg, JSON.stringify(raw({ runner: { auth, ...runner } })));
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", "--env", ...(agent ? [agent] : []), "--config", cfg], { env: { ...process.env, ...empty, HOME: root, PATH: `${bin}:${process.env.PATH}`, ...env }, stdin: new Blob([`${key}-piped\n`]), stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: (await new Response(p.stdout).text()) + (await new Response(p.stderr).text()) };
  };
  const ok = await run({ codex: "api-key" }, { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN_MINTED: "2026-01-01", OPENAI_API_KEY: key });
  expect(ok.code).toBe(0);
  expect([readFileSync(join(root, ".claude-tender/oauth-token"), "utf8"), readFileSync(join(root, ".codex-tender/api-key"), "utf8")]).toEqual([token, key]);
  for (const f of [".claude-tender/oauth-token", ".codex-tender/api-key"]) expect(statSync(join(root, f)).mode & 0o777).toBe(0o600);
  const noKey = await run({ codex: "api-key" }, { CLAUDE_CODE_OAUTH_TOKEN: token });
  expect([noKey.code, noKey.out]).toEqual([1, expect.stringContaining("auth codex api-key: nothing in env")]);
  expect(noKey.out).toContain("claude token: stored");
  const none = await run({}, {});
  expect(none.code).toBe(1);
  expect(none.out).toContain("auth claude token: nothing in env");
  expect(none.out).toContain("auth codex login: nothing in env");
  for (const r of [ok, noKey, none]) expect(r.out).not.toContain("antigravity");
  const named = await run({ codex: "api-key", antigravity: "api-key" }, { CLAUDE_CODE_OAUTH_TOKEN: token, OPENAI_API_KEY: key, GEMINI_API_KEY: gemini });
  expect(named.code).toBe(0);
  expect([readFileSync(join(root, ".antigravity-tender/api-key"), "utf8"), statSync(join(root, ".antigravity-tender/api-key")).mode & 0o777]).toEqual([gemini, 0o600]);
  const namedNone = await run({ codex: "api-key", antigravity: "api-key" }, { CLAUDE_CODE_OAUTH_TOKEN: token, OPENAI_API_KEY: key });
  expect([namedNone.code, namedNone.out]).toEqual([1, expect.stringContaining("auth antigravity api-key: nothing in env")]);
  rmSync(join(root, ".antigravity-tender"), { recursive: true });
  const agyNone = await run({}, {}, {}, "antigravity");
  expect([agyNone.code, agyNone.out]).toEqual([1, expect.stringContaining("auth antigravity api-key: nothing in env")]);
  expect(existsSync(join(root, ".antigravity-tender/api-key"))).toBe(false);
  const agy = await run({}, { GEMINI_API_KEY: gemini }, {}, "antigravity");
  expect([agy.code, agy.out]).toEqual([0, expect.stringContaining(`antigravity api-key: stored ${join(root, ".antigravity-tender/api-key")}`)]);
  for (const other of ["claude token", "codex login"]) expect(agy.out).not.toContain(other);
  expect(readFileSync(join(root, ".antigravity-tender/api-key"), "utf8")).toBe(gemini);
  const agyLogin = await run({ antigravity: "login" }, { GEMINI_API_KEY: gemini }, {}, "antigravity");
  expect([agyLogin.code, agyLogin.out]).toEqual([1, expect.stringContaining("auth antigravity login: nothing in env")]);
  expect(readdirSync(join(root, ".antigravity-tender/login"))).toEqual([]);
  const one = await run({}, { CLAUDE_CODE_OAUTH_TOKEN: token }, {}, "claude");
  expect([one.code, one.out]).toEqual([0, expect.stringContaining("claude token: stored")]);
  expect(one.out).not.toContain("codex");
  const held = await run({ codex: "hub" }, { CLAUDE_CODE_OAUTH_TOKEN: token }, { hub: "http://127.0.0.1:1", token: "file:node.token" });
  expect([held.code, held.out]).toEqual([0, expect.stringContaining("codex hub: the hub holds this login, nothing to import")]);
  expect(existsSync(join(root, "ran"))).toBe(false);
  expect(readFileSync(join(root, ".codex-tender/api-key"), "utf8")).toBe(key);
  for (const r of [ok, noKey, none, named, namedNone, agyNone, agy, agyLogin, one, held]) for (const s of [token, key, gemini]) expect(r.out).not.toContain(s);
}, CLI_TIMEOUT);

test("bare auth --env takes Antigravity's key when hub.judge.agent names it", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "m" } } })));
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN_MINTED: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "" };
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", "--env", "--config", cfg], { env: { ...process.env, ...env, HOME: root }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  expect([await p.exited, out]).toEqual([1, expect.stringContaining("auth antigravity api-key: nothing in env")]);
}, CLI_TIMEOUT);

test("bare auth --env on a hub-only host skips Antigravity though hub.judge.agent names it, and leaves stored credentials alone", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw({ runner: undefined, hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "m" } } })));
  mkdirSync(join(root, ".antigravity-tender"));
  writeFileSync(join(root, ".antigravity-tender/api-key"), "saved-key", { mode: 0o600 });
  const token = readFileSync(join(root, ".claude-tender/oauth-token"), "utf8");
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN_MINTED: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "ambient-key" };
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", "--env", "--config", cfg], { env: { ...process.env, ...env, HOME: root }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  await p.exited;
  expect(out).not.toContain("antigravity");
  expect([readFileSync(join(root, ".antigravity-tender/api-key"), "utf8"), readFileSync(join(root, ".claude-tender/oauth-token"), "utf8")]).toEqual(["saved-key", token]);
}, CLI_TIMEOUT);

const oldNodeDb = (file: string) => {
  const db = new Database(file);
  db.run(`PRAGMA application_id = ${0x746e6f64}`);
  db.run("PRAGMA user_version = 4");
  db.run("CREATE TABLE feed_cursor (id INTEGER PRIMARY KEY)");
  db.close();
};

test("auth ends that agent's pause on this home once it stores a credential, clears nothing when the store is refused, and only warns when node.db cannot be cleared", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const file = join(root, NODE_DB);
  const db = openNodeDb(file);
  const until = Date.now() + 3_600_000;
  for (const [home, agent, source] of [[root, "claude", "token"], [root, "codex", "login"], [join(root, "other"), "claude", "token"]]) db.run("INSERT INTO pauses VALUES (?, ?, ?, 'quota', ?, 0, NULL)", [home!, agent!, source!, until]);
  const token = `sk-ant-oat01-fake-env-token${"f".repeat(80)}`;
  const auth = async (env: Record<string, string>) => {
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "auth", "--env", "claude", "--config", cfg], { env: { ...process.env, HOME: root, CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN_MINTED: "", ...env }, stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, err: await new Response(p.stderr).text() };
  };
  const rows = () => db.query("SELECT home, agent FROM pauses WHERE until > 0 ORDER BY home, agent").all();
  try {
    expect((await auth({})).code).toBe(1);
    expect(rows()).toHaveLength(3);
    expect((await auth({ CLAUDE_CODE_OAUTH_TOKEN: token })).code).toBe(0);
    expect(rows()).toEqual([{ home: root, agent: "codex" }, { home: join(root, "other"), agent: "claude" }]);
  } finally {
    db.close();
  }
  for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
  oldNodeDb(file);
  const stale = await auth({ CLAUDE_CODE_OAUTH_TOKEN: token });
  expect(stale.code).toBe(0);
  expect(stale.err).toContain("claude token: stored, but its pause was not cleared: ");
  expect(stale.err).toContain("is not a node store of this tender version");
}, CLI_TIMEOUT);

test("status on a workspace whose node.db is of another schema prints the refusal alone and exits 1", async () => {
  localCli();
  writeFileSync(join(root, "bin", "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  oldNodeDb(join(root, NODE_DB));
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "status", "--config", join(root, "tender.json")], { env: { ...process.env, HOME: root, PATH: `${join(root, "bin")}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  expect([code, err]).toEqual([1, `${join(root, NODE_DB)} is not a node store of this tender version (application_id ${0x746e6f64}, schema 4); delete it and its -wal and -shm to start fresh\n`]);
}, 20_000);

test("hubPolicy.attribution resolves configured repos ignoring case and returns false for unknown repos", () => {
  const cfg = config({ repos: [{ name: "acme/web", path: "/a", attribution: true }, { name: "acme/api", path: "/b" }] });
  const policy = hubPolicy(cfg, fakeIo().io, false);
  expect(policy.attribution("acme/web")).toBe(true);
  expect(policy.attribution("ACME/Web")).toBe(true);
  expect(policy.attribution("acme/api")).toBe(false);
  expect(policy.attribution("other/repo")).toBe(false);
});

test("hubPolicy.areasOf shares one read of a repo while it runs and for 10 seconds after, a failed one too", async () => {
  const path = join(root, "web");
  mkdirSync(path, { recursive: true });
  const { io } = fakeIo();
  let fetches = 0;
  io.run = async (cmd) => {
    if (cmd.includes("--git-common-dir")) return { code: 0, out: `${join(realpathSync(path), ".git")}\n`, err: "" };
    if (cmd.includes("fetch")) return fetches++, { code: 1, out: "", err: "offline" };
    return { code: 0, out: "", err: "" };
  };
  const { areasOf } = hubPolicy(config({ repos: [{ name: "acme/web", path, baseBranch: "main" }] }), io, false);
  const t0 = Date.now();
  try {
    const both = await Promise.allSettled([areasOf("acme/web"), areasOf("acme/web")]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    await expect(areasOf("acme/web")).rejects.toThrow("offline");
    expect(fetches).toBe(1);
    setSystemTime(t0 + 60_000);
    await expect(areasOf("acme/web")).rejects.toThrow("offline");
    expect(fetches).toBe(2);
  } finally {
    setSystemTime();
  }
});

const version = (file: string) => {
  // Writable: a killed process can leave a journal that a read-only open cannot roll back.
  const db = new Database(file, { readwrite: true });
  try {
    return db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  } finally {
    db.close();
  }
};

test("agent new on an older store says how to migrate it and leaves the file as it was", async () => {
  const t = localCli();
  const store = join(root, "tender.db");
  storeV20(store).close();
  const before = readFileSync(store);
  expect(await t.done(t.tender("agent", "new", "probe", "--owner", "nejc"))).toEqual({ code: 1, err: `${store} is not a tender store of this tender version (application_id ${SCHEMA.id}, schema 20); start tender hub serve or tender runner run of this version: it backs the store up and migrates it\n` });
  expect(readFileSync(store)).toEqual(before);
}, CLI_TIMEOUT);

// Each line of `hub serve`'s log without its timestamp, which must be a valid one.
const unstamped = (err: string) =>
  err.replace(/^.+$/gm, (line) => {
    const at = line.slice(0, 24);
    expect([new Date(at).toISOString(), line[24]]).toEqual([at, " "]);
    return line.slice(25);
  });

test("hub serve and a local run migrate an older store at start, and neither does while an admin command holds it", async () => {
  const t = localCli();
  const store = join(root, "tender.db");
  const log = `${store} migrated from schema 20 to ${SCHEMA.version}; the store as it was is ${store}.v20.bak\n`;
  for (const [argv, stamped] of [[["hub", "serve"], true], [["runner", "run"], false]] as const) {
    for (const f of ["", "-wal", "-shm", ".v20.bak"]) rmSync(store + f, { force: true });
    storeV20(store).close();
    const admin = lockFd(`${store}.admin.lock`, true)!;
    try {
      expect(await t.done(t.tender(...argv))).toEqual({ code: 1, err: expect.stringMatching(/^store not migrated: .*\.admin\.lock; let it finish first\n$/) });
      expect([version(store), existsSync(`${store}.v20.bak`)]).toEqual([20, false]);
    } finally {
      closeSync(admin);
    }
    const p = t.tender(...argv);
    try {
      const err = new TextDecoder().decode((await p.stderr.getReader().read()).value);
      expect(stamped ? unstamped(err) : err).toStartWith(log);
    } finally {
      p.kill("SIGKILL");
      await p.exited;
    }
    expect([version(store), version(`${store}.v20.bak`)]).toEqual([SCHEMA.version, 20]);
  }
}, CLI_TIMEOUT);

test("hub serve starts on a store at the current schema while an admin command holds it", async () => {
  const t = localCli();
  const store = join(root, "tender.db");
  openDb(store).close();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const listen = `127.0.0.1:${free.port}`;
  await free.stop(true);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: { listen, sources: [] } })));
  const admin = lockFd(`${store}.admin.lock`, true)!;
  const p = t.tender("hub", "serve");
  try {
    expect(unstamped(new TextDecoder().decode((await p.stderr.getReader().read()).value))).toStartWith(`hub on http://${listen}`);
  } finally {
    p.kill("SIGKILL");
    await p.exited;
    closeSync(admin);
  }
}, CLI_TIMEOUT);

test("hub serve checks machines against its tender version, or warns that it does not know it, and warns without a GitHub App", async () => {
  localCli();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const listen = `127.0.0.1:${free.port}`;
  await free.stop(true);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: { listen, sources: [] } })));
  // A git that knows no tag, as in a clone made without them.
  writeFileSync(join(root, "bin", "git"), "#!/bin/sh\nexit 128\n", { mode: 0o755 });
  // A failed lookup would log a line that races the health request.
  writeFileSync(join(root, "bin", "gh"), `#!/bin/sh\necho '{"nameWithOwner":"acme/web"}'\n`, { mode: 0o755 });
  const started = async (version: string, last: string) => {
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "hub", "serve", "--config", join(root, "tender.json")], { env: { ...process.env, TENDER_VERSION: version, PATH: `${join(root, "bin")}:${process.env.PATH}` }, stderr: "pipe" });
    try {
      let err = "";
      const decoder = new TextDecoder();
      const up = Promise.withResolvers<void>();
      const read = (async () => {
        for await (const chunk of p.stderr) if ((err += decoder.decode(chunk, { stream: true })).includes(last)) up.resolve();
        up.resolve();
      })();
      await up.promise;
      const health = await (await fetch(`http://${listen}/v1/health`)).json();
      const join = await fetch(`http://${listen}/v1/join`, { method: "POST", body: JSON.stringify({ code: "nope" }) });
      p.kill("SIGKILL");
      await read;
      return { err: unstamped(err), health, join: ((await join.json()) as { error: string }).error };
    } finally {
      p.kill("SIGKILL");
      await p.exited;
    }
  };
  const store = join(root, "tender.db");
  const noBackup = `health: backup failing: ENOENT: no such file or directory, stat '${store}.bak'\n`;
  expect(await started("0.30.2", `${NO_APP}\n`)).toEqual({ err: `hub on http://${listen}/, store ${store}, tender 0.30.2\n${NO_APP}\n${noBackup}`, health: { ok: true, version: "0.30.2" }, join: "version_skew" });
  expect(await started("", "not refused\n")).toEqual({ err: expect.stringContaining("\nWARN tender version unknown "), health: { ok: true }, join: "join_code_invalid" });
  writeFileSync(join(root, "app.pem"), generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: { listen, sources: [], githubApp: { id: 1, key: "file:app.pem" } } })));
  expect((await started("", "not refused\n")).err).not.toContain("hub.githubApp");
}, CLI_TIMEOUT);

test("hub serve takes maxFindings from tender.json and answers it as filing", async () => {
  const t = localCli([], "exit 1", { TENDER_VERSION: "1.0.0" });
  const store = join(root, "tender.db");
  const db = openHubDb(store);
  const token = ownerToken(db, Date.now(), "nejc");
  for (const repo of ["acme/web", "acme/api"]) propose(db, Date.now(), 1, { repo, title: "Fix", refs: [{ system: "github", externalId: `${repo}#1`, kind: "ticket" }] });
  db.close();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const listen = `127.0.0.1:${free.port}`;
  await free.stop(true);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ repos: [{ name: "acme/web", path: join(root, "src-web"), maxFindings: 0 }, { name: "acme/api", path: join(root, "src-api") }], hub: { listen } })));
  const p = t.tender("hub", "serve");
  try {
    expect(unstamped(new TextDecoder().decode((await p.stderr.getReader().read()).value))).toStartWith(`hub on http://${listen}`);
    const filing = async (id: string) => ((await (await fetch(`http://${listen}/v1/tasks/${id}`, { headers: { authorization: `Bearer ${token}`, "tender-version": "1.0.0" } })).json()) as any).task.ticket.filing;
    expect([await filing("T-1"), await filing("T-2")]).toEqual([0, 5]);
  } finally {
    p.kill("SIGKILL");
    await p.exited;
  }
}, CLI_TIMEOUT);

test("hub serve stamps every line of a message that has several", async () => {
  const t = localCli();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const listen = `127.0.0.1:${free.port}`;
  await free.stop(true);
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ hub: { listen, sources: [] } })));
  writeFileSync(join(root, "bin", "gh"), "#!/bin/sh\nprintf 'first\\nsecond\\n' >&2\nexit 1\n", { mode: 0o755 });
  const p = t.tender("hub", "serve");
  try {
    let err = "";
    const decoder = new TextDecoder();
    for await (const chunk of p.stderr) if (/second.*\n/.test((err += decoder.decode(chunk, { stream: true })))) break;
    expect(unstamped(err)).toMatch(/first\nsecond/);
  } finally {
    p.kill("SIGKILL");
    await p.exited;
  }
}, CLI_TIMEOUT);

test("hub serve stamps the line about a tender.json it ignores", async () => {
  localCli();
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const listen = `127.0.0.1:${free.port}`;
  await free.stop(true);
  const [user, project] = [join(root, ".config", "tender"), join(root, "project")];
  for (const dir of [user, project]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(user, "tender.json"), JSON.stringify(raw({ hub: { listen, sources: [] } })));
  writeFileSync(join(project, "tender.json"), "{}");
  const p = Bun.spawn([process.execPath, resolve(import.meta.dir, "../tender.ts"), "hub", "serve"], { cwd: project, env: { ...process.env, HOME: root, PATH: `${join(root, "bin")}:${process.env.PATH}` }, stderr: "pipe" });
  try {
    let err = "";
    const decoder = new TextDecoder();
    for await (const chunk of p.stderr) if (/hub on .*\n/.test((err += decoder.decode(chunk, { stream: true })))) break;
    expect(unstamped(err.slice(0, err.lastIndexOf("\n") + 1))).toStartWith(`./tender.json: ignored, since only tender's own checkout uses a tender.json by itself; pass --config to use this one\nhub on http://${listen}`);
  } finally {
    p.kill("SIGKILL");
    await p.exited;
  }
}, CLI_TIMEOUT);

test("hub serve refuses an older store with clashing runner names, naming them and the store, and keeps it and a backup", async () => {
  const t = localCli();
  const store = join(root, "tender.db");
  const db = storeV20(store);
  insert(db, "identities", { id: 5, kind: "agent", name: "mac", owner_id: 2, created_at: 0 });
  db.close();
  const { code, err } = await t.done(t.tender("hub", "serve"));
  expect([code, err]).toEqual([1, expect.stringContaining(`store not migrated: ${store}: runner names must be unique in any case, but these clash: agent Mac (id 3) and agent mac (id 5)`)]);
  expect([version(store), version(`${store}.v20.bak`)]).toEqual([20, 20]);
}, CLI_TIMEOUT);

test("a run with a hub URL migrates this host's older store only while no hub serve holds it", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  const store = join(root, "tender.db");
  await t.done(t.tender("runner", "run"));
  expect([store, `${store}.lock`].filter(existsSync)).toEqual([]);
  storeV20(store).close();
  const serving = lockFd(`${store}.lock`)!;
  try {
    expect((await t.done(t.tender("runner", "run"))).err).not.toContain("migrated");
    expect(version(store)).toBe(20);
  } finally {
    closeSync(serving);
  }
  expect((await t.done(t.tender("runner", "run"))).err).toContain(`migrated from schema 20 to ${SCHEMA.version}`);
  expect(version(store)).toBe(SCHEMA.version);
}, CLI_TIMEOUT);

test("a run with a hub URL goes on past a store it cannot migrate, which it does not read", async () => {
  const t = localCli();
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  const store = join(root, "tender.db");
  const without = await t.done(t.tender("runner", "run"));
  const db = storeV20(store);
  insert(db, "identities", { id: 5, kind: "agent", name: "mac", owner_id: 2, created_at: 0 });
  db.close();
  const { code, err } = await t.done(t.tender("runner", "run"));
  const [first, ...rest] = err.split("\n");
  expect(first).toMatch(/^store not migrated: .*these clash.*; the run goes on, since it works its hub's tasks without this store$/);
  expect({ code, err: rest.join("\n") }).toEqual(without);
  expect(version(store)).toBe(20);
}, CLI_TIMEOUT);

test("an error that ends a run shows its stack trace, wherever --config stands", async () => {
  const { env, cfg, done } = localCli();
  writeFileSync(cfg, JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  writeFileSync(join(root, "node.token"), "tdn_x");
  const broken = join(root, "broken.ts");
  writeFileSync(broken, 'globalThis.setInterval = (() => { throw new Error("boom"); }) as never;');
  for (const argv of [["runner", "run", "--config", cfg], ["--config", cfg, "runner", "run"]])
    expect(await done(Bun.spawn(["bun", "--preload", broken, resolve(import.meta.dir, "../tender.ts"), ...argv], { env, stdout: "pipe", stderr: "pipe" }))).toEqual({ code: 1, err: expect.stringMatching(/error: boom\n +at /) });
}, CLI_TIMEOUT);

test("a run whose hub token is missing or cannot be read ends with one line, and so does a service with no readable config", async () => {
  const t = localCli();
  writeFileSync(t.cfg, JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  const file = join(root, "node.token");
  expect(await t.done(t.tender("runner", "run"))).toEqual({ code: 1, err: `${t.cfg}: no hub token at ${file}; run \`tender join <code>\`\n` });
  mkdirSync(file);
  expect(await t.done(t.tender("runner", "run"))).toEqual({ code: 1, err: expect.stringMatching(/^[^\n]*: hub token [^\n]*node\.token cannot be read: EISDIR[^\n]*\n$/) });
  rmSync(t.cfg);
  for (const at of ["not found", "EISDIR"]) {
    for (const argv of [["runner", "run"], ["hub", "serve"]]) expect(await t.done(t.tender(...argv))).toEqual({ code: 1, err: expect.stringMatching(new RegExp(`^[^\\n]*tender\\.json: ${at}[^\\n]*\\n$`)) });
    if (at === "not found") mkdirSync(t.cfg);
  }
}, CLI_TIMEOUT);

test("hub serve, stats and intake refuse a newer store with its way back, and no stack trace", async () => {
  const t = localCli();
  const store = join(root, "tender.db");
  const db = openDb(store);
  db.run(`PRAGMA user_version = ${SCHEMA.version + 1}`);
  db.close();
  for (const argv of [["hub", "serve"], ["stats"], ["intake"]])
    expect(await t.done(t.tender(...argv))).toEqual({ code: 1, err: expect.stringMatching(/^.*tender\.json: .*tender\.db is not a tender store .* tender hub restore .*\.bak \(it needs a "hub" section.*\)\n$/) });
}, CLI_TIMEOUT);
