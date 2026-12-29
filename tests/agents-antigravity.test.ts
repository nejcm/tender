import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type AgentName, AGENT_NAMES, AGENTS, agentSecrets, authState, authTodos, BrokenAuth, optedIn, pauseAgent } from "../src/agents";
import { writeAuthFiles } from "../src/agents/agent";
import { antigravityHome } from "../src/agents/antigravity";
import { parseRepoConfig, type Entry } from "../src/config/repo-config";
import { startsCheck } from "../src/doctor";
import { SPECS } from "../src/intake-protocol";
import { serviceJob } from "../src/service";
import { agentLogins } from "../src/ui/status";
import { runJudge } from "../src/session/intake";
import { launcher, resume, start } from "../src/session/launcher";
import { hostCli, isolated, nonoAuthProfile, PTY_BOX, refuseLoginGrants } from "../src/session/grants";
import { dropLogins, scopeUnit } from "../src/session/windows";
import { lastFailure } from "../src/ui/tail";
import { TENDER_DIR } from "../src/util";
import { agyHook, agyJudge, config, FAKE_API_KEY, fakeApiKey, fakeHeld, fakeIo, gh, hubPass as pass, hubTracker as fakeTracker, noPr, onPath, repoFiles, root, tenderFixture, ticket, useTempRoot, web, windowsOut, withEnv, worktree, hostLauncher, PROVIDER_ERRORS } from "./helpers";

useTempRoot();

const agy = AGENTS.antigravity;
const prompt = `"$(cat '/ws/p.md')"`;
const file = (text: string): Entry => ({ name: "config.yaml", regular: true, size: Buffer.byteLength(text), text });
const repoError = (text: string) => {
  try {
    parseRepoConfig([file(text)]);
  } catch (e) {
    return (e as Error).message;
  }
};
const LOGIN_HOSTS = ["oauth2.googleapis.com", "www.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
const FILE_TOKENS = ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1", "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent"];
const login = agy.auth.login!;
const loginStore = () => join(root, ".antigravity-tender/login");
const TOKEN_FILE = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
const FIX = "run `tender auth antigravity`";
// agy 1.5.31's file token, as `tender auth antigravity` leaves it in the store.
const agyToken = (token: object = { access_token: "ya29.fixture", token_type: "Bearer", refresh_token: "1//fixture-refresh", expiry: "2020-01-01T00:00:00Z" }) => ({ token, auth_method: "oauth", unified: true, id_token_email: "a@example.com", tier_display_name: "Pro" });
const fakeAgyLogin = (body: object = agyToken(), mode = 0o600, text = JSON.stringify(body)) => {
  const path = join(loginStore(), TOKEN_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return path;
};
const onlyOnPath = (...names: string[]) => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const n of names) writeFileSync(join(bin, n), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = bin;
  return bin;
};

test("antigravity's node hooks: config/hooks.json, one named hook with flat SessionStart and Stop handlers timed in seconds, Stop's continue reply, no native address", () => {
  const cmd = "cd / && exec '/bin/tender' hook antigravity --config '/x/tender.json'";
  const handlers = [{ type: "command", command: cmd, timeout: 10 }];
  expect(agy.hooks.file).toBe("config/hooks.json");
  expect(JSON.parse(agy.hooks.print(cmd))).toEqual({ tender: { SessionStart: handlers, Stop: handlers } });
  expect(agy.hooks.reply("Stop", "hi")).toEqual({ decision: "continue", reason: "hi" });
  expect(agy.hooks.address).toBeUndefined();
  expect(agy.deliverer).toBeUndefined();
});

test("antigravity launches agy interactively in Gemini API mode with HOME set to its sidecar, --model and --effort only when given", () => {
  const env = expect.stringContaining("export CODEX_HOME='/ws/a'.codex CLAUDE_CONFIG_DIR='/ws/a'.claude CLAUDE_CODE_TMPDIR='/ws/a'.tmpdir");
  expect(agy.launch("'/ws/a'", prompt, true, { model: "gemini-4-neon-high", effort: "xhigh" })).toEqual([
    env,
    ["env", "HOME='/ws/a'.antigravity", "XDG_CONFIG_HOME='/ws/a'.antigravity/.config", "XDG_DATA_HOME='/ws/a'.antigravity/.local/share", "agy", "--settings", "'{\"modelProvider\":\"gemini\"}'", "--dangerously-skip-permissions", "--add-dir", "'/ws/a'", "--model", "'gemini-4-neon-high'", "--effort", "'xhigh'", "-i", prompt],
  ]);
  expect(agy.launch("'/ws/a'", prompt, false)).toEqual([env, ["env", "HOME='/ws/a'.antigravity", "XDG_CONFIG_HOME='/ws/a'.antigravity/.config", "XDG_DATA_HOME='/ws/a'.antigravity/.local/share", "agy", "--settings", "'{\"modelProvider\":\"gemini\"}'", "--dangerously-skip-permissions", "--add-dir", "'/ws/a'", "-i", prompt]]);
});

test("antigravity keeps its config under the sidecar's .gemini, takes efforts low to xhigh, and resumes with agy", () => {
  expect(agy.binary).toBe("agy");
  expect(agy.optIn).toBe(true);
  expect(agy.home("/ws/a")).toBe("/ws/a.antigravity");
  expect(antigravityHome("/ws/a")).toBe("/ws/a.antigravity");
  expect(agy.store("/ws/a")).toEqual(["/ws/a.antigravity/.gemini", "antigravity-cli/conversations"]);
  expect(agy.userHome({ HOME: "/elsewhere" }, "/home/u")).toBe("/home/u/.gemini");
  expect(agy.efforts).toEqual(["low", "medium", "high", "xhigh"]);
  expect(agy.envPrefixes).toEqual(["GEMINI", "GOOGLE_GEMINI", "ANTIGRAVITY", "AGY"]);
  expect(agy.transcriptId.exec("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e.db")?.[1]).toBe("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e");
  expect(agy.transcriptId.exec("x/0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e.db")).toBeNull();
  expect(agy.resume("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e", "go")).toEqual(["agy", "--resume", "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e"]);
  expect(agy.resume(undefined, "go")).toEqual(["agy", "-i", "go"]);
  expect(agy.transcripts("/ws/a", root)).toEqual([]);
  expect([agy.events({ type: "assistant" }), agy.say({ type: "assistant" })]).toEqual([[], ""]);
});

test("transcripts lists only the regular .db files directly in the conversations dir, never through a symlinked dir from the sidecar down; live state is unknown", async () => {
  const wt = join(root, "acme/web/gh-1");
  const conv = join(antigravityHome(wt), ".gemini/antigravity-cli/conversations");
  const id = "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e";
  mkdirSync(join(conv, "nested"), { recursive: true });
  for (const f of [`${id}.db`, `${id}.db-wal`, "s.jsonl", "nested/inner.db", "elsewhere.db"]) writeFileSync(join(f === "elsewhere.db" ? root : conv, f), "");
  symlinkSync(join(root, "elsewhere.db"), join(conv, "link.db"));
  expect(Bun.spawnSync(["mkfifo", join(conv, "fifo.db")]).exitCode).toBe(0);
  expect(agy.transcripts(wt, root)).toEqual([join(conv, `${id}.db`)]);
  expect(agy.transcriptId.exec(relative(conv, agy.transcripts(wt, root)[0]!))?.[1]).toBe(id);
  expect(await (await agy.live(root, [wt]))(wt, 0, Date.now())).toBeUndefined();

  const moved = join(root, "moved");
  renameSync(conv, moved);
  symlinkSync(moved, conv);
  expect(agy.transcripts(wt, root)).toEqual([]);
  rmSync(conv);
  renameSync(moved, conv);
  expect(agy.transcripts(wt, root)).toEqual([join(conv, `${id}.db`)]);
  for (const dir of [".gemini", ".gemini/antigravity-cli"].map((d) => join(antigravityHome(wt), d))) {
    const away = join(root, "away");
    renameSync(dir, away);
    symlinkSync(away, dir);
    expect(agy.transcripts(wt, root)).toEqual([]);
    rmSync(dir);
    renameSync(away, dir);
  }
});

test("a nono launcher runs env HOME=<sidecar> agy inside the sandbox, after the CODEX_HOME export", () => {
  const c = config();
  const s = launcher({ ...web(c), agent: "antigravity", model: "gemini-4-neon-high", effort: "high" }, "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", scopeUnit(c, "acme/web", "gh-1"), "/tender", "/b/bun");
  const env = "export CODEX_HOME='/ws/web/gh-1'.codex CLAUDE_CONFIG_DIR='/ws/web/gh-1'.claude CLAUDE_CODE_TMPDIR='/ws/web/gh-1'.tmpdir\n";
  expect(s).toContain(env);
  expect(s).toContain(`--profile '/tender/nono/tender-antigravity.json' `);
  expect(s).toContain(`--allow '/ws/web/gh-1.antigravity' `);
  const run = ` -- env HOME='/ws/web/gh-1'.antigravity XDG_CONFIG_HOME='/ws/web/gh-1'.antigravity/.config XDG_DATA_HOME='/ws/web/gh-1'.antigravity/.local/share agy --settings '{"modelProvider":"gemini"}' --dangerously-skip-permissions --add-dir '/ws/web/gh-1' --model 'gemini-4-neon-high' --effort 'high' -i "$(cat '/ws/web/gh-1.prompt.md')"\n`;
  expect(s).toEndWith(run);
  expect(s.indexOf(env)).toBeLessThan(s.indexOf("nono run "));
  expect(s.slice(0, s.indexOf("nono run "))).not.toMatch(/(^|\s)HOME=/);
  expect(s).toContain("unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_MINTED CLAUDE_CODE_OAUTH_TOKEN_EXPIRES ANTHROPIC_AUTH_TOKEN TENDER_CLAUDE_CREDENTIAL ANTHROPIC_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY\n");
});

test("an isolated session gets a pty namespace and the grants for it together, or neither", () => {
  const c = config();
  const script = (o: { agent: AgentName; agentClis?: string[]; sandbox?: "nono" | "none" }) => hostLauncher({ ...web(c), ...o }, "/ws/a", "/p", scopeUnit(c, "acme/web", "a"), "/tender", "/b/bun");
  expect(script({ agent: "claude" })).not.toContain("/dev/pts");
  expect(script({ agent: "antigravity", sandbox: "none" })).not.toContain("/dev/pts");
  expect(script({ agent: "claude", agentClis: ["agy"] })).toContain("/dev/pts");
  const s = script({ agent: "antigravity" });
  expect(s).toMatch(/ tender-session "\$\{pty\[@\]\}" nono run .* "\$\{ptys\[@\]\}" -- env HOME=/);
  const setup = s.slice(s.indexOf("\npty=("), s.indexOf("\nexec "));
  const run = (unshare: string) => Bun.spawnSync(["bash", "-c", `unshare() { ${unshare}; }${setup}\necho "\${#pty[@]} \${ptys[*]}"`]).stdout.toString();
  expect(run("true")).toBe(`${PTY_BOX.length} --allow /dev/pts --allow-file /dev/ptmx\n`);
  expect(run("false")).toBe("0 \n");
});

test.skipIf(Bun.spawnSync(["bash", "-c", '"$@"', "_", ...PTY_BOX, "true"]).exitCode !== 0 || !Bun.which("script"))("the pty namespace opens ptys, shows none of the host's and leaves no capability", () => {
  const r = Bun.spawnSync([...PTY_BOX, "script", "-qc", "tty; ls -x /dev/pts; grep CapEff /proc/self/status", "/dev/null"], { stdin: "ignore" });
  expect(r.stdout.toString().split(/\s+/).filter(Boolean)).toEqual(["/dev/pts/0", "0", "ptmx", "CapEff:", "0000000000000000"]);
});

test("seed makes a fresh private .gemini when the session runs agy or is sandboxed, and only logs under dry run", () => {
  const wt = join(root, "gh-1");
  const home = antigravityHome(wt);
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "stale"), "x");
  const { io, logs } = fakeIo();
  agy.seed(io, wt, wt, { primary: true, nono: false });
  expect(readdirSync(home, { recursive: true }).sort()).toEqual([".gemini", ".gemini/antigravity-cli", ".gemini/antigravity-cli/cache", ".gemini/antigravity-cli/cache/onboarding.json", ".gemini/config", ".gemini/config/hooks.json"]);
  expect(JSON.parse(readFileSync(join(home, ".gemini/antigravity-cli/cache/onboarding.json"), "utf8"))).toEqual({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true });
  expect([statSync(home).mode & 0o777, statSync(join(home, ".gemini")).mode & 0o777, statSync(join(home, ".gemini/antigravity-cli/cache/onboarding.json")).mode & 0o777]).toEqual([0o700, 0o700, 0o600]);
  agy.seed(io, join(root, "gh-2"), wt, { primary: false, nono: true });
  expect(readdirSync(join(antigravityHome(join(root, "gh-2")), ".gemini"))).toEqual(["antigravity-cli"]);
  agy.seed(io, join(root, "gh-3"), wt, { primary: false, nono: false });
  expect(() => statSync(antigravityHome(join(root, "gh-3")))).toThrow();
  expect(logs).toEqual([`seed ${home}/.gemini`, `seed ${antigravityHome(join(root, "gh-2"))}/.gemini`]);
  const dry = fakeIo(undefined, true);
  agy.seed(dry.io, join(root, "gh-4"), wt, { primary: true, nono: true, mcp: { docs: { command: "docs-mcp" } as any } });
  expect(dry.logs).toEqual(["antigravity does not load the repo's mcp servers yet: docs", `dry: seed ${antigravityHome(join(root, "gh-4"))}/.gemini`]);
  expect(() => statSync(antigravityHome(join(root, "gh-4")))).toThrow();
  const helper = fakeIo(undefined, true);
  agy.seed(helper.io, join(root, "gh-5"), wt, { primary: false, nono: true, mcp: { docs: { command: "docs-mcp" } as any } });
  expect(helper.logs).toEqual([`dry: seed ${antigravityHome(join(root, "gh-5"))}/.gemini`]);
});

