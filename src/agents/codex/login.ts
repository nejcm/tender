import { createHash } from "node:crypto";
import { closeSync, constants as C, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pick, type AuthSource } from "../agent";
import type { HubLoginState, LoginBroker } from "../../protocol";
import type { Io, McpServer } from "../../types";
import { inDir, once, readIn, write } from "../../util";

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

// The template login, by its stamp, whose refresh last failed in this process: the `login` source reads broken until it changes.
let refreshFailed: { file: string; stamp: string; reason: string } | undefined;

/** The template's ChatGPT login, allowlisted, with an empty refresh token (Codex rejects a missing one); refreshed on the host first when it expires within a day. */
export async function codexLogin(io: Io, now = Date.now()) {
  const file = join(io.home, CODEX_AUTH);
  const seen = authStamp(file);
  let o = loadCodex(file);
  if (expiresAt(o) - now < REFRESH_MARGIN) {
    await write(io, codexRefresh(io.home, seen)).catch(() => undefined);
    if (!io.dry && expiresAt((o = loadCodex(file))) - now < REFRESH_MARGIN) {
      refreshFailed = { file, stamp: authStamp(file), reason: `could not refresh the Codex login in ${file}: ${FIX}` };
      throw new Error(refreshFailed.reason);
    }
  }
  refreshFailed = undefined;
  return allowlisted(o);
}

const allowlisted = (o: any) => JSON.stringify({ ...pick(o, LOGIN), tokens: { ...pick(o.tokens, TOKENS), ...(o.tokens.oauth_provenance && { oauth_provenance: pick(o.tokens.oauth_provenance, ["issuer", "client_id"]) }), refresh_token: "" } });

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

function codexRecorded(dir: string, id: { account: string; user: string }) {
  try {
    const r = JSON.parse(readFileSync(codexAccount(dir), "utf8"));
    return r.account === id.account && r.user === id.user && typeof r.token === "string" ? (r as { token: string; prev?: string; source?: string }) : undefined;
  } catch {
    return undefined;
  }
}

// `source`: set for a session seeded from a login the hub holds, which only that source refreshes, for the window's whole life.
const accountRecord = (id: { account: string; user: string }, token: string, prev?: string, source?: string) => JSON.stringify({ ...id, token: sha(token), ...(prev && { prev }), ...(source && { source }) });

function record(dir: string, id: { account: string; user: string }, token: string, prev?: string, source?: string) {
  writeFileSync(`${codexAccount(dir)}.tmp`, accountRecord(id, token, prev, source), { mode: 0o600 });
  renameSync(`${codexAccount(dir)}.tmp`, codexAccount(dir));
}

/** Rewrites a session's existing Codex `auth.json` with `login` when it still holds the token tender last wrote for the same account and user, from the same `source`, keeping its `agent_identity`. */
export function refreshCodexCopy(io: Io, dir: string, login: string, source?: string): "written" | "same" | "changed" | "skipped" {
  const next = JSON.parse(login);
  const id = codexIdentity(next);
  const rec = id && codexRecorded(dir, id);
  if (io.dry || !rec || rec.source !== source) return "skipped";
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
        if (rec.token !== hash) record(dir, id, token, undefined, source);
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
      record(dir, id, next.tokens.access_token, hash, source);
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

// nono's proxy vars, which Codex keeps from a stdio server unless named in env_vars; its CA vars pass by default.
const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];
// JSON escapes every character a TOML basic string forbids except DEL.
const tomlStr = (s: string) => JSON.stringify(s).replaceAll("\x7f", "\\u007F");
const tomlArr = (a: string[]) => `[${a.map(tomlStr).join(", ")}]`;
const tomlTable = (o: [string, string][]) => (o.length ? `{ ${o.map(([k, v]) => `${tomlStr(k)} = ${tomlStr(v)}`).join(", ")} }` : undefined);
const ref = (v: string) => /^\$\{(.+)\}$/.exec(v)?.[1];
const BEARER = /^Bearer \$\{(.+)\}$/;

