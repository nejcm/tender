import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Io, Run } from "../../types";
import { cached, findBun, findExe, nonEmpty, real, TENDER_DIR, writableBy } from "../../util";
import { pick, type AuthSource } from "../agent";

/** The host login tender keeps fresh, relative to home. */
export const CREDENTIALS = ".claude/.credentials.json";
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";
const WINDOW_MS = 300_000;
const DAY_MS = 86_400_000;

const CAPTURE_JS =
  'try{const f=require("node:fs"),d=process.env.HOME+"/.claude/",w=Date.now()+3000;while(f.existsSync(d+".oauth_refresh.lock")&&Date.now()<w)Bun.sleepSync(50);const c=JSON.parse(f.readFileSync(d+".credentials.json","utf8"));const o=c!==null&&typeof c==="object"&&!Array.isArray(c)&&Object.hasOwn(c,"claudeAiOauth")?c.claudeAiOauth:null;const t=o?.accessToken,e=o?.expiresAt;if(typeof t==="string"&&/^[A-Za-z0-9._-]+$/.test(t)&&Number.isSafeInteger(e)&&e>Date.now()+30000){process.stdout.write(t);process.exit(0)}}catch{}process.exit(1)';
/** -p skips bash env imports, the lock wait a rotation in flight. */
export const CAPTURE_COMMAND = ["/bin/sh", "-p", "-c", 'cd / && exec /usr/bin/env -i HOME="$HOME" "$TENDER_BUN" --no-env-file -e "$1"', "sh", CAPTURE_JS];

export const findClaude = (run: Run, writable: string[], which?: (cmd: string) => string | null) => findExe("claude", run, writable, which);

export interface Login {
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  scopes: unknown[];
  refreshToken: boolean;
}

const int = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : undefined);

/** Expiry and scope metadata of the host login, never its tokens; undefined if the file is missing. */
export function readLogin(home: string): Login | undefined {
  const file = join(home, CREDENTIALS);
  let c: any;
  try {
    c = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    // A parse error can quote the file, tokens included.
    throw new Error(`${file} is unreadable or not JSON`);
  }
  const o = c?.claudeAiOauth;
  return { expiresAt: int(o?.expiresAt), refreshTokenExpiresAt: int(o?.refreshTokenExpiresAt), scopes: Array.isArray(o?.scopes) ? o.scopes : [], refreshToken: nonEmpty(o?.refreshToken) };
}

/** Claude refreshes only inside its own 5-minute window. */
export const needsRefresh = (expiresAt: number, now: number) => expiresAt - now < WINDOW_MS;

/** Throws for a login sessions cannot use; returns a warning for one that may soon need `claude auth login`. */
export function checkLogin(l: Login | undefined, now: number): string | undefined {
  const fix = "run `claude auth login`";
  if (!l) throw new Error(`~/${CREDENTIALS} is missing: ${fix}`);
  if (!l.refreshToken) throw new Error(`the Claude login has no refresh token: ${fix}`);
  if (!l.scopes.includes("user:inference")) throw new Error(`the Claude login lacks the user:inference scope: ${fix}`);
  if (l.expiresAt === undefined) throw new Error(`the Claude login has no valid expiresAt: ${fix}`);
  if (l.refreshTokenExpiresAt === undefined) return `the Claude login's time limit is unknown; if sessions start failing, ${fix}`;
  const left = l.refreshTokenExpiresAt - now;
  if (left <= 0) throw new Error(`the Claude login reached its time limit: ${fix}`);
  if (left < 3 * DAY_MS) return `the Claude login ends in ${Math.floor(left / 3_600_000)}h: ${fix} before then`;
}

