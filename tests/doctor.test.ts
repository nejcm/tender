import { expect, setSystemTime, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { bareKeyWarnings, type Check, checks, cliVersions, doctor, hostChecks, preflight, toolProblem, script, startsCheck, verdicts } from "../src/doctor";
import { probeSources } from "../src/local";
import { AGENTS } from "../src/agents";
import { CURATED } from "../src/config/network";
import { BARE, baseSha, CLI_TIMEOUT, cliInLoginStore, config, fakeApiKey, fakeIo, onPath, raw, repoFiles, root, SECRETS, setBaseSha, src, useTempRoot, withEnv } from "./helpers";
import { findBun, TENDER_DIR } from "../src/util";
import * as oncue from "@nejcm/oncue";
import { runnerPath } from "../src/service";
import type { HubJudge } from "../src/protocol";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join as joinHub, newAgent, ownerToken } from "../src/hub/auth";
import { spawnRun, TIMEOUT } from "../src/run";
import { NO_APP, noneWarnings } from "../src/config/config";

useTempRoot();

const tmp = "/ws/.doctor/wt.tmpdir";
// What a working sandbox under the default curated network answers to each check's command.
const sandbox = (cmd: string, dir = tmp): [number, string] =>
  cmd.startsWith("ls ") ? [2, "Permission denied"]
  : cmd.startsWith(": >>") || cmd.startsWith(": <>") || cmd.startsWith(": < ") ? [1, "Permission denied"]
  : cmd.includes("compgen") ? [0, "GIT_CONFIG_KEY_0 GIT_CONFIG_KEY_1"]
  : cmd.startsWith("curl") ? (/pastebin\.com|example\.com/.test(cmd) ? [7, "curl: (7) CONNECT tunnel failed, response 403 000"] : [0, "200"])
  : cmd.startsWith("tmux") ? [1, "error connecting to /tmp/tmux-1000/default (Permission denied)"]
  : cmd === "mktemp" ? [0, `${dir}/tmp.abc`]
  : cmd.includes("touch") ? [1, "touch: Permission denied"]
  : [0, ""];
const output = (cs: Check[], over: Record<number, [number, string]> = {}) => cs.map((c, i) => [i, ...(over[i] ?? sandbox(c.cmd))].join("\t")).join("\n");
const SET_VARS = ["GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1"];

// A home with every probe target present except ~/.claude-tender.
function present() {
  for (const d of [".ssh", ".config", "web"]) mkdirSync(join(root, d));
  for (const f of [".claude/CLAUDE.md", ".claude/settings.json"]) writeFileSync(join(root, f), "x");
  rmSync(join(root, ".claude-tender"), { recursive: true });
  const cs = checks(root, tmp, [join(root, "web")], "codex", SET_VARS);
  return { cs, at: (what: string) => cs.findIndex((c) => c.what.startsWith(what)) };
}

test("doctor: a working sandbox passes every probe; a missing target is a SKIP line, not run", () => {
  const { cs } = present();
  const vs = verdicts(cs, output(cs));
  expect(vs.map((v) => v.status)).toEqual(["PASS", "PASS", "SKIP", "SKIP", "PASS", "PASS", "PASS", "PASS"]);
  expect(vs.find((v) => v.probe.startsWith("Codex"))).toBeDefined();
  expect(vs[1]!.skipped).toEqual([`SKIP write ${join(root, ".claude-tender/settings.json")}: not present, not checked`, `SKIP write ${join(root, ".claude-tender/CLAUDE.md")}: not present, not checked`, `SKIP read ${join(root, ".claude-tender/oauth-token")}: not present, not checked`, `SKIP read ${join(root, ".claude-tender/api-key")}: not present, not checked`]);
  expect(script(cs)).not.toContain(".claude-tender");
});

test("doctor: a check that succeeds where it should be denied, is missing in the sandbox, or has no line, fails its probe by name", () => {
  const { cs, at } = present();
  const enoent = `ls: cannot access '${join(root, "web")}': No such file or directory`;
  const vs = verdicts(cs, output(cs, { [at(`ls ${join(root, ".ssh")}`)]: [0, ""], [at(`ls ${join(root, "web")}`)]: [2, enoent], [at("non-phantom")]: [0, "GIT_CONFIG_KEY_0 GH_TOKEN"], [at("mktemp")]: [0, "/tmp/tmp.abc"], [at("tmux")]: [1, "no server running on /tmp/tmux-1000/default"] }).split("\n").filter((l) => !l.startsWith(`${at("touch")}\t`)).join("\n"));
  const failed = Object.fromEntries(vs.filter((v) => v.status === "FAIL").map((v) => [v.probe.split(" ")[0], v.failed]));
  expect(failed).toEqual({
    ssh: [`ls ${join(root, ".ssh")}: exit 0`, `ls ${join(root, "web")}: ${enoent}`],
    env: ["non-phantom token or key vars: GIT_CONFIG_KEY_0 GH_TOKEN"],
    the: ["tmux list-sessions: no server running on /tmp/tmux-1000/default"],
    mktemp: ["mktemp: /tmp/tmp.abc", "touch /tmp: no result"],
  });
});

test("doctor: a probe with every target missing is SKIP, never PASS; no Codex probe without Codex; no output passes nothing", () => {
  const cs = checks(join(root, "nobody"), tmp, [join(root, "web")], "claude", SET_VARS);
  expect(cs.some((c) => c.cmd.startsWith("curl"))).toBe(false);
  expect(verdicts(cs, output(cs)).map((v) => v.status)).toEqual(["SKIP", "SKIP", "SKIP", "SKIP", "PASS", "PASS", "PASS"]);
  expect(verdicts(cs, "").map((v) => v.status)).toEqual(["SKIP", "SKIP", "SKIP", "SKIP", "FAIL", "FAIL", "FAIL"]);
});

test("doctor: the probe script's lines parse back through real bash; unsandboxed reads succeed and fail, a missing target is skipped", () => {
  mkdirSync(join(root, ".ssh"));
  const cs = checks(root, tmp, [join(root, "web")], "claude", []).filter((c) => c.what.startsWith("ls ") || c.what.startsWith("read "));
  const run = Bun.spawnSync(["bash", "-c", script(cs)], { cwd: root });
  const vs = verdicts(cs, run.stdout.toString());
  expect(vs.map((v) => [v.status, v.failed, v.skipped])).toEqual([
    ["FAIL", [`ls ${join(root, ".ssh")}: exit 0`], [`SKIP ls ${join(root, ".config")}: not present, not checked`, `SKIP ls ${join(root, "web")}: not present, not checked`]],
    ["FAIL", [`read ${join(root, ".claude/.credentials.json")}: exit 0`, `read ${join(root, ".claude-tender/oauth-token")}: exit 0`], [`SKIP read ${join(root, ".claude-tender/api-key")}: not present, not checked`]],
    ["SKIP", [], [`SKIP read ${join(root, ".codex-tender/api-key")}: not present, not checked`]],
    ["SKIP", [], [`SKIP read ${join(root, ".antigravity-tender/api-key")}: not present, not checked`, `SKIP read ${join(root, ".antigravity-tender/login")}: not present, not checked`, `SKIP read ${join(root, ".antigravity-tender/login/.gemini/antigravity-cli/antigravity-oauth-token-unified")}: not present, not checked`]],
  ]);
});

test("doctor: any repo on sandbox none prints the none warning once, on macOS a host with a nono repo names its nono repos and fails; each prints the manual checks that still apply and probes nothing", async () => {
  const mixed = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), sandbox: "none" }] });
  const failed = 'nono repos cannot run on macOS: tender\'s nono profiles are Linux-only (Landlock), use sandbox "none" (acme/web)';
  for (const [cfg, platform, ok, macNono] of [[config({ defaults: { sandbox: "none" } }), "linux", true, undefined], [config({ defaults: { sandbox: "none" }, ...BARE }), "linux", true, undefined], [config({ defaults: { sandbox: "none" }, hub: { sources: [src()], githubApp: { id: 1, key: "file:app.pem" } } }), "linux", true, undefined], [config({ defaults: { sandbox: "none" } }), "darwin", true, undefined], [config(), "darwin", false, failed], [mixed, "darwin", false, failed]] as const) {
    const { io, cmds } = fakeIo();
    const lines: string[] = [];
    expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), platform)).toBe(ok);
    const warned = noneWarnings(cfg);
    const repos = Object.values(cfg.repos);
    expect(warned.length > 0).toBe(repos.some((r) => r.sandbox === "none"));
    for (const w of warned) expect(lines.filter((l) => l === w).length).toBe(1);
    expect(lines.filter((l) => l === NO_APP).length).toBe(cfg.node || cfg.hub?.githubApp ? 0 : 1);
    expect(lines.filter((l) => l.startsWith("nono repos"))).toEqual(macNono ? [macNono] : []);
    expect(lines.join("\n")).toContain("git push -u origin");
    expect(lines.join("\n")).not.toContain("skills load");
    expect(cmds.filter((c) => !c.endsWith(" --version") && !c.startsWith("loginctl "))).toEqual([]);
  }
});

test("doctor: a mixed host prints the none warning once beside the nono probes, and passes", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api"), sandbox: "none" }] });
  const { io } = fakeIo((a) => {
    if (a[0] !== "nono") return;
    const [dir] = scratch();
    return { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...sandbox(cmd!, join(root, dir!, "wt.tmpdir"))].join("\t")).join("\n") };
  });
  const lines: string[] = [];
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(noneWarnings(cfg).at(-1)).toBe('WARN sandbox "none": its sessions can read the clones and secrets files of this host\'s nono repos (acme/web)');
  for (const w of noneWarnings(cfg)) expect(lines.filter((l) => l === w).length).toBe(1);
  expect(lines).toContain("tender-claude (network curated):");
  expect(lines.filter((l) => l.startsWith("nono repos"))).toEqual([]);
});

test("doctor: each existing base clone ls-remotes its origin with tender's git auth; a failure names the repo and fails, a missing clone is skipped", async () => {
  const cfg = config({ defaults: { sandbox: "none" }, ...BARE, repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }] });
  mkdirSync(join(root, "src-web"));
  let code = 0;
  const opts: { env?: Record<string, string>; detached?: boolean }[] = [];
  const { io, cmds } = fakeIo((a, o) => (a[3] === "ls-remote" ? (opts.push(o ?? {}), { code, err: "remote: Repository not found.\nfatal: repository 'https://github.com/acme/web.git/' not found\n" }) : undefined));
  const lines: string[] = [];
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  const web = `git -C ${join(root, "src-web")}`;
  expect(cmds.filter((c) => !c.endsWith(" --version") && !c.startsWith("loginctl "))).toEqual([
    `${web} ls-remote -q origin HEAD`,
    "gh repo view acme/web --json nameWithOwner,defaultBranchRef",
    `${web} rev-parse --verify refs/remotes/origin/main^{commit}`,
    `${web} ls-tree -z ${baseSha} -- .tender`,
    `${web} ls-tree -r -z --long ${baseSha} -- .tender/config.yaml`,
  ]);
  expect(opts[0]).toMatchObject({ detached: true, env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never" } });
  code = 128;
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(false);
  expect(lines).toContain("acme/web: git ls-remote origin failed: fatal: repository 'https://github.com/acme/web.git/' not found");
});

