import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { apiKey, storeSecret } from "../api-key";
import type { AuthSource } from "../agent";
import { save } from "../../util";

/** The person's own host login, which sessions must never read, relative to home. */
export const CREDENTIALS = ".claude/.credentials.json";
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";
export const CLAUDE_MINTED = `${CLAUDE_TOKEN}.minted`;
const YEAR = 365 * 86_400_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
// What `claude setup-token` prints: 108 chars seen; 105 refuses one cut where the terminal wrapped it, without pinning the length.
const SETUP_TOKEN = /^sk-ant-oat\S{95,}$/;
const shaped = (path: string) => {
  try {
    return SETUP_TOKEN.test(readFileSync(path, "utf8").trim());
  } catch {
    return false;
  }
};

function recorded(home: string, token?: string): { minted?: number; expires?: number } | undefined {
  try {
    token ??= readFileSync(join(home, CLAUDE_TOKEN), "utf8").trim();
    const m = JSON.parse(readFileSync(join(home, CLAUDE_MINTED), "utf8"));
    if (m.sha256 !== sha(token)) return undefined;
    const [minted, expires] = [Date.parse(m.minted), Date.parse(m.expires)].map((at) => (Number.isFinite(at) ? at : undefined));
    return { minted, expires };
  } catch {
    return undefined;
  }
}
const expiry = (r: ReturnType<typeof recorded>) => r?.expires ?? (r?.minted === undefined ? undefined : r.minted + YEAR);

function day(name: string, date: string | undefined, rule: string, ok: (at: number) => boolean = () => true) {
  if (!date) return undefined;
  const at = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== date || !ok(at)) throw new Error(`${name} must be the token's ${rule}`);
  return at;
}

const PROJECT = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true };
export const claudeConfig = (root: string) => JSON.stringify({ hasCompletedOnboarding: true, projects: { [root]: PROJECT } }, null, 2);

// The token also opens the owner's claude.ai data on this host (`/api/artifacts/mcp`), so the proxy adds it only to the requests a session needs.
const ENDPOINTS = [
  ...["/v1/messages", "/v1/messages/count_tokens"].map((path) => ({ method: "POST", path })),
  ...["/api/claude_code/policy_limits", "/api/claude_code/settings", "/api/web/domain_info"].map((path) => ({ method: "GET", path })),
];
const viaNono = apiKey("anthropic_oauth", CLAUDE_TOKEN, { upstream: "https://api.anthropic.com", env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}", endpoint_rules: ENDPOINTS });

// A setup token cannot be inspected: it ends on the date given when stored, else a year from its mint date.
const health: AuthSource["health"] = (io, _nono, now = Date.now()) => {
  const path = join(io.home, CLAUDE_TOKEN);
  if (viaNono.health(io, true).status !== "ok") return { status: "broken", reason: `${path} must be a private file holding the token \`claude setup-token\` prints (chmod 600): run \`tender auth claude\`` };
  if (!shaped(path)) return { status: "broken", reason: `${path} does not hold a whole \`claude setup-token\` token (sk-ant-oat…, at least 105 characters): run \`tender auth claude\`` };
  const end = expiry(recorded(io.home));
  if (end === undefined) return { status: "ok" };
  if (end > now) return { status: "expiry", expiresAt: end };
  return { status: "broken", reason: `${path} expired on ${new Date(end).toISOString().slice(0, 10)}: run \`tender auth claude\`` };
};

export const claudeToken: AuthSource = {
  file: CLAUDE_TOKEN,
  secretEnv: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_MINTED", "CLAUDE_CODE_OAUTH_TOKEN_EXPIRES", "ANTHROPIC_AUTH_TOKEN", "TENDER_CLAUDE_CREDENTIAL"],
  store: async (io, flow, now = Date.now()) => {
    const fromEnv = flow.env.CLAUDE_CODE_OAUTH_TOKEN;
    // A past env date stores a token that reads broken, so the runner still starts and reports it.
    const given = flow.expires !== undefined ? day("--expires", flow.expires, "end date as YYYY-MM-DD, in the future", (at) => at > now) : fromEnv ? day("CLAUDE_CODE_OAUTH_TOKEN_EXPIRES", flow.env.CLAUDE_CODE_OAUTH_TOKEN_EXPIRES, "end date as YYYY-MM-DD") : undefined;
    let token = fromEnv;
    if (!token) {
      if (flow.tty && (await flow.exec(["claude", "setup-token"]))) throw new Error("`claude setup-token` failed");
      token = await flow.paste("token: ");
    }
    token = token.trim();
    if (!SETUP_TOKEN.test(token)) throw new Error("the token must be one line of printable characters starting with sk-ant-oat, at least 105 long, as `claude setup-token` prints it; a paste cut where the terminal wrapped it is too short, so paste the whole token as one line");
    const was = recorded(io.home, token);
    // An env token's age is unknown unless the pod says when it was minted; never today.
    const at = fromEnv ? (day("CLAUDE_CODE_OAUTH_TOKEN_MINTED", flow.env.CLAUDE_CODE_OAUTH_TOKEN_MINTED, "mint date as YYYY-MM-DD, not in the future", (at) => at <= now) ?? was?.minted) : (was?.minted ?? now);
    const record = { minted: at, expires: given ?? was?.expires };
    const path = storeSecret(io, CLAUDE_TOKEN, token);
    const end = expiry(record);
    if (end === undefined) {
      rmSync(join(io.home, CLAUDE_MINTED), { force: true });
      return `${path}, expiry unknown (set CLAUDE_CODE_OAUTH_TOKEN_MINTED to its mint date or CLAUDE_CODE_OAUTH_TOKEN_EXPIRES to its end date)`;
    }
    const iso = (at?: number) => (at === undefined ? undefined : new Date(at).toISOString());
    save(join(io.home, CLAUDE_MINTED), JSON.stringify({ minted: iso(record.minted), expires: iso(record.expires), sha256: sha(token) }));
    return `${path}, expires ${new Date(end).toISOString().slice(0, 10)}`;
  },
  health,
  expires: true,
  resolve: async (io, target) => {
    const state = health(io, target.nono);
    if (state.status === "broken") {
      if (target.purpose === "primary" || target.purpose === "judge") throw new Error(state.reason);
      return {};
    }
    return viaNono.resolve(io, target);
  },
};
