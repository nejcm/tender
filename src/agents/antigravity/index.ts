import { closeSync, constants as C, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Agent, type AuthHealth, type AuthSource, type AuthTarget, files, hookFailure, hookState, tmpHome, UUID } from "../agent";
import { apiKey } from "../api-key";
import { claudeHome } from "../claude";
import { codexHome } from "../codex";
import type { Io } from "../../types";
import { redact } from "../../redact";
import { BadReply, clean, inDir, quote } from "../../util";

const API_KEY_FILE = ".antigravity-tender/api-key";
const API_HOST = "generativelanguage.googleapis.com";
// A no-op, so nono's phantom check still runs before agy starts.
const API_KEY_SETUP = ":";

const LOGIN_HOME = ".antigravity-tender/login";
const LOGIN_FIX = "run `tender auth antigravity`";
const REFUSED = /expired or revoked/i;
const LOGIN_HOSTS = ["oauth2.googleapis.com", "www.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
// agy's file token under its HOME; a refresh renames a new mode-600 file over it with the same refresh token. It asks for a new login unless the empty `-session` sibling exists too.
const TOKEN_FILE = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
const SESSION_FILE = `${TOKEN_FILE}-session`;
const MAX_LOGIN_FILE = 64 * 1024;
// The agy `tender auth antigravity` ran, in the store, so doctor can tell when the runner's PATH finds another.
const AGY_FILE = "tender-agy";
// agy falls back to its file token store when no D-Bus session bus is reachable; the variable forces it outright.
const FILE_TOKENS = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
const agyDirs = (home: string) => ({ HOME: home, XDG_CONFIG_HOME: `${home}/.config`, XDG_DATA_HOME: `${home}/.local/share` });
const envArgs = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`);
const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";

export const antigravityStore = (home: string) => join(home, LOGIN_HOME);

function privateStore(home: string) {
  const store = antigravityStore(home);
  for (const d of [dirname(store), store]) {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) throw new Error(`no Antigravity login in ${store}: ${LOGIN_FIX}`);
    if (!st.isDirectory()) throw new Error(`${d} must be a directory, not a link: remove it, then ${LOGIN_FIX}`);
    if (st.uid !== process.getuid!() || st.mode & 0o077) throw new Error(`${d} must be this user's, with mode 700: chmod 700 ${d}`);
  }
  return store;
}

