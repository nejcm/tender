import { expect, test } from "bun:test";
import { chmodSync, linkSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apiKey } from "../src/agents/api-key";
import { BARE, config, fakeIo, root, useTempRoot } from "./helpers";

useTempRoot();

test("a shared API-key source serves a private file only through a nono route", async () => {
  const source = apiKey("example", "provider-key", {
    upstream: "https://api.example.com/v1",
    env_var: "EXAMPLE_API_KEY",
    inject_header: "x-api-key",
    credential_format: "{}",
    endpoint_rules: [{ method: "GET", path: "/v1/models" }],
  });
  const io = fakeIo().io;
  const path = join(root, "provider-key");
  const target = { dir: join(root, "session"), nono: true, purpose: "primary" } as const;
  expect(source.health(io, true).status).toBe("broken");
  await expect(source.resolve(io, target)).rejects.toThrow("private, non-empty API key file");
  expect(await source.resolve(io, { ...target, purpose: "helper" })).toEqual({});
  writeFileSync(path, "example-key", { mode: 0o600 });
  expect(source.health(io, true)).toEqual({ status: "ok" });
  expect(await source.resolve(io, target)).toEqual({
    domains: ["api.example.com"],
    routes: { example: { upstream: "https://api.example.com/v1", env_var: "EXAMPLE_API_KEY", inject_header: "x-api-key", credential_format: "{}", credential_key: `file://${path}`, endpoint_rules: [{ method: "GET", path: "/v1/models" }] } },
  });
  await expect(source.resolve(io, { ...target, nono: false })).rejects.toThrow('requires sandbox: "nono"');
  chmodSync(path, 0o644);
  expect(source.health(io, true).status).toBe("broken");
  chmodSync(path, 0o600);
  const alias = join(root, "alias");
  linkSync(path, alias);
  expect(source.health(io, true).status).toBe("broken");
  rmSync(path);
  symlinkSync(alias, path);
  expect(source.health(io, true).status).toBe("broken");
  rmSync(path);
  writeFileSync(path, "  \n", { mode: 0o600 });
  expect(source.health(io, true).status).toBe("broken");
});

test("runner auth accepts only listed sources and requires nono for api-key", () => {
  expect(config({ runner: { auth: { claude: "api-key", codex: "login" } } }).agentAuth).toEqual({ claude: "api-key", codex: "login" });
  expect(() => config({ runner: { auth: { codex: "hub" } } })).toThrow("runner.auth: hub needs runner.hub");
  expect(() => config({ runner: { auth: { codex: "nope" } } })).toThrow("runner.auth.codex: login | hub | api-key");
  expect(() => config({ runner: { auth: { other: "login" } } })).toThrow("runner.auth.other: unknown agent");
  expect(() => config({ ...BARE, runner: { ...BARE.runner, auth: { codex: "api-key" } }, defaults: { sandbox: "none" } })).toThrow('api-key requires sandbox: "nono"');
});

test("a shared API-key source stores its env var or a pasted key as a private file, replacing a link", async () => {
  const source = apiKey("example", "dir/provider-key", { upstream: "https://api.example.com/v1", env_var: "EXAMPLE_API_KEY", credential_format: "{}" });
  const io = fakeIo().io;
  const path = join(root, "dir/provider-key");
  const flow = (env: Record<string, string>, pasted = "") => ({ env, tty: false, exec: async () => 0, paste: async () => pasted });
  expect(await source.store(io, flow({ EXAMPLE_API_KEY: "env-key" }))).toBe(path);
  expect(source.health(io, true)).toEqual({ status: "ok" });
  expect(statSync(join(root, "dir")).mode & 0o777).toBe(0o700);
  rmSync(path);
  writeFileSync(join(root, "elsewhere"), "old");
  symlinkSync(join(root, "elsewhere"), path);
  await source.store(io, flow({}, " pasted-key\n"));
  expect([readFileSync(path, "utf8"), readFileSync(join(root, "elsewhere"), "utf8")]).toEqual(["pasted-key", "old"]);
  expect(source.health(io, true)).toEqual({ status: "ok" });
  await expect(source.store(io, flow({}, ""))).rejects.toThrow("one line of printable characters");
});