const REFRESH = ["-p", "/cost", "--safe-mode", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"];

/** A single-flight check that runs Claude's own refresh of the host login inside its window, with a clean env. */
export function refresher(claude: () => Promise<string>, home: string, log: (msg: string) => void, now = Date.now) {
  let inFlight: Promise<void> | undefined;
  let ended = false;
  const check = async () => {
    const l = readLogin(home);
    const before = l?.expiresAt;
    if (before === undefined || !needsRefresh(before, now())) return;
    const over = l!.refreshTokenExpiresAt !== undefined && l!.refreshTokenExpiresAt <= now();
    if (over && !ended) log("claude login reached its time limit, not refreshing: run `claude auth login`");
    if ((ended = over)) return;
    // timeout kills the whole child group and still fires if tender dies.
    const argv = ["/usr/bin/timeout", "-k", "5", "60", await claude(), ...REFRESH];
    const code = await Bun.spawn(argv, { cwd: TENDER_DIR, env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" }, stdio: ["ignore", "ignore", "ignore"] }).exited;
    const after = readLogin(home)?.expiresAt ?? 0;
    log(`claude login refresh ${after > before ? "ok" : code === 0 ? "unchanged" : "failed"}, exit ${code}`);
  };
  return () => (inFlight ??= check()
    .catch((e) => log(`claude login refresh failed: ${e.message}`))
    .finally(() => (inFlight = undefined)));
}

/** Startup check for nono lanes: throws for an unsafe host, only logs login problems; unless dry, runs one refresh check and returns it for a timer. */
export async function hostLogin(io: Io, writable: string[], now = Date.now, find = findClaude) {
  // The refresh runs with tender's dir as cwd, and Claude reads that dir's settings and git config.
  if (writableBy([TENDER_DIR, real(TENDER_DIR)], writable)) throw new Error(`tender's dir ${TENDER_DIR} is under a path sessions can write`);
  findBun(writable);
  let login: Login | undefined;
  try {
    login = readLogin(io.home);
    const warn = checkLogin(login, now());
    if (warn) io.log(warn);
  } catch (e) {
    io.log((e as Error).message);
  }
  if (io.dry) return void io.log("dry: refresh the claude login when it expires within 5 minutes");
  const claude = cached(() => find(io.run, writable));
  // Without a login, Codex-only hosts may have no claude at all; the refresher resolves it once a login appears.
  if (login) await claude();
  const check = refresher(claude, io.home, io.log, now);
  await check();
  return check;
}

const ACCOUNT = ["hasCompletedOnboarding", "lastOnboardingVersion", "oauthAccount", "userID"];
const PROJECT = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true };
export const claudeConfig = (root: string, account = {}) => JSON.stringify({ ...account, projects: { [root]: PROJECT } }, null, 2);

function claudeAccount(home: string) {
  try {
    return pick(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")), ACCOUNT);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return {};
  }
}

const launchHealth: AuthSource["health"] = (io, nono, now = Date.now()) => {
  try {
    if (!nono) {
      const token = join(io.home, CLAUDE_TOKEN);
      if (!(existsSync(token) && readFileSync(token, "utf8").trim())) throw new Error(`${token} is missing or empty: run \`claude setup-token\` and save the token it prints there (chmod 600)`);
      return { status: "ok" };
    }
    const login = readLogin(io.home);
    const warning = checkLogin(login, now);
    return login?.refreshTokenExpiresAt === undefined ? { status: "ok", warning } : { status: "expiry", expiresAt: login.refreshTokenExpiresAt, warning };
  } catch (e) {
    return { status: "broken", reason: (e as Error).message };
  }
};

// The capture's own token test; the launch check leaves a missing token to Claude's refresh.
const usableAccess = (home: string) => {
  try {
    const t = JSON.parse(readFileSync(join(home, CREDENTIALS), "utf8"))?.claudeAiOauth?.accessToken;
    return typeof t === "string" && /^[A-Za-z0-9._-]+$/.test(t);
  } catch {
    return false;
  }
};

const health: AuthSource["health"] = (io, nono, now) => {
  const state = launchHealth(io, nono, now);
  return state.status === "broken" || !nono || usableAccess(io.home) ? state : { status: "broken", reason: "the Claude login has no usable access token: run `claude auth login`" };
};

export const claudeLogin: AuthSource = {
  secretEnv: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
  health,
  beforeLaunch: (io, nono) => {
    const state = launchHealth(io, nono);
    if (state.status === "broken") throw new Error(state.reason);
    if (state.warning) io.log(state.warning);
  },
  resolve: async (io, { dir, nono, purpose }) => ({
    ...(nono && {
      routes: { anthropic_oauth: { upstream: "https://api.anthropic.com", credential_key: "cmd://anthropic_oauth", env_var: "CLAUDE_CODE_OAUTH_TOKEN", credential_format: "Bearer {}" } },
      capture: { anthropic_oauth: { command: CAPTURE_COMMAND, timeout_secs: 5, cache_ttl_secs: 0 } },
      ...(purpose === "judge" && { domains: ["api.anthropic.com"] }),
    }),
    ...(!nono && purpose === "primary" && { shellEnv: `CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/${CLAUDE_TOKEN}")" || exit 1\nexport CLAUDE_CODE_OAUTH_TOKEN\n` }),
    ...((purpose === "primary" || (purpose === "helper" && nono)) && {
      files: (root = dir) => ({ [join(dir, ".claude.json")]: claudeConfig(root, claudeAccount(io.home)) }),
    }),
  }),
  start: (cfg, io) => (Object.values(cfg.repos).some((r) => r.sandbox === "nono") ? hostLogin(io, [cfg.workspaceRoot]) : Promise.resolve(undefined)),
};
