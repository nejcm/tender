import { expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { AGENTS, AGENT_NAMES, agentSecrets, authState, authTodos, clearPauses, endWait, pauseAgent, pauseState } from "../src/agents";
import { MAX_PAUSE } from "../src/protocol";
import { NODE_DB, openNodeDb } from "../src/db";
import { authCommand, type AuthResolution } from "../src/agents/agent";
import { CLAUDE_MINTED, CLAUDE_TOKEN } from "../src/agents/claude/auth";
import { CODEX_AUTH } from "../src/agents/codex/login";
import { TENDER_DIR } from "../src/util";
import { config, FAKE_API_KEY, fakeApiKey, fakeIo, onPath, root, useTempRoot } from "./helpers";

useTempRoot();

const EXPIRY = Math.trunc(Date.now() / 1000 + 7 * 86_400) * 1000;
const REFRESH = "host-refresh-fixture";
const ACCESS = `x.${Buffer.from(JSON.stringify({ exp: EXPIRY / 1000 })).toString("base64url")}.x`;
const ID_TOKEN = `x.${Buffer.from('{"sub":"fixture-user"}').toString("base64url")}.x`;
const PHANTOM = "0123456789abcdef".repeat(4);
const SETUP_TOKEN = `sk-ant-oat01-fixture-setup-token${"f".repeat(80)}`;
const SECRETS = [ACCESS, REFRESH, FAKE_API_KEY, SETUP_TOKEN];
const AGY_TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
const AGY_LOGIN = JSON.stringify({ token: { access_token: "ya29.fixture-access", refresh_token: REFRESH, expiry: new Date(EXPIRY).toISOString() }, unknown: 1 });
const BASE_ROUTES = ["claude", "codex", "antigravity", "judge"].flatMap((p) => Object.keys(JSON.parse(readFileSync(join(TENDER_DIR, "nono", `tender-${p}.json`), "utf8")).network?.custom_credentials ?? {}));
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
    extra: undefined,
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
    extra: undefined,
  },
  antigravity: {
    file: ".antigravity-tender/api-key",
    contents: FAKE_API_KEY,
    source: "api-key",
    health: { status: "ok" },
    loginRoutes: ["google_gemini"],
    loginFile: undefined,
    loginIncludes: undefined,
    route: "google_gemini",
    env: "GEMINI_API_KEY",
    upstream: "https://generativelanguage.googleapis.com",
    format: "{}",
    endpointRules: [{ method: "*", path: "/**" }],
    phantomFile: undefined,
    extra: { file: `.antigravity-tender/login/${AGY_TOKEN}`, contents: AGY_LOGIN, copy: AGY_TOKEN },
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
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, f.contents, { mode: 0o600 });
  if (f.extra) {
    mkdirSync(dirname(join(root, f.extra.file)), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, f.extra.file), f.extra.contents, { mode: 0o600 });
  }
  const keyPath = fakeApiKey(name);
  const results = new Map<string, AuthResolution>();
  for (const [sourceName, source] of Object.entries(agent.auth)) {
    if (!source.broker) expect(source.health(empty, true).status).toBe("broken");
    checkResolution(await source.resolve(empty, { ...target, purpose: "helper" }));
    if (source.claimFile) writeFileSync(source.claimFile(wt), JSON.stringify({ ...JSON.parse(f.contents), tokens: { ...JSON.parse(f.contents).tokens, refresh_token: "" } }));
    const allowed = name === "codex" && ["login", "hub"].includes(sourceName) ? { [join(dir, "auth.json")]: ACCESS } : sourceName === "login" && f.extra ? { [join(dir, f.extra.copy)]: REFRESH } : {};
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
  expect(route?.endpoint_rules).toEqual("endpointRules" in f ? f.endpointRules : undefined);
  expect(agentSecrets()).toContain(f.env);
  expect(api.files).toBeUndefined();
  expect(api.shellEnv).toBeUndefined();
  agent.seed(io, wt, "/work", { primary: true, nono: true });
  const spawn = (credential: string) => Bun.spawnSync(authCommand([api], ["/usr/bin/true"]), {
    env: { HOME: root, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir, [f.env]: credential, NONO_PROXY_TOKEN: PHANTOM },
  });
  expect(spawn(FAKE_API_KEY).exitCode).toBe(1);
  expect(spawn(PHANTOM).exitCode).toBe(0);
  if (f.phantomFile) {
    const placeholderFile = await Bun.file(join(dir, name === "claude" ? ".claude.json" : "auth.json")).json();
    expect(placeholderFile).toMatchObject(f.phantomFile);
    for (const secret of SECRETS) expect(JSON.stringify(placeholderFile)).not.toContain(secret);
  } else expect(readdirSync(dir, { recursive: true }).sort()).toEqual([".gemini", ".gemini/antigravity-cli", ".gemini/antigravity-cli/cache", ".gemini/antigravity-cli/cache/onboarding.json", ".gemini/config", ".gemini/config/hooks.json"]);
  expect(cmds).toEqual([]);
});