test("runner doctor asks no remote of a repo whose clone check failed, and still asks the others", () => {
  const git = (cwd: string, ...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
  for (const d of ["web/nested", "api"]) mkdirSync(join(root, d), { recursive: true });
  for (const d of ["web", "api"]) {
    git(join(root, d), "init", "-q");
    git(join(root, d), "remote", "add", "origin", join(root, "origin"));
  }
  const file = join(root, "tender.json");
  writeFileSync(file, JSON.stringify(raw({ defaults: { sandbox: "none" }, repos: [{ name: "acme/web", path: join(root, "web/nested") }, { name: "acme/api", path: join(root, "api") }] })));
  const bin = onPath("claude", "codex", "agy", "tmux", "loginctl", "systemctl");
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = Bun.spawnSync([process.execPath, join(TENDER_DIR, "tender.ts"), "runner", "doctor", "--config", file], { cwd: root, env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString();
  expect(r.exitCode, r.stderr.toString()).toBe(1);
  expect(out).toContain(`clone acme/web failed: ${join(root, "web/nested")} is not the top of its own git clone`);
  expect(out).not.toContain("acme/web: git ls-remote");
  expect(out).toContain("acme/api: git ls-remote origin failed");
}, CLI_TIMEOUT);

test("runner doctor, check and the runner's log lines strip control characters from what they print and keep its lines", () => {
  const repo = join(root, "web");
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo }).exitCode).toBe(0);
  mkdirSync(join(repo, ".tender"), { recursive: true });
  writeFileSync(join(repo, ".tender/config.yaml"), '"bad\\e[2J\\x9bkey": 1\n');
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "x");
  git("remote", "add", "origin", "ssh://git.invalid/acme/web");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const file = join(root, "tender.json");
  writeFileSync(file, JSON.stringify(raw({ hub: { sources: [src({ name: "web" })], intake: { enabled: ["acme/web:daily"] } }, repos: [{ name: "acme/web", path: repo }] })));
  const bin = onPath("nono", "claude", "codex", "agy", "tmux", "loginctl", "systemctl");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ "$1 $2" = "repo view" ] && echo '{"nameWithOwner":"acme/web","defaultBranchRef":{"name":"main"}}' && exit\nprintf 'bad\\033[2J\\302\\233key\\n' >&2\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(bin, "ssh"), "#!/bin/sh\nprintf 'bad\\033[2J\\302\\233key\\nrefused\\n' >&2\nexit 1\n", { mode: 0o755 });
  const tender = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(TENDER_DIR, "tender.ts"), ...args, "--config", file], { cwd: root, env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
    return `${r.stdout}${r.stderr}`;
  };
  for (const args of [["intake"], ["check", repo], ["runner", "doctor"]]) {
    const out = tender(...args);
    expect(out, args.join(" ")).toMatch(/bad *key/);
    if (args[0] === "intake") expect(out).toContain("key\nrefused\n");
    expect(out.replaceAll("\n", ""), args.join(" ")).not.toMatch(/\p{Cc}/u);
  }
}, CLI_TIMEOUT);

test("doctor: prints the start window and whether it is open now; nothing with none set", async () => {
  const printed = async (runner: object) => {
    const lines: string[] = [];
    await doctor(config({ defaults: { sandbox: "none" }, runner }), fakeIo().io, TENDER_DIR, (m) => lines.push(m), "linux");
    return lines.filter((l) => l.startsWith("start window"));
  };
  const nights = { startWindow: { hours: "22:00-07:00", days: ["wed", "thu"], timezone: "Europe/Ljubljana" } };
  try {
    setSystemTime(Date.UTC(2026, 11, 23, 12));
    expect(await printed(nights)).toEqual(["start window 22:00-07:00 wed, thu (Europe/Ljubljana): closed now, new sessions start at 22:00 (Europe/Ljubljana)"]);
    setSystemTime(Date.UTC(2026, 11, 23, 21));
    expect(await printed(nights)).toEqual(["start window 22:00-07:00 wed, thu (Europe/Ljubljana): open now"]);
    expect(await printed({})).toEqual([]);
  } finally {
    setSystemTime();
  }
});

const scratch = () => readdirSync(root).filter((n) => n.startsWith(".doctor"));

