import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS, AGENT_NAMES, agentSecrets } from "../src/agents";
import { authCommand, type AuthResolution } from "../src/agents/agent";
import { CREDENTIALS } from "../src/agents/claude/auth";
import { CODEX_AUTH } from "../src/agents/codex/login";
import { TENDER_DIR } from "../src/util";
import { FAKE_API_KEY, fakeApiKey, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

const EXPIRY = Math.trunc(Date.now() / 1000 + 7 * 86_400) * 1000;
const REFRESH = "host-refresh-fixture";
const ACCESS = `x.${Buffer.from(JSON.stringify({ exp: EXPIRY / 1000 })).toString("base64url")}.x`;
const ID_TOKEN = `x.${Buffer.from('{"sub":"fixture-user"}').toString("base64url")}.x`;
const PHANTOM = "0123456789abcdef".repeat(4);
const SECRETS = [ACCESS, REFRESH, FAKE_API_KEY];
const BASE_ROUTES = ["claude", "codex", "judge"].flatMap((p) => Object.keys(JSON.parse(readFileSync(join(TENDER_DIR, "nono", `tender-${p}.json`), "utf8")).network?.custom_credentials ?? {}));
const fixtures = {
  claude: {
    file: CREDENTIALS,
    login: { claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: EXPIRY, refreshTokenExpiresAt: EXPIRY, scopes: ["user:inference"] } },
    loginRoutes: ["anthropic_oauth"],
    loginFile: ".claude.json",
    loginIncludes: '"/work":{"hasTrustDialogAccepted":true',
    route: "anthropic",
    env: "ANTHROPIC_API_KEY",
    upstream: "https://api.anthropic.com",
    format: "{}",
    phantomFile: { hasCompletedOnboarding: true, customApiKeyResponses: { approved: [PHANTOM.slice(-20)], rejected: [] } },
  },
  codex: {
    file: CODEX_AUTH,
    login: { auth_mode: "chatgpt", tokens: { access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, account_id: "fixture-account" } },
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
  writeFileSync(path, JSON.stringify(f.login));
  const keyPath = fakeApiKey(name);
  const results = new Map<string, AuthResolution>();
  for (const [sourceName, source] of Object.entries(agent.auth)) {
    expect(source.health(empty, true).status).toBe("broken");
    checkResolution(await source.resolve(empty, { ...target, purpose: "helper" }));
    const allowed = name === "codex" && sourceName === "login" ? { [join(dir, "auth.json")]: ACCESS } : {};
    for (const nono of [true, false]) {
      for (const purpose of ["primary", "helper", "judge", "probe"] as const) {
        const resolved = await source.resolve(io, { dir, nono, purpose }).catch((e: Error) => {
          if (nono || purpose === "helper" || purpose === "probe") throw e;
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
  expect(agent.auth.login!.health(io, true)).toMatchObject({ status: "expiry", expiresAt: EXPIRY });
  const login = results.get("login")!;
  expect(Object.keys(login.routes ?? {})).toEqual(f.loginRoutes);
  expect(login.shellEnv).toBeUndefined();
  const files = login.files?.("/work");
  const file = JSON.stringify(JSON.parse(files?.[join(dir, f.loginFile)] ?? "null"));
  expect(file).toContain(f.loginIncludes);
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
  const placeholderFile = await Bun.file(join(dir, f.loginFile)).json();
  expect(placeholderFile).toMatchObject(f.phantomFile);
  for (const secret of SECRETS) expect(JSON.stringify(placeholderFile)).not.toContain(secret);
  expect(cmds).toEqual([]);
});
