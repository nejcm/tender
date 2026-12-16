import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Agent, files, tmpHome, UUID } from "../agent";
import { apiKey } from "../api-key";
import { claudeHome } from "../claude";
import { codexHome } from "../codex";
import { quote } from "../../util";

const API_KEY_FILE = ".antigravity-tender/api-key";
// A no-op, so nono's phantom check still runs before agy starts.
const API_KEY_SETUP = ":";

/** The ticket's own HOME for agy, a sidecar of its worktree: agy keeps its config under `$HOME/.gemini`. */
export const antigravityHome = (wt: string) => `${wt}.antigravity`;
const geminiDir = (wt: string) => join(antigravityHome(wt), ".gemini");
const CONVERSATIONS = "antigravity-cli/conversations";
// Register and unregister only: no event pulls the inbox. No timeout, as its unit (seconds or milliseconds) is unverified.
const nodeGroups = (command: string) => Object.fromEntries(["SessionStart", "SessionEnd"].map((e) => [e, [{ hooks: [{ type: "command", command }] }]]));

export const antigravity: Agent = {
  binary: "agy",
  optIn: true,
  // HOME goes in argv, inside the sandbox: exported before `nono run`, it would move the host's git identity and nono's own $HOME expansion.
  launch: (wt, prompt, nono, a = {}) => [`export CODEX_HOME=${codexHome(wt)}${nono ? ` CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}` : ""}`, ["env", `HOME=${antigravityHome(wt)}`, "agy", "--dangerously-skip-permissions", "--add-dir", wt, ...(a.model ? ["--model", quote(a.model)] : []), ...(a.effort ? ["--effort", quote(a.effort)] : []), "-i", prompt]],
  store: (wt) => [geminiDir(wt), CONVERSATIONS],
  // SQLite with opaque blobs and no recorded cwd: tail, status and hand-off never pick one, so all read as unknown.
  transcripts: (wt) => files(join(geminiDir(wt), CONVERSATIONS), ".db"),
  cwd: () => undefined,
  live: async () => () => undefined,
  efforts: ["low", "medium", "high", "xhigh"],
  home: antigravityHome,
  envPrefixes: ["GEMINI", "ANTIGRAVITY", "AGY"],
  seed: (io, wt, _root, { primary, nono, mcp }) => {
    if (primary && mcp && Object.keys(mcp).length) io.log(`antigravity does not load the repo's mcp servers yet: ${Object.keys(mcp).join(", ")}`);
    if (!primary && !nono) return;
    io.log(`${io.dry ? "dry: " : ""}seed ${geminiDir(wt)}`);
    if (io.dry) return;
    rmSync(antigravityHome(wt), { recursive: true, force: true });
    mkdirSync(geminiDir(wt), { recursive: true, mode: 0o700 });
  },
  auth: {
    "api-key": {
      ...apiKey("gemini", API_KEY_FILE, { upstream: "https://generativelanguage.googleapis.com", env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key", credential_format: "{}", endpoint_rules: [{ method: "*", path: "/**" }] }, { session: API_KEY_SETUP, judge: API_KEY_SETUP }),
      secretEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    },
  },
  events: () => [],
  say: () => "",
  transcriptId: new RegExp(`^(${UUID})\\.db$`),
  resume: (session, prompt) => (session ? ["agy", "--resume", session] : ["agy", "-i", prompt]),
  userHome: (_env, home) => join(home, ".gemini"),
  hooks: {
    file: "config/hooks.json",
    install: nodeGroups,
    print: (command) => JSON.stringify({ hooks: nodeGroups(command) }, null, 2),
    reply: (event, text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
  },
  judge: {
    argv: () => {
      throw new Error("antigravity judge: not supported yet");
    },
    env: () => ({}),
    reply: () => {
      throw new Error("antigravity judge: not supported yet");
    },
  },
  doctor: () => ({}),
  manual: [["an Antigravity session starts with no onboarding, login, trust or update prompt", false]],
};