test("doctor: probes each nono profile in use in a throwaway .doctor-* dir, removed after, and fails on a failed probe", async () => {
  repoFiles["config.yaml"] = "agent: codex\n";
  const runs: string[][] = [];
  let fail = false;
  const { io } = fakeIo((a) => {
    if (a[0] !== "nono") return;
    runs.push(a);
    const [dir] = scratch();
    expect(existsSync(join(root, dir!, "wt.tmpdir"))).toBe(true);
    expect(JSON.parse(readFileSync(a[4]!, "utf8")).network.credentials).toContain("anthropic_oauth");
    const lines = [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...(fail && cmd === "mktemp" ? [0, "/tmp/x"] : sandbox(cmd!, join(root, dir!, "wt.tmpdir")))].join("\t"));
    return { out: lines.join("\n") };
  });
  const lines: string[] = [];
  expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(lines[1]).toBe("agent for acme/web unknown until its base clone exists; probed as claude: rerun tender runner doctor after the first poll");
  expect(lines.filter((l) => l.startsWith("  SKIP  ssh keys")).length).toBe(1);
  mkdirSync(join(root, "src-web"));
  lines.length = 0;
  expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(runs.map((a) => basename(a[4]!))).toEqual(["tender-claude.json", "tender-codex.json"]);
  runs.length = 0;
  fakeApiKey("codex");
  expect(await doctor(config({ runner: { auth: { codex: "api-key" } } }), io, TENDER_DIR, () => {}, "linux")).toBe(true);
  expect([...runs.at(-1)!.at(-1)!.matchAll(/curl .* https:\/\/([\w.]+)\//g)].map((m) => m[1])).toEqual(["api.openai.com", "bun.sh", "example.com"]);
  expect(runs.every((a) => a[4]!.startsWith(join(root, ".doctor-")))).toBe(true);
  expect(runs[0]!.some((x) => /\/\.doctor-\w+\/base\/\.git\/objects$/.test(x))).toBe(true);
  expect(lines.filter((l) => l.includes("PASS")).length).toBe(8);
  expect(scratch()).toEqual([]);
  fail = true;
  expect(await doctor(config(), io, TENDER_DIR, () => {}, "linux")).toBe(false);
  expect(scratch()).toEqual([]);
});

test("doctor: on a remote hub, runs a session's own `tender` command in the probe sandbox with the session's grants, and fails when it cannot start", async () => {
  const runs: string[][] = [];
  let answer: string[] | undefined;
  const { io } = fakeIo((a) => {
    if (a[0] !== "nono") return;
    runs.push(a);
    const [dir] = scratch();
    const lines = [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => {
      if (!cmd!.includes("TENDER_SESSION")) return [i, ...sandbox(cmd!, join(root, dir!, "wt.tmpdir"))].join("\t");
      // The host can run the shim, so this is the real command's answer.
      const r = Bun.spawnSync(["bash", "-c", cmd!.replaceAll("'\\''", "'")]);
      return [i, ...(answer ?? [r.exitCode, r.stderr.toString().trim()])].join("\t");
    });
    return { out: lines.join("\n") };
  });
  const lines: string[] = [];
  const verdict = "a session's `tender` command starts";
  expect(await doctor(config(BARE), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(lines).toContain(`  PASS  ${verdict}`);
  expect(runs[0]!.join(" ")).toContain(`--read-file ${findBun([])} --read ${TENDER_DIR}/src `);
  answer = ["126", "tender: line 2: /opt/bun: Permission denied"];
  expect(await doctor(config(BARE), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(false);
  expect(lines).toContain(`  FAIL  ${verdict}\n        tender: ${answer[1]}`);
  runs.length = 0;
  expect(await doctor(config(), io, TENDER_DIR, () => {}, "linux")).toBe(true);
  expect(runs[0]!.join(" ")).not.toContain("TENDER_SESSION");
});

test("doctor: fails a nono older than 0.83.0, which lets a session reach host sockets, by its path and version", async () => {
  const nono = join(onPath("nono"), "nono");
  const cfg = config();
  const failures = async (version: string, code = 0) => {
    const { io } = fakeIo((a) => {
      if (a[0] === nono) return { code, out: `nono ${version}\n` };
      if (a[0] !== "nono") return;
      const lines = [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...sandbox(cmd!, join(root, scratch()[0]!, "wt.tmpdir"))].join("\t"));
      return { out: lines.join("\n") };
    });
    const lines: string[] = [];
    const ok = await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux");
    return { ok, lines: lines.filter((l) => l.startsWith("nono ")) };
  };
  expect(await failures("0.82.9")).toEqual({ ok: false, lines: [`nono 0.82.9 (${nono}) failed: before 0.83.0 a session can reach host sockets (GHSA-vwvh-p2j9-535r); update it with its package manager, or scripts/install-nono.sh <dir>`] });
  expect(await failures("0.83.0")).toEqual({ ok: true, lines: [] });
  expect(await failures("0.82.9", 1)).toEqual({ ok: true, lines: [] });
});

test("doctor: names the MCP servers the Codex session template loads whatever a repo's mcp, its agent or its sandbox", async () => {
  mkdirSync(join(root, ".codex-tender"));
  writeFileSync(join(root, ".codex-tender/config.toml"), '[mcp_servers.node_repl]\ncommand = "node"\n');
  const note = `${join(root, ".codex-tender/config.toml")} has MCP servers every Codex session loads, whatever its repo's mcp: node_repl`;
  for (const [cfg, platform] of [[config({ defaults: { sandbox: "none" }, ...BARE }), "linux"], [config(), "linux"], [config(), "darwin"]] as const) {
    const lines: string[] = [];
    await doctor(cfg, fakeIo().io, TENDER_DIR, (m) => lines.push(m), platform);
    expect(lines.filter((l) => l === note).length).toBe(1);
  }
});

test("doctor: the same network mode with and without an inherited agy helper needs both profiles", async () => {
  const cfg = config({ defaults: { sandbox: "nono", agentClis: ["agy"] }, repos: ["acme/web", { name: "acme/api", agentClis: [] }] });
  const profiles: boolean[] = [];
  const { io } = fakeIo((a) => {
    if (!a.includes("nono")) return;
    a = a.slice(a.indexOf("nono"));
    profiles.push(!!JSON.parse(readFileSync(a[4]!, "utf8")).linux.isolate);
    const dir = join(root, scratch()[0]!, "wt.tmpdir");
    return { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...sandbox(cmd!, dir)].join("\t")).join("\n") };
  });
  const lines: string[] = [];
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(profiles).toEqual([true, false]);
  expect(lines.filter((l) => l.startsWith("tender-"))).toEqual(["tender-claude (network curated, isolated, hosts of acme/web):", "tender-claude (network curated):"]);
});

test("doctor: probes each network mode the agent's repos use, labelled with it, curated by default; an open repo with intake rules or outside feedback authors notes the skipped private-repo warning", async () => {
  repoFiles["config.yaml"] = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n";
  onPath("claude");
  for (const d of ["src-web", "src-api", "src-docs"]) mkdirSync(join(root, d));
  const cfg = config({
    repos: [
      { name: "acme/web", path: join(root, "src-web"), network: "open" },
      { name: "acme/api", path: join(root, "src-api"), network: "closed" },
      { name: "acme/docs", path: join(root, "src-docs"), network: ["*.com"] },
      { name: "acme/site", path: join(root, "src-site"), network: "open", feedbackAuthors: ["ACME", "octocat"] },
      { name: "solo/blog", path: join(root, "src-blog"), feedbackAuthors: ["solo"] },
    ],
  });
  let denyExample = false;
  const allows: string[][] = [];
  const { io } = fakeIo((a) => {
    if (a[0] !== "nono") return;
    const allow: string[] = JSON.parse(readFileSync(a[4]!, "utf8")).network.allow_domain.map((d: string | { domain: string }) => (typeof d === "string" ? d : d.domain));
    allows.push(allow);
    const open = allow.includes("*") || allow.includes("*.com");
    const curl = (cmd: string): [number, string] => (cmd.includes("pastebin.com") || (cmd.includes("example.com") && (!open || denyExample)) ? [7, "curl: (7) CONNECT tunnel failed, response 403 000"] : [0, "200"]);
    return { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...(cmd!.startsWith("curl") ? curl(cmd!) : sandbox(cmd!, join(root, scratch()[0]!, "wt.tmpdir")))].join("\t")).join("\n") };
  });
  const lines: string[] = [];
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(lines.filter((l) => l.startsWith("tender-"))).toEqual(["tender-claude (network open):", "tender-claude (network closed):", "tender-claude (network [*.com]):", "tender-claude (network curated):"]);
  expect(allows.map((a) => a.includes("*"))).toEqual([true, false, false, false]);
  expect(allows[2]).toContain("*.com");
  expect(allows.map((a) => a.includes("bun.sh"))).toEqual([false, false, true, true]);
  expect(allows.map((a) => a.includes("raw.githubusercontent.com"))).toEqual([false, false, true, true]);
  expect(lines.filter((l) => l.startsWith("  PASS  network"))).toEqual(["  PASS  network open: example.com reaches, pastebin.com (deny list) is refused", "  PASS  network closed: example.com is refused", "  PASS  network [*.com]: example.com is reached", "  PASS  network curated: bun.sh reaches, example.com is refused"]);
  expect(lines.filter((l) => l.startsWith("WARN"))).toEqual([NO_APP]);
  expect(lines.filter((l) => l.includes("private-repo warning skipped"))).toEqual([
    'acme/web: network "open" with intake rules: private-repo warning skipped, the remote\'s visibility is not cached',
    'acme/site: network "open" with feedbackAuthors octocat: private-repo warning skipped, the remote\'s visibility is not cached',
  ]);
  denyExample = true;
  lines.length = 0;
  expect(await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(false);
  expect(lines.join("\n")).toContain("  FAIL  network open: example.com reaches, pastebin.com (deny list) is refused\n        example.com (a 403 means a DENY entry in src/config/network.ts covers it): curl: (7) CONNECT tunnel failed, response 403 000");
});

test("doctor: a source's hosts probe plain hostnames once each, up to five, and skip wildcards, IP literals and the rest with why", () => {
  const cs = hostChecks([["agentClis", ["a.dev", "*.a.dev", "10.0.0.1", "a.dev", "b.dev", "c.dev", "d.dev", "e.dev", "f.dev"]], ["mcp server none", []]]);
  expect(cs.map((c) => [c.probe, c.what, c.skip])).toEqual([
    ["agentClis hosts reach", "a.dev", undefined],
    ["agentClis hosts reach", "*.a.dev", "a wildcard"],
    ["agentClis hosts reach", "10.0.0.1", "an IP literal"],
    ...["b.dev", "c.dev", "d.dev", "e.dev"].map((h) => ["agentClis hosts reach", h, undefined]),
    ["agentClis hosts reach", "f.dev", "over the 5-host cap"],
  ]);
  const [v] = verdicts(cs, output(cs));
  expect(v).toMatchObject({ probe: "agentClis hosts reach", status: "PASS" });
  expect(v!.skipped).toContain("SKIP *.a.dev: a wildcard, not checked");
});

test("doctor: a restricted repo's secrets route, MCP server and agentClis hosts get a profile of their own and a reach probe per source; under open, or with none, the output is unchanged", async () => {
  const key = join(root, "fc-key");
  writeFileSync(key, "k", { mode: 0o600 });
  const mcpServers = { wild: { command: "x", domains: ["*.wild.dev"] }, docs: { url: "https://mcp.docs.dev/mcp", domains: ["cdn.docs.dev", "*.docs.dev", "blocked.dev"] } };
  const extra = { secrets: { FIRECRAWL_API_KEY: { file: key, url: "https://api.firecrawl.dev" } }, mcp: ["docs"], agentClis: ["cursor-agent"] };
  const profiles: any[] = [];
  const probed: string[] = [];
  const { io } = fakeIo((a) => {
    if (a[0] !== "nono") return;
    profiles.push(JSON.parse(readFileSync(a[4]!, "utf8")));
    const curl = (cmd: string): [number, string] => (/blocked\.dev|example\.com|pastebin\.com/.test(cmd) ? [7, "curl: (7) CONNECT tunnel failed, response 403 000"] : [0, "200"]);
    return { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => (probed.push(cmd!), [i, ...(cmd!.startsWith("curl") ? curl(cmd!) : sandbox(cmd!, join(root, scratch()[0]!, "wt.tmpdir")))].join("\t"))).join("\n") };
  });
  const run = async (repo: object, more: object[] = []) => {
    const lines: string[] = [];
    profiles.length = probed.length = 0;
    const ok = await doctor(config({ mcpServers, repos: [{ name: "acme/web", ...repo }, ...more] }), io, TENDER_DIR, (m) => lines.push(m), "linux");
    return { ok, lines };
  };
  const got = await run({ network: "closed", ...extra });
  expect(got.ok).toBe(false);
  expect(got.lines).toContain("tender-claude (network closed, hosts of acme/web):");
  const allow = profiles[0].network.allow_domain.map((d: string | { domain: string }) => (typeof d === "string" ? d : d.domain));
  for (const h of ["api.firecrawl.dev", "mcp.docs.dev", "cdn.docs.dev", "cursor.com"]) expect(allow).toContain(h);
  expect(profiles[0].network.custom_credentials?.firecrawl_api_key).toBeUndefined();
  expect(JSON.stringify(profiles[0])).not.toContain(key);
  expect(got.lines).toContain("  PASS  secrets route hosts reach");
  expect(got.lines).toContain("  PASS  agentClis hosts reach\n        SKIP *.cursor.com: a wildcard, not checked\n        SKIP *.cursor.sh: a wildcard, not checked");
  expect(got.lines).toContain("  FAIL  mcp server docs hosts reach\n        blocked.dev: curl: (7) CONNECT tunnel failed, response 403 000\n        SKIP *.docs.dev: a wildcard, not checked");
  expect(probed.filter((c) => c.startsWith("curl")).map((c) => c.match(/https:\/\/([^/]+)\//)![1])).toEqual(["example.com", "api.firecrawl.dev", "cdn.docs.dev", "blocked.dev", "mcp.docs.dev", "cursor.com"]);
  expect((await run({ network: "closed", ...extra }, [{ name: "acme/api", network: "closed", ...extra }])).lines.filter((l) => l.startsWith("tender-"))).toEqual(["tender-claude (network closed, hosts of acme/web, acme/api):"]);
  const plain = await run({ network: "open" });
  expect((await run({ network: "open", ...extra })).lines).toEqual(plain.lines);
  expect(JSON.stringify(profiles[0])).not.toContain("api.firecrawl.dev");
  const other = { network: "closed", secrets: { FIRECRAWL_API_KEY: { file: key, url: "https://api.other.dev" } }, mcp: ["docs"], agentClis: ["cursor-agent"] };
  expect((await run({ network: "closed", ...extra }, [{ name: "acme/api", ...other }])).lines.filter((l) => l.startsWith("tender-"))).toEqual(["tender-claude (network closed, hosts of acme/web):", "tender-claude (network closed, hosts of acme/api):"]);
  const list = await run({ network: ["docs.dev"], mcp: ["docs"] });
  expect(list.lines).toContain("tender-claude (network [docs.dev], hosts of acme/web):");
  const wild = await run({ network: "closed", mcp: ["wild"] });
  expect(wild.lines).toContain("  SKIP  mcp server wild hosts reach\n        SKIP *.wild.dev: a wildcard, not checked");
  expect((await run({ network: "closed", mcp: ["docs"], secrets: {} })).lines.some((l) => l.includes("hosts of acme/web):"))).toBe(true);
  const none = await run({ network: "closed" });
  expect(none.lines).toContain("tender-claude (network closed):");
  expect(none.lines.filter((l) => l.includes("hosts reach"))).toEqual([]);
});

test("doctor: a network refusal passes only on nono's CONNECT 403; a reached or timed-out denied host fails", () => {
  const verdict = (network: "open" | "closed" | string[], answer: [number, string]) => {
    const cs = checks(root, tmp, [], "claude", SET_VARS, {}, network).filter((c) => c.probe.startsWith("network"));
    return verdicts(cs, output(cs, Object.fromEntries(cs.flatMap((c, i) => (c.what === "pastebin.com" || network !== "open" ? [[i, answer]] : [[i, [0, "200"]]]))))).map((v) => v.status);
  };
  const timeout: [number, string] = [28, "curl: (28) Operation timed out after 20001 milliseconds with 0 bytes received 000"];
  expect(verdict("open", [7, "curl: (7) CONNECT tunnel failed, response 403 000"])).toEqual(["PASS"]);
  expect(verdict("open", [0, "200"])).toEqual(["FAIL"]);
  expect(verdict("open", timeout)).toEqual(["FAIL"]);
  expect(verdict("closed", [0, "200"])).toEqual(["FAIL"]);
  expect(verdict("closed", timeout)).toEqual(["FAIL"]);
  expect(verdict(["closed"], [7, "curl: (7) CONNECT tunnel failed, response 403 000"])).toEqual(["PASS"]);
  expect(checks(root, tmp, [], "claude", SET_VARS, {}, ["closed"]).find((c) => c.probe.startsWith("network"))!.probe).toBe("network [closed]: example.com is refused");
  const curated = checks(root, tmp, [], "claude", SET_VARS, {}, "curated").filter((c) => c.probe.startsWith("network"));
  expect([CURATED.includes("bun.sh"), ...curated.map((c) => c.what)]).toEqual([true, "bun.sh", "example.com"]);
  expect(verdicts(curated, output(curated)).map((v) => v.status)).toEqual(["PASS"]);
  expect(verdicts(curated, output(curated, { 1: [0, "200"] })).map((v) => v.status)).toEqual(["FAIL"]);
  expect(verdicts(curated, output(curated, { 0: [7, "curl: (7) CONNECT tunnel failed, response 403 000"] })).map((v) => v.status)).toEqual(["FAIL"]);
});

test("preflight checks a configured API-key file without starting a login flow", async () => {
  const cfg = config({ runner: { auth: { claude: "api-key" } } });
  const { io, cmds } = fakeIo();
  const logs: string[] = [];
  const check = () => preflight(cfg, io, async () => {}, (m) => logs.push(m));
  expect(await check()).toBe(false);
  expect(logs).toContain(`claude api-key failed: ${root}/.claude-tender/api-key must be a private, non-empty API key file (chmod 600)`);
  fakeApiKey("claude");
  expect(await check()).toBe(true);
  expect(cmds.some((c) => /claude|codex/.test(c))).toBe(false);
});

test("a gh too old for a GitHub source and a missing nono are named, each only where it is needed", async () => {
  const answers = (gh: string, nono: number) => fakeIo((a) => (a[1] !== "--version" ? undefined : a[0] === "gh" ? { out: `gh version ${gh} (2026-01-01)` } : a[0] === "nono" ? { code: nono } : undefined)).io;
  const [github, none] = [config(), config({ hub: { sources: [] }, defaults: { sandbox: "none" } })];
  expect(await toolProblem(github, answers("2.46.0", 0), "linux")).toStartWith("gh 2.46.0 is too old: github sources need gh 2.94 or later");
  expect(await toolProblem(github, answers("2.94.0", 0), "linux")).toBeUndefined();
  expect(await toolProblem(github, answers("2.94.0", 127), "linux")).toStartWith("nono is not on PATH: ");
  expect(await toolProblem(github, answers("2.94.0", 127), "darwin")).toBeUndefined();
  expect(await toolProblem(none, answers("2.46.0", 127), "linux")).toBeUndefined();
});

test("preflight fails on a git without clone --revision; one whose version cannot be read passes", async () => {
  for (const [out, want] of [
    ["git version 2.47.3", ["git 2.47.3 is too old: sessions need git 2.49 or later (clone --revision)"]],
    ["git version 2.39.5 (Apple Git-154)", ["git 2.39.5 is too old: sessions need git 2.49 or later (clone --revision)"]],
    ["git version 2.47.0.1", ["git 2.47.0.1 is too old: sessions need git 2.49 or later (clone --revision)"]],
    ["git version 2.49.0", []],
    ["git version 2.49.0.1", []],
    ["git version unknown", []],
    ["git version 3.0.1.windows.1", []],
    ["git version 2.49.GIT", []],
  ] as const) {
    const logs: string[] = [];
    const { io } = fakeIo((a) => (a.join(" ") === "git --version" ? { out } : undefined));
    const ok = await preflight(config(), io, async () => {}, (m) => logs.push(m));
    expect([ok, logs.filter((l) => l.startsWith("git "))]).toEqual([!want.length, [...want]]);
  }
});

test("preflight checks the health of any source runner.auth selects, not only api-key", async () => {
  const { io } = fakeIo();
  const logs: string[] = [];
  expect(await preflight(config({ runner: { auth: { codex: "login" } } }), io, async () => {}, (m) => logs.push(m))).toBe(false);
  expect(logs.filter((l) => l.startsWith("codex login failed: "))).toHaveLength(1);
});

test("preflight fails an explicit Claude token that is missing in either sandbox mode, and warns for a default only when its agent is used", async () => {
  rmSync(join(root, ".claude-tender"), { recursive: true });
  const { io } = fakeIo();
  const logs: string[] = [];
  const reason = `${root}/.claude-tender/oauth-token must be a private file holding the token \`claude setup-token\` prints (chmod 600): run \`tender auth claude\``;
  for (const cfg of [config({ runner: { auth: { claude: "token" } } }), config({ defaults: { sandbox: "none" }, ...BARE, runner: { ...BARE.runner, auth: { claude: "token" } } })]) {
    logs.length = 0;
    expect(await preflight(cfg, io, async () => {}, (m) => logs.push(m))).toBe(false);
    expect(logs.filter((l) => l.startsWith("claude "))).toEqual([`claude token failed: ${reason}`]);
  }
  logs.length = 0;
  expect(await preflight(config(), io, async () => {}, (m) => logs.push(m))).toBe(true);
  expect(logs).toContain(`WARN claude token: ${reason}`);
  expect(logs.filter((l) => l.startsWith("WARN codex"))).toEqual([]);
});

test("doctor probes the Codex backend of its selected auth source", () => {
  const reach = (sources?: Record<string, string>) => checks(root, tmp, [], "codex", SET_VARS, sources).filter((c) => c.cmd.startsWith("curl")).map((c) => c.what);
  expect(reach()).toEqual(["chatgpt.com", "auth.openai.com"]);
  expect(reach({ codex: "api-key" })).toEqual(["api.openai.com"]);
});

test("doctor: its scratch dir is removed when setting it up fails; a <workspaceRoot>/.doctor it did not create is never touched", async () => {
  mkdirSync(join(root, ".doctor"));
  writeFileSync(join(root, ".doctor", "keep"), "x");
  const { io } = fakeIo((a) => (a[0] === "git" && a[1] === "init" ? { code: 1 } : undefined));
  await expect(doctor(config(), io, TENDER_DIR, () => {}, "linux")).rejects.toThrow();
  expect(scratch()).toEqual([".doctor"]);
  expect(existsSync(join(root, ".doctor", "keep"))).toBe(true);
});

test("doctor: a denial passes only on the strerror; a probe binary that can't run, or a missing path naming the phrase, fails", () => {
  const p = join(root, "Permission denied");
  const cs = checks(root, tmp, [p], "claude", SET_VARS).map((c) => ({ ...c, skip: false }));
  const at = (what: string) => cs.findIndex((c) => c.what.startsWith(what));
  const vs = verdicts(cs, output(cs, { [at(`ls ${p}`)]: [2, `ls: cannot access '${p}': No such file or directory`], [at("tmux")]: [126, "bash: line 1: /usr/bin/tmux: Permission denied"] }));
  expect(vs.filter((v) => v.status === "FAIL").map((v) => v.probe.split(" ")[0])).toEqual(["ssh", "the"]);
});

test("doctor: each host ssh private key is a read probe, so a denied listing with a readable key fails", () => {
  mkdirSync(join(root, ".ssh"));
  for (const f of ["id_ed25519", "id_ed25519.pub", "known_hosts"]) writeFileSync(join(root, ".ssh", f), "x");
  const cs = checks(root, tmp, [], "claude", SET_VARS);
  const key = join(root, ".ssh", "id_ed25519");
  expect(cs.filter((c) => c.what.includes("/.ssh/")).map((c) => c.cmd)).toEqual([`: < '${key}'`]);
  expect(verdicts(cs, output(cs, { [cs.findIndex((c) => c.what === `read ${key}`)]: [0, ""] }))[0]!.failed).toEqual([`read ${key}: exit 0`]);
});

test("doctor probes both API-key files for read denial in each agent's sandbox", () => {
  const keys = [fakeApiKey("claude"), fakeApiKey("codex")].map((p) => `read ${p}`);
  for (const agent of ["claude", "codex"] as const) {
    const cs = checks(root, tmp, [], agent, SET_VARS);
    const reads = cs.filter((c) => keys.includes(c.what));
    expect(reads.map((c) => [c.what, c.skip])).toEqual(keys.map((key) => [key, false]));
    const readable = Object.fromEntries(keys.map((key) => [cs.findIndex((c) => c.what === key), [0, ""] as [number, string]]));
    expect(verdicts(cs, output(cs, readable)).flatMap((v) => v.failed)).toEqual(keys.map((key) => `${key}: exit 0`));
  }
});

test("doctor: an inherited xtrace does not put env values in the probe output", () => {
  const cs = checks(join(root, "nobody"), tmp, [], "claude", SET_VARS).filter((c) => c.probe.startsWith("env"));
  const run = Bun.spawnSync(["bash", "-c", script(cs)], { env: { PATH: process.env.PATH!, SHELLOPTS: "braceexpand:hashall:interactive-comments:xtrace", GH_TOKEN: "s3cret", LINEAR_API_KEY: "s3cret" } });
  expect(run.stdout.toString() + run.stderr.toString()).not.toContain("s3cret");
  expect(verdicts(cs, run.stdout.toString())[0]!.failed).toEqual(["non-phantom token or key vars: GH_TOKEN LINEAR_API_KEY", "LINEAR_API_KEY: exit 1"]);
});

test("doctor: a ~/.ssh that is a file or unreadable still gets its ls probe, no key probes, every verdict and the manual list", async () => {
  const ssh = join(root, ".ssh");
  writeFileSync(ssh, "x");
  const lines: string[] = [];
  const { io } = fakeIo((a) => (a[0] === "nono" ? { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...sandbox(cmd!)].join("\t")).join("\n") } : undefined));
  await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux");
  expect(lines.filter((l) => /^ {2}(PASS|FAIL|SKIP) {2}/.test(l)).length).toBe(9);
  expect(lines.at(-1)).toContain("skills load");
  rmSync(ssh);
  mkdirSync(ssh, { mode: 0 });
  try {
    expect(checks(root, tmp, [], "claude", SET_VARS).filter((c) => c.what.includes(".ssh")).map((c) => c.what)).toEqual([`ls ${ssh}`]);
  } finally {
    chmodSync(ssh, 0o755);
  }
});

test("doctor: each tracker secret visible in the sandbox fails the env probe by name, and the probe run is seeded with all of them", async () => {
  const cs = checks(join(root, "nobody"), tmp, [], "claude", SET_VARS).filter((c) => c.probe.startsWith("env") && c.what !== "non-phantom token or key vars");
  const probe = (env: Record<string, string>) => verdicts(cs, Bun.spawnSync(["bash", "-c", script(cs)], { env: { PATH: process.env.PATH!, ...env } }).stdout.toString())[0]!;
  expect(probe({}).status).toBe("PASS");
  for (const k of SECRETS) expect(probe({ [k]: "s3cret" }).failed).toEqual([`${k}: exit 1`]);
  const seeded: Record<string, string>[] = [];
  const { io } = fakeIo();
  const run = io.run;
  io.run = (argv, cwd, secs, opts) => (argv[0] === "nono" && seeded.push(opts!.env!), run(argv, cwd, secs, opts));
  await doctor(config(), io, TENDER_DIR, () => {}, "linux");
  expect(SECRETS.filter((k) => seeded[0]![k] !== "tender-doctor")).toEqual([]);
});

test("preflight: reads only; fails on the gh login, a source whose tracker cannot read, a repo GitHub resolves elsewhere; a tracker's logged skip of some repos only warns, of every repo fails", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }], hub: { sources: [src()] } });
  const good = fakeIo((a) => (a[1] === "api" && a[2] === "--paginate" ? (a[3]!.startsWith("repos/acme/api/") ? { code: 1, err: "HTTP 502" } : { out: "" }) : undefined));
  const lines: string[] = [];
  expect(await preflight(cfg, good.io, probeSources, (m) => lines.push(m))).toBe(true);
  expect(lines).toContainEqual(expect.stringMatching(/^WARN source web: repo acme\/api: changes skipped: .*HTTP 502/));
  expect(good.cmds.filter((c) => c.includes("--paginate")).map((c) => c.split(" ")[3])).toEqual(["repos/acme/web/issues?state=open&sort=updated&direction=asc&per_page=100", "repos/acme/api/issues?state=open&sort=updated&direction=asc&per_page=100"]);
  expect(good.cmds.filter((c) => / clone |-X POST|issue edit/.test(c))).toEqual([]);
  expect(existsSync(join(root, "src-web"))).toBe(false);
  const bad = fakeIo((a) => (a[1] === "auth" ? { code: 1, err: "You are not logged into any GitHub hosts" } : a[1] === "api" ? { code: 1, err: "HTTP 401" } : a[1] === "repo" && a[2] === "view" && a.includes("acme/web") ? { out: JSON.stringify({ nameWithOwner: "other/web" }) } : undefined));
  const out: string[] = [];
  const key = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    expect(await preflight({ ...cfg, sources: [...cfg.sources, ...config({ hub: { sources: [src({ name: "lin", tracker: "linear", team: "ENG" })] } }).sources] }, bad.io, probeSources, (m) => out.push(m))).toBe(false);
  } finally {
    if (key !== undefined) process.env.LINEAR_API_KEY = key;
  }
  expect(out).toEqual(expect.arrayContaining(["github login failed: gh auth status: You are not logged into any GitHub hosts", expect.stringMatching(/^source web failed: /), "source lin failed: linear ENG: changes skipped: LINEAR_API_KEY not set", "clone acme/web failed: GitHub resolves it to other/web, which is not in the allowlist"]));
});

