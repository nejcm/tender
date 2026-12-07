import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthSource, CredentialRoute } from "./agent";
import type { Io } from "../types";

const SECRET = /^[\x21-\x7e]{1,4096}$/;

/** Writes `value` to `file` under home as a private file, replacing any link there; the path. */
export function storeSecret(io: Io, file: string, value: string) {
  if (!SECRET.test(value)) throw new Error("the credential must be one line of printable characters, at most 4 KiB");
  const path = join(io.home, file);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(`${path}.tmp`, { force: true });
  writeFileSync(`${path}.tmp`, value, { flag: "wx", mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return path;
}

// nono derives the CLI's base URL env var from the route name.
export function apiKey(name: string, file: string, route: Omit<CredentialRoute, "credential_key">, setup?: { session: string; judge?: string }): AuthSource {
  const health: AuthSource["health"] = (io, nono) => {
    if (!nono) return { status: "broken", reason: "api-key requires sandbox: \"nono\"" };
    const path = join(io.home, file);
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.nlink === 1 && (st.mode & 0o077) === 0 && st.size <= 4096 && SECRET.test(readFileSync(fd, "utf8").trim())) return { status: "ok" };
      } finally {
        closeSync(fd);
      }
    } catch {}
    return { status: "broken", reason: `${path} must be a private, non-empty API key file (chmod 600)` };
  };
  return {
    secretEnv: [route.env_var],
    store: async (io, flow) => storeSecret(io, file, (flow.env[route.env_var] || (await flow.paste("API key: "))).trim()),
    health,
    resolve: async (io, { nono, purpose }) => {
      const state = health(io, nono);
      if (state.status === "broken") {
        if (purpose === "primary" || purpose === "judge") throw new Error(state.reason);
        return {};
      }
      const script = purpose === "probe" ? undefined : purpose === "judge" ? setup?.judge : setup?.session;
      return {
        domains: [new URL(route.upstream).hostname],
        routes: { [name]: { ...route, credential_key: `file://${join(io.home, file)}` } },
        ...(script && { sandboxSetup: `[[ "$${route.env_var}" = "$NONO_PROXY_TOKEN" && "$NONO_PROXY_TOKEN" =~ ^[a-f0-9]{64}$ ]] || { echo 'nono did not provide ${route.env_var}' >&2; exit 1; }\n${script}` }),
      };
    },
  };
}