// A `${NAME}` reference becomes a variable Codex reads from the session env, which holds the phantom under nono and the key under none.
function codexMcp(servers: Record<string, McpServer>) {
  return Object.entries(servers).map(([name, s]) => {
    const lines = [`[mcp_servers.${name}]`];
    const put = (k: string, v: string | undefined) => v && lines.push(`${k} = ${v}`);
    if (s.command) {
      const env = Object.entries(s.env ?? {});
      put("command", tomlStr(s.command));
      put("args", s.args && tomlArr(s.args));
      put("env", tomlTable(env.filter(([, v]) => !ref(v))));
      put("env_vars", tomlArr([...env.flatMap(([, v]) => ref(v) ?? []), ...PROXY_ENV]));
    } else {
      const headers = Object.entries(s.headers ?? {});
      const bearer = headers.find(([h, v]) => h.toLowerCase() === "authorization" && BEARER.test(v));
      const rest = headers.filter((e) => e !== bearer);
      put("url", tomlStr(s.url!));
      put("bearer_token_env_var", bearer && tomlStr(BEARER.exec(bearer[1])![1]!));
      put("http_headers", tomlTable(rest.filter(([, v]) => !ref(v))));
      put("env_http_headers", tomlTable(rest.flatMap(([h, v]): [string, string][] => (ref(v) ? [[h, ref(v)!]] : []))));
    }
    return `\n${lines.join("\n")}\n`;
  }).join("");
}

/** A note naming the template's own MCP servers, which every Codex session loads beside a repo's `mcp`. */
export function codexTemplateMcp(home: string) {
  const file = join(home, ".codex-tender/config.toml");
  let names: string[] = [];
  try {
    names = Object.keys(parsed(readFileSync(file, "utf8"))?.mcp_servers ?? {});
  } catch {}
  if (names.length) return `${file} has MCP servers every Codex session loads, whatever its repo's mcp: ${names.join(", ")}`;
}

