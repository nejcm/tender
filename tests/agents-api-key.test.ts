import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, type AgentName } from "../src/agents";
import { authCommand } from "../src/agents/agent";
import { apiKey } from "../src/agents/api-key";
import { keyWarnings } from "../src/config/config";
import { quote } from "../src/util";
import { BARE, config, FAKE_API_KEY, fakeApiKey, fakeIo, root, src, useTempRoot } from "./helpers";

useTempRoot();

test("a shared API-key source serves a private file only through a nono route", async () => {
  const source = apiKey("example", "provider-key", {
    upstream: "https://api.example.com/v1",
    env_var: "EXAMPLE_API_KEY",
    inject_header: "x-api-key",
    credential_format: "{}",
    endpoint_rules: [{ method: "GET", path: "/v1/models" }],
  });
  const io = fakeIo().io;
  const path = join(root, "provider-key");
  const target = { dir: join(root, "session"), nono: true, purpose: "primary" } as const;
  expect(source.health(io, true).status).toBe("broken");
  await expect(source.resolve(io, target)).rejects.toThrow("private, non-empty API key file");
  expect(await source.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  expect(await source.resolve(io, { ...target, purpose: "probe" })).toEqual({ domains: ["api.example.com"] });
  writeFileSync(path, "example-key", { mode: 0o600 });
  expect(source.health(io, true)).toEqual({ status: "ok" });
  expect(await source.resolve(io, target)).toEqual({
    domains: ["api.example.com"],
    routes: { example: { upstream: "https://api.example.com/v1", env_var: "EXAMPLE_API_KEY", inject_header: "x-api-key", credential_format: "{}", credential_key: `file://${path}`, endpoint_rules: [{ method: "GET", path: "/v1/models" }] } },
  });
  expect(source.health(io, false)).toEqual({ status: "ok" });
  chmodSync(path, 0o644);
  expect(source.health(io, true).status).toBe("broken");
  chmodSync(path, 0o600);
  const alias = join(root, "alias");
  linkSync(path, alias);
  expect(source.health(io, true).status).toBe("broken");
  rmSync(path);
  symlinkSync(alias, path);
  expect(source.health(io, true).status).toBe("broken");
  rmSync(path);
  writeFileSync(path, "  \n", { mode: 0o600 });
  expect(source.health(io, true).status).toBe("broken");
});

test("runner auth accepts only listed sources, api-key on any lane", () => {
  expect(config({ runner: { auth: { claude: "api-key", codex: "login" } } }).agentAuth).toEqual({ claude: "api-key", codex: "login" });
  expect(() => config({ runner: { auth: { codex: "hub" } } })).toThrow("runner.auth: hub needs runner.hub");
  expect(() => config({ runner: { auth: { codex: "nope" } } })).toThrow("runner.auth.codex: login | hub | api-key");
  expect(() => config({ runner: { auth: { other: "login" } } })).toThrow("runner.auth.other: unknown agent");
  const bare = config({ ...BARE, runner: { ...BARE.runner, auth: { codex: "api-key" } }, defaults: { sandbox: "none" } });
  expect(bare.agentAuth).toEqual({ codex: "api-key" });
  expect(keyWarnings(bare, new Map([["acme/web", new Set(["codex"] as const)]]))).toEqual(['WARN codex api-key: sandbox "none" sessions (acme/web) see the real key']);
  expect(keyWarnings(bare, new Map([["acme/web", new Set(["claude"] as const)]]))).toEqual([]);
  expect(keyWarnings(config({ runner: { auth: { codex: "api-key" } } }), new Map([["acme/web", new Set(["codex"] as const)]]))).toEqual([]);
});

test("keyWarnings goes by each agent's selected source, so Antigravity's default api-key warns on a none repo without runner.auth", () => {
  const bare = config({ ...BARE, defaults: { sandbox: "none" } });
  expect(bare.agentAuth).toBeUndefined();
  const uses = new Map([["acme/web", new Set(["claude", "codex", "antigravity"] as const)]]);
  expect(keyWarnings(bare, uses)).toEqual(['WARN antigravity api-key: sandbox "none" sessions (acme/web) see the real key']);
  expect(keyWarnings(bare, new Map([["acme/web", new Set(["claude"] as const)]]))).toEqual([]);
  expect(keyWarnings(config({ runner: { auth: { antigravity: "api-key" } } }), uses)).toEqual([]);
  expect(keyWarnings({ ...bare, agentAuth: { antigravity: "login" } }, uses)).toEqual([]);
});

test("keyWarnings warns when the judge's api-key reaches a none repo's unboxed judge call that no session there already gets", () => {
  const repos = ["web", "api", "docs", "box"].map((n) => ({ name: `acme/${n}`, path: join(root, `src-${n}`), sandbox: n === "box" ? "nono" : "none" }));
  const hub = { intake: { enabled: ["acme/web:scan", "acme/api:scan", "acme/box:scan"] }, judge: { agent: "antigravity" as AgentName, model: "gemini" } };
  const judged = config({ repos, hub });
  const line = (repos: string) => `WARN antigravity api-key: the judge's calls for sandbox "none" repos (${repos}) see the real key`;
  const sessions = 'WARN antigravity api-key: sandbox "none" sessions (acme/web) see the real key';
  expect(keyWarnings(judged, new Map())).toEqual([line("acme/web, acme/api, acme/docs")]);
  expect(keyWarnings(judged, new Map<string, Set<AgentName>>([["acme/web", new Set(["antigravity"])], ["acme/api", new Set(["claude"])]]))).toEqual([sessions, line("acme/api, acme/docs")]);
  expect(keyWarnings(config({ repos, hub: { ...hub, judge: { ...hub.judge, guardrails: true } } }), new Map())).toEqual([line("acme/web, acme/api, acme/docs")]);
  expect(keyWarnings(config({ repos, hub: { ...hub, sources: [src({ tracker: "linear", team: "ENG" })] } }), new Map())).toEqual([line("acme/web, acme/api")]);
  expect(keyWarnings(config({ repos, hub, runner: { auth: { antigravity: "login" } } }), new Map())).toEqual([]);
  expect(keyWarnings(config({ repos, hub, runner: undefined }), new Map())).toEqual([]);
  expect(keyWarnings(config({ repos, hub: { ...hub, judge: { ...hub.judge, agent: "claude" } } }), new Map())).toEqual([]);
  expect(keyWarnings(config({ repos, hub: { ...hub, judge: { ...hub.judge, agent: "claude" } }, runner: { auth: { claude: "api-key" } } }), new Map())).toEqual(['WARN claude api-key: the judge\'s calls for sandbox "none" repos (acme/web, acme/api, acme/docs) see the real key']);
  expect(keyWarnings({ ...judged, agentAuth: { codex: "hub" } }, new Map())).toEqual([]);
  expect(keyWarnings({ ...judged, accept: { routedOnly: true } }, new Map())).toEqual([]);
});

test("keyWarnings goes by a remote hub's judge when this config has no hub.judge, and by its own when it has one", () => {
  const repos = ["web", "api", "docs"].map((n) => ({ name: `acme/${n}`, path: join(root, `src-${n}`), sandbox: "none" }));
  const remote = config({ repos, runner: { hub: "https://hub.example", token: `file:${join(root, "runner.token")}`, auth: { claude: "api-key" } } });
  const judge = { agent: "claude", repos: ["ACME/web", "acme/docs", "acme/other"] };
  const line = 'WARN claude api-key: the judge\'s calls for sandbox "none" repos (acme/web, acme/docs) see the real key';
  expect(keyWarnings(remote, new Map())).toEqual([]);
  expect(keyWarnings(remote, new Map(), judge)).toEqual([line]);
  expect(keyWarnings(remote, new Map(), { ...judge, agent: "codex" })).toEqual([]);
  expect(keyWarnings({ ...remote, agentAuth: { ...remote.agentAuth, codex: "hub" } }, new Map(), judge)).toEqual([]);
  const own = config({ repos, hub: { intake: { enabled: ["acme/api:scan"] }, judge: { agent: "claude" as AgentName, model: "sonnet" } }, runner: { auth: { claude: "api-key" } } });
  expect(keyWarnings(own, new Map(), judge)).toEqual(['WARN claude api-key: the judge\'s calls for sandbox "none" repos (acme/web, acme/api, acme/docs) see the real key']);
});

test("a shared API-key source stores its env var or a pasted key as a private file, replacing a link", async () => {
  const source = apiKey("example", "dir/provider-key", { upstream: "https://api.example.com/v1", env_var: "EXAMPLE_API_KEY", credential_format: "{}" });
  const io = fakeIo().io;
  const path = join(root, "dir/provider-key");
  const flow = (env: Record<string, string>, pasted = "") => ({ env, tty: false, exec: async () => 0, paste: async () => pasted });
  expect(await source.store(io, flow({ EXAMPLE_API_KEY: "env-key" }))).toBe(path);
  expect(source.health(io, true)).toEqual({ status: "ok" });
  expect(statSync(join(root, "dir")).mode & 0o777).toBe(0o700);
  rmSync(path);
  writeFileSync(join(root, "elsewhere"), "old");
  symlinkSync(join(root, "elsewhere"), path);
  await source.store(io, flow({}, " pasted-key\n"));
  expect([readFileSync(path, "utf8"), readFileSync(join(root, "elsewhere"), "utf8")]).toEqual(["pasted-key", "old"]);
  expect(source.health(io, true)).toEqual({ status: "ok" });
  await expect(source.store(io, flow({}, ""))).rejects.toThrow("one line of printable characters");
});

test("unsandboxed, an API-key source gives the primary and the judge the key's export, the judge only its own setup, never the session's, and a helper or probe nothing; the judge reports the key for its output check", async () => {
  const io = fakeIo().io;
  const target = { dir: join(root, "j"), nono: false, purpose: "judge" } as const;
  const generic = (setup?: { session: string; judge?: string }) => apiKey("example", "provider-key", { upstream: "https://api.example.com", env_var: "EXAMPLE_API_KEY" }, setup);
  writeFileSync(join(root, "provider-key"), "example-key", { mode: 0o600 });
  for (const agent of ["claude", "codex", "antigravity"] as const) fakeApiKey(agent);
  const sources = [
    [generic({ session: "S", judge: "J" }), "S", "J"],
    [generic({ session: "S" }), "S", undefined],
    [generic(), undefined, undefined],
    [AGENTS.claude.auth["api-key"]!, expect.stringContaining(".claude.json"), undefined],
    [AGENTS.claude.auth.token!, undefined, undefined],
    [AGENTS.codex.auth["api-key"]!, expect.stringContaining("auth.json"), expect.stringContaining("auth.json")],
    [AGENTS.antigravity.auth["api-key"]!, ":", ":"],
  ] as const;
  for (const [source, session, judge] of sources) {
    const primary = await source.resolve(io, { ...target, purpose: "primary" });
    const judged = await source.resolve(io, target);
    expect([primary.sandboxSetup, primary.tokens, judged]).toEqual([session, undefined, { shellEnv: primary.shellEnv, ...(judge && { sandboxSetup: judge }), tokens: expect.any(Function) }]);
    expect(judged.tokens!()).toEqual([readFileSync(join(root, source.file!), "utf8").replace(/[\r\n]+$/, "")]);
    expect(primary.shellEnv).toStartWith("{ set +x; } 2>/dev/null\n");
    for (const purpose of ["helper", "probe"] as const) expect(await source.resolve(io, { ...target, purpose })).toEqual({});
  }
});

test("an unsandboxed judge's key is read once, so a file gone after that read still leaves its output check; a file grown past 4 KiB after its stat is refused", async () => {
  const io = fakeIo().io;
  const path = fakeApiKey("claude");
  const source = AGENTS.claude.auth["api-key"]!;
  const real = fs.openSync;
  let opens = 0;
  const open = spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: never[]) => {
    if (p === path && opens++) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return (real as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof fs.openSync);
  try {
    const judged = await source.resolve(io, { dir: join(root, "j"), nono: false, purpose: "judge" });
    expect([opens, judged.tokens!()]).toEqual([1, [FAKE_API_KEY]]);
  } finally {
    open.mockRestore();
  }
  writeFileSync(path, "a".repeat(64 * 1024), { mode: 0o600 });
  const realStat = fs.fstatSync;
  const stat = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => Object.assign(realStat(fd), { size: 10 })) as typeof fs.fstatSync);
  const read = spyOn(fs, "readSync");
  try {
    expect(source.health(io, false).status).toBe("broken");
    expect(read.mock.calls.map((c) => (c as unknown[])[3])).toEqual([4097]);
  } finally {
    stat.mockRestore();
    read.mockRestore();
  }
});

