import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthSource, CredentialRoute } from "./agent";

// nono derives the CLI's base URL env var from the route name.
export function apiKey(name: string, file: string, route: Omit<CredentialRoute, "credential_key">, setup?: { session: string; judge?: string }): AuthSource {
  const health: AuthSource["health"] = (io, nono) => {
    if (!nono) return { status: "broken", reason: "api-key requires sandbox: \"nono\"" };
    const path = join(io.home, file);
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (st.isFile() && st.nlink === 1 && (st.mode & 0o077) === 0 && st.size <= 4096 && /^[\x21-\x7e]+$/.test(readFileSync(fd, "utf8").trim())) return { status: "ok" };
      } finally {
        closeSync(fd);
      }
    } catch {}
    return { status: "broken", reason: `${path} must be a private, non-empty API key file (chmod 600)` };
  };
  return {
    secretEnv: [route.env_var],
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