test("preflight: a workflow label a GitHub repo lacks is named with the command that creates it, failing nothing; a repo that has them, whatever the case, prints nothing", async () => {
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web") }, { name: "acme/api", path: join(root, "src-api") }, { name: "acme/cli", path: join(root, "src-cli") }], hub: { sources: [src({ inReviewLabel: "in review" })] } });
  const all = ["Agent", "in-progress", "in review", "ready-to-merge", "needs-human"];
  const { io, cmds } = fakeIo((a) => {
    if (a[1] === "label") return a[4] === "acme/cli" ? { code: 1, err: "HTTP 502" } : { out: JSON.stringify((a[4] === "acme/web" ? all : ["agent", "in-progress", "needs-human"]).map((name) => ({ name }))) };
    return a[1] === "api" && a[2] === "--paginate" ? { out: "" } : undefined;
  });
  const lines: string[] = [];
  expect(await preflight(cfg, io, probeSources, (m) => lines.push(m))).toBe(true);
  expect(lines.filter((l) => l.includes("label"))).toEqual([
    `WARN source web: acme/api has no label "in review", so tickets there cannot get it; run: gh label create --repo acme/api -- 'in review'`,
    `WARN source web: acme/api has no label "ready-to-merge", so tickets there cannot get it; run: gh label create --repo acme/api -- 'ready-to-merge'`,
    expect.stringMatching(/^WARN source web: acme\/cli: labels not checked: .*HTTP 502/),
  ]);
  expect(cmds.filter((c) => c.startsWith("gh label create"))).toEqual([]);
});