test("authCommand runs a source's shellEnv only when asked, before its setup; a resolution without one gets the same command either way", () => {
  const argv = ["claude", "-p", "x"];
  expect(authCommand([{ shellEnv: "export A=1\n" }], argv)).toEqual(argv);
  expect(authCommand([{ shellEnv: "export A=1\n", sandboxSetup: "setup" }], argv, undefined, true)).toEqual(["/bin/bash", "-c", 'set +x\nexport A=1\nsetup\nexec "$@"', "tender-auth", ...argv]);
  expect(authCommand([{ shellEnv: "export A=1\n" }], argv, undefined, true)).toEqual(["/bin/bash", "-c", 'set +x\nexport A=1\n\nexec "$@"', "tender-auth", ...argv]);
  for (const auth of [[{ sandboxSetup: "setup" }], [{ domains: ["x"] }]]) expect(authCommand(auth, argv, quote, true)).toEqual(authCommand(auth, argv, quote));
});

test("an unsandboxed primary session's script exports the key from its private file; Codex also gets its auth.json", async () => {
  const io = fakeIo().io;
  const dir = join(root, "c");
  mkdirSync(dir);
  const target = { dir, nono: false, purpose: "primary" } as const;
  const path = fakeApiKey("codex");
  const auth = await AGENTS.codex.auth["api-key"]!.resolve(io, target);
  expect(await AGENTS.codex.auth["api-key"]!.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  const run = () => {
    const script = `${auth.shellEnv}exec ${authCommand([auth], ["printenv", "OPENAI_API_KEY"], quote).join(" ")}`;
    return Bun.spawnSync(["/bin/bash", "-c", script], { env: { PATH: "/usr/bin:/bin", CODEX_HOME: dir, SHELLOPTS: "xtrace" } });
  };
  const ok = run();
  expect([ok.exitCode, ok.stdout.toString()]).toEqual([0, `${FAKE_API_KEY}\n`]);
  expect(ok.stderr.toString()).not.toContain(FAKE_API_KEY);
  expect(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: FAKE_API_KEY });
  expect(statSync(join(dir, "auth.json")).mode & 0o777).toBe(0o600);
  rmSync(join(dir, "auth.json"));
  chmodSync(path, 0o700);
  expect([AGENTS.codex.auth["api-key"]!.health(io, false).status, run().exitCode]).toEqual(["ok", 0]);
  rmSync(join(dir, "auth.json"));
  chmodSync(path, 0o644);
  const bad = run();
  expect([bad.exitCode, bad.stdout.toString(), bad.stderr.toString()]).toEqual([1, "", `${path} must be a private API key file (chmod 600) of A-Za-z0-9._~+/=:@%?&,#;-\n`]);
  expect(existsSync(join(dir, "auth.json"))).toBe(false);
  chmodSync(path, 0o600);
  writeFileSync(path, 'sk-"x\\');
  expect([AGENTS.codex.auth["api-key"]!.health(io, false).status, run().exitCode]).toEqual(["broken", 1]);
  expect(existsSync(join(dir, "auth.json"))).toBe(false);
  const flow = { env: { OPENAI_API_KEY: 'sk-"x' }, tty: false, exec: async () => 0, paste: async () => "" };
  await expect(AGENTS.codex.auth["api-key"]!.store(io, flow)).rejects.toThrow("one line of printable characters (A-Za-z0-9._~+/=:@%?&,#;-)");
  expect(readFileSync(path, "utf8")).toBe('sk-"x\\');
  writeFileSync(path, `${FAKE_API_KEY}\r\n\r\n`);
  const crlf = run();
  expect([AGENTS.codex.auth["api-key"]!.health(io, false).status, crlf.exitCode, crlf.stdout.toString()]).toEqual(["ok", 0, `${FAKE_API_KEY}\n`]);
  rmSync(join(dir, "auth.json"));
  writeFileSync(path, ` ${FAKE_API_KEY}`);
  expect([AGENTS.codex.auth["api-key"]!.health(io, false).status, run().exitCode]).toEqual(["broken", 1]);
  writeFileSync(path, FAKE_API_KEY);
  chmodSync(path, 0o4600);
  expect([AGENTS.codex.auth["api-key"]!.health(io, false).status, run().exitCode]).toEqual(["broken", 1]);
  rmSync(path);
  expect(run().exitCode).toBe(1);
});