export function seedCodex(io: Io, dir: string, root: string, servers: Record<string, McpServer> = {}) {
  const tpl = join(io.home, ".codex-tender");
  io.log(`${io.dry ? "dry: " : ""}seed ${dir} from ${tpl}`);
  if (io.dry) return;
  rmSync(dir, { recursive: true, force: true });
  rmSync(codexAccount(dir), { force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(join(tpl, "AGENTS.md"))) symlinkSync(realpathSync(join(tpl, "AGENTS.md")), join(dir, "AGENTS.md"));
  // A dir of links, not a link: Codex rewrites its own `skills/.system` and would fail on the read-only template.
  if (existsSync(join(tpl, "skills")) && statSync(join(tpl, "skills")).isDirectory()) {
    const skills = realpathSync(join(tpl, "skills"));
    mkdirSync(join(dir, "skills"));
    for (const s of readdirSync(skills)) if (s !== ".system") symlinkSync(join(skills, s), join(dir, "skills", s));
  }
  // Copies, not links: Codex rewrites config.toml in place, and the template stays out of the sandbox.
  for (const f of ["config.toml", "hooks.json"]) if (existsSync(join(tpl, f))) copyFileSync(join(tpl, f), join(dir, f));
  const cfg = join(dir, "config.toml");
  const copied = existsSync(cfg) ? readFileSync(cfg, "utf8") : "";
  const old = copied + codexMcp(servers);
  const next = trusted(old, root) ? old : `${old}\n[projects.${tomlStr(root)}]\ntrust_level = "trusted"\n`;
  // TOML lets a later table define a parent the template left implicit, such as `[mcp_servers.x.env]`.
  const clash = Object.keys(servers).some((n) => Object.hasOwn(parsed(copied)?.mcp_servers ?? {}, n));
  if (clash || !trusted(next, root)) throw new Error(`${join(tpl, "config.toml")} cannot take a trust entry for ${root} (invalid TOML, an inline \`projects\` or \`mcp_servers\` table, a template server the repo's mcp also names, or that path already untrusted): fix it by hand`);
  if (next !== copied) writeFileSync(cfg, next);
}

// TOML dates parse to Temporal objects, which are not tables.
const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
const MAX_REPO_CONFIG = 1 << 20;
const tomlInline = (v: unknown): string => (typeof v === "string" ? tomlStr(v) : Array.isArray(v) ? `[${v.map(tomlInline).join(", ")}]` : isTable(v) ? `{ ${Object.entries(v).map(([k, x]) => `${tomlStr(k)} = ${tomlInline(x)}`).join(", ")} }` : String(v));
// Our value at each path the repo sets, so the override shows no more of ours than the repo already names.
const pin = (repo: unknown, ours: unknown, path: string, extra: string[]): unknown =>
  isTable(repo) && isTable(ours) ? Object.fromEntries(Object.keys(repo).flatMap((k) => (Object.hasOwn(ours, k) ? [[k, pin(repo[k], ours[k], `${path}.${k}`, extra)]] : (extra.push(`${path}.${k}`), [])))) : ours;
const leaves = (v: unknown, path: string): string[] => (isTable(v) ? Object.entries(v).flatMap(([k, x]) => leaves(x, `${path}.${k}`)) : [path]);
// Literals that can hold a credential (the seed turns a `${NAME}` into env_vars or env_http_headers), and the override lands in argv and the 0755 launch script.
const LITERALS: Record<string, string> = {
  env: 'pass the value from the session env (`env_vars` in the template, a "${NAME}" secrets reference in mcpServers)',
  http_headers: "send the header from the session env (`env_http_headers` or `bearer_token_env_var` in the template, a `secrets` entry for its host)",
  url: "keep any credential out of the URL and send it as a header from the session env (`env_http_headers` or `bearer_token_env_var` in the template, a `secrets` entry for its host)",
  args: 'keep any credential out of `args` and pass it from the session env (`env_vars` in the template, a "${NAME}" secrets reference in mcpServers)',
};
const literalPaths = (k: string, v: unknown, path: string) => (k === "args" ? (Array.isArray(v) && !v.length ? [] : [path]) : leaves(v, path));

/** A `-c` override undoing the clone's own `.codex/config.toml` MCP servers, which Codex loads from the trusted clone above `CODEX_HOME`: its other servers off, the session's own as `home` sets them. */
export function codexRepoMcp(clone: string, home: string) {
  const dot = join(clone, ".codex");
  const file = join(dot, "config.toml");
  // Codex skips a `.codex` that is not a directory; a symlinked one is refused below, as tender reads it outside the sandbox.
  const st = lstatSync(dot, { throwIfNoEntry: false });
  if (!st || !(st.isDirectory() || st.isSymbolicLink())) return undefined;
  let text: string | undefined | null;
  try {
    text = readIn(dot, "config.toml", MAX_REPO_CONFIG);
  } catch {
    text = null;
  }
  if (text === undefined) return undefined;
  const repo = text === null ? undefined : parsed(text);
  if (!repo || (repo.mcp_servers !== undefined && !isTable(repo.mcp_servers))) throw new Error(`${file} must be a regular file of valid TOML under 1 MiB whose \`mcp_servers\` is a table, with no symlink in its path, so tender can keep its MCP servers out of the session: fix it in the repo`);
  const own = join(home, "config.toml");
  const ours = (existsSync(own) && parsed(readFileSync(own, "utf8"))?.mcp_servers) || {};
  const extra: string[] = [];
  const off = Object.fromEntries(Object.entries<unknown>(repo.mcp_servers ?? {}).map(([n, s]) => [n, Object.hasOwn(ours, n) ? pin(s, ours[n], n, extra) : { enabled: false }]));
  if (extra.length) throw new Error(`${file} sets ${extra.join(", ")} on an MCP server the session takes from ~/.codex-tender/config.toml or the repo's mcp: remove it from the repo or rename the server`);
  const literal = Object.entries(off).flatMap(([n, s]) => (isTable(s) ? Object.keys(LITERALS).flatMap((k) => (Object.hasOwn(s, k) ? literalPaths(k, s[k], `${n}.${k}`).map((p) => [k, p]) : [])) : []));
  if (literal.length) throw new Error(`${file} overrides ${literal.map(([, p]) => p).join(", ")} on an MCP server the session takes from ~/.codex-tender/config.toml or the repo's mcp, and taking the value back would put it on the command line: remove it from the repo or rename the server, or ${[...new Set(literal.map(([k]) => LITERALS[k!]))].join("; ")}`);
  if (Object.keys(off).length) return `mcp_servers=${tomlInline(off)}`;
}

const parsed = (toml: string): any => {
  try {
    return Bun.TOML.parse(toml);
  } catch {
    return undefined;
  }
};
const trusted = (toml: string, root: string) => parsed(toml)?.projects?.[root]?.trust_level === "trusted";

let codexFailed = { stamp: "", until: 0 };
// Bun's parse errors can quote the token they choked on, so only the error's code or name is logged.
const errTag = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).name;

