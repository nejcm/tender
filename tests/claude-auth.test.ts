import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../src/agents";
import { CLAUDE_MINTED, CLAUDE_TOKEN, claudeToken } from "../src/agents/claude/auth";
import { nonoAuthProfile } from "../src/session/grants";
import { hostExe, TENDER_DIR } from "../src/util";

let t: string;
beforeEach(() => (t = realpathSync(mkdtempSync(join(tmpdir(), "tender-auth-")))));
afterEach(() => rmSync(t, { recursive: true, force: true }));

const TOKEN = `sk-ant-oat01-Real_token.value-1${"f".repeat(80)}`;

function file(path: string, text: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
  return path;
}
const io = () => ({ dry: false, home: t, log: () => {}, fetch, run: async () => ({ code: 0, out: "", err: "" }) });
const broken = () => ({ status: "broken" as const, reason: `${join(t, CLAUDE_TOKEN)} must be a private file holding the token \`claude setup-token\` prints (chmod 600): run \`tender auth claude\`` });

test("hostExe returns the realpath and rejects mise wrappers and session-writable paths", () => {
  const bin = file(join(t, "installs/claude/2.1/claude"), "", 0o755);
  symlinkSync(join(t, "installs/claude/2.1"), join(t, "installs/claude/latest"));
  expect(hostExe("claude", join(t, "installs/claude/latest/claude"), [join(t, "ws")])).toBe(bin);
  expect(() => hostExe("claude", null, [])).toThrow("claude: not found");
  expect(() => hostExe("claude", join(t, "gone"), [])).toThrow();
  expect(() => hostExe("claude", file(join(t, "mise/command-wrappers/bin/claude"), ""), [])).toThrow("mise wrapper");
  expect(() => hostExe("bun", file(join(t, "mise/shims/bun"), ""), [])).toThrow("mise wrapper");
  symlinkSync(file(join(t, "usr/bin/mise"), ""), join(t, "claude"));
  expect(() => hostExe("claude", join(t, "claude"), [])).toThrow("mise wrapper");
  const ws = file(join(t, "ws/owner/repo/ID/claude"), "");
  expect(() => hostExe("claude", ws, [join(t, "ws")])).toThrow("sessions can write");
  symlinkSync(join(t, "ws"), join(t, "ws-link"));
  expect(() => hostExe("claude", ws, [join(t, "ws-link")])).toThrow("sessions can write");
  symlinkSync(bin, join(t, "ws/claude"));
  expect(() => hostExe("claude", join(t, "ws/claude"), [join(t, "ws")])).toThrow("sessions can write");
});

test("token health wants a private, non-empty regular file in both sandbox modes", () => {
  const path = join(t, CLAUDE_TOKEN);
  for (const nono of [true, false]) expect(claudeToken.health(io(), nono)).toEqual(broken());
  file(path, `${TOKEN}\n`);
  expect(claudeToken.health(io(), true)).toEqual(broken());
  chmodSync(path, 0o600);
  for (const nono of [true, false]) expect(claudeToken.health(io(), nono)).toEqual({ status: "ok" });
  writeFileSync(path, "\n");
  expect(claudeToken.health(io(), true)).toEqual(broken());
  rmSync(path);
  symlinkSync(file(join(t, "elsewhere"), TOKEN, 0o600), path);
  expect(claudeToken.health(io(), true)).toEqual(broken());
});

test("a sandboxed session gets the token only through nono's file route, never in its env or files", async () => {
  file(join(t, CLAUDE_TOKEN), `${TOKEN}\n`, 0o600);
  for (const purpose of ["primary", "helper", "judge", "probe"] as const) {
    const auth = await claudeToken.resolve(io(), { dir: join(t, "w.claude"), nono: true, purpose });
    expect(auth).toEqual({ domains: ["api.anthropic.com"], routes: { anthropic_oauth: { upstream: "https://api.anthropic.com", credential_key: `file://${join(t, CLAUDE_TOKEN)}`, env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}", endpoint_rules: [
      { method: "POST", path: "/v1/messages" },
      { method: "POST", path: "/v1/messages/count_tokens" },
      { method: "GET", path: "/api/claude_code/policy_limits" },
      { method: "GET", path: "/api/claude_code/settings" },
      { method: "GET", path: "/api/web/domain_info" },
    ] } } });
  }
  const auth = await claudeToken.resolve(io(), { dir: t, nono: true, purpose: "helper" });
  for (const name of ["tender-claude", "tender-codex", "tender-antigravity"]) {
    const p = nonoAuthProfile(TENDER_DIR, name, [auth]);
    expect(p.network.credentials).toContain("anthropic_oauth");
    expect(p.credential_capture.anthropic_oauth).toBeUndefined();
    expect(p.filesystem.deny).toContain(`$HOME/${CLAUDE_TOKEN}`);
    expect(p.environment.allow_vars).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(p)).not.toContain(TOKEN);
  }
});