// No read, write or unlink of the token passes through a link, which a session can plant in its sidecar.
function linkFree(root: string, rel: string) {
  for (const d of dirname(rel).split("/").reduce((ds, p) => [...ds, join(ds.at(-1)!, p)], [root]))
    if (lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error(`${d} is not a directory`);
}

function readToken(store: string) {
  const path = join(store, TOKEN_FILE);
  const bad = (why: string) => new Error(`${path} ${why}: ${LOGIN_FIX}`);
  let fd: number;
  try {
    linkFree(store, TOKEN_FILE);
    fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch (e) {
    throw bad((e as NodeJS.ErrnoException).code === "ENOENT" ? "is missing" : `is unreadable (${(e as Error).message})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.size > MAX_LOGIN_FILE) throw bad("must be a private regular file (mode 600, one link) of at most 64 KiB");
    // Read into a capped buffer: the file can grow after the stat.
    const buf = Buffer.alloc(MAX_LOGIN_FILE + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_LOGIN_FILE) throw bad("grew past 64 KiB while it was read");
    const text = buf.toString("utf8", 0, n);
    let token: any;
    try {
      token = JSON.parse(text)?.token;
    } catch {}
    // Date.parse answers NaN past ±8.64e15 ms, the hub's date range.
    if (!filled(token?.access_token) || !filled(token?.refresh_token) || typeof token.expiry !== "string" || !Number.isFinite(Date.parse(token.expiry))) throw bad("holds no token.access_token, token.refresh_token and token.expiry date");
    return text;
  } finally {
    closeSync(fd);
  }
}

// The token file's text agy last reported refused, so health reads broken in this process until it is stored again.
let refused: { home: string; text: string } | undefined;
// ok whatever the access token's expiry: agy refreshes it from the refresh token, which it never rotates.
function loginState(home: string): { text?: string; health: AuthHealth } {
  try {
    const text = readToken(privateStore(home));
    if (refused?.home === home && refused.text === text) return { health: { status: "broken", reason: `Google refused the login in ${antigravityStore(home)} as expired or revoked: ${LOGIN_FIX}` } };
    return { text, health: { status: "ok" } };
  } catch (e) {
    return { health: { status: "broken", reason: (e as Error).message } };
  }
}

// agy may have refreshed the copy's access token since it was written.
function copyTokens(dir: string) {
  if (!lstatSync(join(dir, TOKEN_FILE), { throwIfNoEntry: false })) return [];
  const { token } = JSON.parse(readToken(dir));
  return [token.access_token, token.refresh_token] as string[];
}

const loginSource: AuthSource = {
  helperEnv: (dir) => ({ ...agyDirs(dir), ...FILE_TOKENS }),
  secretEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  store: async (io, flow) => {
    const dir = antigravityStore(io.home);
    for (const d of [dirname(dir), dir]) if (!lstatSync(d, { throwIfNoEntry: false })) mkdirSync(d, { mode: 0o700 });
    privateStore(io.home);
    const found = Bun.which("agy", { PATH: process.env.PATH ?? "" });
    const agy = (...args: string[]) => flow.exec(["env", "-u", "GEMINI_API_KEY", "-u", "GOOGLE_API_KEY", found ?? "agy", "login", ...args], { ...agyDirs(dir), ...FILE_TOKENS });
    if (await agy("--no-browser")) throw new Error("`agy login` failed");
    if (await agy("--status")) throw new Error("`agy login --status` reports no login");
    const { health } = loginState(io.home);
    if (health.status === "broken") throw new Error(health.reason);
    if (found) writeFileSync(join(dir, AGY_FILE), found, { mode: 0o600 });
    return dir;
  },
  health: (io) => loginState(io.home).health,
  resolve: async (io, { dir, nono, purpose, listed, cli }) => {
    if (purpose === "probe") return { domains: LOGIN_HOSTS };
    const helper = purpose === "helper";
    if (helper && !(nono && listed)) return {};
    if (!helper && cli && !io.dry) await checkRefused(io, cli);
    const { text, health } = loginState(io.home);
    if (health.status === "broken") {
      if (helper) return {};
      throw new Error(health.reason);
    }
    return { domains: LOGIN_HOSTS, dir, files: () => (linkFree(dir, TOKEN_FILE), { [join(dir, TOKEN_FILE)]: text!, [join(dir, SESSION_FILE)]: "" }), tokens: () => copyTokens(dir) };
  },
};

const NOT_LOGGED_IN = /not (?:logged|signed) in/i;
const lines = (r: { out: string; err: string }) => `${r.out}\n${r.err}`.split("\n").filter((l) => l.trim());
// The line that says why, never one holding a token of the copy it ran on; checked whole, before clean shortens it.
const why = (r: { code: number; out: string; err: string }, tokens: string[]) => {
  const all = lines(r);
  const line = all.find((l) => NOT_LOGGED_IN.test(l)) ?? all.at(-1);
  return line && !tokens.some((t) => line.includes(t)) ? clean(line) : `exit ${r.code}`;
};
const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const refreshed = (dir: string) => {
  try {
    return copyTokens(dir);
  } catch {
    return [];
  }
};

// Runs agy on the token as a session gets it, in a scratch HOME beside the store, so agy writes nothing into the store or the host's login.
async function onCopy<T>(io: Io, text: string, host: Record<string, string>, fn: (agy: (...argv: string[]) => ReturnType<Io["run"]>, scratch: string) => Promise<T>) {
  const parent = dirname(antigravityStore(io.home));
  // A killed check leaves its copy; a live one takes at most two 30 s runs.
  for (const d of readdirSync(parent).filter((d) => d.startsWith("doctor-")).map((d) => join(parent, d)))
    if ((lstatSync(d, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - 600_000) rmSync(d, { recursive: true, force: true });
  const scratch = mkdtempSync(join(parent, "doctor-"));
  try {
    for (const [f, t] of [[TOKEN_FILE, text], [SESSION_FILE, ""]] as const) {
      mkdirSync(dirname(join(scratch, f)), { recursive: true, mode: 0o700 });
      writeFileSync(join(scratch, f), t, { mode: 0o600 });
    }
    const env = { ...host, ...agyDirs(scratch), ...FILE_TOKENS };
    return await fn((...argv) => io.run(argv, scratch, 30, { env }), scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// An agy on a refused login waits at its sign-in menu, or 60 s with -p. Any other failure (offline, an older agy) says nothing about the login.
async function checkRefused(io: Io, cli: NonNullable<AuthTarget["cli"]>) {
  const { text } = loginState(io.home);
  if (!text) return;
  try {
    const { exe, env } = cli();
    if (!exe) throw new Error("no agy on the runner's PATH that sessions cannot write");
    const r = await onCopy(io, text, env, (agy) => agy(exe, "login", "--status"));
    if (r.code !== 0 && REFUSED.test(r.err)) refused = { home: io.home, text };
  } catch (e) {
    io.log(`antigravity login not checked: ${clean((e as Error).message)}`);
  }
}

async function loginCheck(io: Io, exe: string, path: string) {
  const { text, health } = loginState(io.home);
  if (health.status === "broken") return {};
  const { token } = JSON.parse(text!);
  const store = antigravityStore(io.home);
  const recorded = lstatSync(join(store, AGY_FILE), { throwIfNoEntry: false })?.isFile() ? readFileSync(join(store, AGY_FILE), "utf8").trim() : "";
  const { GEMINI_API_KEY: _g, GOOGLE_API_KEY: _k, ...host } = process.env as Record<string, string>;
  return onCopy(io, text!, { ...host, PATH: path }, async (agy, scratch) => {
    const version = await agy(exe, "--version");
    const named = `the runner's agy ${exe} (${version.code === 0 ? clean(lines(version)[0] ?? "") || "no version" : "--version failed"})`;
    const warn = recorded && realOr(recorded) !== realOr(exe) ? `${named} is not the agy \`tender auth antigravity\` ran, ${recorded}` : undefined;
    const r = await agy(exe, "login", "--status");
    if (r.code !== 0 && REFUSED.test(r.err)) return { fail: `Google refused tender's login as expired or revoked: ${LOGIN_FIX}`, warn };
    if (r.code !== 0 || NOT_LOGGED_IN.test(`${r.out}\n${r.err}`)) return { fail: `${named} does not read tender's login: ${why(r, [token.access_token, token.refresh_token, ...refreshed(scratch)])}`, warn };
    return { ok: `${named} reads tender's login`, warn };
  });
}

/** The ticket's own HOME for agy, a sidecar of its worktree: agy keeps its config under `$HOME/.gemini`. */
export const antigravityHome = (wt: string) => `${wt}.antigravity`;
const geminiDir = (wt: string) => join(antigravityHome(wt), ".gemini");
const CONVERSATIONS = "antigravity-cli/conversations";
const ONBOARDING = "antigravity-cli/cache/onboarding.json";
const ONBOARDED = JSON.stringify({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true });
// Without Gemini API mode agy ignores GEMINI_API_KEY and falls back to an OAuth login.
const GEMINI_MODE = JSON.stringify({ modelProvider: "gemini" });
const JUDGE_AGENT = "tender-judge";
// `finish` returns the --json-schema answer; any other step is a tool, or unknown.
const JUDGE_STEPS = ["user_input", "agent_response", "finish", "checkpoint"];
// The host config of the tools a session shares, which the sidecar HOME and XDG dirs would hide; never agy's own login under ~/.config/antigravity.
const HOST_LINKS = [".config/mise", ".local/share/mise", ".gitconfig", ".config/git", ".config/gh"];
// agy's hooks.json maps hook names to their events, and has no SessionEnd: the node marks a session dead once its agy process is gone.
const NODE_HOOK = "tender";
const nodeHook = (command: string) => {
  const handlers = [{ type: "command", command, timeout: 10 }];
  return { SessionStart: handlers, Stop: handlers };
};

const STATE_FILE = "antigravity-state.json";
const STATE_HOOK = "tender-state";
// agy runs a hook in the config dir, so the clone's path is absolute. A subagent's events carry its own conversationId, and the prompt can be idle while one works.
const ROOT_EVENT = `[ "$(printf '%s\\n' "$i" | grep -E '^"(rootC|c)onversationId"' | cut -d: -f2 | sort -u | wc -l)" -eq 1 ]`;
// Go's error for a request that got no connection; when nono cannot reach the host its proxy answers `Upstream connect failed` (`Bad Gateway` behind an upstream proxy), or on a key route a 502 with that JSON. A quote inside a JSON string is escaped, so quoted text never matches a key.
const NO_CONNECTION = String.raw`"error":"([^"\\]|\\.)*(Post \\"[^"]*\\": (Upstream connect failed: |Bad Gateway|(proxyconnect tcp: )?dial tcp[ :])|Error 502, Message: [{]\\"error\\":\\"Bad Gateway\\"[}])`;
const FIELDS = `i=$(grep -oE '"(rootC|c)onversationId":"[^"]*"|"terminationReason":"ERROR"|${NO_CONNECTION}')`;
const FAILED = `f=; [ "$(printf '%s\\n' "$i" | grep -cE '^"(error|terminationReason)"')" -eq 2 ] && f=',"failed":"network"'`;
const record = (wt: string, state: "working" | "idle") =>
  `[ -d ${wt}/.tender/run ] && cd ${wt} && [ ! -L .tender ] && [ ! -L .tender/run ] && t=$(mktemp .tender/run/${STATE_FILE}.XXXXXX) && printf '{"state":"${state}","ts":%s000%s}' "$(date +%s)" "$f" > "$t" && mv -f "$t" .tender/run/${STATE_FILE}`;
const stateHooks = (wt: string) => {
  const on = (state: "working" | "idle") => [{ type: "command", command: `${FIELDS}; ${FAILED}; ${ROOT_EVENT} && ${record(quote(wt), state)}; echo '{}'`, timeout: 10 }];
  return { [STATE_HOOK]: { PreInvocation: on("working"), Stop: on("idle") } };
};

const tenders = (hook: unknown, ours: RegExp) => {
  const commands = hook && typeof hook === "object" && !Array.isArray(hook) ? Object.values(hook).filter(Array.isArray).flat().map((h) => h?.command) : [];
  return commands.length > 0 && commands.every((c) => typeof c === "string" && ours.test(c));
};

export const antigravity: Agent = {
  binary: "agy",
  optIn: true,
  isolate: true,
  // HOME goes in argv, inside the sandbox: exported before `nono run`, it would move the host's git identity and nono's own $HOME expansion. XDG dirs too, as agy reads them and the profiles pass the host's.
  launch: (wt, prompt, nono, a = {}) => [`export CODEX_HOME=${codexHome(wt)} CLAUDE_CONFIG_DIR=${claudeHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}`, ["env", ...envArgs(agyDirs(antigravityHome(wt))), ...(a.source === "login" ? [...envArgs(FILE_TOKENS), "agy"] : ["agy", "--settings", quote(GEMINI_MODE)]), "--dangerously-skip-permissions", "--add-dir", wt, ...(a.model ? ["--model", quote(a.model)] : []), ...(a.effort ? ["--effort", quote(a.effort)] : []), "-i", prompt]],
  store: (wt) => [geminiDir(wt), CONVERSATIONS],
  // SQLite with opaque blobs and no recorded cwd: tail, status and hand-off never pick one, so state comes from its hooks alone.
  transcripts,
  cwd: () => undefined,
  nested: () => false,
  live: async () => (wt, since, now) => hookState(wt, STATE_FILE, since, now),
  hookFailure: (wt, since, now) => hookFailure(wt, STATE_FILE, since, now),
  noTranscript: "agy's format is not readable",
  stateFile: STATE_FILE,
  interrupt: "Escape",
  efforts: ["low", "medium", "high", "xhigh"],
  home: antigravityHome,
  envPrefixes: ["GEMINI", "GOOGLE_GEMINI", "ANTIGRAVITY", "AGY"],
  seed: (io, wt, _root, { primary, nono, mcp }) => {
    if (primary && mcp && Object.keys(mcp).length) io.log(`antigravity does not load the repo's mcp servers yet: ${Object.keys(mcp).join(", ")}`);
    if (!primary && !nono) return;
    io.log(`${io.dry ? "dry: " : ""}seed ${geminiDir(wt)}`);
    if (io.dry) return;
    rmSync(antigravityHome(wt), { recursive: true, force: true });
    mkdirSync(dirname(join(geminiDir(wt), ONBOARDING)), { recursive: true, mode: 0o700 });
    writeFileSync(join(geminiDir(wt), ONBOARDING), ONBOARDED, { mode: 0o600 });
    if (primary) {
      mkdirSync(join(geminiDir(wt), "config"), { mode: 0o700 });
      writeFileSync(join(geminiDir(wt), "config/hooks.json"), JSON.stringify(stateHooks(wt)), { mode: 0o600 });
    }
    for (const p of HOST_LINKS.filter((p) => existsSync(join(io.home, p)))) {
      mkdirSync(dirname(join(antigravityHome(wt), p)), { recursive: true, mode: 0o700 });
      symlinkSync(join(io.home, p), join(antigravityHome(wt), p));
    }
  },
  loginStore: antigravityStore,
  dropLogin: (wt) => {
    const home = antigravityHome(wt);
    linkFree(home, TOKEN_FILE);
    if (!lstatSync(join(home, dirname(TOKEN_FILE)), { throwIfNoEntry: false })) return;
    // Pinned at each level: a session child that outlived its window can still swap one for a link.
    inDir(home, (h) =>
      inDir(`${h}/.gemini`, (g) =>
        inDir(`${g}/antigravity-cli`, (d) => {
          const rmFile = (f: string) => lstatSync(`${d}/${f}`, { throwIfNoEntry: false })?.isFile() && rmSync(`${d}/${f}`);
          const token = basename(TOKEN_FILE);
          // The known files first: a dir without read permission still unlinks them but cannot be listed.
          for (const f of [token, basename(SESSION_FILE)]) rmFile(f);
          // agy leaves a few of these; the session can add any number, and this runs on the runner's event loop.
          for (const f of readdirSync(d).filter((f) => f.startsWith(`${token}.tmp-`)).slice(0, 1000)) rmFile(f);
        }),
      ),
    );
  },
  auth: {
    "api-key": {
      // nono names the base URL variable after the route: agy reads GOOGLE_GEMINI_BASE_URL, not GEMINI_BASE_URL.
      ...apiKey("google_gemini", API_KEY_FILE, { upstream: `https://${API_HOST}`, env_var: "GEMINI_API_KEY", inject_header: "x-goog-api-key", credential_format: "{}", endpoint_rules: [{ method: "*", path: "/**" }] }, { session: API_KEY_SETUP, judge: API_KEY_SETUP }),
      secretEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    },
    login: loginSource,
  },
  events: () => [],
  say: () => "",
  transcriptId: new RegExp(`^(${UUID})\\.db$`),
  // The person's own agy on their own login, so no Gemini API mode.
  resume: (session, prompt) => (session ? ["agy", "--resume", session] : ["agy", "-i", prompt]),
  userHome: (_env, home) => join(home, ".gemini"),
  hooks: {
    file: "config/hooks.json",
    merge: (text, command, ours) => {
      const s = text.trim() ? JSON.parse(text) : {};
      if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("not a JSON object");
      if (Object.hasOwn(s, NODE_HOOK) && !tenders(s[NODE_HOOK], ours)) throw new Error(`its "${NODE_HOOK}" hook is not tender's: rename or remove it`);
      return JSON.stringify(s[NODE_HOOK]) === JSON.stringify(nodeHook(command)) ? text : `${JSON.stringify({ ...s, [NODE_HOOK]: nodeHook(command) }, null, 2)}\n`;
    },
    print: (command) => JSON.stringify({ [NODE_HOOK]: nodeHook(command) }, null, 2),
    // agy parses hook output strictly: only Stop's decision and reason, which it injects as a system message, carry text.
    reply: (_event, text) => ({ decision: "continue", reason: text }),
    // agy caps consecutive Stop continuations at 10 and discards the reply of the 11th (executionNum 10); a continue after an ERROR turn only triggers another failing request.
    pull: (event, input) => !(event === "Stop" && ((typeof input?.executionNum === "number" && input.executionNum >= 10) || input?.terminationReason === "ERROR")),
  },
  judge: {
    // HOME in argv, not env, for the same reason as launch.
    argv: (exe, model, prompt, dir, spec, _off, source) => ["env", `HOME=${join(dir, "home")}`, ...(source === "login" ? [...envArgs(FILE_TOKENS), exe] : [exe, "--settings", GEMINI_MODE]), "--agent", JUDGE_AGENT, "--mode", "plan", "--output-format", "stream-json", "--json-schema", JSON.stringify(spec.schema), "--model", model, "-p", prompt],
    // agy has no system-prompt or tool flag, only an agent file; `finish` is the tool that returns the --json-schema answer, and without it there is none.
    env: (_home, dir, spec) => {
      const agents = join(dir, "cwd/.agents/agents");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, `${JUDGE_AGENT}.md`), `---\nname: ${JUDGE_AGENT}\ndescription: tender's judge\ntools: [finish]\nexcludeDefaultComponents: true\nsubagent: false\n---\n\n${spec.system}\n`);
      return {};
    },
    reply: (out) => {
      let events;
      try {
        events = out.trim().split("\n").map((l) => JSON.parse(l));
      } catch {
        throw new BadReply(`antigravity answered no JSON: ${clean(redact(out), 200)}`);
      }
      const o = events.at(-1)?.result;
      if (o?.status !== "SUCCESS") throw new Error(`antigravity: status ${clean(redact(String(o?.status)))}${typeof o?.error === "string" ? `: ${clean(redact(o.error))}` : ""}`);
      if (events[0]?.init?.agent !== JUDGE_AGENT) throw new Error(`antigravity: the run did not start as ${JUDGE_AGENT}`);
      // Both end in SUCCESS and exit 0: a call agy denied is in `denied_actions`, one of a tool the agent file does not list only in its step.
      const odd = events.slice(1, -1).find((e) => !JUDGE_STEPS.includes(e?.step_update?.step_type));
      if (odd !== undefined) throw new BadReply(`antigravity: the judge tried a tool: ${clean(redact(String(odd?.step_update?.tool_name ?? JSON.stringify(odd))))}`);
      const denied = o.denied_actions ?? [];
      if (!Array.isArray(denied) || denied.length) throw new BadReply(`antigravity: the judge tried a tool: ${clean(redact(JSON.stringify(denied)))}`);
      // `response` joins every attempt, those the schema refused included.
      const answer = o.structured_output;
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new BadReply(`antigravity answered no structured output: ${clean(redact(String(o.response)))}`);
      return answer;
    },
  },
  doctor: (home, primary, source) => {
    const domains = source === "login" ? LOGIN_HOSTS : [API_HOST];
    return {
      helper: source === "login" ? () => {
        const { health } = loginState(home);
        return health.status === "broken" ? `its agentClis helper agy gets no Antigravity login: ${health.reason}` : `its agentClis helper agy runs on a copy of tender's Antigravity login in each session's <ID>.antigravity, which the session can read`;
      } : undefined,
      ...(source === "login" && { login: loginCheck }),
      deny: { probe: "reads of the Antigravity API-key file and login store are denied", write: [], read: [join(home, API_KEY_FILE), join(home, LOGIN_HOME), join(home, LOGIN_HOME, TOKEN_FILE)] },
      ...(primary && { reach: { probe: `Antigravity reaches ${domains.join(" and ")}`, domains } }),
    };
  },
  manual: [["an Antigravity session starts with no onboarding, login, trust or update prompt", false]],
};

// The sidecar is sandbox-writable: a linked .gemini or antigravity-cli would point host-side status and tail at any .db.
function transcripts(wt: string) {
  const dirs = ["", ".gemini", ".gemini/antigravity-cli", `.gemini/${CONVERSATIONS}`].map((p) => join(antigravityHome(wt), p));
  try {
    if (!dirs.every((d) => lstatSync(d).isDirectory())) return [];
  } catch {
    return [];
  }
  return files(dirs.at(-1)!, ".db");
}