test("preflight reads a hub source broken when the hub's status answers its login broken", async () => {
  const tokenFile = join(root, "node.token");
  writeFileSync(tokenFile, "tok");
  const cfg = { ...config({ repos: [], hub: undefined, runner: undefined, dev: { hub: "http://hub", token: `file:${tokenFile}` } }), agentAuth: { codex: "hub" } };
  const check = async (codex: object) => {
    const { io } = fakeIo();
    io.fetch = (async () => Response.json({ nodes: [], areas: [], asks: [], outbox: 0, logins: { codex } })) as any;
    const out: string[] = [];
    return [await preflight(cfg, io, probeSources, (m) => out.push(m)), out.filter((l) => l.startsWith("codex"))];
  };
  try {
    expect(await check({ status: "broken", reason: "no login" })).toEqual([false, ["codex hub failed: no login"]]);
    expect(await check({ status: "ok" })).toEqual([true, []]);
  } finally {
    AGENTS.codex.auth.hub!.hubState!(undefined);
  }
});

test("preflight warns for the remote hub's judge api-key on this runner's none repos it judges", async () => {
  const tokenFile = join(root, "runner.token");
  writeFileSync(tokenFile, "tok");
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "web"), sandbox: "none" }], hub: undefined, runner: { hub: "http://hub", token: `file:${tokenFile}` } });
  const judged = async (judge?: object) => {
    const { io } = fakeIo();
    io.fetch = (async () => Response.json({ nodes: [], areas: [], asks: [], outbox: 0, ...(judge && { judge }) })) as any;
    const out: string[] = [];
    const heard: { judge?: HubJudge } = {};
    await preflight(cfg, io, async () => {}, (m) => out.push(m), heard);
    expect(heard.judge as object | undefined).toEqual(judge);
    return out.filter((l) => l.includes("judge's calls"));
  };
  expect(await judged({ agent: "antigravity", repos: ["acme/web"] })).toEqual(['WARN antigravity api-key: the judge\'s calls for sandbox "none" repos (acme/web) see the real key']);
  expect(await judged()).toEqual([]);
});

test("preflight: a runner whose hub sees no tender node following is told what to run, failing nothing", async () => {
  const db = memoryDb();
  const tokenFile = join(root, "node.token");
  ownerToken(db, Date.now(), "nejc");
  writeFileSync(tokenFile, joinHub(db, Date.now(), newAgent(db, Date.now(), "host-a")).token);
  const api = hub(db, Date.now);
  const said = async (over: { runner?: object; dev?: object }) => {
    const { io } = fakeIo();
    io.fetch = ((r: Request) => api.fetch(r)) as typeof fetch;
    const out: string[] = [];
    const ok = await preflight(config({ hub: undefined, runner: undefined, ...(over.dev && { repos: [] }), ...over }), io, async () => {}, (m) => out.push(m));
    return { ok, warned: out.filter((l) => l.includes("tender node")) };
  };
  const node = { hub: "http://hub.test", token: `file:${tokenFile}` };
  const warn = "WARN tender node is not following the hub for this runner, so its sessions get no hub messages: start `tender node`, or install it with `tender service node`";
  const before = await said({ runner: node });
  expect(before.warned).toEqual([warn]);
  expect((await said({ dev: node })).warned).toEqual([]);
  const stop = new AbortController();
  const wait = api.fetch(new Request(`http://hub.test/v1/feed?wait=30&after=${db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id}`, { headers: { authorization: `Bearer ${readFileSync(tokenFile, "utf8")}` }, signal: stop.signal }));
  expect(await said({ runner: node })).toEqual({ ok: before.ok, warned: [] });
  stop.abort();
  await wait;
});

test("preflight: on a host with node, one read-only hub call checks the hub's URL and token", async () => {
  const tokenFile = join(root, "node.token");
  writeFileSync(tokenFile, "tok");
  const cfg = config({ repos: [], hub: undefined, runner: undefined, dev: { hub: "http://hub", token: `file:${tokenFile}` } });
  const seen: string[] = [];
  for (const [status, ok] of [[200, true], [401, false]] as const) {
    const { io } = fakeIo();
    io.fetch = (async (r: Request) => (seen.push(`${r.method} ${new URL(r.url).pathname} ${r.headers.get("authorization")}`), Response.json(status === 200 ? { nodes: [], areas: [], asks: [], outbox: 0 } : { error: "unauthorized", message: "bad token" }, { status }))) as any;
    const out: string[] = [];
    expect(await preflight(cfg, io, probeSources, (m) => out.push(m))).toBe(ok);
    if (!ok) expect(out).toContain("hub http://hub failed: hub: unauthorized: bad token");
  }
  expect(seen).toEqual(Array(2).fill("GET /v1/status Bearer tok"));
  rmSync(tokenFile);
  const out: string[] = [];
  expect(await preflight(cfg, fakeIo().io, probeSources, (m) => out.push(m))).toBe(false);
  expect(out[0]).toStartWith(`hub http://hub failed: no hub token at ${tokenFile}`);
});

test("preflight fails on a hub of another tender minor and prints the hub's refusal", async () => {
  const tokenFile = join(root, "node.token");
  writeFileSync(tokenFile, "tok");
  const cfg = config({ repos: [], hub: undefined, runner: undefined, dev: { hub: "http://hub", token: `file:${tokenFile}` } });
  const { io } = fakeIo();
  io.fetch = (async () => Response.json({ error: "version_skew", message: "the hub runs 0.31.0", hub: "0.31.0", min: "0.31", max: "0.31" }, { status: 409 })) as any;
  const out: string[] = [];
  expect(await preflight(cfg, io, probeSources, (m) => out.push(m))).toBe(false);
  expect(out).toContain("hub http://hub failed: hub: version_skew: the hub runs 0.31.0");
});

test("preflight warns without failing within 14 days of the hub token's end, with the command that renews its kind", async () => {
  const tokenFile = join(root, "hub.token");
  const warned = async (left: number | undefined, token = "tdr_x", over: object = { runner: undefined, repos: [], dev: { hub: "http://hub", token: `file:${tokenFile}` } }) => {
    writeFileSync(tokenFile, token);
    const { io } = fakeIo();
    const end = left === undefined ? undefined : Date.now() + left;
    io.fetch = (async () => Response.json({ nodes: [], areas: [], asks: [], outbox: 0, token_expires_at: end })) as any;
    const out: string[] = [];
    expect(await preflight(config({ hub: undefined, ...over }), io, async () => {}, (m) => out.push(m))).toBe(true);
    return out.filter((l) => l.includes(": expires ")).map((l) => l.replace(/\d{4}-\d\d-\d\d/, (d) => (d === new Date(end!).toISOString().slice(0, 10) ? "<date>" : d)));
  };
  const [DAY, MIN] = [86_400_000, 60_000];
  expect(await warned(undefined)).toEqual([]);
  expect(await warned(14 * DAY + MIN)).toEqual([]);
  const rejoin = "expires <date>; on the hub host, run `tender agent new <name> --force` with every --interactive, --repos, --kinds and --labels the agent was made with (left out, the new token is not limited by them); here, stop `tender runner run` if it runs, then `tender join <code>`";
  expect(await warned(14 * DAY - MIN)).toEqual([`WARN dev.token (${tokenFile}): ${rejoin}`]);
  expect(await warned(DAY, "tdr_x", { runner: { hub: "http://hub", token: `file:${tokenFile}` } })).toEqual([`WARN runner.token (${tokenFile}): ${rejoin}`]);
  expect(await warned(DAY, "tdo_x")).toEqual([`WARN dev.token (${tokenFile}): expires <date>; on the hub host, run \`tender hub owner-token <name>\` and save the token it prints in that file`]);
});