test("the seeded state hooks record the session's own turns, never a subagent's, and only in a real .tender/run", async () => {
  const wt = join(root, "it's gh-1");
  agy.seed(fakeIo().io, wt, wt, { primary: true, nono: true });
  const hooks = JSON.parse(readFileSync(join(antigravityHome(wt), ".gemini/config/hooks.json"), "utf8"))["tender-state"];
  const lookup = await agy.live(root, [wt]);
  const fire = (event: string, conversationId = "root", o: object = {}) => {
    const input = JSON.stringify({ conversationId, hookEventName: event, lastUserInput: '{"conversationId":"quoted"}', rootConversationId: "root", ...o });
    const r = Bun.spawnSync(["sh", "-c", hooks[event][0].command], { cwd: antigravityHome(wt), stdin: Buffer.from(input) });
    expect(r.stdout.toString()).toBe("{}\n");
    return lookup(wt, 0, Date.now())?.state;
  };
  expect(fire("PreInvocation")).toBeUndefined();
  mkdirSync(join(wt, ".tender/run"), { recursive: true });
  expect(fire("PreInvocation", "child", { pad: "x".repeat(1 << 21) })).toBeUndefined();
  expect(fire("PreInvocation")).toBe("working");
  expect(fire("Stop", "child")).toBe("working");
  expect(fire("Stop", "root", { fullyIdle: false })).toBe("idle");
  expect(fire("PreInvocation", "child")).toBe("idle");
  expect(fire("PreInvocation")).toBe("working");
  expect(fire("Stop")).toBe("idle");
  expect(readdirSync(join(wt, ".tender/run"))).toEqual(["antigravity-state.json"]);
  expect(lookup(wt, Date.now() + 5000, Date.now())).toBeUndefined();
  renameSync(join(wt, ".tender/run"), join(root, "run"));
  symlinkSync(join(root, "run"), join(wt, ".tender/run"));
  fire("PreInvocation");
  expect(JSON.parse(readFileSync(join(root, "run/antigravity-state.json"), "utf8")).state).toBe("idle");
});

test("a Stop whose turn found no connection records a network failure until the session goes on; any other stop records none", () => {
  const { agyNetwork: lost, agyRefused, agyGateway } = PROVIDER_ERRORS.live;
  const wt = join(root, "it's gh-1");
  agy.seed(fakeIo().io, wt, wt, { primary: true, nono: true });
  mkdirSync(join(wt, ".tender/run"), { recursive: true });
  const after = (o: object) => {
    expect(agyHook(wt, { ...lost, ...o })).toEqual([0, "{}\n", ""]);
    return lastFailure(wt, "antigravity", 0);
  };
  const network = { cause: "network" } as const;
  const going = { hookEventName: "PreInvocation" };
  const post = (why: string) => ({ error: `generating and executing: request failed: Post "https://h/v1?a=1&b=2": ${why}` });
  expect(after({})).toEqual(network);
  expect(after({ ...going, conversationId: "child" })).toEqual(network);
  expect(after(going)).toBeUndefined();
  expect(after({ conversationId: "child" })).toBeUndefined();
  expect(after({ error: agyRefused.error })).toEqual(network);
  expect(after({ terminationReason: "NO_TOOL_CALL", error: "" })).toBeUndefined();
  expect(after({ error: agyGateway.error })).toEqual(network);
  expect(after({ error: "Error 502, Message: <html>Bad Gateway</html>, Status: 502 Bad Gateway, Details: []" })).toBeUndefined();
  expect(after(post("dial tcp: lookup h: no such host"))).toEqual(network);
  expect(after({ terminationReason: "USER_CANCELED" })).toBeUndefined();
  expect(after(post("Bad Gateway"))).toEqual(network);
  expect(after(post("context canceled"))).toBeUndefined();
  expect(after({ error: "Error 429, Message: quota", lastUserInput: JSON.stringify(lost) })).toBeUndefined();
  expect(after({ terminationReason: "NO_TOOL_CALL", error: "", lastUserInput: JSON.stringify(lost), pad: "x".repeat(1 << 21) })).toBeUndefined();
});

test("a state file yields no failure but its one cause: not from before this launch, malformed, oversized or with another text", () => {
  const wt = join(root, "gh-1");
  mkdirSync(join(wt, ".tender/run"), { recursive: true });
  const since = 1_000_000;
  const read = (text: string) => (writeFileSync(join(wt, ".tender/run/antigravity-state.json"), text), lastFailure(wt, "antigravity", since));
  const state = (o: object) => read(JSON.stringify({ state: "idle", ts: since, failed: "network", ...o }));
  expect(state({ until: 9e15, waitingSince: 1 })).toEqual({ cause: "network" });
  expect([state({ ts: since - 1 }), state({ ts: Date.now() + 120_000 }), state({ state: "working" }), state({ pad: "x".repeat(4096) })]).toEqual([undefined, undefined, undefined, undefined]);
  for (const failed of ["auth", "quota", "\u001b[31mnetwork", ["network"], { cause: "network" }, true, null]) expect(state({ failed })).toBeUndefined();
  for (const text of ["", "{", "null", "[]", '"network"']) expect(read(text)).toBeUndefined();
});

test("seed links the host's mise, git and gh config into the sidecar where the host has them, never agy's own login", () => {
  const host = join(root, "host");
  for (const d of [".config/mise", ".config/gh", ".config/git", ".config/antigravity", ".local/share/mise", ".gemini"]) mkdirSync(join(host, d), { recursive: true });
  writeFileSync(join(host, ".gitconfig"), "[user]\n");
  writeFileSync(join(host, ".config/mise/config.toml"), "[tools]\n");
  const wt = join(root, "gh-1");
  agy.seed({ ...fakeIo().io, home: host }, wt, wt, { primary: true, nono: true });
  const home = antigravityHome(wt);
  const links = [".config/mise", ".config/gh", ".config/git", ".local/share/mise", ".gitconfig"];
  expect(links.map((p) => readlinkSync(join(home, p)))).toEqual(links.map((p) => join(host, p)));
  expect(readdirSync(join(home, ".config")).sort()).toEqual(["gh", "git", "mise"]);
  expect(readdirSync(join(home, ".gemini")).sort()).toEqual(["antigravity-cli", "config"]);
  expect(statSync(join(home, ".local")).mode & 0o777).toBe(0o700);
  agy.seed({ ...fakeIo().io, home: host }, wt, wt, { primary: true, nono: true });
  expect(readdirSync(join(host, ".config/mise"))).toEqual(["config.toml"]);
  expect(readlinkSync(join(home, ".gitconfig"))).toBe(join(host, ".gitconfig"));
});

