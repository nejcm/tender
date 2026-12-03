import { existsSync, mkdirSync, opendirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { type Agent, argSummary, jsonl, nodeHooks, pick, textOf, tmpHome, UUID } from "../agent";
import { checkLogin, CREDENTIALS, hostLogin, readLogin } from "./auth";
import { codexHome } from "../codex";
import type { Deliverer } from "../../node/deliver";
import type { Session } from "../../node/registry";
import type { Live, State } from "../../session/state";
import type { Io } from "../../types";
import { clean, findBun, inDir, quote, readIn } from "../../util";

const CLAUDE = new Map<unknown, State>([["busy", "working"], ["waiting", "waiting"], ["idle", "idle"]]);
const MAX_SESSION = 64 * 1024;
const SOCKET_MS = 5000;
const ABSOLUTE = /^\/.{0,4095}$/;

/** A `claude setup-token` token for `sandbox: "none"` lanes, relative to home; read by the launch script on the host. nono lanes get a phantom from nono's proxy instead. */
export const CLAUDE_TOKEN = ".claude-tender/oauth-token";

/** The ticket's own Claude config dir, a sidecar of its worktree. */
export const claudeHome = (wt: string) => `${wt}.claude`;
/** Claude Code's project dir name for a cwd: every non-alphanumeric char becomes "-". */
export const claudeDir = (wt: string) => join(claudeHome(wt), "projects", wt.replace(/[^A-Za-z0-9]/g, "-"));

/** Claude's session records as live state by exact cwd, newest session wins. */
export function parseAgents(list: unknown[]): Map<string, Live> {
  const m = new Map<string, Live & { at: number }>();
  for (const a of list as any[]) {
    if (!a || typeof a !== "object" || typeof a.cwd !== "string" || a.cwd.length > 4096) continue;
    const at = typeof a.startedAt === "number" && Number.isFinite(a.startedAt) ? a.startedAt : 0;
    if ((m.get(a.cwd)?.at ?? -1) > at) continue;
    const state = CLAUDE.get(a.status) ?? "unknown";
    const waitingFor = state === "waiting" && typeof a.waitingFor === "string" ? clean(a.waitingFor, 60) || null : null;
    m.set(a.cwd, { state, since: null, waitingFor, at });
  }
  return new Map([...m].map(([cwd, { at, ...l }]) => [cwd, l]));
}

const startTime = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  return s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
};

/** `<dir>/sessions/<pid>.json` records whose process is still running, the files `claude agents` reads; never runs the agent-writable config. */
export function claudeSessions(dir: string): unknown[] {
  const sessions = join(dir, "sessions");
  let names: string[];
  try {
    names = inDir(sessions, (d) => {
      const it = opendirSync(d);
      try {
        const out: string[] = [];
        // The session can flood its own dir; inspect a bounded number of entries.
        for (let e, n = 0; n < 1000 && (e = it.readSync()); n++) out.push(e.name);
        return out;
      } finally {
        it.closeSync();
      }
    });
  } catch {
    return [];
  }
  return names.filter((f) => /^[1-9]\d{0,9}\.json$/.test(f)).slice(0, 100).flatMap((f) => {
    try {
      const s = JSON.parse(readIn(sessions, f, MAX_SESSION) ?? "null");
      // The recorded start time tells a live session from a recycled pid.
      return s?.pid === Number.parseInt(f) && typeof s.procStart === "string" && s.procStart === startTime(s.pid) ? [s] : [];
    } catch {
      return [];
    }
  });
}

