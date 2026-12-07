import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN, claudeToken } from "../src/agents/claude/auth";
import { nonoAuthProfile } from "../src/session/launcher";
import { hostExe, TENDER_DIR } from "../src/util";

let t: string;
beforeEach(() => (t = realpathSync(mkdtempSync(join(tmpdir(), "tender-auth-")))));
afterEach(() => rmSync(t, { recursive: true, force: true }));

const TOKEN = "sk-ant-oat01-Real_token.value-1";

function file(path: string, text: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
  return path;
}
const io = () => ({ dry: false, home: t, log: () => {}, fetch, run: async () => ({ code: 0, out: "", err: "" }) });
const broken = () => ({ status: "broken" as const, reason: `${join(t, CLAUDE_TOKEN)} must be a private file holding the token \`claude setup-token\` prints (chmod 600)` });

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
    expect(auth).toEqual({ domains: ["api.anthropic.com"], routes: { anthropic_oauth: { upstream: "https://api.anthropic.com", credential_key: `file://${join(t, CLAUDE_TOKEN)}`, env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}" } } });
  }
  const auth = await claudeToken.resolve(io(), { dir: t, nono: true, purpose: "helper" });
  for (const name of ["tender-claude", "tender-codex"]) {
    const p = nonoAuthProfile(TENDER_DIR, name, [auth]);
    expect(p.network.credentials).toContain("anthropic_oauth");
    expect(p.credential_capture.anthropic_oauth).toBeUndefined();
    expect(p.filesystem.deny).toContain(`$HOME/${CLAUDE_TOKEN}`);
    expect(p.environment.allow_vars).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(p)).not.toContain(TOKEN);
  }
});

test("an unsandboxed primary reads the token in its script; a helper gets nothing; a missing token fails only a primary or judge", async () => {
  const target = { dir: join(t, "w.claude"), nono: false } as const;
  for (const nono of [true, false]) {
    await expect(claudeToken.resolve(io(), { ...target, nono, purpose: "primary" })).rejects.toThrow("claude setup-token");
    expect(await claudeToken.resolve(io(), { ...target, nono, purpose: "helper" })).toEqual({});
  }
  await expect(claudeToken.resolve(io(), { ...target, nono: true, purpose: "judge" })).rejects.toThrow("claude setup-token");
  file(join(t, CLAUDE_TOKEN), TOKEN, 0o600);
  expect(await claudeToken.resolve(io(), { ...target, purpose: "primary" })).toEqual({ shellEnv: `CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/${CLAUDE_TOKEN}")" || exit 1\nexport CLAUDE_CODE_OAUTH_TOKEN\n` });
  expect(await claudeToken.resolve(io(), { ...target, purpose: "helper" })).toEqual({});
});

test("both profiles give the session a read-only GitHub API token and pass its commit author through", () => {
  for (const name of ["tender-claude", "tender-codex"]) {
    const p = JSON.parse(readFileSync(join(TENDER_DIR, "nono", `${name}.json`), "utf8"));
    expect(p.network.custom_credentials.github.endpoint_rules).toEqual([{ method: "GET", path: "/repos/**" }, { method: "GET", path: "/user" }]);
    expect(p.environment.allow_vars).toEqual(expect.arrayContaining(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL"]));
  }
});
