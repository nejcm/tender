import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { AGENT_NAMES, AGENTS, agentSecrets, authTodos, optedIn } from "../src/agents";
import { antigravityHome } from "../src/agents/antigravity";
import { parseRepoConfig, type Entry } from "../src/config/repo-config";
import { startsCheck } from "../src/doctor";
import { SPECS } from "../src/intake-protocol";
import { serviceJob } from "../src/service";
import { agentLogins } from "../src/ui/status";
import { runJudge } from "../src/session/intake";
import { launcher, nonoAuthProfile, scopeUnit } from "../src/session/launcher";
import { TENDER_DIR } from "../src/util";
import { config, FAKE_API_KEY, fakeApiKey, fakeIo, root, useTempRoot, web } from "./helpers";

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
const onlyOnPath = (...names: string[]) => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const n of names) writeFileSync(join(bin, n), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = bin;
  return bin;
};

test("antigravity's node hooks: config/hooks.json, SessionStart and SessionEnd without a timeout, the additionalContext reply per event, no native address", () => {
  const cmd = "cd / && exec '/bin/tender' hook antigravity --config '/x/tender.json'";
  const group = [{ hooks: [{ type: "command", command: cmd }] }];
  expect(agy.hooks.file).toBe("config/hooks.json");
  expect(agy.hooks.install!(cmd)).toEqual({ SessionStart: group, SessionEnd: group });
  expect(JSON.parse(agy.hooks.print(cmd))).toEqual({ hooks: { SessionStart: group, SessionEnd: group } });
  for (const event of ["SessionStart", "SessionEnd", "Stop"]) expect(agy.hooks.reply(event, "hi")).toEqual({ hookSpecificOutput: { hookEventName: event, additionalContext: "hi" } });
  expect(agy.hooks.address).toBeUndefined();
  expect(agy.deliverer).toBeUndefined();
});

test("antigravity launches agy interactively with HOME set to its sidecar, --model and --effort only when given", () => {
  expect(agy.launch("'/ws/a'", prompt, true, { model: "gemini-4-neon-high", effort: "xhigh" })).toEqual([
    "export CODEX_HOME='/ws/a'.codex CLAUDE_CONFIG_DIR='/ws/a'.claude CLAUDE_CODE_TMPDIR='/ws/a'.tmpdir",
    ["env", "HOME='/ws/a'.antigravity", "XDG_CONFIG_HOME='/ws/a'.antigravity/.config", "XDG_DATA_HOME='/ws/a'.antigravity/.local/share", "agy", "--dangerously-skip-permissions", "--add-dir", "'/ws/a'", "--model", "'gemini-4-neon-high'", "--effort", "'xhigh'", "-i", prompt],
  ]);
  expect(agy.launch("'/ws/a'", prompt, false)).toEqual(["export CODEX_HOME='/ws/a'.codex", ["env", "HOME='/ws/a'.antigravity", "XDG_CONFIG_HOME='/ws/a'.antigravity/.config", "XDG_DATA_HOME='/ws/a'.antigravity/.local/share", "agy", "--dangerously-skip-permissions", "--add-dir", "'/ws/a'", "-i", prompt]]);
});

test("antigravity keeps its config under the sidecar's .gemini, takes efforts low to xhigh, and resumes with agy", () => {
  expect(agy.binary).toBe("agy");
  expect(agy.optIn).toBe(true);
  expect(agy.home("/ws/a")).toBe("/ws/a.antigravity");
  expect(antigravityHome("/ws/a")).toBe("/ws/a.antigravity");
  expect(agy.store("/ws/a")).toEqual(["/ws/a.antigravity/.gemini", "antigravity-cli/conversations"]);
  expect(agy.userHome({ HOME: "/elsewhere" }, "/home/u")).toBe("/home/u/.gemini");
  expect(agy.efforts).toEqual(["low", "medium", "high", "xhigh"]);
  expect(agy.envPrefixes).toEqual(["GEMINI", "ANTIGRAVITY", "AGY"]);
  expect(agy.transcriptId.exec("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e.db")?.[1]).toBe("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e");
  expect(agy.transcriptId.exec("x/0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e.db")).toBeNull();
  expect(agy.resume("0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e", "go")).toEqual(["agy", "--resume", "0b8e4d7a-1c2f-4a3b-9d8e-7f6a5b4c3d2e"]);
  expect(agy.resume(undefined, "go")).toEqual(["agy", "-i", "go"]);
  expect(agy.transcripts("/ws/a", root)).toEqual([]);
  expect([agy.events({ type: "assistant" }), agy.say({ type: "assistant" })]).toEqual([[], ""]);
});

test("transcripts lists only the regular .db files directly in the conversations dir, never through a symlink; live state is unknown", async () => {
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
});

test("a nono launcher runs env HOME=<sidecar> agy inside the sandbox, after the CODEX_HOME export", () => {
  const c = config();
  const s = launcher({ ...web(c), agent: "antigravity", model: "gemini-4-neon-high", effort: "high" }, "/ws/web/gh-1", "/ws/web/gh-1.prompt.md", scopeUnit(c, "acme/web", "gh-1"), "/tender", "/b/bun");
  const env = "export CODEX_HOME='/ws/web/gh-1'.codex CLAUDE_CONFIG_DIR='/ws/web/gh-1'.claude CLAUDE_CODE_TMPDIR='/ws/web/gh-1'.tmpdir\n";
  expect(s).toContain(env);
  expect(s).toContain(`--profile '/tender/nono/tender-antigravity.json' `);
  expect(s).toContain(`--allow '/ws/web/gh-1.antigravity' `);
  const run = ` -- env HOME='/ws/web/gh-1'.antigravity XDG_CONFIG_HOME='/ws/web/gh-1'.antigravity/.config XDG_DATA_HOME='/ws/web/gh-1'.antigravity/.local/share agy --dangerously-skip-permissions --add-dir '/ws/web/gh-1' --model 'gemini-4-neon-high' --effort 'high' -i "$(cat '/ws/web/gh-1.prompt.md')"\n`;
  expect(s).toEndWith(run);
  expect(s.indexOf(env)).toBeLessThan(s.indexOf("nono run "));
  expect(s.slice(0, s.indexOf("nono run "))).not.toMatch(/(^|\s)HOME=/);
  expect(s).toContain("unset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_MINTED CLAUDE_CODE_OAUTH_TOKEN_EXPIRES ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY\n");
});