test("repo config takes agent antigravity with efforts low to xhigh, not max", () => {
  expect(parseRepoConfig([file("agent: antigravity\n")])).toMatchObject({ agent: "antigravity" });
  expect(parseRepoConfig([file("agent: { name: antigravity, model: gemini-4-neon-high, effort: xhigh }\n")])).toMatchObject({ agent: "antigravity", model: "gemini-4-neon-high", effort: "xhigh" });
  expect(repoError("agent: { name: antigravity, effort: max }\n")).toBe("agent.effort: low | medium | high | xhigh for antigravity");
});

test("tender.json takes runner.auth.antigravity api-key or login and hub.judge.agent antigravity; the session env drops its keys", () => {
  expect(config({ runner: { auth: { antigravity: "api-key" } } }).agentAuth).toEqual({ antigravity: "api-key" });
  expect(config({ runner: { auth: { antigravity: "login" } } }).agentAuth).toEqual({ antigravity: "login" });
  expect(() => config({ runner: { auth: { antigravity: "hub" } } })).toThrow("runner.auth.antigravity: api-key | login");
  expect(Object.keys(agy.auth)[0]).toBe("api-key");
  expect(config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "gemini-4-neon-high" } } }).judge).toMatchObject({ agent: "antigravity" });
  expect(() => config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "agy", model: "m" } } })).toThrow('hub.judge.agent: "claude" | "codex" | "antigravity"');
  expect(agentSecrets()).toEqual(expect.arrayContaining(["GEMINI_API_KEY", "GOOGLE_API_KEY"]));
});

test("the service PATH, the sandbox start check, setup's login TODOs and status's logins look up the agy binary, not the agent name", () => {
  const bin = onlyOnPath("agy", "antigravity");
  expect(serviceJob("run", ["/bin/tender"], "/c/tender.json", "/c", false).env!.PATH!.split(":")).toContain(bin);
  expect(startsCheck("antigravity", "/ws/a")).toContain(`o=$(env HOME='/ws/a'.antigravity XDG_CONFIG_HOME='/ws/a'.antigravity/.config XDG_DATA_HOME='/ws/a'.antigravity/.local/share agy --version 2>&1 </dev/null) || { echo "agy --version failed in the sandbox:`);
  const judged = config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "m" } } });
  const which = spyOn(Bun, "which").mockImplementation((n) => (n === "agy" ? join(bin, "agy") : null));
  try {
    expect(authTodos(judged, root)).toEqual(["TODO: bun tender.ts auth antigravity"]);
    expect(Object.keys(agentLogins(judged, root))).toEqual(["antigravity"]);
  } finally {
    which.mockRestore();
  }
  rmSync(join(bin, "agy"));
  expect(serviceJob("run", ["/bin/tender"], "/c/tender.json", "/c", false).env!.PATH!.split(":")).not.toContain(bin);
});