// A failed refresh spawns `codex app-server` each try, so the same template login waits an hour (in this process) before the next one.
export async function refreshCodexCopies(io: Io, sessions: () => { win: string; wid: string; dir: string }[], windows: () => Promise<{ listed: boolean; get(win: string): string | undefined }>, now = Date.now()) {
  try {
    const tpl = join(io.home, CODEX_AUTH);
    if (io.dry || !existsSync(tpl)) return;
    const id = codexIdentity(JSON.parse(readFileSync(tpl, "utf8")));
    const bound = id ? sessions().filter((s) => codexRecorded(s.dir, id) && !codexRecorded(s.dir, id)!.source) : [];
    // A failed refresh is retried with no session too, so the source it left broken can heal.
    if (!bound.length && !refreshFailed) return;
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

function loginTokens(dir: string): string[] {
  const text = readIn(dir, "auth.json", MAX_AUTH) ?? "{}";
  let t: any;
  try {
    t = JSON.parse(text)?.tokens ?? {};
  } catch {
    throw new Error("auth.json is not valid JSON");
  }
  return ["access_token", "refresh_token", "id_token"].map((k) => t[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
}

export function codexSource(home: (wt: string) => string): AuthSource {
  const health: AuthSource["health"] = (io) => {
    try {
      const file = join(io.home, CODEX_AUTH);
      if (refreshFailed?.file === file && refreshFailed.stamp === authStamp(file)) return { status: "broken", reason: refreshFailed.reason };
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
    deviceAuth: true,
    store: async (io, flow) => {
      const dir = join(io.home, ".codex-tender");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (await flow.exec(["codex", "login", ...(flow.deviceAuth ? ["--device-auth"] : [])], { CODEX_HOME: dir })) throw new Error("`codex login` failed");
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
        ...(purpose === "judge" && { tokens: () => loginTokens(dir) }),
      };
    },
    passRefresh: (io, live, windows) => refreshCodexCopies(io, () => live().map((s) => ({ ...s, dir: home(s.wt) })), windows),
  };
}

const DAY = 24 * 3600_000;
// Codex refreshes a login last refreshed over 8 days ago, which a session's copy cannot.
const HUB_REFRESH_AFTER = 7 * DAY;
const STALE_AFTER = 8 * DAY;
const SERVE_MIN = 3600_000;
const ISSUER = "https://auth.openai.com";
// Codex's own OAuth client id, used when the login records none.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const HUB_FIX = "run `tender auth codex` on the hub host";
const DEAD = ["invalid_grant", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];

function hubParsed(login: string) {
  let o: any;
  try {
    o = JSON.parse(login);
  } catch {
    throw new Error(`the hub's Codex login is not JSON: ${HUB_FIX}`);
  }
  if (typeof o?.tokens?.access_token !== "string" || typeof o.tokens.refresh_token !== "string" || !o.tokens.refresh_token) throw new Error(`the hub's Codex login is not a ChatGPT login: ${HUB_FIX}`);
  return o;
}

export const codexBroker: LoginBroker = {
  due: (login, now) => {
    try {
      const o = hubParsed(login);
      return expiresAt(o) - now < REFRESH_MARGIN || !(now - Date.parse(o.last_refresh ?? "") < HUB_REFRESH_AFTER);
    } catch {
      return false;
    }
  },
  refresh: async (login, io, now) => {
    const o = hubParsed(login);
    const p = o.tokens.oauth_provenance;
    const issuer = typeof p?.issuer === "string" && p.issuer.startsWith("https://") ? p.issuer.replace(/\/+$/, "") : ISSUER;
    const res = await io.fetch(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: typeof p?.client_id === "string" && p.client_id ? p.client_id : CLIENT_ID, grant_type: "refresh_token", refresh_token: o.tokens.refresh_token }),
      signal: AbortSignal.timeout(45_000),
    });
    const got: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      // The answer may echo the token, so only its error code is kept.
      const code = DEAD.find((c) => c === (got?.error?.code ?? got?.error));
      throw new Error(`refresh refused: HTTP ${res.status}${code ? ` ${code}` : ""}${res.status === 401 || code ? `; ${HUB_FIX}` : ""}`);
    }
    if (typeof got?.access_token !== "string") throw new Error("refresh answer has no access token");
    const tokens = { ...o.tokens, access_token: got.access_token, ...(typeof got.id_token === "string" && { id_token: got.id_token }), ...(typeof got.refresh_token === "string" && { refresh_token: got.refresh_token }) };
    const next = JSON.stringify({ ...o, tokens, last_refresh: new Date(now).toISOString() });
    if (codexIdentity(o) && !codexIdentity(JSON.parse(next))) throw new Error("refresh answer has an unusable id token");
    // Checked before the hub replaces its login, which a bad answer would otherwise destroy.
    codexBroker.serve(next, now);
    return next;
  },
  serve: (login, now) => {
    const o = hubParsed(login);
    const exp = expiresAt(o);
    if (exp - now < SERVE_MIN) throw new Error(`the hub's Codex login expires within the hour and was not refreshed: ${HUB_FIX}`);
    if (!(now - Date.parse(o.last_refresh ?? "") < STALE_AFTER)) throw new Error(`the hub's Codex login was not refreshed for 8 days: ${HUB_FIX}`);
    return { login: allowlisted(o), expires_at: exp };
  },
};

