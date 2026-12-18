import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthSource, CredentialRoute } from "./agent";
import type { Io } from "../types";
import { quote } from "../util";

// Characters provider keys and tokens use; none needs escaping in the JSON the CLIs' setup writes.
const KEY_CHARS = "A-Za-z0-9._~+/=:@%?&,#;-";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KEY = new RegExp(`^[${KEY_CHARS}]{1,4096}$`);
// What health and the launch script both drop: trailing CR and LF, nothing else.
const unEol = (s: string) => s.replace(/[\r\n]+$/, "");

/** Writes `value` to `file` under home as a private file, replacing any link there; the path. */
export function storeSecret(io: Io, file: string, value: string) {
  if (!KEY.test(value)) throw new Error(`the credential must be one line of printable characters (${KEY_CHARS}), at most 4 KiB`);
  const path = join(io.home, file);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(`${path}.tmp`, { force: true });
  writeFileSync(`${path}.tmp`, value, { flag: "wx", mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return path;
}

/** The key in the private file at `path`, as a session's launch reads it, or undefined. */
export function readKey(path: string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      // Read into a capped buffer: the file can grow after the stat.
      const buf = Buffer.alloc(4097);
      const n = st.isFile() && st.nlink === 1 && (st.mode & 0o7077) === 0 && st.size <= 4096 ? readSync(fd, buf, 0, buf.length, 0) : buf.length;
      const key = n <= 4096 ? unEol(buf.toString("utf8", 0, n)) : "";
      if (KEY.test(key)) return key;
    } finally {
      closeSync(fd);
    }
  } catch {}
}

// nono derives the CLI's base URL env var from the route name; unsandboxed, the session's launch script (for a repo secret too) or the judge's wrapper exports the real key and `setup` runs on it.
export function apiKey(name: string, file: string, route: Omit<CredentialRoute, "credential_key">, setup?: { session: string; judge?: string }): AuthSource {
  const read = (io: Pick<Io, "home">) => readKey(join(io.home, file));
  const broken = (io: Pick<Io, "home">) => `${join(io.home, file)} must be a private, non-empty API key file (chmod 600)`;
  const health: AuthSource["health"] = (io) => (read(io) ? { status: "ok" } : { status: "broken", reason: broken(io) });
  return {
    file,
    secretEnv: [route.env_var],
    store: async (io, flow) => storeSecret(io, file, (flow.env[route.env_var] || (await flow.paste("API key: "))).trim()),
    health,
    resolve: async (io, { nono, purpose }) => {
      // Read once: the judge runs unboxed and could swap the file for a FIFO before a re-read.
      const key = read(io);
      if (!key) {
        if (purpose === "primary" || purpose === "judge") throw new Error(broken(io));
        // Doctor's reach probe still needs the host: preflight already reports the key.
        return purpose === "probe" ? { domains: [new URL(route.upstream).hostname] } : {};
      }
      const script = purpose === "probe" ? undefined : purpose === "judge" ? setup?.judge : setup?.session;
      if (!nono) {
        if (purpose !== "primary" && purpose !== "judge") return {};
        const path = join(io.home, file);
        const v = route.env_var;
        // Tracing off first: an inherited SHELLOPTS=xtrace would print the key. The mode and EOL tests are health's.
        const shellEnv = `{ set +x; } 2>/dev/null\n[[ -f ${quote(path)} && $(ls -ln ${quote(path)}) == -r[w-][x-]------* ]] && ${v}="$(cat ${quote(path)})" && ${v}=\${${v}%"\${${v}##*[!$'\\r\\n']}"} && _re=${quote(`^[${KEY_CHARS.replace("A-Za-z", LETTERS)}]+$`)} && [[ $${v} =~ $_re ]] && (( \${#${v}} <= 4096 )) && unset _re || { echo ${quote(`${path} must be a private API key file (chmod 600) of ${KEY_CHARS}`)} >&2; exit 1; }\nexport ${v}\n`;
        return { shellEnv, ...(script && { sandboxSetup: script }), ...(purpose === "judge" && { tokens: () => [key] }) };
      }
      return {
        domains: [new URL(route.upstream).hostname],
        routes: { [name]: { ...route, credential_key: `file://${join(io.home, file)}` } },
        ...(script && { sandboxSetup: `[[ "$${route.env_var}" = "$NONO_PROXY_TOKEN" && "$NONO_PROXY_TOKEN" =~ ^[a-f0-9]{64}$ ]] || { echo 'nono did not provide ${route.env_var}' >&2; exit 1; }\n${script}` }),
      };
    },
  };
}