test("an antigravity judge runs under nono with only the Gemini API route and domain, agy's HOME its scratch home, and the phantom checked first", async () => {
  const key = fakeApiKey("antigravity");
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const exe = realpathSync(process.execPath);
  try {
    const { io } = fakeIo((argv, opts) => {
      if (argv[0] === "mise") {
        expect(argv).toEqual(["mise", "which", "agy"]);
        return { out: process.execPath };
      }
      if (argv[0] !== "nono") return;
      const profile = readFileSync(argv[4]!, "utf8");
      const network = JSON.parse(profile).network;
      expect(network.allow_domain).toEqual(["generativelanguage.googleapis.com"]);
      expect(network.credentials).toEqual(["google_gemini"]);
      expect(network.custom_credentials.google_gemini).toMatchObject({ credential_key: `file://${key}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key" });
      expect(opts?.env?.HOME).toBe(root);
      expect(opts?.env?.GEMINI_API_KEY).toBeUndefined();
      expect(profile + JSON.stringify(opts?.env)).not.toContain(FAKE_API_KEY);
      const [shell, flag, setup, label, ...cmd] = argv.slice(argv.indexOf("--") + 1);
      expect(cmd.slice(0, 9)).toEqual(["env", `HOME=${join(dirname(argv[4]!), "..", "home")}`, exe, "--settings", '{"modelProvider":"gemini"}', "--agent", "tender-judge", "--mode", "plan"]);
      expect(cmd.slice(-2)).toEqual(["-p", "p"]);
      expect(readFileSync(join(dirname(argv[4]!), "../cwd/.agents/agents/tender-judge.md"), "utf8")).toContain(SPECS.verdict.system);
      const phantom = "1234567890abcdef".repeat(4);
      const boot = (k: string) => Bun.spawnSync([shell!, flag!, setup!, label!, "/usr/bin/true"], { env: { ...opts?.env, GEMINI_API_KEY: k, NONO_PROXY_TOKEN: phantom } }).exitCode;
      expect([boot(phantom), boot(FAKE_API_KEY)]).toEqual([0, 1]);
      return { out: agyJudge({ worth: 1 }) };
    });
    expect(await runJudge(config(), io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "gemini-4-neon-high", prompt: "p" })).toEqual({ reply: { worth: 1 } });
    expect(readdirSync(join(root, ".intake"))).toEqual([]);
  } finally {
    which.mockRestore();
  }
});

test("an antigravity nono session finds its own profile, Codex's but for its meta, with the Gemini route and host; every session profile denies the key file and none names ~/.gemini", async () => {
  const key = fakeApiKey("antigravity");
  const auth = await agy.auth["api-key"]!.resolve(fakeIo().io, { dir: antigravityHome(join(root, "w")), nono: true, purpose: "primary" });
  const p = nonoAuthProfile(TENDER_DIR, "tender-antigravity", [auth]);
  expect(p.meta.name).toBe("tender-antigravity");
  expect(p.network.allow_domain).toContain("generativelanguage.googleapis.com");
  expect(p.network.credentials).toEqual(["github", "github_git", "google_gemini"]);
  expect(p.network.custom_credentials.google_gemini).toMatchObject({ credential_key: `file://${key}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key" });
  const profile = (name: string) => JSON.parse(readFileSync(join(TENDER_DIR, "nono", `${name}.json`), "utf8"));
  for (const name of ["tender-claude", "tender-codex", "tender-antigravity"]) {
    expect(profile(name).filesystem.deny).toEqual(expect.arrayContaining(["$HOME/.antigravity-tender/api-key", "$HOME/.antigravity-tender/login"]));
    expect(JSON.stringify(profile(name).filesystem)).not.toContain(".gemini");
  }
  expect({ ...profile("tender-antigravity"), meta: undefined }).toEqual({ ...profile("tender-codex"), meta: undefined });
});

test("hub.judge.agent opts antigravity in as runner.auth does on a host with a runner; another judge agent, or a hub-only host, does not", () => {
  const judged = (agent: string, over: object = {}) => config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent, model: "m" } }, ...over });
  expect(AGENT_NAMES.filter((a) => optedIn(config(), a))).toEqual(["claude", "codex"]);
  expect(AGENT_NAMES.filter((a) => optedIn(config({ runner: { auth: { antigravity: "api-key" } } }), a))).toEqual([...AGENT_NAMES]);
  expect(AGENT_NAMES.filter((a) => optedIn(judged("antigravity"), a))).toEqual([...AGENT_NAMES]);
  expect(AGENT_NAMES.filter((a) => optedIn(judged("codex"), a))).toEqual(["claude", "codex"]);
  expect(AGENT_NAMES.filter((a) => optedIn(judged("antigravity", { runner: undefined }), a))).toEqual(["claude", "codex"]);
});

test("a login launch drops Gemini API mode and keeps agy off the keyring, on its file token in the sidecar", () => {
  expect(agy.launch("'/ws/a'", prompt, true, { source: "login" })[1]).toEqual(["env", "HOME='/ws/a'.antigravity", "XDG_CONFIG_HOME='/ws/a'.antigravity/.config", "XDG_DATA_HOME='/ws/a'.antigravity/.local/share", ...FILE_TOKENS, "agy", "--dangerously-skip-permissions", "--add-dir", "'/ws/a'", "-i", prompt]);
  expect(agy.launch("'/ws/a'", prompt, true, { source: "api-key" })[1]).toEqual(agy.launch("'/ws/a'", prompt, true)[1]);
  const c = config();
  const s = launcher({ ...web(c), agent: "antigravity" }, "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", scopeUnit(c, "acme/web", "gh-1"), "/tender", "/b/bun", { auth: { source: "login" } });
  expect(s).toEndWith(` -- env HOME='/ws/web/gh-1'.antigravity XDG_CONFIG_HOME='/ws/web/gh-1'.antigravity/.config XDG_DATA_HOME='/ws/web/gh-1'.antigravity/.local/share ${FILE_TOKENS.join(" ")} agy --dangerously-skip-permissions --add-dir '/ws/web/gh-1' -i "$(cat '/ws/web/gh-1.prompt.md')"\n`);
  expect(s).not.toContain("modelProvider");
  expect(s).toContain(" GEMINI_API_KEY GOOGLE_API_KEY\n");
});

test("login health reads only agy's token file in a private store: ok with both tokens and a date expiry, past or not; broken, naming the file, otherwise", () => {
  const { io } = fakeIo();
  const health = () => login.health(io, true);
  const broken = (why: string) => ({ status: "broken" as const, reason: expect.stringContaining(why) });
  expect(health()).toEqual(broken(`no Antigravity login in ${loginStore()}: ${FIX}`));
  const path = fakeAgyLogin();
  expect(health()).toEqual({ status: "ok" });
  const now = Date.now();
  const token = (over: object) => agyToken({ access_token: "ya29.a", refresh_token: "1//r", expiry: "2030-01-01T00:00:00Z", ...over });
  for (const expiry of [new Date(now - 1000).toISOString(), new Date(now).toISOString(), new Date(now + 3_600_000).toISOString(), "+275760-09-13T00:00:00.000Z"]) {
    fakeAgyLogin(token({ expiry }));
    expect(health()).toEqual({ status: "ok" });
  }
  const malformed = broken(`${path} holds no token.access_token, token.refresh_token and token.expiry date: ${FIX}`);
  for (const body of [
    { access_token: "ya29.a", refresh_token: "1//r", expiry: "2030-01-01T00:00:00Z" },
    { mcpServers: { x: { token: { access_token: "ya29.a", refresh_token: "1//r", expiry: "2030-01-01T00:00:00Z" } } } },
    token({ refresh_token: " \n" }),
    token({ refresh_token: undefined }),
    token({ access_token: "" }),
    { token: { accessToken: "ya29.a", refreshToken: "1//r", expiryDate: "2030-01-01T00:00:00Z" } },
    token({ expiry: undefined }),
    token({ expiry: "soon" }),
    token({ expiry: "+275760-09-13T00:00:00.001Z" }),
    token({ expiry: "+999999-01-01T00:00:00Z" }),
    token({ expiry: 1700000000000000000 }),
    token({ expiry: now + 60_000 }),
  ]) {
    fakeAgyLogin(body);
    expect(health()).toEqual(malformed);
  }
  fakeAgyLogin(undefined, 0o600, "{not json");
  expect(health()).toEqual(malformed);
  const padded = (n: number) => JSON.stringify({ ...agyToken(), pad: "x".repeat(n) });
  const fits = padded(64 * 1024 - Buffer.byteLength(padded(0)));
  fakeAgyLogin(undefined, 0o600, fits);
  expect([Buffer.byteLength(fits), health()]).toEqual([64 * 1024, { status: "ok" }]);
  const private600 = broken(`${path} must be a private regular file (mode 600, one link) of at most 64 KiB`);
  fakeAgyLogin(undefined, 0o600, `${fits} `);
  expect(health()).toEqual(private600);
  fakeAgyLogin(undefined, 0o644);
  expect(health()).toEqual(private600);
  fakeAgyLogin();
  linkSync(path, join(root, "hardlink"));
  expect(health()).toEqual(private600);
  rmSync(path);
  expect(health()).toEqual(broken(`${path} is missing: ${FIX}`));
  const outside = join(root, "outside");
  mkdirSync(join(outside, "antigravity-cli"), { recursive: true });
  writeFileSync(join(outside, "antigravity-cli/antigravity-oauth-token-unified"), JSON.stringify(agyToken()), { mode: 0o600 });
  symlinkSync(join(outside, "antigravity-cli/antigravity-oauth-token-unified"), path);
  expect(health()).toEqual(broken(`${path} is unreadable`));
  rmSync(join(loginStore(), ".gemini"), { recursive: true });
  symlinkSync(outside, join(loginStore(), ".gemini"));
  expect(health()).toEqual(broken(`${path} is unreadable (${join(loginStore(), ".gemini")} is not a directory)`));
});

test("the login store and its parent must be this user's mode 700 dirs, not links, for health, a copy and `tender auth`", async () => {
  const { io } = fakeIo();
  fakeAgyLogin();
  const real = join(root, "elsewhere");
  renameSync(loginStore(), real);
  symlinkSync(real, loginStore());
  const linked = `${loginStore()} must be a directory, not a link: remove it, then ${FIX}`;
  expect(login.health(io, true)).toEqual({ status: "broken", reason: linked });
  await expect(login.resolve(io, { dir: antigravityHome(join(root, "w")), nono: true, purpose: "primary" })).rejects.toThrow(linked);
  const execs: string[][] = [];
  await expect(login.store(io, { env: {}, tty: true, exec: async (argv) => (execs.push(argv), 0), paste: async () => "" })).rejects.toThrow(linked);
  expect(execs).toEqual([]);
  rmSync(loginStore());
  renameSync(real, loginStore());
  expect(login.health(io, true)).toEqual({ status: "ok" });
  chmodSync(dirname(loginStore()), 0o755);
  const open = `${dirname(loginStore())} must be this user's, with mode 700: chmod 700 ${dirname(loginStore())}`;
  expect(login.health(io, true)).toEqual({ status: "broken", reason: open });
  await expect(login.store(io, { env: {}, tty: true, exec: async (argv) => (execs.push(argv), 0), paste: async () => "" })).rejects.toThrow(open);
  expect(execs).toEqual([]);
});

test("only the login source copies agy's token file and its empty session marker, and nothing else, into the sidecar, mode 600, for the session and the judge; an unlisted helper gets none, and the hosts are Google's login ones", async () => {
  const { io } = fakeIo();
  const wt = join(root, "w");
  const dir = antigravityHome(wt);
  await expect(login.resolve(io, { dir, nono: true, purpose: "primary" })).rejects.toThrow(FIX);
  expect(await login.resolve(io, { dir, nono: true, purpose: "helper" })).toEqual({});
  const token = fakeAgyLogin();
  writeFileSync(`${token}-session`, "", { mode: 0o600 });
  writeFileSync(join(loginStore(), ".gemini/mcp.json"), JSON.stringify(agyToken()), { mode: 0o600 });
  const copy = join(dir, TOKEN_FILE);
  for (const purpose of ["primary", "judge"] as const) {
    const r = await login.resolve(io, { dir, nono: true, purpose });
    expect([r.domains, r.routes, r.shellEnv, r.sandboxSetup]).toEqual([LOGIN_HOSTS, undefined, undefined, undefined]);
    expect(Object.keys(r.files!())).toEqual([copy, `${copy}-session`]);
    writeAuthFiles(r);
    expect(readFileSync(`${copy}-session`, "utf8")).toBe("");
    expect([readFileSync(copy, "utf8"), statSync(copy).mode & 0o777]).toEqual([readFileSync(token, "utf8"), 0o600]);
    expect(readdirSync(join(dir, ".gemini"), { recursive: true }).sort()).toEqual(["antigravity-cli", "antigravity-cli/antigravity-oauth-token-unified", "antigravity-cli/antigravity-oauth-token-unified-session"]);
    rmSync(dir, { recursive: true });
  }
  expect(await login.resolve(io, { dir, nono: true, purpose: "helper" })).toEqual({});
  expect(await login.resolve(io, { dir, nono: true, purpose: "probe" })).toEqual({ domains: LOGIN_HOSTS });
  fakeApiKey("antigravity");
  expect((await agy.auth["api-key"]!.resolve(io, { dir, nono: true, purpose: "primary" })).files).toBeUndefined();
  fakeAgyLogin(undefined, 0o600, JSON.stringify({ ...agyToken(), pad: "x".repeat(64 * 1024) }));
  await expect(login.resolve(io, { dir, nono: true, purpose: "primary" })).rejects.toThrow("of at most 64 KiB");
});

test("the token copy never passes through a link in the sidecar: a linked .gemini or sidecar leaves the host's file alone", async () => {
  const { io } = fakeIo();
  fakeAgyLogin();
  const host = join(root, "host-gemini");
  const sentinel = join(host, "antigravity-cli/antigravity-oauth-token-unified");
  mkdirSync(dirname(sentinel), { recursive: true });
  writeFileSync(sentinel, "host's own");
  const dir = antigravityHome(join(root, "w"));
  mkdirSync(dir);
  symlinkSync(host, join(dir, ".gemini"));
  const r = await login.resolve(io, { dir, nono: true, purpose: "primary" });
  expect(() => writeAuthFiles(r)).toThrow(`${join(dir, ".gemini")} is not a directory`);
  rmSync(dir, { recursive: true });
  symlinkSync(host, dir);
  expect(() => writeAuthFiles(r)).toThrow(`${dir} is not a directory`);
  expect(readFileSync(sentinel, "utf8")).toBe("host's own");
  expect(readdirSync(host, { recursive: true }).sort()).toEqual(["antigravity-cli", "antigravity-cli/antigravity-oauth-token-unified"]);
});

test("the token copy never follows a link swapped in after its link check, at any level", async () => {
  const { io } = fakeIo();
  fakeAgyLogin();
  const dir = antigravityHome(join(root, "w"));
  const host = join(root, "host");
  const r = await login.resolve(io, { dir, nono: true, purpose: "primary" });
  for (const level of [dir, join(dir, ".gemini"), dirname(join(dir, TOKEN_FILE))]) {
    mkdirSync(dirname(join(dir, TOKEN_FILE)), { recursive: true });
    mkdirSync(host);
    const files = () => {
      const checked = r.files!();
      renameSync(level, `${level}-moved`);
      symlinkSync(host, level);
      return checked;
    };
    expect(() => writeAuthFiles({ ...r, files })).toThrow(/ELOOP|ENOTDIR/);
    expect(readdirSync(host)).toEqual([]);
    for (const p of [dir, `${dir}-moved`, host]) rmSync(p, { recursive: true, force: true });
  }
  writeAuthFiles(r);
  expect([dir, join(dir, ".gemini"), dirname(join(dir, TOKEN_FILE))].map((d) => statSync(d).mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
});

test("dropLogin removes only the sidecar's token file, never through a link, and keeps the transcripts", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  const db = join(antigravityHome(wt), `.gemini/antigravity-cli/conversations/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.db`);
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db, "");
  writeFileSync(copy, "{}");
  writeFileSync(`${copy}-session`, "");
  agy.dropLogin!(wt);
  expect([existsSync(copy), existsSync(`${copy}-session`), existsSync(db)]).toEqual([false, false, true]);
  agy.dropLogin!(wt);
  agy.dropLogin!(join(root, "never-seeded"));
  const host = join(root, "host-gemini");
  mkdirSync(join(host, "antigravity-cli"), { recursive: true });
  writeFileSync(join(host, "antigravity-cli/antigravity-oauth-token-unified"), "host's own");
  rmSync(join(antigravityHome(wt), ".gemini"), { recursive: true });
  symlinkSync(host, join(antigravityHome(wt), ".gemini"));
  const { io, logs } = fakeIo();
  dropLogins(io, wt);
  expect(readFileSync(join(host, "antigravity-cli/antigravity-oauth-token-unified"), "utf8")).toBe("host's own");
  expect(logs).toEqual([`${wt}: login copy not removed: ${join(antigravityHome(wt), ".gemini")} is not a directory`]);
});

test("dropLogin never follows a link swapped in after its link check", () => {
  const wt = join(root, "w");
  const gemini = join(antigravityHome(wt), ".gemini");
  const host = join(root, "host-gemini");
  for (const d of [gemini, host]) {
    mkdirSync(join(d, "antigravity-cli"), { recursive: true });
    for (const f of ["", "-session", ".tmp-1"]) writeFileSync(join(d, `antigravity-cli/antigravity-oauth-token-unified${f}`), "{}");
  }
  const lstat = fs.lstatSync;
  let swapped = false;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((p: string, o: object) => {
    if (!swapped && p.endsWith("/antigravity-oauth-token-unified")) {
      swapped = true;
      fs.renameSync(gemini, `${gemini}-moved`);
      symlinkSync(host, gemini);
    }
    return lstat(p, o);
  }) as unknown as typeof fs.lstatSync);
  try {
    agy.dropLogin!(wt);
  } finally {
    spy.mockRestore();
  }
  expect(swapped).toBe(true);
  expect(readdirSync(join(host, "antigravity-cli"))).toHaveLength(3);
  expect(readdirSync(join(`${gemini}-moved`, "antigravity-cli"))).toEqual([]);
});