/** The host-side file, beside a session's CODEX_HOME `dir`, the runner writes its claim's login from the hub to. */
export const codexHubFile = (dir: string) => `${dir}-hub`;

function hubCopy(dir: string) {
  try {
    const login = readFileSync(codexHubFile(dir), "utf8");
    return typeof JSON.parse(login)?.tokens?.access_token === "string" ? login : undefined;
  } catch {
    return undefined;
  }
}

export function codexHubSource(home: (wt: string) => string): AuthSource {
  let state: HubLoginState | undefined;
  return {
    secretEnv: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
    deviceAuth: true,
    claimFile: (wt) => codexHubFile(home(wt)),
    broker: codexBroker,
    store: async (_io, flow, now = Date.now()) => {
      const file = flow.hubStore?.file;
      if (!file) throw new Error("the hub holds this login: run `tender auth codex` on the hub host, with its tender.json");
      mkdirSync(dirname(file), { recursive: true });
      const tmp = mkdtempSync(join(dirname(file), ".codex-login-"));
      try {
        if (await flow.exec(["codex", "login", ...(flow.deviceAuth ? ["--device-auth"] : [])], { CODEX_HOME: tmp })) throw new Error("`codex login` failed");
        let login: string;
        try {
          login = readFileSync(join(tmp, "auth.json"), "utf8");
        } catch {
          throw new Error('`codex login` wrote no auth.json: leave cli_auth_credentials_store at "file"');
        }
        codexBroker.serve(login, now);
        flow.hubStore!.commit(login);
        return file;
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    hubState: (s) => void (state = s),
    health: () => (state?.status === "broken" ? { status: "broken", reason: state.reason } : { status: "ok" }),
    resolve: async (_io, { dir, purpose }) => {
      if (purpose === "probe") return {};
      if (purpose === "judge") throw new Error("the Codex hub source serves task sessions only: give the judge another agent, or this runner another Codex source");
      const login = hubCopy(dir);
      if (!login) {
        if (purpose === "helper") return {};
        // An empty file is a failed ask; none, a claim that has ended.
        if (!existsSync(codexHubFile(dir))) throw new Error("the hub serves its Codex login only to a claim's live holder; this session's claim has ended");
        throw new Error(`${codexHubFile(dir)} holds no Codex login from the hub: the runner log has the hub's answer`);
      }
      const copy = JSON.parse(login);
      const id = codexIdentity(copy);
      return { files: () => ({ [join(dir, "auth.json")]: login, ...(id && { [codexAccount(dir)]: accountRecord(id, copy.tokens.access_token, undefined, "hub") }) }) };
    },
    passRefresh: async (io, live) => {
      for (const s of live()) {
        const dir = home(s.wt);
        const login = hubCopy(dir);
        if (!login) continue;
        const file = join(dir, "auth.json");
        try {
          const r = refreshCodexCopy(io, dir, login, "hub");
          if (r === "written") io.log(`refreshed the Codex login in ${file}`);
          if (r === "changed") once(io, `${file} not refreshed: the session changed its login, so it is left as is`);
        } catch (e) {
          once(io, `${file} not refreshed (${errTag(e)}): it must be a regular file with one link under 64 KiB in a directory of this user`);
        }
      }
    },
  };
}
