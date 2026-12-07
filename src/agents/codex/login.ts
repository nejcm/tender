import { createHash } from "node:crypto";
import { closeSync, constants as C, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pick, type AuthSource } from "../agent";
import type { Io } from "../../types";
import { inDir, once, write } from "../../util";

/** The ChatGPT login sessions copy, relative to home; only the host holds and uses its refresh token. */
export const CODEX_AUTH = ".codex-tender/auth.json";
const REFRESH_MARGIN = 24 * 3600_000;
// What an access-token ChatGPT login needs; API keys, PATs, Bedrock keys and anything newer stay on the host.
const LOGIN = ["auth_mode", "last_refresh"];
const TOKENS = ["id_token", "access_token", "account_id", "login_owner_id"];
// app-server's `account/read` with `refreshToken` forces a refresh. flock: two concurrent refreshes of a rotating token invalidate the login.
// A login changed while waiting ($2 is the content hash tender read) was already refreshed; app-server never holds the lock.
const REFRESH = [
  'export CODEX_HOME="$1"',
  'exec {L}<"$CODEX_HOME" && flock -w 30 "$L" || exit 1',
  'h=$(sha256sum <"$CODEX_HOME/auth.json" 2>/dev/null); [[ ${h%% *} == "$2" ]] || exit 0',
  'coproc APP { exec {L}<&- codex app-server 2>/dev/null; }',
  `printf '%s\\n' '{"method":"initialize","id":0,"params":{"clientInfo":{"name":"tender","version":"1"}}}' '{"method":"initialized"}' '{"method":"account/read","id":1,"params":{"refreshToken":true}}' >&"\${APP[1]}"`,
  `while IFS= read -r l <&"\${APP[0]}"; do [[ $l == '{"id":1,'* ]] && { exec {APP[1]}>&-; wait; exit 0; }; done`,
  "exit 1",
].join("\n");
// A content hash, not mtime: uutils `stat` rounds `%.9Y`, so a time stamp never matched there.
export const authStamp = (file: string) => (existsSync(file) ? new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex") : "");
export const codexRefresh = (home: string, seen: string) => ["bash", "-c", REFRESH, "tender-codex-refresh", join(home, ".codex-tender"), seen];

const expiresAt = (o: any) => {
  try {
    const exp = JSON.parse(Buffer.from(String(o.tokens.access_token).split(".")[1]!, "base64url").toString()).exp;
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch {
    return 0;
  }
};

const FIX = "run `CODEX_HOME=~/.codex-tender codex login`";

function loadCodex(file: string) {
  let o: any;
  try {
    o = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is missing or unreadable: ${FIX}`);
  }
  if (typeof o?.tokens?.access_token !== "string" || typeof o.tokens.refresh_token !== "string") throw new Error(`${file} is not a ChatGPT login: ${FIX}`);
  return o;
}

/** The template's ChatGPT login, allowlisted, with an empty refresh token (Codex rejects a missing one); refreshed on the host first when it expires within a day. */
export async function codexLogin(io: Io, now = Date.now()) {
  const file = join(io.home, CODEX_AUTH);
  const seen = authStamp(file);
  let o = loadCodex(file);
  if (expiresAt(o) - now < REFRESH_MARGIN) {
    await write(io, codexRefresh(io.home, seen)).catch(() => undefined);
    if (!io.dry && expiresAt((o = loadCodex(file))) - now < REFRESH_MARGIN) throw new Error(`could not refresh the Codex login in ${file}: ${FIX}`);
  }
  return JSON.stringify({ ...pick(o, LOGIN), tokens: { ...pick(o.tokens, TOKENS), ...(o.tokens.oauth_provenance && { oauth_provenance: pick(o.tokens.oauth_provenance, ["issuer", "client_id"]) }), refresh_token: "" } });
}

// Host-owned record, beside the session-writable dir, of the account, user and token hash `dir`'s login was last written with.
const codexAccount = (dir: string) => `${dir}-account`;
const MAX_AUTH = 64 * 1024;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// A login's ChatGPT account and user (its id_token `sub`), or undefined without both: account_id alone is a shared workspace.
function codexIdentity(o: any) {
  let user: unknown;
  try {
    user = JSON.parse(Buffer.from(String(o.tokens.id_token).split(".")[1]!, "base64url").toString()).sub;
  } catch {}
  const account = o?.tokens?.account_id;
  return typeof account === "string" && account && typeof user === "string" && user ? { account, user } : undefined;
}

// `dir`'s record when it is for `id`'s account and user.
function codexRecorded(dir: string, id: { account: string; user: string }) {
  try {
    const r = JSON.parse(readFileSync(codexAccount(dir), "utf8"));
    return r.account === id.account && r.user === id.user && typeof r.token === "string" ? (r as { token: string; prev?: string }) : undefined;
  } catch {
    return undefined;
  }
}

const accountRecord = (id: { account: string; user: string }, token: string, prev?: string) => JSON.stringify({ ...id, token: sha(token), ...(prev && { prev }) });

function record(dir: string, id: { account: string; user: string }, token: string, prev?: string) {
  writeFileSync(`${codexAccount(dir)}.tmp`, accountRecord(id, token, prev), { mode: 0o600 });
  renameSync(`${codexAccount(dir)}.tmp`, codexAccount(dir));
}

/** Rewrites a session's existing Codex `auth.json` with `login` when it still holds the token tender last wrote for the same account and user, keeping its `agent_identity`. */
export function refreshCodexCopy(io: Io, dir: string, login: string): "written" | "same" | "changed" | "skipped" {
  const next = JSON.parse(login);
  const id = codexIdentity(next);
  const rec = id && codexRecorded(dir, id);
  if (io.dry || !rec) return "skipped";
  try {
    // Pinned no-follow: the session can write `dir`, so every path below goes through the fd.
    return inDir(dir, (d) => {
      if (statSync(d).uid !== process.getuid!()) throw new Error("not owned by this user");
      const read = () => {
        const fd = openSync(`${d}/auth.json`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.nlink !== 1 || st.size > MAX_AUTH) throw new Error("auth.json must be a regular file with one link under 64 KiB");
          const buf = Buffer.alloc(MAX_AUTH + 1);
          return JSON.parse(buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0)));
        } catch (e) {
          if (e instanceof SyntaxError) return {};
          throw e;
        } finally {
          closeSync(fd);
        }
      };
      const old = read();
      const token = old?.tokens?.access_token;
      const hash = typeof token === "string" ? sha(token) : "";
      if (token === next.tokens.access_token) {
        if (rec.token !== hash) record(dir, id, token);
        return "same";
      }
      if (hash !== rec.token && hash !== rec.prev) return "changed";
      const tmp = `${d}/auth.json.tmp`;
      rmSync(tmp, { force: true });
      const out = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(out, JSON.stringify({ ...next, ...(old.agent_identity && { agent_identity: old.agent_identity }) }));
      } finally {
        closeSync(out);
      }
      // First, so a crash after the rename still finds the new token recorded; prev covers a lost rename.
      record(dir, id, next.tokens.access_token, hash);
      // shortcut: a session `codex login` landing between this re-read and the rename is overwritten; Bun has no flock to take Codex's lock.
      if (read()?.tokens?.access_token !== token) {
        rmSync(tmp, { force: true });
        return "changed";
      }
      renameSync(tmp, `${d}/auth.json`);
      return "written";
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "skipped";
    throw e;
  }
}

/** A warning when the template config lacks tender's Codex state hooks, without which answers and PR feedback are never delivered. */
export function codexHooksWarning(home: string) {
  const file = join(home, ".codex-tender/config.toml");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  // Same rule as scripts/codex-hooks.sh: exactly one begin line, then exactly one end line.
  const marks = lines.flatMap((l) => (l === "# >>> tender state hooks (managed by scripts/codex-hooks.sh)" ? "b" : l === "# <<< tender state hooks" ? "e" : [])).join("");
  if (marks !== "be") return `${file} lacks tender's state hooks or their markers are damaged, so the session never reads idle and gets no answers or PR feedback: remove any damaged markers, then run \`scripts/codex-hooks.sh ~/.codex-tender/config.toml\``;
}

export function seedCodex(io: Io, dir: string, root: string) {
  const tpl = join(io.home, ".codex-tender");
  io.log(`${io.dry ? "dry: " : ""}seed ${dir} from ${tpl}`);
  if (io.dry) return;
  rmSync(dir, { recursive: true, force: true });
  rmSync(codexAccount(dir), { force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of ["AGENTS.md", "skills"]) if (existsSync(join(tpl, f))) symlinkSync(realpathSync(join(tpl, f)), join(dir, f));
  // Copies, not links: Codex rewrites config.toml in place, and the template stays out of the sandbox.
  for (const f of ["config.toml", "hooks.json"]) if (existsSync(join(tpl, f))) copyFileSync(join(tpl, f), join(dir, f));
  const cfg = join(dir, "config.toml");
  const old = existsSync(cfg) ? readFileSync(cfg, "utf8") : "";
  if (trusted(old, root)) return;
  // JSON escapes every character a TOML basic string forbids except DEL.
  const next = `${old}\n[projects.${JSON.stringify(root).replaceAll("\x7f", "\\u007F")}]\ntrust_level = "trusted"\n`;
  if (!trusted(next, root)) throw new Error(`${join(tpl, "config.toml")} cannot take a trust entry for ${root} (invalid TOML, an inline \`projects\` table, or that path already untrusted): fix it by hand`);
  writeFileSync(cfg, next);
}

const trusted = (toml: string, root: string) => {
  try {
    return (Bun.TOML.parse(toml) as any).projects?.[root]?.trust_level === "trusted";
  } catch {
    return false;
  }
};

let codexFailed = { stamp: "", until: 0 };
// Bun's parse errors can quote the token they choked on, so only the error's code or name is logged.
const errTag = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).name;

// A failed refresh spawns `codex app-server` each try, so the same template login waits an hour (in this process) before the next one.
export async function refreshCodexCopies(io: Io, sessions: () => { win: string; wid: string; dir: string }[], windows: () => Promise<{ listed: boolean; get(win: string): string | undefined }>, now = Date.now()) {
  try {
    const tpl = join(io.home, CODEX_AUTH);
    if (io.dry || !existsSync(tpl)) return;
    const id = codexIdentity(JSON.parse(readFileSync(tpl, "utf8")));
    if (!id) return;
    const bound = sessions().filter((s) => codexRecorded(s.dir, id));
    if (!bound.length) return;
    const stamp = authStamp(tpl);
    if (stamp === codexFailed.stamp && now < codexFailed.until) return;
    let login: string;
    try {
      login = await codexLogin(io, now);
    } catch (e) {
      codexFailed = { stamp, until: now + 3600_000 };
      return once(io, `Codex login copies not refreshed (${errTag(e)}): the template login is missing, not a ChatGPT login or could not be refreshed; run \`CODEX_HOME=~/.codex-tender codex login\``);
    }
    // The refresh can take a minute: a window closed or replaced meanwhile (ids are unique per tmux server) is an ended session.
    const still = await windows();
    for (const s of bound.filter((s) => still.listed && still.get(s.win) === s.wid)) {
      const file = join(s.dir, "auth.json");
      try {
        const r = refreshCodexCopy(io, s.dir, login);
        if (r === "written") io.log(`refreshed the Codex login in ${file}`);
        if (r === "changed") once(io, `${file} not refreshed: the session changed its login, so it is left as is`);
      } catch (e) {
        once(io, `${file} not refreshed (${errTag(e)}): it must be a regular file with one link under 64 KiB in a directory of this user`);
      }
    }
  } catch (e) {
    once(io, `Codex login copies not refreshed (${errTag(e)}): ${join(io.home, CODEX_AUTH)} is unreadable`);
  }
}

export function codexSource(home: (wt: string) => string): AuthSource {
  const health: AuthSource["health"] = (io) => {
    try {
      const file = join(io.home, CODEX_AUTH);
      const login = loadCodex(file);
      const expiry = expiresAt(login);
      if (!expiry || !login.tokens.refresh_token) return { status: "broken", reason: `${file} has no usable access-token expiry or refresh token: ${FIX}` };
      return { status: "expiry", expiresAt: expiry, renews: true };
    } catch (e) {
      return { status: "broken", reason: (e as Error).message };
    }
  };
  return {
    secretEnv: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
    store: async (io, flow) => {
      const dir = join(io.home, ".codex-tender");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (await flow.exec(["codex", "login"], { CODEX_HOME: dir })) throw new Error("`codex login` failed");
      const state = health(io, true);
      if (state.status === "broken") throw new Error(state.reason);
      return join(io.home, CODEX_AUTH);
    },
    health,
    resolve: async (io, { dir, purpose }) => {
      if (purpose === "probe") return {};
      const login = await codexLogin(io).catch((e) => {
        if (purpose !== "helper") throw e;
      });
      if (!login) return {};
      const copy = JSON.parse(login);
      const id = purpose === "judge" ? undefined : codexIdentity(copy);
      return {
        ...(purpose === "judge" && { domains: ["chatgpt.com"] }),
        files: () => ({ [join(dir, "auth.json")]: login, ...(id && { [codexAccount(dir)]: accountRecord(id, copy.tokens.access_token) }) }),
      };
    },
    passRefresh: (io, live, windows) => refreshCodexCopies(io, () => live().map((s) => ({ ...s, dir: home(s.wt) })), windows),
  };
}