test.each([...AGENT_NAMES])("every %s source stores its credential through tender auth, then reads healthy", async (name) => {
  const { io } = fakeIo();
  const agyExe = join(onPath("agy"), "agy");
  const env = { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN, [fixtures[name].env]: FAKE_API_KEY };
  const execs: string[][] = [];
  // Stands in for `codex login` and `agy login`, which write the login the fixture holds.
  const exec = async (argv: string[], e?: Record<string, string>) => {
    execs.push([...argv, JSON.stringify(e ?? {})]);
    if (argv.includes(agyExe)) {
      if (argv.includes("--no-browser")) {
        mkdirSync(dirname(join(e!.HOME!, AGY_TOKEN)), { recursive: true });
        writeFileSync(join(e!.HOME!, AGY_TOKEN), AGY_LOGIN, { mode: 0o600 });
      }
    } else writeFileSync(join(e!.CODEX_HOME!, "auth.json"), fixtures.codex.contents);
    return 0;
  };
  for (const [sourceName, source] of Object.entries(AGENTS[name].auth)) {
    if (source.broker) continue;
    await source.store(io, { env, tty: true, exec, paste: async () => "" });
    expect(`${sourceName} ${source.health(io, true).status}`).not.toEndWith(" broken");
  }
  const store = join(root, ".antigravity-tender/login");
  const agyEnv = JSON.stringify({ HOME: store, XDG_CONFIG_HOME: `${store}/.config`, XDG_DATA_HOME: `${store}/.local/share`, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" });
  const agy = (flag: string) => ["env", "-u", "GEMINI_API_KEY", "-u", "GOOGLE_API_KEY", agyExe, "login", flag, agyEnv];
  expect(execs).toEqual(name === "codex" ? [["codex", "login", JSON.stringify({ CODEX_HOME: join(root, ".codex-tender") })]] : name === "antigravity" ? [agy("--no-browser"), agy("--status")] : []);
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
  expect(authTodos({ ...runner, agentAuth: { codex: "hub", antigravity: "api-key" } }, root, all)).toEqual(["TODO: bun tender.ts auth antigravity"]);
  expect(authTodos({ ...runner, agentAuth: { antigravity: "api-key" } }, root, (a) => a !== "antigravity")).toEqual(["TODO: bun tender.ts auth codex"]);
  expect(authTodos({ ...config(), runner: undefined }, root, all)).toEqual([]);
});

test("authTodos names an installed Antigravity whose key is missing once hub.judge.agent names it", () => {
  const judged = config({ hub: { intake: { enabled: ["acme/web:scan"] }, judge: { agent: "antigravity", model: "m" } } });
  expect(authTodos(judged, root, () => true)).toContain("TODO: bun tender.ts auth antigravity");
  expect(authTodos(judged, root, (a) => a !== "antigravity")).not.toContain("TODO: bun tender.ts auth antigravity");
});

test("pauseAgent reads the agent paused until one end fixed when the pause starts, the parsed reset or the cause's default, held to 6 hours; a cause that pauses nothing reads ok", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  try {
    setSystemTime(now);
    for (const cause of ["context", "refused", "model"] as const) expect(pauseAgent(cfg, io, "claude", cause, undefined, now - 1)).toBeUndefined();
    expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
    expect(pauseAgent(cfg, io, "claude", "network", undefined, now - 1)).toBe(now + 120_000);
    expect(pauseAgent(cfg, io, "claude", "rate_limit", undefined, now - 2)).toBe(now + 600_000);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 24 * 3_600_000, now - 3)).toBe(now + MAX_PAUSE);
    expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "paused", reason: "usage limit", until: now + MAX_PAUSE });
    setSystemTime(now + 3_600_000);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 24 * 3_600_000, now - 3)).toBe(now + MAX_PAUSE);
    expect(pauseAgent(cfg, io, "claude", "network", undefined, now + 1)).toBe(now + MAX_PAUSE);
    expect(authState(cfg, io, "claude")).toMatchObject({ status: "paused", until: now + MAX_PAUSE });
    setSystemTime(now + MAX_PAUSE);
    expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
    expect(pauseAgent(cfg, io, "claude", "quota", now + MAX_PAUSE, now + 2)).toBe(now + MAX_PAUSE + 3_600_000);
    setSystemTime(now + MAX_PAUSE + 60_000);
    expect(pauseAgent(cfg, io, "claude", "quota", undefined, now + 3)).toBe(now + MAX_PAUSE + 3_600_000);
    expect(pauseAgent(cfg, io, "claude", "quota", undefined, now + 2)).toBe(now + MAX_PAUSE + 3_600_000);
  } finally {
    setSystemTime();
  }
});