test("seed makes a fresh private .gemini when the session runs agy or is sandboxed, and only logs under dry run", () => {
  const wt = join(root, "gh-1");
  const home = antigravityHome(wt);
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "stale"), "x");
  const { io, logs } = fakeIo();
  agy.seed(io, wt, wt, { primary: true, nono: false });
  expect(readdirSync(home, { recursive: true })).toEqual([".gemini"]);
  expect([statSync(home).mode & 0o777, statSync(join(home, ".gemini")).mode & 0o777]).toEqual([0o700, 0o700]);
  agy.seed(io, join(root, "gh-2"), wt, { primary: false, nono: true });
  expect(readdirSync(antigravityHome(join(root, "gh-2")))).toEqual([".gemini"]);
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

test("seed links the host's mise, git and gh config into the sidecar where the host has them, never agy's own login", () => {
  const host = join(root, "host");
  for (const d of [".config/mise", ".config/gh", ".config/antigravity", ".local/share/mise", ".gemini"]) mkdirSync(join(host, d), { recursive: true });
  writeFileSync(join(host, ".gitconfig"), "[user]\n");
  writeFileSync(join(host, ".config/mise/config.toml"), "[tools]\n");
  const wt = join(root, "gh-1");
  agy.seed({ ...fakeIo().io, home: host }, wt, wt, { primary: true, nono: true });
  const home = antigravityHome(wt);
  const links = [".config/mise", ".config/gh", ".local/share/mise", ".gitconfig"];
  expect(links.map((p) => readlinkSync(join(home, p)))).toEqual(links.map((p) => join(host, p)));
  expect(readdirSync(join(home, ".config")).sort()).toEqual(["gh", "mise"]);
  expect(readdirSync(join(home, ".gemini"))).toEqual([]);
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

test("tender.json takes runner.auth.antigravity api-key and hub.judge.agent antigravity; the session env drops its keys", () => {
  expect(config({ runner: { auth: { antigravity: "api-key" } } }).agentAuth).toEqual({ antigravity: "api-key" });
  expect(() => config({ runner: { auth: { antigravity: "login" } } })).toThrow("runner.auth.antigravity: api-key");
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
      expect(network.credentials).toEqual(["gemini"]);
      expect(network.custom_credentials.gemini).toMatchObject({ credential_key: `file://${key}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key" });
      expect(opts?.env?.HOME).toBe(root);
      expect(opts?.env?.GEMINI_API_KEY).toBeUndefined();
      expect(profile + JSON.stringify(opts?.env)).not.toContain(FAKE_API_KEY);
      const [shell, flag, setup, label, ...cmd] = argv.slice(argv.indexOf("--") + 1);
      expect(cmd.slice(0, 7)).toEqual(["env", `HOME=${join(dirname(argv[4]!), "..", "home")}`, exe, "--mode", "plan", "--output-format", "json"]);
      expect(cmd.at(-2)).toBe("-p");
      expect(cmd.at(-1)).toStartWith(SPECS.verdict.system);
      expect(cmd.at(-1)).toEndWith("\n\np");
      const phantom = "1234567890abcdef".repeat(4);
      const boot = (k: string) => Bun.spawnSync([shell!, flag!, setup!, label!, "/bin/true"], { env: { ...opts?.env, GEMINI_API_KEY: k, NONO_PROXY_TOKEN: phantom } }).exitCode;
      expect([boot(phantom), boot(FAKE_API_KEY)]).toEqual([0, 1]);
      return { out: JSON.stringify({ status: "SUCCESS", response: '{"worth":1}' }) };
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
  expect(p.network.credentials).toEqual(["github", "github_git", "gemini"]);
  expect(p.network.custom_credentials.gemini).toMatchObject({ credential_key: `file://${key}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key" });
  const profile = (name: string) => JSON.parse(readFileSync(join(TENDER_DIR, "nono", `${name}.json`), "utf8"));
  for (const name of ["tender-claude", "tender-codex", "tender-antigravity"]) {
    expect(profile(name).filesystem.deny).toContain("$HOME/.antigravity-tender/api-key");
    expect(JSON.stringify(profile(name).filesystem)).not.toContain(".gemini");
  }
  expect({ ...profile("tender-antigravity"), meta: undefined }).toEqual({ ...profile("tender-codex"), meta: undefined });
});

test("hub.judge.agent opts antigravity in as runner.auth does; another judge agent does not", () => {
  const judged = (agent: string) => config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent, model: "m" } } });
  expect(AGENT_NAMES.filter((a) => optedIn(config(), a))).toEqual(["claude", "codex"]);
  expect(AGENT_NAMES.filter((a) => optedIn(config({ runner: { auth: { antigravity: "api-key" } } }), a))).toEqual([...AGENT_NAMES]);
  expect(AGENT_NAMES.filter((a) => optedIn(judged("antigravity"), a))).toEqual([...AGENT_NAMES]);
  expect(AGENT_NAMES.filter((a) => optedIn(judged("codex"), a))).toEqual(["claude", "codex"]);
});
