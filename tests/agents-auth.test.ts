import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { AGENTS, AGENT_NAMES, agentSecrets, authState, authTodos } from "../src/agents";
import { authCommand, type AuthResolution } from "../src/agents/agent";
import { CLAUDE_MINTED, CLAUDE_TOKEN } from "../src/agents/claude/auth";
import { CODEX_AUTH } from "../src/agents/codex/login";
import { TENDER_DIR } from "../src/util";
import { config, FAKE_API_KEY, fakeApiKey, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const EXPIRY = Math.trunc(Date.now() / 1000 + 7 * 86_400) * 1000;
const REFRESH = "host-refresh-fixture";
const ACCESS = `x.${Buffer.from(JSON.stringify({ exp: EXPIRY / 1000 })).toString("base64url")}.x`;
const ID_TOKEN = `x.${Buffer.from('{"sub":"fixture-user"}').toString("base64url")}.x`;
const PHANTOM = "0123456789abcdef".repeat(4);
const SETUP_TOKEN = `sk-ant-oat01-fixture-setup-token${"f".repeat(80)}`;
const SECRETS = [ACCESS, REFRESH, FAKE_API_KEY, SETUP_TOKEN];
const BASE_ROUTES = ["claude", "codex", "judge"].flatMap((p) => Object.keys(JSON.parse(readFileSync(join(TENDER_DIR, "nono", `tender-${p}.json`), "utf8")).network?.custom_credentials ?? {}));
const fixtures = {
  claude: {
    file: CLAUDE_TOKEN,
    contents: `${SETUP_TOKEN}\n`,
    source: "token",
    health: { status: "ok" },
    loginRoutes: ["anthropic_oauth"],
    loginFile: undefined,
    loginIncludes: undefined,
    route: "anthropic",
    env: "ANTHROPIC_API_KEY",
    upstream: "https://api.anthropic.com",
    format: "{}",
    phantomFile: { hasCompletedOnboarding: true, customApiKeyResponses: { approved: [PHANTOM.slice(-20)], rejected: [] } },
  },
  codex: {
    file: CODEX_AUTH,
    contents: JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, account_id: "fixture-account" } }),
    source: "login",
    health: { status: "expiry", expiresAt: EXPIRY },
    loginRoutes: [],
    loginFile: "auth.json",
    loginIncludes: '"refresh_token":""',
    route: "openai",
    env: "OPENAI_API_KEY",
    upstream: "https://api.openai.com/v1",
    format: "Bearer {}",
    phantomFile: { auth_mode: "apikey", OPENAI_API_KEY: PHANTOM },
  },
};