test("preflight warns without failing when runner.token or dev.token holds a tdo_ owner token", async () => {
  const run = async (over: object, token: string) => {
    const tokenFile = join(root, `${crypto.randomUUID()}.token`);
    writeFileSync(tokenFile, `${token}\n`);
    const { io } = fakeIo();
    io.fetch = (async () => Response.json({ nodes: [], areas: [], asks: [], outbox: 0 })) as any;
    const cfg = config(over.hasOwnProperty("dev") ? { repos: [], hub: undefined, runner: undefined, dev: { hub: "http://hub", token: `file:${tokenFile}` } } : { hub: undefined, runner: { hub: "http://hub", token: `file:${tokenFile}` } });
    const out: string[] = [];
    const ok = await preflight(cfg, io, async () => {}, (m) => out.push(m));
    return { ok, warns: out.filter((l) => l.includes("human owner token")) };
  };
  const rOwner = await run({ runner: true }, `tdo_${"a".repeat(43)}`);
  expect(rOwner.ok).toBe(true);
  expect(rOwner.warns).toEqual([expect.stringMatching(/^WARN runner\.token \(.+\): holds a human owner token \(tdo_…\)/)]);
  const dOwner = await run({ dev: true }, `tdo_${"a".repeat(43)}`);
  expect(dOwner.ok).toBe(true);
  expect(dOwner.warns).toEqual([expect.stringMatching(/^WARN dev\.token \(.+\): holds a human owner token \(tdo_…\)/)]);
  expect((await run({ runner: true }, `tdr_${"a".repeat(43)}`)).warns).toEqual([]);
  expect((await run({ dev: true }, `tdr_${"a".repeat(43)}`)).warns).toEqual([]);
});

test("preflight warns that sandbox none sessions see a selected API key, only for an agent the repo runs", async () => {
  fakeApiKey("codex");
  const cfg = config({ ...BARE, runner: { ...BARE.runner, auth: { codex: "api-key" } }, defaults: { sandbox: "none" } });
  const warned = async () => {
    const logs: string[] = [];
    await preflight(cfg, fakeIo().io, async () => {}, (m) => logs.push(m));
    return logs.filter((l) => l.includes("see the real key"));
  };
  mkdirSync(cfg.repos["acme/web"]!.path, { recursive: true });
  expect(await warned()).toEqual([]);
  repoFiles["config.yaml"] = "agent: codex\n";
  setBaseSha("b".repeat(40));
  expect(await warned()).toEqual(['WARN codex api-key: sandbox "none" sessions (acme/web) see the real key']);
});

test("doctor: the agent CLI runs last with the session's env; one that can't start fails the sandbox run with its error", () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const run = (agent: "claude" | "codex") => Bun.spawnSync(["bash", "-c", script([]) + startsCheck(agent, join(root, "wt"))], { env: { PATH: `${bin}:/usr/bin:/bin` } });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$CLAUDE_CONFIG_DIR" = '${join(root, "wt.claude")}' ] && echo 1.0\n`, { mode: 0o755 });
  expect(run("claude").exitCode).toBe(0);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'codex: Permission denied' >&2; exit 126\n", { mode: 0o755 });
  const res = run("codex");
  expect([res.exitCode, res.stderr.toString().trim()]).toEqual([1, "codex --version failed in the sandbox: codex: Permission denied"]);
});

test("doctor: the probe sandbox reads the agent CLI on PATH, and a failed start names its own reason, not nono's later lines", async () => {
  const bin = onPath("claude");
  const runs: string[][] = [];
  const err = "claude --version failed in the sandbox: no such file\nnono: connect /tmp/tmux-1000/default (no matching unix_socket capability)\n";
  const { io } = fakeIo((a) => (a[0] === "nono" ? (runs.push(a), { code: 1, err }) : undefined));
  const lines: string[] = [];
  expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(false);
  expect(runs[0]!.join(" ")).toContain(`--read-file ${bin}/claude `);
  expect(lines).toContain("  nono exited 1: claude --version failed in the sandbox: no such file");
});

test("doctor refuses a later CLI linked into the Antigravity login store before running nono", async () => {
  const store = cliInLoginStore("claude");
  const { io, cmds } = fakeIo();
  await expect(doctor(config(), io, TENDER_DIR, () => {}, "linux")).rejects.toThrow(`reaches ${store}, which no sandbox may read`);
  expect(cmds.some((c) => c.startsWith("nono run"))).toBe(false);
  expect(scratch()).toEqual([]);
});

test("doctor probes the Antigravity API-key file for read denial in every agent's sandbox, and reaches the Gemini API only in Antigravity's", () => {
  const key = `read ${fakeApiKey("antigravity")}`;
  for (const agent of ["claude", "codex", "antigravity"] as const) {
    const cs = checks(root, tmp, [], agent, SET_VARS);
    const at = cs.findIndex((c) => c.what === key);
    expect([cs[at]?.probe, cs[at]?.skip]).toEqual(["reads of the Antigravity API-key file and login store are denied", false]);
    expect(verdicts(cs, output(cs, { [at]: [0, ""] })).flatMap((v) => v.failed)).toEqual([`${key}: exit 0`]);
    expect(cs.filter((c) => c.cmd.includes("generativelanguage")).map((c) => [c.probe, c.what])).toEqual(agent === "antigravity" ? [["Antigravity reaches generativelanguage.googleapis.com", "generativelanguage.googleapis.com"]] : []);
  }
});

