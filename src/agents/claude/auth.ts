import { join } from "node:path";
import { apiKey } from "../api-key";
import type { AuthSource } from "../agent";

/** The person's own host login, which sessions must never read, relative to home. */
export const CREDENTIALS = ".claude/.credentials.json";
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";

const PROJECT = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true };
export const claudeConfig = (root: string) => JSON.stringify({ hasCompletedOnboarding: true, projects: { [root]: PROJECT } }, null, 2);

const viaNono = apiKey("anthropic_oauth", CLAUDE_TOKEN, { upstream: "https://api.anthropic.com", env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}" });

const health: AuthSource["health"] = (io) =>
  viaNono.health(io, true).status === "ok" ? { status: "ok" } : { status: "broken", reason: `${join(io.home, CLAUDE_TOKEN)} must be a private file holding the token \`claude setup-token\` prints (chmod 600)` };

/** A `claude setup-token` token: nono's proxy injects it, and only an unsandboxed session's script reads it. */
export const claudeToken: AuthSource = {
  secretEnv: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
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
