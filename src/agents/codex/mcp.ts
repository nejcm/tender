import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "../../types";
import { readIn } from "../../util";

// nono's proxy vars, which Codex keeps from a stdio server unless named in env_vars; its CA vars pass by default.
const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];
// JSON escapes every character a TOML basic string forbids except DEL.
export const tomlStr = (s: string) => JSON.stringify(s).replaceAll("\x7f", "\\u007F");
const tomlArr = (a: string[]) => `[${a.map(tomlStr).join(", ")}]`;
const tomlTable = (o: [string, string][]) => (o.length ? `{ ${o.map(([k, v]) => `${tomlStr(k)} = ${tomlStr(v)}`).join(", ")} }` : undefined);
const ref = (v: string) => /^\$\{(.+)\}$/.exec(v)?.[1];
const BEARER = /^Bearer \$\{(.+)\}$/;

// A `${NAME}` reference becomes a variable Codex reads from the session env, which holds the phantom under nono and the key under none.
export function codexMcp(servers: Record<string, McpServer>) {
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

export const parsed = (toml: string): any => {
  try {
    return Bun.TOML.parse(toml);
  } catch {
    return undefined;
  }
};
export const trusted = (toml: string, root: string) => parsed(toml)?.projects?.[root]?.trust_level === "trusted";