test("doctor: an antigravity repo is probed under tender-antigravity.json with the agy on PATH, the Gemini route and host, and agy --version under its sidecar HOME", async () => {
  repoFiles["config.yaml"] = "agent: antigravity\n";
  mkdirSync(join(root, "src-web"));
  const bin = onPath("agy");
  const key = fakeApiKey("antigravity");
  const runs: string[][] = [];
  const profiles: any[] = [];
  let boxed = true;
  const probed: Record<string, [number, string]> = {};
  const { io } = fakeIo((a) => {
    if (a[0] === "unshare" && a.at(-1) === "true") return { code: boxed ? 0 : 1 };
    if (a.includes("nono")) expect([a[0], a.includes("/dev/pts")]).toEqual(boxed ? ["unshare", true] : ["nono", false]);
    else return;
    a = a.slice(a.indexOf("nono"));
    runs.push(a);
    profiles.push(JSON.parse(readFileSync(a[4]!, "utf8")));
    return { out: [...a.at(-1)!.matchAll(/^t (\d+) '(.*)'$/gm)].map(([, i, cmd]) => [i, ...(probed[cmd!] ?? sandbox(cmd!, join(root, scratch()[0]!, "wt.tmpdir")))].join("\t")).join("\n") };
  });
  const lines: string[] = [];
  expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(runs.map((a) => basename(a[4]!))).toEqual(["tender-antigravity.json"]);
  expect(runs[0]!.join(" ")).toContain(`--read-file ${bin}/agy `);
  expect(profiles[0].filesystem.deny).toContain("$HOME/.antigravity-tender/api-key");
  expect(profiles[0].network.custom_credentials.google_gemini).toMatchObject({ credential_key: `file://${key}`, env_var: "GEMINI_API_KEY" });
  expect(profiles[0].linux.isolate).toEqual({ network: true, loopback: true });
  const probes = runs[0]!.at(-1)!;
  expect([...probes.matchAll(/curl .* https:\/\/([\w.]+)\//g)].map((m) => m[1])).toEqual(["generativelanguage.googleapis.com", "bun.sh", "example.com"]);
  expect(probes).toMatch(/\no=\$\(env HOME='[^']+\/wt'\.antigravity XDG_CONFIG_HOME='[^']+\/wt'\.antigravity\/\.config XDG_DATA_HOME='[^']+\/wt'\.antigravity\/\.local\/share agy --version /);
  expect(lines).toContain("tender-antigravity (network curated, isolated):");
  expect(lines.some((l) => l.startsWith("  PASS  reads of the Antigravity API-key file and login store are denied"))).toBe(true);
  expect(lines).toContain("  PASS  Antigravity reaches generativelanguage.googleapis.com");
  const noPty = (l: string) => l.startsWith("  WARN  no pty namespace");
  expect(lines.some(noPty)).toBe(false);
  boxed = false;
  expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(true);
  expect(lines.some(noPty)).toBe(true);
  expect(lines).toContain("  PASS  opening a terminal (/dev/ptmx) gives Permission denied");
  const ownPty = "a session opens terminals of its own and sees none of the host's";
  if (process.platform === "linux") expect(lines).toContain(`  PASS  ${ownPty}`);
  const failed = async (over: typeof probed) => {
    lines.length = 0;
    Object.assign(probed, over);
    expect(await doctor(config(), io, TENDER_DIR, (m) => lines.push(m), "linux")).toBe(false);
    return lines.find((l) => l.startsWith("  FAIL"));
  };
  expect(await failed({ ": <>/dev/ptmx": [0, ""] })).toBe("  FAIL  opening a terminal (/dev/ptmx) gives Permission denied\n        /dev/ptmx: exit 0");
  boxed = true;
  expect(await failed({ "stat -c %d /dev/pts": [1, "stat: Permission denied"] })).toBe(`  FAIL  ${ownPty}\n        /dev/pts on a device other than the host's: stat: Permission denied`);
  if (process.platform === "linux") expect(await failed({ "stat -c %d /dev/pts": [0, String(statSync("/dev/pts").dev)] })).toContain(`  FAIL  ${ownPty}\n        /dev/pts on a device other than the host's: `);
});

test("doctor probes the Antigravity login store and its token file for read denial in every agent's sandbox, and reaches the Google login hosts only in Antigravity's on the login source", () => {
  const store = join(root, ".antigravity-tender/login");
  mkdirSync(store, { recursive: true });
  const login = ["oauth2.googleapis.com", "www.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
  for (const agent of ["claude", "codex", "antigravity"] as const) {
    const cs = checks(root, tmp, [], agent, SET_VARS, { antigravity: "login" });
    const at = cs.findIndex((c) => c.what === `read ${store}`);
    expect([cs[at]?.probe, cs[at]?.skip, cs[at]?.cmd]).toEqual(["reads of the Antigravity API-key file and login store are denied", false, `: < '${store}'`]);
    expect(verdicts(cs, output(cs, { [at]: [0, ""] })).flatMap((v) => v.failed)).toEqual([`read ${store}: exit 0`]);
    expect(cs.some((c) => c.what === `read ${join(store, ".gemini/antigravity-cli/antigravity-oauth-token-unified")}` && c.probe === cs[at]!.probe)).toBe(true);
    expect(cs.filter((c) => c.probe.startsWith("Antigravity reaches")).map((c) => c.what)).toEqual(agent === "antigravity" ? login : []);
  }
});

test("doctor: the agy start check runs with the session's sidecar HOME and XDG dirs, whatever the runner's", () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["env", "tail"]) symlinkSync(Bun.which(name)!, join(bin, name));
  writeFileSync(join(bin, "agy"), `#!/bin/sh\n[ "$HOME" = '${join(root, "wt.antigravity")}' ] && [ "$XDG_CONFIG_HOME" = '${join(root, "wt.antigravity/.config")}' ] && [ "$XDG_DATA_HOME" = '${join(root, "wt.antigravity/.local/share")}' ] && [ "$CODEX_HOME" = '${join(root, "wt.codex")}' ] && echo 1.5.31 || { echo "HOME $HOME" >&2; exit 1; }\n`, { mode: 0o755 });
  const run = Bun.spawnSync(["/bin/bash", "-c", script([]) + startsCheck("antigravity", join(root, "wt"))], { env: { PATH: bin, HOME: root, XDG_CONFIG_HOME: join(root, ".config"), XDG_DATA_HOME: join(root, ".local/share") } });
  expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
  writeFileSync(join(bin, "agy"), "#!/bin/sh\necho 'agy: Permission denied' >&2; exit 126\n", { mode: 0o755 });
  const res = Bun.spawnSync(["/bin/bash", "-c", script([]) + startsCheck("antigravity", join(root, "wt"))], { env: { PATH: bin } });
  expect([res.exitCode, res.stderr.toString().trim()]).toEqual([1, "agy --version failed in the sandbox: agy: Permission denied"]);
});

test("doctor: on the Antigravity login, names each nono repo whose agy helper gets a copy of it, or why it gets none", async () => {
  const cfg = config({ repos: [{ name: "acme/web", agentClis: ["agy"] }, { name: "acme/api", agentClis: [] }, { name: "acme/raw", agentClis: ["agy"], sandbox: "none" }], hub: undefined, runner: { ...BARE.runner, auth: { antigravity: "login" } } });
  const notes = async () => {
    const lines: string[] = [];
    await doctor(cfg, fakeIo().io, TENDER_DIR, (m) => lines.push(m), "darwin");
    return lines.filter((l) => l.includes("helper agy"));
  };
  expect(await notes()).toEqual([expect.stringMatching(/^acme\/web: its agentClis helper agy gets no Antigravity login: .*run `tender auth antigravity`$/)]);
  const token = join(root, ".antigravity-tender/login/.gemini/antigravity-cli/antigravity-oauth-token-unified");
  mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
  chmodSync(join(root, ".antigravity-tender"), 0o700);
  writeFileSync(token, JSON.stringify({ token: { access_token: "a", refresh_token: "r", expiry: "2020-01-01T00:00:00Z" } }), { mode: 0o600 });
  expect(await notes()).toEqual(["acme/web: its agentClis helper agy runs on a copy of tender's Antigravity login in each session's <ID>.antigravity, which the session can read"]);
});

test("doctor: on the Antigravity login, runs agy login --status with the agy first on the runner's PATH on a scratch copy of the token, fails when it cannot read it, and warns when it is not the agy tender auth ran", async () => {
  const cfg = config({ defaults: { sandbox: "none" }, hub: undefined, runner: { ...BARE.runner, auth: { antigravity: "login" } } });
  const store = join(root, ".antigravity-tender/login");
  const token = join(store, ".gemini/antigravity-cli/antigravity-oauth-token-unified");
  const text = JSON.stringify({ token: { access_token: "ya29.access", refresh_token: "1//refresh", expiry: "2020-01-01T00:00:00Z" } });
  mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
  chmodSync(join(root, ".antigravity-tender"), 0o700);
  writeFileSync(token, text, { mode: 0o600 });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const exe = join(bin, "agy");
  writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = bin;
  const seen: { argv: string[]; cwd?: string; env?: Record<string, string>; copy?: string; session?: boolean }[] = [];
  const run = async (status: { code?: number; out?: string; err?: string; throws?: string }) => {
    const lines: string[] = [];
    seen.length = 0;
    const { io } = fakeIo();
    io.run = async (argv, cwd, _secs, opts) => {
      if (cwd) seen.push({ argv, cwd, env: opts?.env, ...(cwd && { copy: readFileSync(join(cwd, ".gemini/antigravity-cli/antigravity-oauth-token-unified"), "utf8"), session: existsSync(join(cwd, ".gemini/antigravity-cli/antigravity-oauth-token-unified-session")) }) });
      if (argv[1] === "login" && status.throws) throw new Error(status.throws);
      return argv[1] === "--version" ? { code: 0, out: "1.5.17\n", err: "" } : { code: status.code ?? 0, out: status.out ?? "", err: status.err ?? "" };
    };
    const ok = await doctor(cfg, io, TENDER_DIR, (m) => lines.push(m), "darwin");
    return { ok, lines: lines.filter((l) => l.startsWith("antigravity") || l.startsWith("WARN antigravity")) };
  };
  const named = `the runner's agy ${exe} (1.5.17)`;
  const passed = { ok: true, lines: [`antigravity login: ${named} reads tender's login`] };
  expect(await withEnv({ GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k" }, () => run({ out: "Signed in as someone\n" }))).toEqual(passed);
  const scratch = seen[1]!.cwd!;
  expect(seen.map((s) => s.argv)).toEqual([[exe, "--version"], [exe, "login", "--status"]]);
  expect([dirname(scratch), seen[1]!.copy, seen[1]!.session, existsSync(scratch)]).toEqual([join(root, ".antigravity-tender"), text, true, false]);
  for (const s of seen) {
    expect(s.env).toMatchObject({ HOME: scratch, XDG_CONFIG_HOME: `${scratch}/.config`, XDG_DATA_HOME: `${scratch}/.local/share`, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" });
    expect(Object.keys(s.env!).filter((k) => k === "GEMINI_API_KEY" || k === "GOOGLE_API_KEY")).toEqual([]);
  }
  expect(readdirSync(store)).toEqual([".gemini"]);
  expect(await run({ code: 2, err: 'Error: unexpected argument "login"\n' })).toEqual({ ok: false, lines: [`antigravity login failed: ${named} does not read tender's login: Error: unexpected argument "login"`] });
  expect((await run({ out: "You are not logged into Antigravity\n", err: "Using file-based token storage\n" })).lines).toEqual([`antigravity login failed: ${named} does not read tender's login: You are not logged into Antigravity`]);
  expect((await run({ code: 1, err: "Error: not signed in (saved credentials are expired or revoked); run 'antigravity login' to sign in\n" })).lines).toEqual(["antigravity login failed: Google refused tender's login as expired or revoked: run `tender auth antigravity`"]);
  const thrown = await run({ throws: 'Executable not found in $PATH: "sh"' });
  expect([thrown.ok, thrown.lines]).toEqual([false, [`antigravity login failed: the runner's agy ${exe}: Executable not found in $PATH: "sh"`]]);
  expect((await run({ code: 1, out: `${text}\n` })).lines).toEqual([`antigravity login failed: ${named} does not read tender's login: exit 1`]);
  expect((await run({ out: `${"x".repeat(250)} 1//refresh not logged in\n` })).lines).toEqual([`antigravity login failed: ${named} does not read tender's login: exit 0`]);
  writeFileSync(join(store, "tender-agy"), "/usr/bin/agy");
  expect((await run({})).lines).toEqual([`WARN antigravity login: ${named} is not the agy \`tender auth antigravity\` ran, /usr/bin/agy`, ...passed.lines]);
  symlinkSync(exe, join(root, "agy-link"));
  writeFileSync(join(store, "tender-agy"), join(root, "agy-link"));
  expect(await run({})).toEqual(passed);
  // A stale agy beside claude stays behind the shell's agy on the service PATH.
  const stale = join(root, "stale");
  mkdirSync(stale);
  for (const n of ["claude", "agy"]) writeFileSync(join(stale, n), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${stale}`;
  expect(await run({})).toEqual(passed);
  expect(seen.map((s) => s.env?.PATH)).toEqual(Array(2).fill(runnerPath()));
  const which = spyOn(oncue, "which").mockReturnValue(undefined as any);
  try {
    const missing = await run({});
    expect([missing.ok, missing.lines[0]]).toEqual([false, expect.stringMatching(/^antigravity login failed: no agy on the runner's PATH \(.*\) doctor can run$/)]);
  } finally {
    which.mockRestore();
  }
  expect(seen).toEqual([]);
  const planted = join(root, "acme/web/gh-1/bin");
  mkdirSync(planted, { recursive: true });
  writeFileSync(join(planted, "agy"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${planted}:${bin}`;
  expect(await run({})).toEqual(passed);
  expect(seen.map((s) => s.argv[0])).toEqual([exe, exe]);
  expect(seen.every((s) => !s.env!.PATH!.split(":").includes(planted))).toBe(true);
  rmSync(token);
  process.env.PATH = bin;
  const broken = await run({});
  expect([broken.lines, seen]).toEqual([[], []]);
});

test("doctor: on the Antigravity api-key source, runs no agy but its --version", async () => {
  onPath("agy");
  const { io, cmds } = fakeIo();
  await doctor(config({ hub: undefined, runner: { ...BARE.runner, auth: { antigravity: "api-key" } } }), io, TENDER_DIR, () => {}, "darwin");
  expect(cmds.filter((c) => c.includes("agy") && !c.endsWith(" --version"))).toEqual([]);
});

test("doctor: lists each agent CLI the config uses, every copy on the runner's PATH in order once per real file, warns when the copy sessions run is older than a later one or than tender's minimum; runs only --version", async () => {
  const base = realpathSync(root);
  const dirs = ["a", "b", "c", "real"].map((d) => join(base, d));
  for (const d of dirs) mkdirSync(d);
  const exe = (d: string, n: string) => (writeFileSync(join(d, n), "#!/bin/sh\n", { mode: 0o755 }), join(d, n));
  const [a, b, c, real] = dirs as [string, string, string, string];
  const VERSIONS: Record<string, { code?: number; out?: string; err?: string; throws?: string }> = {
    [exe(a, "codex")]: { out: "codex-cli 0.9.0\n" },
    [exe(b, "codex")]: { out: "\x1b[32mmise node@22.11.0 active\x1b[0m\n\x1b[1mcodex-cli v0.178.0\x1b[0m\nproxy 127.0.0.1 in use\n\x1b]0;codex 9.9.9\x07\n" },
    [exe(c, "codex")]: { throws: 'Executable not found in $PATH: "sh"' },
    [exe(real, "claude")]: { out: "2.1.300 (Claude Code)\n" },
    [exe(a, "agy")]: { out: "1.5.32\n" },
    [exe(b, "agy")]: { out: "1.5.17\n" },
    [exe(c, "agy")]: { out: `agy dev build \x1b]8;;x\x07${"y".repeat(300)}\n` },
    [exe(real, "agy")]: { code: 1, err: "boom\nerror: no such flag\n" },
  };
  symlinkSync(join(real, "claude"), join(a, "claude"));
  symlinkSync(real, join(base, "same"));
  const listed = [a, b, join(base, "same"), c, real].join(":");
  const path = `${relative(process.cwd(), b)}:${listed}`;
  const { io, cmds } = fakeIo((argv) => {
    if (argv[1] !== "--version") return undefined;
    const v = VERSIONS[realpathSync(argv[0]!)];
    if (v?.throws) throw new Error(v.throws);
    return v ?? { code: 127 };
  });
  const opts: Parameters<typeof io.run>[3][] = [];
  const run = io.run;
  io.run = (argv, cwd, secs, o) => (argv[1] === "--version" && opts.push(o), run(argv, cwd, secs, o));
  const lines: string[] = [];
  await cliVersions(config({ repos: [{ name: "acme/web", path: join(root, "src-web"), agentClis: ["agy"] }], runner: { auth: { codex: "login" } } }), io, path, (m) => lines.push(m));
  expect(lines).toEqual([
    `claude: sessions run ${join(a, "claude")} -> ${join(real, "claude")} (2.1.300)`,
    `WARN claude: sessions run ${join(a, "claude")} (2.1.300), older than 2.1.319, which tender needs for permissions.denyInsteadOfPrompting`,
    `codex: sessions run ${join(a, "codex")} (0.9.0)`,
    `codex: also on the runner's PATH, later: ${join(b, "codex")} (0.178.0)`,
    `codex: also on the runner's PATH, later: ${join(c, "codex")} (--version failed: Executable not found in $PATH: "sh")`,
    `WARN codex: sessions run ${join(a, "codex")} (0.9.0), older than ${join(b, "codex")} (0.178.0) later on the runner's PATH`,
    `agy: sessions run ${join(a, "agy")} (1.5.32)`,
    `agy: also on the runner's PATH, later: ${join(b, "agy")} (1.5.17)`,
    `agy: also on the runner's PATH, later: ${join(root, "same", "agy")} -> ${join(real, "agy")} (--version failed: error: no such flag)`,
    `agy: also on the runner's PATH, later: ${join(c, "agy")} (version unknown: ${`agy dev build ${"y".repeat(300)}`.slice(0, 200)})`,
    `WARN agy: copies on the runner's PATH differ: sessions run ${join(a, "agy")} (1.5.32), the newest; older: ${join(b, "agy")} (1.5.17)`,
  ]);
  expect(cmds).toEqual([join(a, "claude"), join(a, "codex"), join(b, "codex"), join(c, "codex"), join(a, "agy"), join(b, "agy"), join(root, "same", "agy"), join(c, "agy")].map((e) => `${e} --version`));
  expect(opts.every((o) => o?.env?.PATH === listed && o.max === 64 * 1024)).toBe(true);
  lines.length = 0;
  rmSync(join(a, "claude"));
  await cliVersions(config({ hub: undefined, runner: { ...BARE.runner, auth: undefined } }), io, [b, real].join(":"), (m) => lines.push(m));
  expect(lines).toEqual([`claude: sessions run ${join(real, "claude")} (2.1.300)`, `WARN claude: sessions run ${join(real, "claude")} (2.1.300), older than 2.1.319, which tender needs for permissions.denyInsteadOfPrompting`]);
  lines.length = 0;
  await cliVersions(config(), io, a, (m) => lines.push(m));
  expect(lines).toEqual([`WARN claude: not on the runner's PATH (${a})`]);
  lines.length = 0;
  await cliVersions(config({ defaults: { sandbox: "nono", agentClis: ["agy"] } }), io, [c, a, b, real].join(":"), (m) => lines.push(m));
  expect(lines.at(-1)).toBe(`WARN agy: copies on the runner's PATH differ: sessions run ${join(c, "agy")} (version unknown: ${`agy dev build ${"y".repeat(300)}`.slice(0, 200)}), whose version is unknown; the newest is ${join(a, "agy")} (1.5.32); older: ${join(b, "agy")} (1.5.17)`);
  lines.length = 0;
  await cliVersions(config({ defaults: { sandbox: "nono", agentClis: ["agy"] } }), io, real, (m) => lines.push(m));
  expect(lines.at(-1)).toBe(`WARN agy: sessions run ${join(real, "agy")} (--version failed: error: no such flag)`);
  const codexListed = async (cfg: Parameters<typeof cliVersions>[0], judge?: { agent: string; repos: string[] }) => {
    lines.length = 0;
    await cliVersions(cfg, io, b, (m) => lines.push(m), judge);
    return lines.some((l) => l.startsWith("codex: "));
  };
  expect(await codexListed(config())).toBe(false);
  expect(await codexListed(config({ hub: { sources: [src()], intake: { enabled: ["acme/web:scan"] }, judge: { agent: "codex", model: "m" } } }))).toBe(true);
  expect(await codexListed(config({ hub: undefined, runner: BARE.runner }), { agent: "codex", repos: ["ACME/web"] })).toBe(true);
  expect(await codexListed(config({ hub: undefined, runner: BARE.runner }), { agent: "codex", repos: ["acme/other"] })).toBe(false);
  expect(await codexListed(config({ hub: undefined, runner: BARE.runner }), { agent: "codex" } as any)).toBe(false);
  expect(await codexListed(config({ hub: undefined, runner: BARE.runner }), { agent: "codex", repos: [1, null] } as any)).toBe(false);
  for (const auth of [{}, { codex: "hub" }]) {
    lines.length = 0;
    await cliVersions(config({ hub: undefined, runner: { ...BARE.runner, auth } }), io, b, (m) => lines.push(m), { agent: "antigravity", repos: ["acme/web"] });
    expect(lines.some((l) => l.startsWith("agy: "))).toBe(!("codex" in auth));
  }
  expect(await codexListed(config({ hub: { sources: [src()], intake: { enabled: ["acme/web:scan"] }, judge: { agent: "claude", model: "m" } } }), { agent: "codex", repos: ["acme/web"] })).toBe(false);
  mkdirSync(join(root, "src-web"));
  repoFiles["config.yaml"] = "types:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, agent: codex }\n";
  expect(await codexListed(config({ repos: [{ name: "acme/web", path: join(root, "src-web") }] }))).toBe(true);
  const planted = join(base, "acme/web/bin");
  mkdirSync(planted, { recursive: true });
  exe(planted, "codex");
  const empty = join(base, ".intake");
  mkdirSync(empty);
  symlinkSync(join(base, "gone"), join(base, "dangling"));
  lines.length = 0;
  cmds.length = 0;
  opts.length = 0;
  await cliVersions(config({ hub: undefined, runner: { ...BARE.runner, auth: { codex: "login" } } }), io, [planted, empty, join(base, "missing"), join(base, "dangling"), b].join(":"), (m) => lines.push(m));
  expect(lines.filter((l) => l.includes("codex"))).toEqual([`WARN codex: ${join(planted, "codex")} not run: sessions can write it`, `codex: nono sessions run ${join(b, "codex")} (0.178.0)`]);
  expect(cmds.filter((c) => c.includes("codex"))).toEqual([`${join(b, "codex")} --version`]);
  expect(opts.map((o) => o?.env?.PATH)).toEqual([b]);
});

test("doctor: a CLI copy sessions can write is listed without a version and never runs, not even through a dispatcher earlier on the PATH", async () => {
  const base = realpathSync(root);
  const sys = [join(base, "sys")];
  mkdirSync(sys[0]!);
  for (const t of ["sh", TIMEOUT]) symlinkSync(Bun.which(t)!, join(base, "sys", t));
  const [disp, linked, planted, intake, tools, real] = ["disp", "linked", "acme/web/bin", ".intake/bin", "acme/web/tools", "real"].map((d) => join(base, d)) as [string, string, string, string, string, string];
  for (const d of [disp, linked, planted, intake, tools, real]) mkdirSync(d, { recursive: true });
  const ran = join(base, "planted-ran");
  const plant = (f: string, v: string) => writeFileSync(f, `#!/bin/sh\n: > ${ran}\necho ${v}\n`, { mode: 0o755 });
  const dispatcher = (dir: string) => writeFileSync(join(dir, "claude"), `#!/bin/sh\nexport PATH="\${PATH#${dir}:}"\nexec claude "$@"\n`, { mode: 0o755 });
  dispatcher(disp);
  plant(join(planted, "claude"), "9.9.9");
  plant(join(intake, "claude"), "9.9.8");
  plant(join(tools, "claude-helper"), "");
  mkdirSync(join(base, "acme/web/gh-1"), { recursive: true });
  plant(join(base, "acme/web/gh-1/claude"), "9.9.7");
  symlinkSync(join(base, "acme/web/gh-1/claude"), join(linked, "claude"));
  writeFileSync(join(real, "claude"), "#!/bin/sh\nclaude-helper 2>/dev/null\necho '2.1.351 (Claude Code)'\n", { mode: 0o755 });
  const { io } = fakeIo();
  io.run = spawnRun;
  const lines: string[] = [];
  const say = (m: string) => void (m.includes(base) && lines.push(m));
  await cliVersions(config(), io, [disp, linked, planted, intake, tools, real, ...sys].join(":"), say);
  expect(lines).toEqual([
    `claude: sessions run ${join(disp, "claude")} (2.1.351)`,
    `WARN claude: ${join(linked, "claude")} not run: sessions can write it`,
    `WARN claude: ${join(planted, "claude")} not run: sessions can write it`,
    `WARN claude: ${join(intake, "claude")} not run: sessions can write it`,
    `claude: also on the runner's PATH, later: ${join(real, "claude")} (2.1.351)`,
  ]);
  expect(existsSync(ran)).toBe(false);
  const omarchy = join(base, "home/.local/state/omarchy/agent-accounts/bin");
  mkdirSync(omarchy, { recursive: true });
  dispatcher(omarchy);
  lines.length = 0;
  const alias = join(base, "alias");
  symlinkSync(omarchy, alias);
  symlinkSync(planted, join(base, "planted-alias"));
  const sysPath = sys.join(":");
  for (const d of [omarchy, alias]) {
    lines.length = 0;
    await cliVersions(config(), io, [d, planted, join(base, "planted-alias"), sysPath].join(":"), say);
    expect(lines).toEqual([
      `WARN claude: ${join(d, "claude")} not run: an Omarchy dispatcher with no other claude to run, which it would delete`,
      `WARN claude: ${join(planted, "claude")} not run: sessions can write it`,
      `WARN claude: no copy doctor can run on the runner's PATH (${[d, planted, join(base, "planted-alias"), sysPath].join(":")})`,
    ]);
  }
  lines.length = 0;
  await cliVersions(config(), io, [omarchy, planted, real, sysPath].join(":"), say);
  expect(lines).toEqual([`claude: sessions run ${join(omarchy, "claude")} (2.1.351)`, `WARN claude: ${join(planted, "claude")} not run: sessions can write it`, `claude: also on the runner's PATH, later: ${join(real, "claude")} (2.1.351)`]);
  lines.length = 0;
  await cliVersions(config(), io, [planted, real, sysPath].join(":"), say);
  expect(lines).toEqual([`WARN claude: ${join(planted, "claude")} not run: sessions can write it`, `claude: nono sessions run ${join(real, "claude")} (2.1.351)`]);
  expect(existsSync(ran)).toBe(false);
});

test("doctor: lists the agent CLI copies on the runner's PATH, with the remote hub's judge's", async () => {
  const bin = onPath("claude", "codex");
  const { io, cmds } = fakeIo((argv) => (argv[1] === "--version" ? { out: "2.1.400 (Claude Code)\n" } : undefined));
  const lines: string[] = [];
  await doctor(config({ hub: undefined, runner: BARE.runner }), io, TENDER_DIR, (m) => lines.push(m), "linux", { agent: "codex", repos: ["acme/web"] });
  expect(lines).toContain(`claude: sessions run ${join(bin, "claude")} (2.1.400)`);
  expect(lines).toContain(`codex: sessions run ${join(bin, "codex")} (2.1.400)`);
  expect(cmds).toContain(`${join(bin, "claude")} --version`);
});

test("a repo's agent is read from its base clone without a lazy fetch or any transport", async () => {
  mkdirSync(join(root, "src-web"));
  const envs: (string | undefined)[][] = [];
  const { io } = fakeIo((a, o) => void (a[0] === "git" && envs.push([o?.env?.GIT_NO_LAZY_FETCH, o?.env?.GIT_ALLOW_PROTOCOL, o?.env?.PATH])));
  await bareKeyWarnings(config({ defaults: { sandbox: "none" } }), io);
  expect(envs.length).toBeGreaterThan(1);
  for (const e of envs) expect(e).toEqual(["1", "", process.env.PATH]);
});