function checkResolution({ files, ...resolved }: AuthResolution, allowedFiles: Record<string, string> = {}) {
  for (const route of Object.values(resolved.routes ?? {})) {
    expect(agentSecrets()).toContain(route.env_var);
    expect(route.credential_key).toMatch(/^(cmd|file):\/\//);
  }
  for (const secret of SECRETS) {
    expect(JSON.stringify(resolved)).not.toContain(secret);
    for (const [path, data] of Object.entries(files?.("/work") ?? {})) {
      if (allowedFiles[path] !== secret) expect(data).not.toContain(secret);
    }
  }
}

test.each([...AGENT_NAMES])("%s auth conforms to the shared resolve and health contract", async (name) => {
  const f = fixtures[name];
  const agent = AGENTS[name];
  const { io, cmds } = fakeIo();
  const wt = join(root, "session");
  const dir = agent.home(wt);
  const target = { dir, nono: true, purpose: "primary" } as const;
  const empty = { ...io, home: join(root, "empty") };
  mkdirSync(empty.home);
  const path = join(root, f.file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, f.contents, { mode: 0o600 });
  const keyPath = fakeApiKey(name);
  const results = new Map<string, AuthResolution>();
  for (const [sourceName, source] of Object.entries(agent.auth)) {
    if (!source.broker) expect(source.health(empty, true).status).toBe("broken");
    checkResolution(await source.resolve(empty, { ...target, purpose: "helper" }));
    if (source.claimFile) writeFileSync(source.claimFile(wt), JSON.stringify({ ...JSON.parse(f.contents), tokens: { ...JSON.parse(f.contents).tokens, refresh_token: "" } }));
    const allowed = name === "codex" && ["login", "hub"].includes(sourceName) ? { [join(dir, "auth.json")]: ACCESS } : {};
    for (const nono of [true, false]) {
      for (const purpose of ["primary", "helper", "judge", "probe"] as const) {
        const resolved = await source.resolve(io, { dir, nono, purpose }).catch((e: Error) => {
          if ((nono && !(source.broker && purpose === "judge")) || purpose === "helper" || purpose === "probe") throw e;
        });
        if (!resolved) continue;
        checkResolution(resolved, allowed);
        for (const route of Object.keys(resolved.routes ?? {})) expect(BASE_ROUTES).not.toContain(route);
        if (nono && purpose === "judge") {
          expect(resolved.domains?.length).toBeGreaterThan(0);
          for (const route of Object.values(resolved.routes ?? {})) expect(resolved.domains).toContain(new URL(route.upstream).hostname);
        }
      }
    }
    results.set(sourceName, await source.resolve(io, target));
  }
  expect(Object.keys(agent.auth)[0]).toBe(f.source);
  expect(agent.auth[f.source]!.health(io, true)).toMatchObject(f.health);
  const login = results.get(f.source)!;
  expect(Object.keys(login.routes ?? {})).toEqual(f.loginRoutes);
  expect(login.shellEnv).toBeUndefined();
  const files = login.files?.("/work");
  if (f.loginFile) expect(JSON.stringify(JSON.parse(files?.[join(dir, f.loginFile)] ?? "null"))).toContain(f.loginIncludes);
  else expect(files).toBeUndefined();
  if (name === "codex") expect(files?.[`${dir}-account`]).toBeDefined();
  expect(agent.auth["api-key"]!.health(io, true)).toEqual({ status: "ok" });
  const api = results.get("api-key")!;
  const route = api.routes?.[f.route];
  expect(route).toMatchObject({ upstream: f.upstream, credential_key: `file://${keyPath}`, env_var: f.env, credential_format: f.format });
  expect(route?.endpoint_rules).toBeUndefined();
  expect(agentSecrets()).toContain(f.env);
  expect(api.files).toBeUndefined();
  expect(api.shellEnv).toBeUndefined();
  agent.seed(io, wt, "/work", { primary: true, nono: true });
  const spawn = (credential: string) => Bun.spawnSync(authCommand([api], ["/bin/true"]), {
    env: { HOME: root, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir, [f.env]: credential, NONO_PROXY_TOKEN: PHANTOM },
  });
  expect(spawn(FAKE_API_KEY).exitCode).toBe(1);
  expect(spawn(PHANTOM).exitCode).toBe(0);
  const placeholderFile = await Bun.file(join(dir, name === "claude" ? ".claude.json" : "auth.json")).json();
  expect(placeholderFile).toMatchObject(f.phantomFile);
  for (const secret of SECRETS) expect(JSON.stringify(placeholderFile)).not.toContain(secret);
  expect(cmds).toEqual([]);
});

test.each([...AGENT_NAMES])("every %s source stores its credential through tender auth, then reads healthy", async (name) => {
  const { io } = fakeIo();
  const env = { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN, [fixtures[name].env]: FAKE_API_KEY };
  const execs: string[][] = [];
  // Stands in for `codex login`, which writes the login the fixture holds.
  const exec = async (argv: string[], e?: Record<string, string>) => {
    execs.push([...argv, JSON.stringify(e ?? {})]);
    writeFileSync(join(e!.CODEX_HOME!, "auth.json"), fixtures.codex.contents);
    return 0;
  };
  for (const [sourceName, source] of Object.entries(AGENTS[name].auth)) {
    if (source.broker) continue;
    await source.store(io, { env, tty: true, exec, paste: async () => "" });
    expect(`${sourceName} ${source.health(io, true).status}`).not.toEndWith(" broken");
  }
  expect(execs).toEqual(name === "codex" ? [["codex", "login", JSON.stringify({ CODEX_HOME: join(root, ".codex-tender") })]] : []);
});

test("the Codex login source runs codex login --device-auth when asked", async () => {
  const { io } = fakeIo();
  const execs: string[][] = [];
  const exec = async (argv: string[], e?: Record<string, string>) => {
    execs.push(argv);
    writeFileSync(join(e!.CODEX_HOME!, "auth.json"), fixtures.codex.contents);
    return 0;
  };
  await AGENTS.codex.auth.login!.store(io, { env: {}, tty: true, deviceAuth: true, exec, paste: async () => "" });
  expect(execs).toEqual([["codex", "login", "--device-auth"]]);
});

test("authState reports what the hub alerts on: a known expiry, a broken source in any sandbox mode, and a Codex login the host renews as ok", () => {
  const { io } = fakeIo();
  const cfg = config();
  const day = 86_400_000;
  mkdirSync(dirname(join(root, CODEX_AUTH)), { recursive: true });
  writeFileSync(join(root, CODEX_AUTH), fixtures.codex.contents, { mode: 0o600 });
  expect(authState(cfg, io, "codex")).toEqual({ source: "login", status: "ok" });
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
  const minted = Date.now() - 10 * day;
  writeFileSync(join(root, CLAUDE_MINTED), JSON.stringify({ minted: new Date(minted).toISOString(), sha256: createHash("sha256").update(readFileSync(join(root, CLAUDE_TOKEN), "utf8").trim()).digest("hex") }));
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "expiry", expires_at: minted + 365 * day });
  writeFileSync(join(root, CLAUDE_TOKEN), "", { mode: 0o600 });
  expect(authState(cfg, io, "claude")).toMatchObject({ source: "token", status: "broken", reason: expect.stringContaining(CLAUDE_TOKEN) });
});

test("authTodos names each installed agent whose selected source is broken, and nothing on a hub-only host", () => {
  const all = () => true;
  const runner = config({ hub: undefined, runner: { hub: "https://hub.example", token: "file:node.token" } });
  expect(authTodos(runner, root, all)).toEqual(["TODO: bun tender.ts auth codex"]);
  expect(authTodos(runner, root, (a) => a === "claude")).toEqual([]);
  expect(authTodos({ ...runner, agentAuth: { codex: "hub" } }, root, all)).toEqual([]);
  expect(authTodos({ ...config(), runner: undefined }, root, all)).toEqual([]);
});