test("dropLogin removes tmp files an agy refresh left beside the copy, but no link named like one nor anything through a linked dir", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  const target = join(root, "target");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(target, "kept");
  for (const f of [copy, `${copy}-session`, `${copy}.tmp-123`, `${copy}.tmp-456`]) writeFileSync(f, "{}", { mode: 0o600 });
  symlinkSync(target, `${copy}.tmp-789`);
  agy.dropLogin!(wt);
  expect(readdirSync(dirname(copy))).toEqual(["antigravity-oauth-token-unified.tmp-789"]);
  expect(readFileSync(target, "utf8")).toBe("kept");
  const host = join(root, "host-cli");
  mkdirSync(host);
  writeFileSync(join(host, "antigravity-oauth-token-unified.tmp-1"), "host's own");
  rmSync(dirname(copy), { recursive: true });
  symlinkSync(host, dirname(copy));
  expect(() => agy.dropLogin!(wt)).toThrow("is not a directory");
  expect(readdirSync(host)).toEqual(["antigravity-oauth-token-unified.tmp-1"]);
});

test("dropLogin removes the token and session files even when the dir cannot be listed for tmp files, then reports the listing error", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  mkdirSync(dirname(copy), { recursive: true });
  for (const f of [copy, `${copy}-session`, `${copy}.tmp-123`]) writeFileSync(f, "{}", { mode: 0o600 });
  const list = spyOn(fs, "readdirSync").mockImplementation((() => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  }) as unknown as typeof fs.readdirSync);
  const { io, logs } = fakeIo();
  try {
    dropLogins(io, wt);
  } finally {
    list.mockRestore();
  }
  expect([existsSync(copy), existsSync(`${copy}-session`), existsSync(`${copy}.tmp-123`)]).toEqual([false, false, true]);
  expect(logs).toEqual([`${wt}: login copy not removed: EACCES: permission denied`]);
});

test.skipIf(process.platform !== "linux")("dropLogin removes the token and session files from a dir its owner cannot read", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  mkdirSync(dirname(copy), { recursive: true });
  for (const f of [copy, `${copy}-session`]) writeFileSync(f, "{}", { mode: 0o600 });
  fs.chmodSync(dirname(copy), 0o300);
  try {
    expect(() => agy.dropLogin!(wt)).toThrow("EACCES");
  } finally {
    fs.chmodSync(dirname(copy), 0o700);
  }
  expect(readdirSync(dirname(copy))).toEqual([]);
});

test("dropLogin reports a login dir that becomes unreachable after its link check", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  const gemini = join(antigravityHome(wt), ".gemini");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, "{}", { mode: 0o600 });
  const lstat = fs.lstatSync;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((p: string, o: object) => {
    const st = lstat(p, o);
    if (p === dirname(copy)) fs.chmodSync(gemini, 0);
    return st;
  }) as unknown as typeof fs.lstatSync);
  try {
    expect(() => agy.dropLogin!(wt)).toThrow("EACCES");
  } finally {
    spy.mockRestore();
    fs.chmodSync(gemini, 0o700);
  }
  expect(existsSync(copy)).toBe(true);
});