test("an unsandboxed primary reads the token in its script, untraced and without trailing CR; a helper gets nothing; a missing token fails only a primary or judge", async () => {
  const target = { dir: join(t, "w.claude"), nono: false } as const;
  for (const nono of [true, false]) {
    await expect(claudeToken.resolve(io(), { ...target, nono, purpose: "primary" })).rejects.toThrow("claude setup-token");
    expect(await claudeToken.resolve(io(), { ...target, nono, purpose: "helper" })).toEqual({});
  }
  await expect(claudeToken.resolve(io(), { ...target, nono: true, purpose: "judge" })).rejects.toThrow("claude setup-token");
  file(join(t, CLAUDE_TOKEN), `${TOKEN}\r\n`, 0o600);
  const { shellEnv } = await claudeToken.resolve(io(), { ...target, purpose: "primary" });
  const run = Bun.spawnSync(["/bin/bash", "-c", `${shellEnv}printenv CLAUDE_CODE_OAUTH_TOKEN`], { env: { PATH: "/usr/bin:/bin", SHELLOPTS: "xtrace" } });
  expect([run.exitCode, run.stdout.toString()]).toEqual([0, `${TOKEN}\n`]);
  expect(run.stderr.toString()).not.toContain(TOKEN);
  expect(await claudeToken.resolve(io(), { ...target, purpose: "helper" })).toEqual({});
});

test("every session profile gives the session a read-only GitHub API token and pass its commit author and committer through", () => {
  for (const name of ["tender-claude", "tender-codex", "tender-antigravity"]) {
    const p = JSON.parse(readFileSync(join(TENDER_DIR, "nono", `${name}.json`), "utf8"));
    expect(p.network.custom_credentials.github.endpoint_rules).toEqual([{ method: "GET", path: "/repos/**" }, { method: "GET", path: "/user" }]);
    expect(p.environment.allow_vars).toEqual(expect.arrayContaining(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]));
  }
});

test("tender auth stores the token with its mint date, keeps that date for the same token, and health counts a year from it", async () => {
  const day = 86_400_000;
  const minted = Date.parse("2026-01-01T00:00:00Z");
  const execs: string[][] = [];
  const flow = (env: Record<string, string>, pasted = "", tty = true) => ({ env, tty, exec: async (argv: string[]) => (execs.push(argv), 0), paste: async () => pasted });
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}\n`, CLAUDE_CODE_OAUTH_TOKEN_MINTED: "2026-01-01" }), minted + 90 * day)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2027-01-01`);
  expect(execs).toEqual([]);
  expect(readFileSync(join(t, CLAUDE_TOKEN), "utf8")).toBe(TOKEN);
  expect(claudeToken.health(io(), true, minted + day)).toEqual({ status: "expiry", expiresAt: minted + 365 * day });
  await claudeToken.store(io(), flow({}, TOKEN, false), minted + 30 * day);
  expect(claudeToken.health(io(), true, minted + day)).toEqual({ status: "expiry", expiresAt: minted + 365 * day });
  expect(claudeToken.health(io(), false, minted + 366 * day)).toEqual({ status: "broken", reason: `${join(t, CLAUDE_TOKEN)} expired on 2027-01-01: run \`tender auth claude\`` });
  await claudeToken.store(io(), flow({}, `${TOKEN}-new`), minted + 400 * day);
  expect(execs).toEqual([["claude", "setup-token"]]);
  expect(claudeToken.health(io(), true, minted + 400 * day)).toEqual({ status: "expiry", expiresAt: minted + 765 * day });
  await claudeToken.store(io(), flow({}, `${TOKEN}-piped\n`, false), minted);
  expect(execs).toEqual([["claude", "setup-token"]]);
  expect(readFileSync(join(t, CLAUDE_TOKEN), "utf8")).toBe(`${TOKEN}-piped`);
  for (const bad of ["2026-1-01", "2026-02-30", "01/02/2026", "soon", "2999-01-01"]) {
    await expect(claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-bad`, CLAUDE_CODE_OAUTH_TOKEN_MINTED: bad }))).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN_MINTED must be the token's mint date as YYYY-MM-DD");
  }
  expect(readFileSync(join(t, CLAUDE_TOKEN), "utf8")).toBe(`${TOKEN}-piped`);
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-piped` }), minted)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2027-01-01`);
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-env` }), minted)).toBe(`${join(t, CLAUDE_TOKEN)}, expiry unknown (set CLAUDE_CODE_OAUTH_TOKEN_MINTED to its mint date or CLAUDE_CODE_OAUTH_TOKEN_EXPIRES to its end date)`);
  expect(existsSync(join(t, CLAUDE_MINTED))).toBe(false);
  expect(claudeToken.health(io(), true, minted)).toEqual({ status: "ok" });
  writeFileSync(join(t, CLAUDE_TOKEN), `${TOKEN}-by-hand`);
  expect(claudeToken.health(io(), true)).toEqual({ status: "ok" });
  await expect(claudeToken.store(io(), { ...flow({}), exec: async () => 1 })).rejects.toThrow("`claude setup-token` failed");
  await expect(claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: "two words" }))).rejects.toThrow("one line of printable characters");
  await expect(claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}"` }))).rejects.toThrow("one line of printable characters");
  expect(readFileSync(join(t, CLAUDE_TOKEN), "utf8")).toBe(`${TOKEN}-by-hand`);
  expect(claudeToken.health(io(), true)).toEqual({ status: "ok" });
});