test("pauseAgent reports a new pause once, not on a repeat, and again after the first has ended", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  const started: number[] = [];
  const pause = (cause: "quota" | "network", since: number) => pauseAgent(cfg, io, "claude", cause, undefined, since, (end) => started.push(end));
  try {
    setSystemTime(now);
    pause("quota", now - 1);
    pause("quota", now - 1);
    pause("quota", now - 2);
    pause("network", now - 3);
    expect(started).toEqual([now + 3_600_000]);
    setSystemTime(now + 3_600_000);
    pause("quota", now - 1);
    expect(started).toHaveLength(1);
    pause("quota", now + 1);
    expect(started).toEqual([now + 3_600_000, now + 7_200_000]);
  } finally {
    setSystemTime();
  }
});

test("a pause ends on a whole ms, a reset that is not a time ahead takes the default, and a rejected login wins over a running pause", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  try {
    setSystemTime(now);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 3_600_000.4567, now - 1)).toBe(now + 3_600_000);
    expect(authState(cfg, io, "claude").until).toBe(now + 3_600_000);
    for (const [i, until] of [NaN, Infinity, now - 1].entries()) expect(pauseAgent(cfg, { home: join(root, `h${i}`) }, "codex", "network", until, now - 1)).toBe(now + 120_000);
    writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
    expect(pauseAgent(cfg, io, "claude", "auth", undefined, now + 1000)).toBe(now + 3_600_000);
    expect(authState(cfg, io, "claude").status).toBe("broken");
    expect(pauseAgent(cfg, io, "claude", "quota", now + 5 * 3_600_000, now - 3)).toBe(now + 3_600_000);
    expect(authState(cfg, io, "claude").status).toBe("broken");
  } finally {
    setSystemTime();
  }
});

test("one session's exit retried after its pause ended answers the same end and pauses nothing again", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  try {
    setSystemTime(now);
    expect(pauseAgent(cfg, io, "claude", "network", undefined, now - 1)).toBe(now + 120_000);
    setSystemTime(now + 180_000);
    expect(pauseAgent(cfg, io, "claude", "network", undefined, now - 1)).toBe(now + 120_000);
    expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
  } finally {
    setSystemTime();
  }
});

test("a running pause of the same cause is kept whatever reset another session's error names; one session's other cause replaces a shorter pause", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  try {
    setSystemTime(now);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 24 * 3_600_000, now - 1)).toBe(now + MAX_PAUSE);
    expect(pauseAgent(cfg, io, "codex", "quota", now - 60_000, now - 1)).toBe(now + 3_600_000);
    expect(pauseAgent(cfg, io, "codex", "network", undefined, now - 2)).toBe(now + 3_600_000);
    setSystemTime(now + 60_000);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 24 * 3_600_000, now - 2)).toBe(now + MAX_PAUSE);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 3 * 3_600_000, now - 3)).toBe(now + MAX_PAUSE);
    expect(pauseAgent(cfg, io, "codex", "quota", now - 60_000, now - 3)).toBe(now + 3_600_000);
    expect(pauseAgent(cfg, io, "codex", "quota", now + 5 * 3_600_000, now - 4)).toBe(now + 3_600_000);
    expect(pauseAgent(cfg, { home: join(root, "other") }, "claude", "network", undefined, now - 5)).toBe(now + 180_000);
    expect(pauseAgent(cfg, { home: join(root, "other") }, "claude", "rate_limit", undefined, now - 5)).toBe(now + 660_000);
  } finally {
    setSystemTime();
  }
});