test("an unsandboxed primary Antigravity session's script exports GEMINI_API_KEY from its private file and runs a no-op setup", async () => {
  const io = fakeIo().io;
  const target = { dir: join(root, "a"), nono: false, purpose: "primary" } as const;
  const source = AGENTS.antigravity.auth["api-key"]!;
  const path = fakeApiKey("antigravity");
  expect(path).toBe(join(root, ".antigravity-tender/api-key"));
  const auth = await source.resolve(io, target);
  expect(auth.sandboxSetup).toBe(":");
  expect(await source.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  const argv = authCommand([auth], ["printenv", "GEMINI_API_KEY"], quote);
  expect(argv.slice(0, 2)).toEqual(["/bin/bash", "-c"]);
  const run = () => Bun.spawnSync(["/bin/bash", "-c", `${auth.shellEnv}exec ${argv.join(" ")}`], { env: { PATH: "/usr/bin:/bin", SHELLOPTS: "xtrace" } });
  const ok = run();
  expect([ok.exitCode, ok.stdout.toString()]).toEqual([0, `${FAKE_API_KEY}\n`]);
  expect(ok.stderr.toString()).not.toContain(FAKE_API_KEY);
  chmodSync(path, 0o644);
  const bad = run();
  expect([source.health(io, false).status, bad.exitCode, bad.stdout.toString()]).toEqual(["broken", 1, ""]);
  expect(bad.stderr.toString()).toBe(`${path} must be a private API key file (chmod 600) of A-Za-z0-9._~+/=:@%?&,#;-\n`);
  rmSync(path);
  await expect(source.resolve(io, target)).rejects.toThrow("private, non-empty API key file");
});

test("API-key and secret validation accepts connection URLs and colon/at tokens under both nono and none, and still rejects shell/quote/control injection", async () => {
  const io = fakeIo().io;
  const source = apiKey("db", "db-secret", { upstream: "https://api.example.com", env_var: "DB_SECRET" });
  const path = join(root, "db-secret");
  const flow = (value: string) => ({ env: { DB_SECRET: value }, tty: false, exec: async () => 0, paste: async () => "" });
  const accepted = [
    "postgres://user:pass@host:5432/db?sslmode=require",
    "postgres://user:p%40ss@host1:5432,host2:5432/db?sslmode=require&connect_timeout=10#main;opt=1",
    "key_id:secret_value",
    "user@example.com:tok+1/2=3~4.5-6",
    "a".repeat(4096),
  ];
  for (const value of accepted) {
    await source.store(io, flow(value));
    expect(source.health(io, true)).toEqual({ status: "ok" });
    expect(source.health(io, false)).toEqual({ status: "ok" });
    const boxed = await source.resolve(io, { dir: root, nono: true, purpose: "primary" });
    expect(boxed.routes?.db?.credential_key).toBe(`file://${path}`);
    const bare = await source.resolve(io, { dir: root, nono: false, purpose: "primary" });
    writeFileSync(path, `${value}\r\n`, { mode: 0o600 });
    const run = Bun.spawnSync(["/bin/bash", "-c", `${bare.shellEnv}printf %s "$DB_SECRET"`], { env: { PATH: "/usr/bin:/bin", SHELLOPTS: "xtrace" } });
    expect([run.exitCode, run.stdout.toString()]).toEqual([0, value]);
    expect(run.stderr.toString()).not.toContain(value);
  }
  const codexDir = join(root, "codex-url");
  mkdirSync(codexDir);
  const codexPath = fakeApiKey("codex");
  const urlVal = "postgres://user:pass@host:5432/db?sslmode=require&a=1#frag;k=v,w%20";
  writeFileSync(codexPath, urlVal, { mode: 0o600 });
  const codexAuth = await AGENTS.codex.auth["api-key"]!.resolve(io, { dir: codexDir, nono: false, purpose: "primary" });
  const codexRun = Bun.spawnSync(["/bin/bash", "-c", `${codexAuth.shellEnv}exec ${authCommand([codexAuth], ["printenv", "OPENAI_API_KEY"], quote).join(" ")}`], { env: { PATH: "/usr/bin:/bin", CODEX_HOME: codexDir } });
  expect([codexRun.exitCode, codexRun.stdout.toString()]).toEqual([0, `${urlVal}\n`]);
  expect(JSON.parse(readFileSync(join(codexDir, "auth.json"), "utf8"))).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: urlVal });

  const claudeDir = join(root, "claude-url");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, ".claude.json"), '{"hasCompletedOnboarding":true}', { mode: 0o600 });
  const claudePath = fakeApiKey("claude");
  writeFileSync(claudePath, urlVal, { mode: 0o600 });
  const claudeAuth = await AGENTS.claude.auth["api-key"]!.resolve(io, { dir: claudeDir, nono: false, purpose: "primary" });
  const claudeRun = Bun.spawnSync(["/bin/bash", "-c", `${claudeAuth.shellEnv}exec ${authCommand([claudeAuth], ["printenv", "ANTHROPIC_API_KEY"], quote).join(" ")}`], { env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: claudeDir } });
  expect([claudeRun.exitCode, claudeRun.stdout.toString()]).toEqual([0, `${urlVal}\n`]);
  expect(JSON.parse(readFileSync(join(claudeDir, ".claude.json"), "utf8")).customApiKeyResponses.approved).toEqual([urlVal.slice(-20)]);

  writeFileSync(path, "ok", { mode: 0o600 });
  const bare = await source.resolve(io, { dir: root, nono: false, purpose: "primary" });
  const rejected = [
    "$(x)",
    "`id`",
    'a"b',
    "a'b",
    "a\\b",
    "a$b",
    "a b",
    "a\nb",
    "a\rb",
    "a\tb",
    "a\x01b",
    "a\0b",
    "a".repeat(4097),
  ];
  for (const bad of rejected) {
    await expect(source.store(io, flow(bad))).rejects.toThrow("one line of printable characters");
    writeFileSync(path, bad, { mode: 0o600 });
    expect(source.health(io, true).status).toBe("broken");
    expect(source.health(io, false).status).toBe("broken");
    await expect(source.resolve(io, { dir: root, nono: true, purpose: "primary" })).rejects.toThrow("private, non-empty API key file");
    await expect(source.resolve(io, { dir: root, nono: false, purpose: "primary" })).rejects.toThrow("private, non-empty API key file");
    if (!bad.includes("\0")) {
      const run = Bun.spawnSync(["/bin/bash", "-c", `${bare.shellEnv}printf %s "$DB_SECRET"`], { env: { PATH: "/usr/bin:/bin" } });
      expect(run.exitCode).toBe(1);
    }
  }
});
