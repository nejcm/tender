import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Agent, files, tmpHome, UUID } from "../agent";
import { apiKey } from "../api-key";
import { claudeHome } from "../claude";
import { codexHome } from "../codex";
import { clean, quote } from "../../util";

const API_KEY_FILE = ".antigravity-tender/api-key";
const API_HOST = "generativelanguage.googleapis.com";
// A no-op, so nono's phantom check still runs before agy starts.
const API_KEY_SETUP = ":";

/** The ticket's own HOME for agy, a sidecar of its worktree: agy keeps its config under `$HOME/.gemini`. */
export const antigravityHome = (wt: string) => `${wt}.antigravity`;
const geminiDir = (wt: string) => join(antigravityHome(wt), ".gemini");
const CONVERSATIONS = "antigravity-cli/conversations";
// The host config of the tools a session shares, which the sidecar HOME and XDG dirs would hide; never agy's own login under ~/.config/antigravity.
const HOST_LINKS = [".config/mise", ".local/share/mise", ".gitconfig", ".config/git", ".config/gh"];
// Register and unregister only: no event pulls the inbox. No timeout, as its unit (seconds or milliseconds) is unverified.
const nodeGroups = (command: string) => Object.fromEntries(["SessionStart", "SessionEnd"].map((e) => [e, [{ hooks: [{ type: "command", command }] }]]));

export const antigravity: Agent = {
  binary: "agy",
  optIn: true,
  // HOME goes in argv, inside the sandbox: exported before `nono run`, it would move the host's git identity and nono's own $HOME expansion. XDG dirs too, as agy reads them and the profiles pass the host's.
  launch: (wt, prompt, nono, a = {}) => [`export CODEX_HOME=${codexHome(wt)}${nono ? ` CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}` : ""}`, ["env", `HOME=${antigravityHome(wt)}`, `XDG_CONFIG_HOME=${antigravityHome(wt)}/.config`, `XDG_DATA_HOME=${antigravityHome(wt)}/.local/share`, "agy", "--dangerously-skip-permissions", "--add-dir", wt, ...(a.model ? ["--model", quote(a.model)] : []), ...(a.effort ? ["--effort", quote(a.effort)] : []), "-i", prompt]],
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
    for (const p of HOST_LINKS.filter((p) => existsSync(join(io.home, p)))) {
      mkdirSync(dirname(join(antigravityHome(wt), p)), { recursive: true, mode: 0o700 });
      symlinkSync(join(io.home, p), join(antigravityHome(wt), p));
    }
  },
  auth: {
    "api-key": {
      ...apiKey("gemini", API_KEY_FILE, { upstream: `https://${API_HOST}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key", credential_format: "{}", endpoint_rules: [{ method: "*", path: "/**" }] }, { session: API_KEY_SETUP, judge: API_KEY_SETUP }),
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
    // HOME in argv, not env, for the same reason as launch; agy's --json-schema, system-prompt and tool switches are unverified, so none is used.
    argv: (exe, model, prompt, dir, spec) => ["env", `HOME=${join(dir, "home")}`, exe, "--mode", "plan", "--output-format", "json", "--model", model, "-p", `${spec.system}\n\nAnswer with only a JSON object matching this schema:\n${JSON.stringify(spec.schema)}\n\n${prompt}`],
    env: () => ({}),
    reply: (out) => {
      const o = JSON.parse(out);
      if (o?.status !== "SUCCESS") throw new Error(`antigravity: status ${clean(String(o?.status))}${typeof o?.response === "string" ? `: ${clean(o.response)}` : ""}`);
      // A denied tool call still ends in SUCCESS, and where agy reports it is unverified.
      const { response, ...envelope } = o;
      const denied = denials(envelope);
      if (denied.length) throw new Error(`antigravity: the judge tried a tool (${denied.join(", ")})`);
      return jsonAnswer(response);
    },
  },
  doctor: (home, primary) => ({
    deny: { probe: "reads of the Antigravity API-key file are denied", write: [], read: [join(home, API_KEY_FILE)] },
    ...(primary && { reach: { probe: `Antigravity reaches ${API_HOST}`, domains: [API_HOST] } }),
  }),
  manual: [["an Antigravity session starts with no onboarding, login, trust or update prompt", false]],
};

const isEmpty = (v: unknown) => !v || (typeof v === "object" && !Object.keys(v).length);
const DENIAL = /denied|denial|blocked|rejected/i;
const denials = (v: unknown): string[] =>
  v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [...(DENIAL.test(k) && !isEmpty(x) ? [k] : []), ...denials(x)]) : [];
const FENCED = /^```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```$/;
// The schema is only in the prompt, so the answer may come in a Markdown fence.
function jsonAnswer(text: unknown) {
  const t = typeof text === "string" ? text.trim() : "";
  let v: unknown;
  try {
    v = JSON.parse(FENCED.exec(t)?.[1] ?? t);
  } catch {}
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`antigravity answered no JSON object: ${clean(t)}`);
  return v;
}
