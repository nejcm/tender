import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apiKey, storeSecret } from "../api-key";
import type { AuthSource } from "../agent";

/** The person's own host login, which sessions must never read, relative to home. */
export const CREDENTIALS = ".claude/.credentials.json";
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";
/** When `tender auth claude` stored the token, and its sha256. */
export const CLAUDE_MINTED = `${CLAUDE_TOKEN}.minted`;
const YEAR = 365 * 86_400_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// The recorded mint date of the token in the file, if any; a token saved by hand has none.
function minted(home: string, token?: string) {
  try {
    token ??= readFileSync(join(home, CLAUDE_TOKEN), "utf8").trim();
    const m = JSON.parse(readFileSync(join(home, CLAUDE_MINTED), "utf8"));
    const at = Date.parse(m.minted);
    return m.sha256 === sha(token) && Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

function envMinted(date: string | undefined, now: number) {
  if (!date) return undefined;
  const at = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== date || at > now) throw new Error("CLAUDE_CODE_OAUTH_TOKEN_MINTED must be the token's mint date as YYYY-MM-DD, not in the future");
  return at;
}

const PROJECT = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true };
export const claudeConfig = (root: string) => JSON.stringify({ hasCompletedOnboarding: true, projects: { [root]: PROJECT } }, null, 2);

const viaNono = apiKey("anthropic_oauth", CLAUDE_TOKEN, { upstream: "https://api.anthropic.com", env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}" });

// A setup token cannot be inspected; it lasts a year from its mint date.
const health: AuthSource["health"] = (io, _nono, now = Date.now()) => {
  const path = join(io.home, CLAUDE_TOKEN);
  if (viaNono.health(io, true).status !== "ok") return { status: "broken", reason: `${path} must be a private file holding the token \`claude setup-token\` prints (chmod 600)` };
  const at = minted(io.home);
  if (at === undefined) return { status: "ok" };
  if (at + YEAR > now) return { status: "expiry", expiresAt: at + YEAR };
  return { status: "broken", reason: `${path} expired on ${new Date(at + YEAR).toISOString().slice(0, 10)}: run \`tender auth claude\`` };
};

/** A `claude setup-token` token: nono's proxy injects it, and only an unsandboxed session's script reads it. */
export const claudeToken: AuthSource = {
  secretEnv: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_MINTED", "ANTHROPIC_AUTH_TOKEN"],
  store: async (io, flow, now = Date.now()) => {
    const fromEnv = flow.env.CLAUDE_CODE_OAUTH_TOKEN;
    let token = fromEnv;
    if (!token) {
      if (flow.tty && (await flow.exec(["claude", "setup-token"]))) throw new Error("`claude setup-token` failed");
      token = await flow.paste("token: ");
    }
    token = token.trim();
    // An env token's age is unknown unless the pod says when it was minted; never today.
    const at = fromEnv ? (envMinted(flow.env.CLAUDE_CODE_OAUTH_TOKEN_MINTED, now) ?? minted(io.home, token)) : (minted(io.home, token) ?? now);
    const path = storeSecret(io, CLAUDE_TOKEN, token);
    if (at === undefined) {
      rmSync(join(io.home, CLAUDE_MINTED), { force: true });
      return `${path}, expiry unknown (set CLAUDE_CODE_OAUTH_TOKEN_MINTED to its mint date)`;
    }
    writeFileSync(join(io.home, CLAUDE_MINTED), JSON.stringify({ minted: new Date(at).toISOString(), sha256: sha(token) }), { mode: 0o600 });
    return `${path}, expires ${new Date(at + YEAR).toISOString().slice(0, 10)}`;
  },
  health,
  resolve: async (io, target) => {
    const state = health(io, target.nono);
    if (state.status === "broken") {
      if (target.purpose === "primary" || target.purpose === "judge") throw new Error(state.reason);
      return {};
    }
    if (target.nono) return viaNono.resolve(io, target);
    return target.purpose === "primary" ? { shellEnv: `CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/${CLAUDE_TOKEN}")" || exit 1\nexport CLAUDE_CODE_OAUTH_TOKEN\n` } : {};
  },
};