test("an end date given when storing overrides mint plus a year, sticks to the same token, and a bad one stores nothing", async () => {
  const day = 86_400_000;
  const now = Date.parse("2026-01-01T00:00:00Z");
  const flow = (env: Record<string, string>, expires?: string) => ({ env, tty: false, expires, exec: async () => 0, paste: async () => TOKEN });
  expect(await claudeToken.store(io(), flow({}, "2026-03-01"), now)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2026-03-01`);
  expect(claudeToken.health(io(), true, now)).toEqual({ status: "expiry", expiresAt: now + 59 * day });
  expect(await claudeToken.store(io(), flow({}), now + day)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2026-03-01`);
  expect(claudeToken.health(io(), true, now + 60 * day)).toEqual({ status: "broken", reason: `${join(t, CLAUDE_TOKEN)} expired on 2026-03-01: run \`tender auth claude\`` });
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-env`, CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: "2026-06-01" }), now)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2026-06-01`);
  expect(JSON.parse(readFileSync(join(t, CLAUDE_MINTED), "utf8")).expires).toBe("2026-06-01T00:00:00.000Z");
  // The env date is for an env token only; a pasted one ignores it.
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: "2026-06-01" }), now)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2027-01-01`);
  const minted: string[][] = [];
  for (const bad of ["2025-12-31", "2026-01-01", "2026-02-30", "soon"]) {
    await expect(claudeToken.store(io(), { ...flow({}, bad), tty: true, exec: async (argv: string[]) => (minted.push(argv), 0) }, now)).rejects.toThrow("--expires must be the token's end date as YYYY-MM-DD, in the future");
  }
  expect(minted).toEqual([]);
  for (const bad of ["2026-02-30", "soon"]) await expect(claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-bad`, CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: bad }), now)).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN_EXPIRES must be the token's end date as YYYY-MM-DD");
  expect(readFileSync(join(t, CLAUDE_TOKEN), "utf8")).toBe(TOKEN);
  // A pod restarted past its secret's end date still stores it, and the token reads broken.
  expect(await claudeToken.store(io(), flow({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}-old`, CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: "2025-12-31" }), now)).toBe(`${join(t, CLAUDE_TOKEN)}, expires 2025-12-31`);
  expect(claudeToken.health(io(), true, now).status).toBe("broken");
});

test("tender auth claude refuses what is not a setup token without echoing it, and health reads one stored by hand as broken", async () => {
  const path = join(t, CLAUDE_TOKEN);
  const flow = (env: Record<string, string>, pasted = "") => ({ env, tty: false, exec: async () => 0, paste: async () => pasted });
  await claudeToken.store(io(), flow({}, TOKEN));
  const full = `sk-ant-oat01-${"a".repeat(95)}`;
  for (const bad of ["abc", "sk-ant-api03-fake", "sk-ant-oat01-fake more", "sk-ant-oat", full.slice(0, 100)]) {
    for (const f of [flow({}, bad), flow({ CLAUDE_CODE_OAUTH_TOKEN: bad })]) {
      const err = await claudeToken.store(io(), f).catch((e: Error) => e.message);
      expect(err).toBe("the token must be one line of printable characters starting with sk-ant-oat, at least 105 long, as `claude setup-token` prints it; a paste cut where the terminal wrapped it is too short, so paste the whole token as one line");
    }
  }
  expect(readFileSync(path, "utf8")).toBe(TOKEN);
  for (const cut of ["abc\n", full.slice(0, 100)]) {
    writeFileSync(path, cut);
    for (const nono of [true, false]) expect(claudeToken.health(io(), nono)).toEqual({ status: "broken", reason: `${path} does not hold a whole \`claude setup-token\` token (sk-ant-oat…, at least 105 characters): run \`tender auth claude\`` });
  }
  await expect(claudeToken.resolve(io(), { dir: t, nono: true, purpose: "primary" })).rejects.toThrow("run `tender auth claude`");
  expect(await claudeToken.store(io(), flow({}, full))).toStartWith(join(t, CLAUDE_TOKEN));
  expect(claudeToken.health(io(), true).status).toBe("expiry");
  expect(await AGENTS.claude.auth["api-key"]!.store(io(), flow({ ANTHROPIC_API_KEY: "sk-ant-api03-fake" }))).toBe(join(t, ".claude-tender/api-key"));
});