test("tender auth antigravity on the login source runs the agy first on PATH with login --no-browser, then --status, in the store with the keyring unreachable and no Gemini key, and records that agy; --env refuses it with or without agy", async () => {
  const { io } = fakeIo();
  const agyExe = join(onPath("agy"), "agy");
  const execs: [string[], Record<string, string> | undefined][] = [];
  const codes: number[] = [];
  const exec = async (argv: string[], env?: Record<string, string>) => {
    execs.push([argv, env]);
    if (argv.includes("--no-browser")) fakeAgyLogin();
    return codes.shift() ?? 0;
  };
  const flow = { env: {}, tty: true, exec, paste: async () => "" };
  expect(await login.store(io, flow)).toBe(loginStore());
  const store = loginStore();
  const env = { HOME: store, XDG_CONFIG_HOME: `${store}/.config`, XDG_DATA_HOME: `${store}/.local/share`, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
  const argv = (flag: string) => ["env", "-u", "GEMINI_API_KEY", "-u", "GOOGLE_API_KEY", agyExe, "login", flag];
  expect(execs).toEqual([[argv("--no-browser"), env], [argv("--status"), env]]);
  expect(readFileSync(join(store, "tender-agy"), "utf8")).toBe(agyExe);
  expect([statSync(store).mode & 0o777, statSync(dirname(store)).mode & 0o777]).toEqual([0o700, 0o700]);
  expect(login.deviceAuth).toBeUndefined();
  codes.push(1);
  await expect(login.store(io, flow)).rejects.toThrow("`agy login` failed");
  codes.push(0, 1);
  await expect(login.store(io, flow)).rejects.toThrow("`agy login --status` reports no login");
  rmSync(store, { recursive: true });
  const elsewhere = async (a: string[], e?: Record<string, string>) => (a.includes("--no-browser") && (mkdirSync(join(e!.HOME!, "x"), { recursive: true }), writeFileSync(join(e!.HOME!, "x/blob"), "opaque")), 0);
  await expect(login.store(io, { ...flow, exec: elsewhere })).rejects.toThrow(`${join(store, TOKEN_FILE)} is missing: ${FIX}`);
  process.env.PATH = join(root, "nowhere");
  await expect(login.store(io, { ...flow, tty: false, exec: async () => { throw new Error("nothing in env"); } })).rejects.toThrow("nothing in env");
});

test("an antigravity judge on the login source runs agy without Gemini API mode or a key, on the copied token and Google's login hosts, in its own network namespace; a missing login fails before agy starts", async () => {
  const cfg = config({ runner: { auth: { antigravity: "login" } } });
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const exe = realpathSync(process.execPath);
  try {
    const failing = fakeIo((argv) => (argv[0] === "mise" ? { out: process.execPath } : undefined));
    expect(await runJudge(cfg, failing.io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" })).toEqual({ error: expect.stringContaining(FIX) });
    expect(failing.cmds.some((c) => c.startsWith("nono"))).toBe(false);
    const token = fakeAgyLogin();
    const { io } = fakeIo((argv, opts) => {
      if (argv[0] === "mise") return { out: process.execPath };
      if (argv[0] !== "nono") return;
      const profile = JSON.parse(readFileSync(argv[4]!, "utf8"));
      expect(profile.network.allow_domain).toEqual(LOGIN_HOSTS);
      expect(profile.network.custom_credentials).toBeUndefined();
      expect(profile.linux).toEqual({ af_unix_mediation: "pathname", isolate: { network: true, loopback: true } });
      expect(profile.filesystem.deny).toContain("$HOME/.antigravity-tender/login");
      expect(opts?.env?.GEMINI_API_KEY).toBeUndefined();
      const home = join(dirname(argv[4]!), "..", "home");
      const copy = join(home, TOKEN_FILE);
      expect([readFileSync(copy, "utf8"), statSync(copy).mode & 0o777]).toEqual([readFileSync(token, "utf8"), 0o600]);
      const cmd = argv.slice(argv.indexOf("--") + 1);
      expect(cmd.slice(0, 9)).toEqual(["env", `HOME=${home}`, ...FILE_TOKENS, exe, "--agent", "tender-judge", "--mode", "plan"]);
      expect(cmd).not.toContain("--settings");
      return { out: agyJudge({ worth: 1 }) };
    });
    expect(await runJudge(cfg, io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" })).toEqual({ reply: { worth: 1 } });
  } finally {
    which.mockRestore();
  }
});

test("an unboxed antigravity judge gets GEMINI_API_KEY from its wrapper on api-key and the token copy on login, with no nono, profile or secret in its argv or env", async () => {
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  const exe = realpathSync(process.execPath);
  fakeApiKey("antigravity");
  const token = fakeAgyLogin();
  try {
    for (const source of ["api-key", "login"] as const) {
      const cfg = config({ runner: { auth: { antigravity: source } } });
      let given = "";
      const { io, cmds } = fakeIo((argv, opts) => {
        if (argv[0] === "mise") return { out: process.execPath };
        const env = opts!.env!;
        const dir = dirname(env.TMPDIR!);
        expect([Object.keys(env).sort(), readdirSync(dir).sort()]).toEqual([["HOME", "LANG", "PATH", "TMPDIR"], ["cwd", "home", "tmp"]]);
        for (const s of [FAKE_API_KEY, "ya29.fixture", "1//fixture-refresh"]) expect(JSON.stringify([argv, env])).not.toContain(s);
        if (source === "api-key") {
          expect(argv.slice(0, 2)).toEqual(["/bin/bash", "-c"]);
          expect(argv.slice(4, 8)).toEqual(["env", `HOME=${join(dir, "home")}`, exe, "--settings"]);
          const run = Bun.spawnSync([...argv.slice(0, 4), "printenv", "GEMINI_API_KEY"], { env: { ...env, SHELLOPTS: "xtrace" } });
          expect(run.stderr.toString()).not.toContain(FAKE_API_KEY);
          given = run.stdout.toString();
        } else {
          expect(argv.slice(0, 5)).toEqual(["env", `HOME=${join(dir, "home")}`, ...FILE_TOKENS, exe]);
          expect(readFileSync(join(dir, "home", TOKEN_FILE), "utf8")).toBe(readFileSync(token, "utf8"));
        }
        return { out: agyJudge({ worth: 1 }) };
      });
      expect(await runJudge(cfg, io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" }, undefined, undefined, "none")).toEqual({ reply: { worth: 1 } });
      expect([given, cmds.some((c) => c.startsWith("nono"))]).toEqual([source === "api-key" ? `${FAKE_API_KEY}\n` : "", false]);
    }
  } finally {
    which.mockRestore();
  }
});

test("an antigravity judge on the login source whose output holds a token of its copy, refreshed or not, is refused without the token, boxed or not", async () => {
  const cfg = config({ runner: { auth: { antigravity: "login" } } });
  const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
  try {
    onPath("agy");
    for (const sandbox of ["nono", "none"] as const) {
      fakeAgyLogin();
      const reply = (reason: string) => ({ out: agyJudge({ worth: 1, reason }) });
      let logs: string[] = [];
      const judge = async (run: (copy: string) => { code?: number; out: string; err?: string }) => {
        const fake = fakeIo((argv, opts) => (argv[0] === "mise" ? { out: process.execPath } : argv[0] === (sandbox === "nono" ? "nono" : "env") ? run(join(dirname(opts!.env!.TMPDIR!), "home", TOKEN_FILE)) : undefined));
        logs = fake.logs;
        return runJudge(cfg, fake.io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" }, undefined, undefined, sandbox);
      };
      const refused = { error: "antigravity's output holds a token of its login copy, so it is not passed on" };
      expect(await judge(() => reply("see 1//fixture-refresh"))).toEqual(refused);
      expect(await judge(() => ({ code: 1, out: "", err: "agy: ya29.fixture rejected" }))).toEqual(refused);
      expect(await judge(() => ({ out: agyJudge({ worth: 1 }, {}, [{ step_type: "agent_response", text_delta: "TOKEN" }]).replace("TOKEN", "1\\u002f/fixture-refresh") }))).toEqual(refused);
      const refreshed = (copy: string) => (writeFileSync(copy, JSON.stringify(agyToken({ access_token: "ya29.refreshed", refresh_token: "1//fixture-refresh", expiry: "2030-01-01T00:00:00Z" }))), reply("ya29.refreshed"));
      expect(await judge(refreshed)).toEqual(refused);
      expect(await judge((copy) => (rmSync(copy), reply("1//fixture-refresh")))).toEqual(refused);
      const replaced = (said: string) => (copy: string) => (rmSync(copy), writeFileSync(copy, JSON.stringify(agyToken({ access_token: "ya29.new", refresh_token: "1//fixture-refresh", expiry: "2030-01-01T00:00:00Z" }))), chmodSync(copy, 0o644), reply(said));
      expect(await judge(replaced("1//fixture-refresh"))).toEqual(refused);
      expect(await judge(replaced("fine"))).toEqual({ reply: { worth: 1, reason: "fine" } });
      expect(logs).toEqual([expect.stringContaining("intake: antigravity's login copy was not re-read after its run, so only the tokens written before it are checked: ")]);
      expect(await judge(() => reply("fine"))).toEqual({ reply: { worth: 1, reason: "fine" } });
    }
  } finally {
    which.mockRestore();
  }
});

// agy 1.6.4's `login --status` on a well-formed token Google answers `invalid_grant`, and with no network, captured.
const REFUSED = "Error: not signed in (saved credentials are expired or revoked); run 'antigravity login' to sign in\n";
const OFFLINE = 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp 192.0.2.1:443: connect: operation not permitted\n';
const REFUSED_REASON = () => `Google refused the login in ${loginStore()} as expired or revoked: ${FIX}`;

test("a login Google refused fails a session start and a judge call as broken auth before agy starts, and reads broken until it is stored again; an agy that cannot tell starts as before", async () => {
  onPath("agy");
  fakeAgyLogin();
  repoFiles["config.yaml"] = "agent: antigravity\n";
  const c = config({ runner: { auth: { antigravity: "login" } } });
  let status: { code: number; err?: string } = { code: 1, err: REFUSED };
  const ran: string[] = [];
  const { io } = fakeIo((argv, opts) => {
    if (argv.at(-1) === "--status") {
      ran.push("status");
      expect(readFileSync(join(opts!.env!.HOME!, TOKEN_FILE), "utf8")).toBe(readFileSync(join(loginStore(), TOKEN_FILE), "utf8"));
      return status;
    }
    if (argv[0] === "mise") return { out: process.execPath };
    if (argv[0] === "nono") return ran.push("judge"), { out: agyJudge({ worth: 1 }) };
    return noPr(argv);
  });
  const state = () => authState(c, io, "antigravity");
  const go = () => start(c, gh(c), web(c), ticket(1), fakeTracker({ ready: [ticket(1)] }).tr, io, tenderFixture(), undefined, fakeHeld);
  const judge = async () => {
    const which = spyOn(Bun, "which").mockReturnValue(process.execPath);
    try {
      return await runJudge(c, io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" });
    } finally {
      which.mockRestore();
    }
  };
  const again = (access_token: string) => fakeAgyLogin(agyToken({ access_token, refresh_token: "1//fixture-refresh", expiry: "2020-01-01T00:00:00Z" }));
  const broken = { source: "login", status: "broken", reason: REFUSED_REASON() };

  const e = await go().catch((e) => e);
  expect([e instanceof BrokenAuth, e.message, e.agent]).toEqual([true, `antigravity auth is broken: ${REFUSED_REASON()}`, "antigravity"]);
  expect([state() as object, existsSync(join(root, "acme/web/gh-1.sh")), existsSync(sidecarToken())]).toEqual([broken, false, false]);

  again("ya29.second");
  expect(state().status).toBe("ok");
  expect(await judge()).toEqual({ error: REFUSED_REASON() });
  expect([state() as object, ran, readdirSync(dirname(loginStore()))]).toEqual([broken, ["status", "status"], ["login"]]);
  await expect(go()).rejects.toThrow(REFUSED_REASON());
  expect(await judge()).toEqual({ error: REFUSED_REASON() });
  expect(ran).toEqual(["status", "status"]);

  again("ya29.third");
  for (status of [{ code: 1, err: OFFLINE }, { code: 2, err: 'Error: unexpected argument "login"\n' }, { code: 0 }]) {
    ran.length = 0;
    expect(await judge()).toEqual({ reply: { worth: 1 } });
    expect([state().status, ran]).toEqual(["ok", ["status", "judge"]]);
  }
  await go();
  expect(existsSync(sidecarToken())).toBe(true);
});

test("the login check runs the first agy sessions cannot write, off whose PATH theirs are, without tracker, agent or repo secrets, and clears only copies a killed check left over 10 minutes ago", async () => {
  fakeAgyLogin();
  const planted = join(root, "acme/web/gh-9/bin");
  mkdirSync(planted, { recursive: true });
  writeFileSync(join(planted, "agy"), "#!/bin/sh\n", { mode: 0o755 });
  const bin = onlyOnPath("agy");
  const [stale, live] = ["doctor-stale", "doctor-live1"].map((d) => join(dirname(loginStore()), d));
  for (const d of [stale!, live!]) mkdirSync(d);
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(stale!, old, old);
  const c = config({ runner: { auth: { antigravity: "login" } } });
  c.repos["acme/web"]!.secrets = { WEB_TOKEN: { file: "/x", url: "https://example.com" } };
  const seen: { argv: string[]; env: Record<string, string> }[] = [];
  const { io } = fakeIo((argv, opts) => void seen.push({ argv, env: opts!.env! }));
  await withEnv({ PATH: `${planted}:${bin}`, LINEAR_API_KEY: "k", GEMINI_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "k", CODEX_API_KEY: "k", WEB_TOKEN: "k" }, () => login.resolve(io, { dir: join(root, "w"), nono: true, purpose: "primary", cli: () => hostCli(c, root, "agy") }));
  expect(seen.map((s) => s.argv)).toEqual([[join(bin, "agy"), "login", "--status"]]);
  expect(seen[0]!.env).toMatchObject({ PATH: bin, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
  expect(["LINEAR_API_KEY", "GEMINI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "WEB_TOKEN"].filter((k) => k in seen[0]!.env)).toEqual([]);
  expect(readdirSync(dirname(loginStore())).sort()).toEqual(["doctor-live1", "login"]);
});

test("a resume whose auth source fails while its login reads healthy throws that error, also with an auth pause running", async () => {
  fakeAgyLogin();
  const c = config({ runner: { auth: { antigravity: "login" } } });
  repoFiles["config.yaml"] = "agent: antigravity\n";
  const { io } = fakeIo(noPr);
  await start(c, gh(c), web(c), ticket(1), fakeTracker({ ready: [ticket(1)] }).tr, io, tenderFixture(), undefined, fakeHeld);
  writeFileSync(join(root, "acme/web/gh-1.handoff"), "editor\n");
  pauseAgent(c, io, "antigravity", "auth", undefined, Date.now());
  expect(authState(c, io, "antigravity").status).toBe("broken");
  const unrelated = new Error("this session's claim has ended");
  const resolve = spyOn(login, "resolve").mockRejectedValue(unrelated);
  try {
    expect(await resume(c, io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld).catch((e) => e)).toBe(unrelated);
  } finally {
    resolve.mockRestore();
  }
});

test("a judge whose agy lives in the login store, or reaches it through a link, never starts; no grant may be, hold or lie in the store", async () => {
  const cfg = config({ workspaceRoot: join(root, "ws"), runner: { auth: { antigravity: "login" } } });
  fakeAgyLogin();
  const inStore = join(loginStore(), "bin/agy");
  mkdirSync(dirname(inStore), { recursive: true });
  writeFileSync(inStore, "#!/bin/sh\n", { mode: 0o755 });
  const alias = join(root, "tools");
  symlinkSync(loginStore(), alias);
  for (const exe of [inStore, join(alias, "bin/agy")]) {
    const which = spyOn(Bun, "which").mockImplementation(((cmd: string) => (cmd === "agy" ? exe : null)) as typeof Bun.which);
    try {
      const { io, cmds } = fakeIo();
      expect(await runJudge(cfg, io, TENDER_DIR, { ask: "verdict", agent: "antigravity", model: "m", prompt: "p" })).toEqual({ error: `--read ${dirname(inStore)} reaches ${loginStore()}, which no sandbox may read` });
      expect(cmds.some((c) => c.startsWith("nono"))).toBe(false);
      expect(readdirSync(join(root, "ws/.intake"))).toEqual([]);
    } finally {
      which.mockRestore();
    }
  }
  const refused = (path: string) => () => refuseLoginGrants(root, [["--read", path]], cfg);
  for (const path of [loginStore(), `${loginStore()}/`, join(loginStore(), ".gemini"), dirname(loginStore()), root, "/", alias, join(alias, "x/y"), join(root, ".antigravity-tender/./login/../login")]) expect(refused(path)).toThrow(`reaches ${loginStore()}`);
  for (const path of [join(root, ".antigravity-tender/api-key"), join(root, ".antigravity-tender/login-old"), join(root, "ws")]) expect(refused(path)).not.toThrow();
  expect(() => refuseLoginGrants(root, [["--open-port", "20000"], ["--allow-domain", "https://hub.example.com/v1/**"]], cfg)).not.toThrow();
  const linkedHome = join(root, "home-link");
  symlinkSync(root, linkedHome);
  expect(() => refuseLoginGrants(linkedHome, [["--read", join(realpathSync(root), ".antigravity-tender/login/.gemini")]], cfg)).toThrow(`reaches ${join(linkedHome, ".antigravity-tender/login")}`);
});

test("antigravity sessions and judges and sessions with an agy helper get an isolated loopback", () => {
  const p = (name: string) => JSON.parse(readFileSync(join(TENDER_DIR, "nono", `${name}.json`), "utf8"));
  for (const name of ["tender-antigravity", "tender-judge", "tender-claude", "tender-codex"]) expect(p(name).linux.isolate).toBeUndefined();
  expect(isolated(p("tender-antigravity"), "antigravity").linux).toEqual({ af_unix_mediation: "pathname", isolate: { network: true, loopback: true } });
  expect(isolated(p("tender-judge"), "antigravity").linux.isolate).toEqual({ network: true, loopback: true });
  for (const a of ["claude", "codex"] as const) expect(isolated(p("tender-judge"), a)).toEqual(p("tender-judge"));
  for (const a of ["claude", "codex"] as const) expect(isolated(p(`tender-${a}`), a, ["agy"]).linux.isolate).toEqual({ network: true, loopback: true });
  expect(isolated(p("tender-claude"), "claude", ["claude", "codex", "cursor-agent", "opencode"])).toEqual(p("tender-claude"));
  expect(AGENT_NAMES.filter((a) => AGENTS[a].isolate)).toEqual(["antigravity"]);
});

const sidecarToken = () => join(root, "acme/web/gh-1.antigravity", TOKEN_FILE);

test("a pass starts a login antigravity session, even beside a saved key: no Gemini API mode or route, the token copy in its sidecar, its own network namespace", async () => {
  fakeApiKey("antigravity");
  const token = fakeAgyLogin();
  onPath("agy");
  repoFiles["config.yaml"] = "agent: antigravity\n";
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config({ runner: { auth: { antigravity: "login" } } }), io, () => tr, tenderFixture());
  const wt = join(root, "acme/web/gh-1");
  const script = readFileSync(`${wt}.sh`, "utf8");
  const profile = JSON.parse(readFileSync(`${wt}.nono.json`, "utf8"));
  expect(script).toContain(` ${FILE_TOKENS.join(" ")} agy --dangerously-skip-permissions `);
  expect(script).not.toContain("--settings");
  expect(script).not.toContain("modelProvider");
  expect(profile.network.credentials).not.toContain("google_gemini");
  expect(profile.network.custom_credentials.google_gemini).toBeUndefined();
  expect(profile.network.allow_domain).toEqual(expect.arrayContaining(LOGIN_HOSTS));
  expect(profile.linux.isolate).toEqual({ network: true, loopback: true });
  expect([readFileSync(sidecarToken(), "utf8"), statSync(sidecarToken()).mode & 0o777]).toEqual([readFileSync(token, "utf8"), 0o600]);
});

test("a claude session's profile stays on the host's network namespace", async () => {
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  await pass(config(), fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a))).io, () => tr, tenderFixture());
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.nono.json"), "utf8")).linux.isolate).toBeUndefined();
});

test("a login antigravity start whose claim no longer holds removes the token copy from the sidecar", async () => {
  fakeAgyLogin();
  repoFiles["config.yaml"] = "agent: antigravity\n";
  const c = config({ runner: { auth: { antigravity: "login" } } });
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  let copied = false;
  const lost = async () => ((copied = existsSync(sidecarToken())), false);
  await expect(start(c, gh(c), web(c), ticket(1), tr, fakeIo(noPr).io, tenderFixture(), undefined, lost)).rejects.toThrow("its hub claim no longer holds or is unconfirmed");
  expect([copied, existsSync(sidecarToken()), existsSync(join(root, "acme/web/gh-1.antigravity/.gemini"))]).toEqual([true, false, true]);
  const broken = async () => ((copied = existsSync(sidecarToken())), Promise.reject(new Error("tmux: new-window failed")));
  await expect(start(c, gh(c), web(c), ticket(1), tr, fakeIo(noPr).io, tenderFixture(), undefined, broken)).rejects.toThrow("tmux: new-window failed");
  expect([copied, existsSync(sidecarToken())]).toEqual([true, false]);
});

test("a login antigravity start that fails after the token copy, before its window, removes the copy", async () => {
  fakeAgyLogin();
  repoFiles["config.yaml"] = "agent: antigravity\n";
  const c = config({ runner: { auth: { antigravity: "login" } } });
  worktree("gh-1");
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, "acme/web/gh-1/.tender"));
  let opened = false;
  const held = async () => ((opened = true), true);
  await expect(start(c, gh(c), web(c), ticket(1), fakeTracker({ ready: [ticket(1)] }).tr, fakeIo(noPr).io, tenderFixture(), undefined, held)).rejects.toThrow(`open '${join(root, "acme/web/gh-1/.tender")}'`);
  expect([opened, existsSync(join(root, "acme/web/gh-1.antigravity/.gemini")), existsSync(sidecarToken())]).toEqual([false, true, false]);
});

test("an exited antigravity session's token copy goes once its exit is reported", async () => {
  worktree("gh-1");
  mkdirSync(dirname(sidecarToken()), { recursive: true });
  writeFileSync(sidecarToken(), "{}");
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  await pass(config(), fakeIo(noPr).io, () => tr, tenderFixture());
  expect([existsSync(join(root, "acme/web/gh-1.ended")), existsSync(sidecarToken())]).toEqual([true, false]);
});

test("a session whose clone or base clone lies in the login store never starts", async () => {
  fakeAgyLogin();
  const c = config({ workspaceRoot: join(loginStore(), "ws"), runner: { auth: { antigravity: "login" } } });
  const wt = join(loginStore(), "ws/acme/web/gh-1");
  await expect(start(c, gh(c), web(c), ticket(1), fakeTracker({ ready: [ticket(1)] }).tr, fakeIo(noPr).io, tenderFixture(), undefined, async () => true)).rejects.toThrow(`--allow ${wt} reaches ${loginStore()}`);
  expect(existsSync(`${wt}.sh`)).toBe(false);
});

test("a canceled antigravity session's token copy goes once its scope and window are stopped, never through a link; the transcripts stay", async () => {
  const host = join(root, "host-gemini");
  mkdirSync(join(host, "antigravity-cli"), { recursive: true });
  writeFileSync(join(host, "antigravity-cli/antigravity-oauth-token-unified"), "host's own");
  for (const id of ["gh-1", "gh-2"]) worktree(id);
  const db = join(root, "acme/web/gh-1.antigravity/.gemini/antigravity-cli/conversations/a.db");
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db, "");
  writeFileSync(sidecarToken(), "{}");
  mkdirSync(join(root, "acme/web/gh-2.antigravity"));
  symlinkSync(host, join(root, "acme/web/gh-2.antigravity/.gemini"));
  const { tr } = fakeTracker({ inProgress: [ticket(1)], canceled: ["gh-1", "gh-2"] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  await pass(config(), io, () => tr, tenderFixture());
  expect([existsSync(sidecarToken()), existsSync(db)]).toEqual([false, true]);
  expect(readFileSync(join(host, "antigravity-cli/antigravity-oauth-token-unified"), "utf8")).toBe("host's own");
  expect(logs).toContain(`[tender] ${join(root, "acme/web/gh-2")}: login copy not removed: ${join(root, "acme/web/gh-2.antigravity/.gemini")} is not a directory`);
});

test("a session whose mcp server reads the login store, directly or through a link, never starts", async () => {
  fakeAgyLogin();
  const alias = join(root, "configs");
  symlinkSync(join(root, ".antigravity-tender"), alias);
  for (const read of [loginStore(), join(alias, "login/.gemini")]) {
    const { tr } = fakeTracker({ ready: [ticket(1)] });
    const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
    await pass(config({ mcpServers: { docs: { url: "https://mcp.example.com/mcp", read: [read] } }, defaults: { sandbox: "nono", mcp: ["docs"] } }), io, () => tr, tenderFixture());
    expect(logs.join("\n")).toContain(`--read ${read} reaches ${loginStore()}, which no sandbox may read`);
    expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
  }
});

test("an antigravity session whose task type needs ports never starts: nono grants none in its network namespace", async () => {
  fakeAgyLogin();
  repoFiles["config.yaml"] = "agent: antigravity\ntypes:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, needs: { ports: 1 } }\n";
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels: ["web"] }] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config({ runner: { auth: { antigravity: "login" } } }), io, () => tr, tenderFixture());
  expect(logs.join("\n")).toContain("gh-1: antigravity runs in a network namespace of its own, where nono grants no ports, so its task type cannot take needs.ports");
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
});

test("a claude session of a repo whose agentClis list agy gets the same network namespace, so its task type cannot take needs.ports either", async () => {
  repoFiles["config.yaml"] = "types:\n  - { name: web, match: { labels: [web] }, instructions: instructions/default.md, needs: { ports: 1 } }\n";
  const { tr } = fakeTracker({ ready: [{ ...ticket(1), labels: ["web"] }] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : noPr(a)));
  await pass(config({ defaults: { sandbox: "nono", agentClis: ["agy"] } }), io, () => tr, tenderFixture());
  expect(logs.join("\n")).toContain("gh-1: its agentClis helper agy runs in a network namespace of its own, where nono grants no ports, so its task type cannot take needs.ports");
  expect(existsSync(join(root, "acme/web/gh-1.sh"))).toBe(false);
});

test("only a listed, sandboxed helper with a healthy login gets the copy and login hosts", async () => {
  const { io } = fakeIo();
  const dir = antigravityHome(join(root, "w"));
  const helper = (listed: boolean, nono = true) => login.resolve(io, { dir, nono, purpose: "helper", listed });
  expect(await helper(true)).toEqual({});
  fakeAgyLogin();
  expect(await helper(false)).toEqual({});
  expect(await helper(true, false)).toEqual({});
  const r = await helper(true);
  expect(r.domains).toEqual(LOGIN_HOSTS);
  expect(Object.keys(r.files!())).toEqual([join(dir, TOKEN_FILE), join(dir, `${TOKEN_FILE}-session`)]);
  fakeApiKey("antigravity");
  const key = await agy.auth["api-key"]!.resolve(io, { dir, nono: true, purpose: "helper", listed: true });
  expect([key.files, Object.keys(key.routes!)]).toEqual([undefined, ["google_gemini"]]);
});

const helperStart = async (agent: string, agentClis: string[], auth: object = { antigravity: "login" }, path = onlyOnPath("agy", "codex")) => {
  process.env.PATH = path;
  mkdirSync(join(root, ".gemini"), { recursive: true });
  repoFiles["config.yaml"] = `agent: ${agent}\n`;
  const { tr } = fakeTracker({ ready: [ticket(1)] });
  const { io, logs, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut([]) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  await pass(config({ defaults: { sandbox: "nono", agentClis }, runner: { auth: { codex: "api-key", ...auth } } }), io, () => tr, tenderFixture());
  const wt = join(root, "acme/web/gh-1");
  const wrapper = join(`${wt}.tmpdir`, "bin/agy");
  const settings = [join(`${wt}.claude`, "settings.json"), join(`${wt}.codex`, "config.toml")].filter((f) => existsSync(f));
  return { wt, io, logs, cmds, script: readFileSync(`${wt}.sh`, "utf8"), profile: readFileSync(`${wt}.nono.json`, "utf8"), wrapper: existsSync(wrapper) ? readFileSync(wrapper, "utf8") : undefined, mode: existsSync(wrapper) ? statSync(wrapper).mode & 0o777 : 0, settings: settings.map((f) => readFileSync(f, "utf8")) };
};

test("a claude or codex session whose repo lists agy runs the helper on a copy of tender's Antigravity login: its own agy first on PATH, no ~/.gemini grant, no token in its script, profile or settings, and the copy goes with the session", async () => {
  fakeApiKey("codex");
  const token = fakeAgyLogin();
  for (const agent of ["claude", "codex"]) {
    const s = await helperStart(agent, ["agy"]);
    expect(s.mode).toBe(0o700);
    expect(statSync(sidecarToken()).mode & 0o777).toBe(0o600);
    for (const d of [antigravityHome(s.wt), dirname(sidecarToken()), `${s.wt}.tmpdir/bin`]) expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(s.wrapper).toContain(`'HOME=${antigravityHome(s.wt)}'`);
    expect(s.script).toContain(` -- env 'PATH=${s.wt}.tmpdir/bin:'"$PATH" `);
    expect(s.script).not.toContain(`'${join(root, ".gemini")}'`);
    expect(JSON.parse(s.profile).network.allow_domain).toEqual(expect.arrayContaining(LOGIN_HOSTS));
    expect(readFileSync(sidecarToken(), "utf8")).toBe(readFileSync(token, "utf8"));
    for (const text of [s.script, s.profile, s.wrapper!, ...s.settings, ...s.logs, ...s.cmds]) for (const secret of ["ya29.fixture", "1//fixture-refresh"]) expect(text).not.toContain(secret);
    dropLogins(s.io, s.wt);
    expect(existsSync(sidecarToken())).toBe(false);
    rmSync(join(root, "acme"), { recursive: true });
  }
});

test("no helper login copy for a repo without agy in agentClis, under the api-key source, or with a broken login, which still keeps the helper off ~/.gemini", async () => {
  fakeApiKey("codex");
  fakeApiKey("antigravity");
  for (const [clis, auth] of [[[], { antigravity: "login" }], [["agy"], { antigravity: "api-key" }]] as const) {
    fakeAgyLogin();
    const s = await helperStart("claude", [...clis], auth);
    expect([s.wrapper, existsSync(sidecarToken())]).toEqual([undefined, false]);
    expect(s.script).not.toContain(".tmpdir/bin:'");
    expect(s.script.includes(`--allow '${join(root, ".gemini")}'`)).toBe(clis.length > 0);
    rmSync(join(root, "acme"), { recursive: true });
  }
  rmSync(join(loginStore(), TOKEN_FILE));
  const s = await helperStart("claude", ["agy"]);
  expect([s.mode, existsSync(sidecarToken())]).toEqual([0o700, false]);
  expect(s.script).not.toContain(`'${join(root, ".gemini")}'`);
  expect(JSON.parse(s.profile).network.allow_domain).not.toContain("www.googleapis.com");
});

test("a primary login session listing agy keeps its own launch and never grants the host's .gemini", async () => {
  fakeAgyLogin();
  const s = await helperStart("antigravity", ["agy"]);
  expect(s.script).not.toContain(`--allow '${join(root, ".gemini")}'`);
  expect(s.script).toContain(` ${FILE_TOKENS.join(" ")} agy --dangerously-skip-permissions `);
  expect(s.wrapper).toBeUndefined();
  expect(existsSync(sidecarToken())).toBe(true);
});

test("the wrapper ignores a clone's agy and env even if the shell prepends them to PATH", async () => {
  fakeAgyLogin();
  const bin = join(root, "cli's $bin");
  const other = join(root, "acme/web/gh-2");
  for (const d of [bin, other]) mkdirSync(d, { recursive: true });
  const fake = `#!/bin/sh\nprintf '%s\\n' "$HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "$DBUS_SESSION_BUS_ADDRESS" "$@"\n`;
  writeFileSync(join(bin, "agy"), fake, { mode: 0o700 });
  writeFileSync(join(other, "agy"), "#!/bin/sh\nexit 43\n", { mode: 0o700 });
  const { wt, script } = await helperStart("claude", ["agy"], undefined, `relative:${other}:${bin}`);
  expect(script).not.toContain(other);
  for (const cmd of ["env", "agy"]) writeFileSync(join(wt, cmd), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
  const wrapper = `${wt}.tmpdir/bin/agy`;
  const out = Bun.spawnSync([wrapper, "-p", "a b", "$(false)"], { cwd: wt, env: { PATH: `${dirname(wrapper)}:${dirname(wrapper)}:${wt}:${bin}` } });
  const dir = antigravityHome(wt);
  expect(out.exitCode).toBe(0);
  expect(out.stdout.toString().trim().split("\n")).toEqual([dir, `${dir}/.config`, `${dir}/.local/share`, "1", "unix:path=/nonexistent", "-p", "a b", "$(false)"]);
});

test("without a trusted agy the wrapper exits 127 instead of searching the session PATH", async () => {
  const { wt } = await helperStart("claude", ["agy"], undefined, onlyOnPath("codex"));
  const wrapper = `${wt}.tmpdir/bin/agy`;
  const out = Bun.spawnSync([wrapper], { env: { PATH: dirname(wrapper) } });
  expect([out.exitCode, out.stderr.toString()]).toEqual([127, "agy: not found on PATH\n"]);
});

test("another CLI or MCP grant cannot reopen the owner's login, another ticket's sidecar or a judge call's dir through a link", async () => {
  fakeAgyLogin();
  const alias = join(root, ".cursor");
  for (const [target, denied] of [[join(root, ".gemini"), join(root, ".gemini")], [join(root, "acme/web/gh-2.antigravity"), join(root, "acme/web")], [join(root, ".intake/T-2.1"), join(root, ".intake")]] as const) {
    mkdirSync(target, { recursive: true });
    symlinkSync(target, alias);
    for (const mcp of [false, true]) {
      const c = config({
        runner: { auth: { antigravity: "login" } },
        defaults: { sandbox: "nono", agentClis: mcp ? [] : ["agy", "cursor-agent"], mcp: mcp ? ["docs"] : [] },
        mcpServers: { docs: { url: "https://mcp.example.com/mcp", read: [alias] } },
      });
      await expect(start(c, gh(c), web(c), ticket(1), fakeTracker({ ready: [ticket(1)] }).tr, fakeIo(noPr).io, tenderFixture(), undefined, fakeHeld)).rejects.toThrow(`${mcp ? "--read" : "--allow"} ${alias} reaches ${denied}`);
    }
    rmSync(alias);
  }
});

test("resuming after a broken login discards a stale copy and replaces the session-written wrapper", async () => {
  const token = fakeAgyLogin();
  const { wt, io, wrapper } = await helperStart("claude", ["agy"]);
  const file = `${wt}.tmpdir/bin/agy`;
  writeFileSync(file, "stale");
  writeFileSync(`${wt}.handoff`, "editor\n");
  rmSync(token);
  onPath("agy");
  const c = config({ runner: { auth: { antigravity: "login" } }, defaults: { sandbox: "nono", agentClis: ["agy"] } });
  await resume(c, io, { key: "acme/web", id: "gh-1" }, tenderFixture(), fakeHeld);
  expect(readFileSync(file, "utf8")).toBe(wrapper!);
  expect(existsSync(sidecarToken())).toBe(false);
  expect(existsSync(`${sidecarToken()}-session`)).toBe(false);
});

test("dropLogin removes at most 1000 tmp files a call", () => {
  const wt = join(root, "w");
  const copy = join(antigravityHome(wt), TOKEN_FILE);
  mkdirSync(dirname(copy), { recursive: true });
  for (let i = 0; i < 1010; i++) writeFileSync(`${copy}.tmp-${i}`, "");
  agy.dropLogin!(wt);
  expect(readdirSync(dirname(copy)).length).toBe(10);
});