// nudge()'s reader: asyncRewake wakes even an idle prompt on exit 2, and the newest waiter retires older ones. Timeout just under 2^31 ms.
export const INBOX_HOOK = 'head -c 1048576 >/dev/null; cd "$CLAUDE_PROJECT_DIR" && echo $$ > .tender/run/inbox.pid || exit 0; while [ "$(cat .tender/run/inbox.pid 2>/dev/null)" = $$ ]; do mv .tender/run/inbox .tender/run/inbox.$$ 2>/dev/null && { head -c 4096 .tender/run/inbox.$$ >&2; rm -f .tender/run/inbox.$$; exit 2; }; sleep 2; done';
/** pgrep -f pattern for a running waiter; anchored, as Claude's own argv carries the hook text too. */
export const INBOX_WAITER = "^[^ ]*sh -c head -c 1048576 .*inbox\\.pid";
const SESSION_SETTINGS = JSON.stringify({ skipDangerousModePermissionPrompt: true, promptSuggestionEnabled: false, hooks: { Stop: [{ hooks: [{ type: "command", command: INBOX_HOOK, asyncRewake: true, timeout: 2147483 }] }] } });

export const claude: Agent = {
  launch: (wt, prompt, nono, a = {}) => [`${nono ? "export" : `CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/${CLAUDE_TOKEN}")" || exit 1\nexport CLAUDE_CODE_OAUTH_TOKEN`} CLAUDE_CONFIG_DIR=${claudeHome(wt)} CODEX_HOME=${codexHome(wt)} CLAUDE_CODE_TMPDIR=${tmpHome(wt)}`, ["claude", "--permission-mode", "bypassPermissions", "--settings", `'${SESSION_SETTINGS}'`, ...(a.model ? ["--model", quote(a.model)] : []), ...(a.effort ? ["--effort", quote(a.effort)] : []), prompt]],
  store: (wt) => [claudeHome(wt), "projects"],
  transcripts: (wt) => jsonl(claudeDir(wt)),
  cwd: (o) => o?.cwd,
  live: async (_home, wts) => {
    const ms = wts.map((wt) => parseAgents(claudeSessions(claudeHome(wt))));
    return (wt) => ms[wts.indexOf(wt)]?.get(wt);
  },
  efforts: ["low", "medium", "high", "xhigh", "max"],
  home: claudeHome,
  envPrefixes: ["CLAUDE", "ANTHROPIC"],
  seed: (io, wt, root, { primary, nono }) => {
    if (primary || nono) seedClaude(io, claudeHome(wt), root);
  },
  events: (o) => {
    const out: [string, string][] = [];
    const content = o?.message?.content;
    if ((o?.type === "assistant" || o?.type === "user") && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "text" && o.type === "assistant" && typeof b.text === "string") out.push(["say", clean(b.text)]);
        else if (b?.type === "tool_use" && typeof b.name === "string") out.push([b.name, argSummary(b.input)]);
        else if (b?.type === "tool_result" && b.is_error === true) out.push(["ERROR", clean(textOf(b.content))]);
      }
    }
    return out;
  },
  say: (o) => (o?.type === "assistant" ? textOf(o.message?.content) : ""),
  transcriptId: new RegExp(`^[^/]+/(${UUID})\\.jsonl$`),
  resume: (session, prompt) => (session ? ["claude", "--resume", session] : ["claude", prompt]),
  hostSecrets: ["CLAUDE_CODE_OAUTH_TOKEN"],
  check: (io, nono) => {
    const token = join(io.home, CLAUDE_TOKEN);
    // An empty CLAUDE_CODE_OAUTH_TOKEN reads as unset, so the session would start logged out.
    if (!nono && !(existsSync(token) && readFileSync(token, "utf8").trim())) throw new Error(`${token} is missing or empty: run \`claude setup-token\` and save the token it prints there (chmod 600)`);
    const warn = nono ? checkLogin(readLogin(io.home), Date.now()) : undefined;
    if (warn) io.log(warn);
  },
  inboxWaiter: INBOX_WAITER,
  userHome: (env, home) => env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
  hooks: {
    file: "settings.json",
    print: (command) => JSON.stringify({ hooks: nodeHooks(command) }, null, 2),
    address: (env) => (typeof env.CLAUDE_CODE_MESSAGING_SOCKET === "string" && ABSOLUTE.test(env.CLAUDE_CODE_MESSAGING_SOCKET) ? env.CLAUDE_CODE_MESSAGING_SOCKET : null),
    reply: (event, text) => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
  },
  deliverer: () => claudeSocket,
  judge: {
    argv: (exe, model, prompt, _dir, spec) => [exe, "-p", prompt, "--model", model, "--system-prompt", spec.system, "--tools", "", "--strict-mcp-config", "--safe-mode", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json", "--json-schema", JSON.stringify(spec.schema)],
    env: async (cfg, _io, base, home, dir) => ({ ...base, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_TMPDIR: join(dir, "tmp"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", TENDER_BUN: findBun([cfg.workspaceRoot]) }),
    reply: (out) => {
      const o = JSON.parse(out);
      if (o?.is_error) throw new Error(`claude: ${clean(String(o.result ?? o.subtype), 200)}`);
      return o?.structured_output;
    },
  },
  doctor: (home) => ({ deny: { probe: "writes to ~/.claude* and reads of .credentials.json are denied", write: [".claude/CLAUDE.md", ".claude/settings.json", ".claude-tender/settings.json", ".claude-tender/CLAUDE.md"].map((p) => join(home, p)), read: [join(home, CREDENTIALS)] } }),
  manual: [["your CLAUDE.md, AGENTS.md and skills load in a sandboxed session", true]],
  // Any nono repo, whatever its agent: nono's credential capture serves every lane's Claude helper.
  hostRefresh: (cfg, io) => (Object.values(cfg.repos).some((r) => r.sandbox === "nono") ? hostLogin(io, [cfg.workspaceRoot]) : Promise.resolve(undefined)),
};

const post = (path: string, line: string) =>
  new Promise<void>((done, fail) => {
    const sock = createConnection(path, () => sock.end(line, (e?: Error | null) => (e ? fail(e) : done())));
    // A wall-clock limit: an idle timeout never fires while a write to a peer that does not read is stalled.
    const timer = setTimeout(() => sock.destroy(new Error(`no answer from ${path} in ${SOCKET_MS / 1000}s`)), SOCKET_MS);
    sock.on("close", () => clearTimeout(timer));
    sock.on("error", fail);
  });

// shortcut: unverified line format (the docs name only the auth line); confirm against a live session in the P0b harness.
const socketLine = (s: Session, text: string) => post(s.address!, `${JSON.stringify({ type: "message", text })}\n`);
/** Claude Code's cross-session socket: a message mid-turn is read between tool calls, and one to an idle session starts a turn. */
export const claudeSocket: Deliverer = { inject: socketLine, wake: socketLine };

const TEMPLATE = ["settings.json", "CLAUDE.md", "AGENTS.md", "skills", "plugins"];
const ACCOUNT = ["hasCompletedOnboarding", "lastOnboardingVersion", "oauthAccount", "userID"];

// An ancestor ~/.claude/CLAUDE.md counts as project memory once CLAUDE_CONFIG_DIR moves; its imports would block on a dialog.
const SESSION_PROJECT = { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: false, hasClaudeMdExternalIncludesWarningShown: true };

// Fresh per start, so nothing a session left there carries over. Account keys come from the host login's ~/.claude.json; trust goes on the session clone.
export function seedClaude(io: Io, dir: string, root: string) {
  const tpl = join(io.home, ".claude-tender");
  io.log(`${io.dry ? "dry: " : ""}seed ${dir} from ${tpl}`);
  if (io.dry) return;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of TEMPLATE) if (existsSync(join(tpl, f))) symlinkSync(realpathSync(join(tpl, f)), join(dir, f));
  let o: any = {};
  try {
    o = JSON.parse(readFileSync(join(io.home, ".claude.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ ...pick(o, ACCOUNT), projects: { [root]: SESSION_PROJECT } }, null, 2), { mode: 0o600, flag: "wx" });
}