test("a Codex source with no credential file pauses too, and a rejected login reads broken for an hour", () => {
  const { io } = fakeIo();
  const cfg = config();
  mkdirSync(dirname(join(root, CODEX_AUTH)), { recursive: true });
  writeFileSync(join(root, CODEX_AUTH), fixtures.codex.contents, { mode: 0o600 });
  expect(AGENTS.codex.auth.login!.file).toBeUndefined();
  const now = Date.now();
  expect(pauseAgent(cfg, io, "codex", "quota", now + 60_000, now)).toBe(now + 60_000);
  expect(authState(cfg, io, "codex")).toEqual({ source: "login", status: "paused", reason: "usage limit", until: now + 60_000 });
  expect(pauseAgent(cfg, io, "codex", "auth", undefined, now + 1)).toBeGreaterThan(now + 60_000);
  expect(authState(cfg, io, "codex")).toEqual({ source: "login", status: "broken", reason: "the codex API rejected its login credential: run `tender auth codex`" });
  expect(authState({ ...cfg, agentAuth: { codex: "api-key" } }, io, "codex").status).not.toBe("paused");
});

test("storing the credential again ends an auth pause, not a usage-limit one", () => {
  const { io } = fakeIo();
  const cfg = config();
  const token = join(root, CLAUDE_TOKEN);
  const since = Date.now() + 1000;
  expect(pauseAgent(cfg, io, "claude", "auth", undefined, since)).toBeDefined();
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "broken", reason: `the claude API rejected ${token}: run \`tender auth claude\`` });
  writeFileSync(token, `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
  expect(pauseAgent(cfg, io, "claude", "quota", undefined, since + 1)).toBeDefined();
  writeFileSync(token, `sk-ant-oat01-${"m".repeat(95)}`, { mode: 0o600 });
  expect(authState(cfg, io, "claude").status).toBe("paused");
  expect(pauseAgent(cfg, io, "claude", "auth", undefined, 0)).toBeUndefined();
});

test("a pause is kept in the workspace's node.db with its cause, end and a rejected login's file stamp; reading auth creates no node.db", () => {
  const { io } = fakeIo();
  const cfg = config();
  const fresh = { ...cfg, workspaceRoot: join(root, "fresh") };
  mkdirSync(fresh.workspaceRoot);
  expect(authState(fresh, io, "claude").status).toBe("ok");
  expect(existsSync(join(fresh.workspaceRoot, NODE_DB))).toBe(false);
  const token = join(root, CLAUDE_TOKEN);
  writeFileSync(token, `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  const since = Date.now() + 1000;
  const end = pauseAgent(cfg, io, "claude", "auth", undefined, since);
  const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
  try {
    expect(db.query("SELECT home, agent, source, cause, until, since, stamp IS NOT NULL AS stamped FROM pauses").all()).toEqual([{ home: io.home, agent: "claude", source: "token", cause: "auth", until: end!, since, stamped: 1 }]);
  } finally {
    db.close();
  }
  expect(authState(cfg, io, "claude").status).toBe("broken");
  writeFileSync(token, `sk-ant-oat01-${"m".repeat(95)}`, { mode: 0o600 });
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
});

test("a pause holds only the auth source it was taken under, and tender auth's clear ends every source's pause of that agent without creating a node.db", () => {
  const { io } = fakeIo();
  const cfg = config({ runner: { auth: { codex: "api-key" } } });
  const apiKey = { ...cfg, agentAuth: { ...cfg.agentAuth, claude: "api-key" } };
  fakeApiKey("claude");
  fakeApiKey("codex");
  const now = Date.now();
  try {
    setSystemTime(now);
    expect(pauseAgent(cfg, io, "claude", "quota", now + 60_000, now)).toBe(now + 60_000);
    expect(authState(cfg, io, "claude")).toMatchObject({ source: "token", status: "paused" });
    expect(authState(apiKey, io, "claude")).toEqual({ source: "api-key", status: "ok" });
    expect(pauseAgent(apiKey, io, "claude", "network", undefined, now)).toBe(now + 120_000);
    expect(pauseAgent(cfg, io, "codex", "quota", now + 60_000, now)).toBe(now + 60_000);
    clearPauses(cfg, io, "claude");
    expect([authState(cfg, io, "claude").status, authState(apiKey, io, "claude").status, authState(cfg, io, "codex").status]).toEqual(["ok", "ok", "paused"]);
  } finally {
    setSystemTime();
  }
  const fresh = { ...cfg, workspaceRoot: join(root, "fresh") };
  mkdirSync(fresh.workspaceRoot);
  clearPauses(fresh, io, "claude");
  expect(existsSync(join(fresh.workspaceRoot, NODE_DB))).toBe(false);
});

test("a stop retried after tender auth's clear pauses nothing again, kept in node.db; a later session's error pauses again", () => {
  const { io } = fakeIo();
  const cfg = config();
  writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  const since = Date.now() + 1000;
  for (const cause of ["auth", "quota", "rate_limit", "network"] as const) {
    expect(pauseAgent(cfg, io, "claude", cause, undefined, since)).toBeGreaterThan(Date.now());
    expect(authState(cfg, io, "claude").status).not.toBe("ok");
    clearPauses(cfg, io, "claude");
    expect(pauseAgent(cfg, io, "claude", cause, undefined, since)).toBeUndefined();
    expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
    const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
    try {
      expect(db.query("SELECT cause, until, since FROM pauses").all()).toEqual([{ cause, until: 0, since }]);
    } finally {
      db.close();
    }
    expect(pauseAgent(cfg, io, "claude", cause, undefined, since)).toBeUndefined();
    expect(pauseAgent(cfg, io, "claude", cause, undefined, since + 1)).toBeGreaterThan(Date.now());
    expect(authState(cfg, io, "claude").status).not.toBe("ok");
    clearPauses(cfg, io, "claude");
  }
});

test("a retried stop of a second session that reused a running pause pauses nothing after tender auth's clear", () => {
  const { io } = fakeIo();
  const cfg = config();
  writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  const [s1, s2] = [Date.now() - 2000, Date.now() - 1000];
  const end = pauseAgent(cfg, io, "claude", "quota", undefined, s1);
  expect(pauseAgent(cfg, io, "claude", "quota", undefined, s2)).toBe(end);
  clearPauses(cfg, io, "claude");
  expect(pauseAgent(cfg, io, "claude", "quota", undefined, s2)).toBeUndefined();
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
  expect(pauseAgent(cfg, io, "claude", "quota", undefined, Date.now() + 1000)).toBeGreaterThan(Date.now());
});

test("a waiting session's pause ends for it alone; tender auth's clear ends it for good, though the session still waits or went on", () => {
  const { io } = fakeIo();
  const cfg = config();
  writeFileSync(join(root, CLAUDE_TOKEN), `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  const started = Date.now() - 2000;
  const [one, two] = [Date.now() + 1_800_000, Date.now() + 3_600_000];
  const seen: number[] = [];
  const wait = (id: string, until: number, noticed = started + 1000) => pauseAgent(cfg, io, "claude", "quota", until, started, (end) => seen.push(end), { session: `acme/web/${id}`, since: noticed });
  expect([wait("gh-1", one), wait("gh-2", two), wait("gh-2", two)]).toEqual([one, two, two]);
  expect(seen).toEqual([one]);
  expect(authState(cfg, io, "claude").until).toBe(two);
  endWait(cfg, io, "acme/web/gh-2");
  expect(authState(cfg, io, "claude").until).toBe(one);
  clearPauses(cfg, io, "claude");
  expect(wait("gh-1", one)).toBeUndefined();
  expect(wait("gh-3", two, Date.now() + 1000)).toBeUndefined();
  endWait(cfg, io, "acme/web/gh-1");
  expect(pauseAgent(cfg, io, "claude", "quota", undefined, started)).toBeUndefined();
  expect(authState(cfg, io, "claude")).toEqual({ source: "token", status: "ok" });
});

test("a rejected login reads broken though another session's usage-limit wait pauses the agent for longer", () => {
  const { io } = fakeIo();
  const cfg = config();
  const now = Date.now();
  pauseAgent(cfg, io, "claude", "quota", now + 3 * 3_600_000, now, undefined, { session: "acme/web/gh-1", since: now });
  pauseAgent(cfg, io, "claude", "auth", undefined, now + 1000);
  expect(authState(cfg, io, "claude")).toMatchObject({ source: "token", status: "broken" });
});

const HOUR = 3_600_000;
const PAUSE_ROWS = ([["quota", false], ["auth", true], ["auth", false]] as const).flatMap(([cause, stamped]) => ["future", "now", "past", "cleared"].flatMap((until) => ["same", "changed", "gone"].map((file) => ({ cause, stamped, until, file }))));
// A pause row of `cause` taken at `since`, then left as the case says.
function pauseRow({ cause, stamped, until, file }: (typeof PAUSE_ROWS)[number], now: number) {
  const { io } = fakeIo();
  const cfg = config();
  const since = now - 1000;
  const token = join(root, CLAUDE_TOKEN);
  writeFileSync(token, `sk-ant-oat01-${"n".repeat(95)}`, { mode: 0o600 });
  utimesSync(token, 1000, 1000);
  const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
  try {
    db.run("DELETE FROM pauses");
    expect(pauseAgent(cfg, io, "claude", cause, undefined, since)).toBe(now + HOUR);
    const end = { future: now + 60_000, now, past: now - 1, cleared: 0 }[until]!;
    db.run("UPDATE pauses SET until = ?, stamp = iif(?, stamp, NULL)", [end, stamped]);
    if (file === "changed") utimesSync(token, 2000, 2000);
    if (file === "gone") rmSync(token);
    return { cfg, io, since, end, row: db.query<Parameters<typeof pauseState>[3], []>("SELECT source, cause, until, since, stamp FROM pauses").get()! };
  } finally {
    db.close();
  }
}
const pauseName = ({ stamped, until, file }: (typeof PAUSE_ROWS)[number]) => (until === "cleared" ? "cleared" : until !== "future" ? "expired" : stamped && file !== "same" ? "outdated" : "running");

test("every shape of a pause row: what authState reads and what the same, an earlier and a later session's stop answer", () => {
  const now = Date.now();
  try {
    setSystemTime(now);
    for (const c of PAUSE_ROWS) {
      const name = pauseName(c);
      const stop = (after: number) => {
        const { cfg, io, since } = pauseRow(c, now);
        return pauseAgent(cfg, io, "claude", c.cause, undefined, since + after);
      };
      const { cfg, io, end } = pauseRow(c, now);
      const status = c.file === "gone" ? "broken" : name !== "running" ? "ok" : c.cause === "auth" ? "broken" : "paused";
      // A missing login file pauses nothing for `auth`, whose stop then reads as one from before the login.
      const fresh = c.cause === "auth" && c.file === "gone" ? undefined : now + HOUR;
      const kept = c.cause === "auth" && c.file === "gone" ? undefined : end;
      const want = { running: [end, kept, kept], expired: [end, fresh, fresh], outdated: [end, fresh, fresh], cleared: [undefined, undefined, fresh] }[name];
      expect({ c, status: authState(cfg, io, "claude").status, stops: [stop(0), stop(-500), stop(500)] }).toEqual({ c, status, stops: want });
    }
  } finally {
    setSystemTime();
  }
});

test("pauseState names every shape of a pause row, and each writer's row", () => {
  const now = Date.now();
  try {
    setSystemTime(now);
    for (const c of PAUSE_ROWS) {
      const { cfg, io, row } = pauseRow(c, now);
      expect({ c, state: pauseState(cfg, io, "claude", row) }).toEqual({ c, state: pauseName(c) });
    }
    const { io } = fakeIo();
    const cfg = config();
    const store = <T>(fn: (db: ReturnType<typeof openNodeDb>) => T) => {
      const db = openNodeDb(join(cfg.workspaceRoot, NODE_DB));
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const states = () => store((db) => db.query<Parameters<typeof pauseState>[3], []>("SELECT source, cause, until, since, stamp FROM pauses ORDER BY source").all().map((p) => pauseState(cfg, io, "claude", p)));
    store((db) => db.run("DELETE FROM pauses"));
    pauseAgent(cfg, io, "claude", "quota", undefined, now, undefined, { session: "acme/web/gh-1", since: now });
    expect(states()).toEqual(["running"]);
    clearPauses(cfg, io, "claude");
    endWait(cfg, io, "acme/web/gh-1");
    expect(states()).toEqual(["cleared"]);
    pauseAgent(cfg, io, "claude", "quota", undefined, now + 1, undefined, { session: "acme/web/gh-1", since: now + 1 });
    endWait(cfg, io, "acme/web/gh-1");
    expect(states()).toEqual([]);
  } finally {
    setSystemTime();
  }
});
