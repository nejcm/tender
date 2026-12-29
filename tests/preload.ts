import { beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Any real tmux a test reaches gets a throwaway server, never the developer's: a server inherits the env of the test that started it.
// macOS caps a socket path at 104 bytes with its NUL, Linux at 108: a TMPDIR too long for one gives way to /tmp, which a nono session may not write.
const longest = join(tmpdir(), "tender-tmux-XXXXXX", `tmux-${process.getuid!()}`, "tendertest-start-4194304");
process.env.TMUX_TMPDIR = mkdtempSync(join(Buffer.byteLength(longest) > 103 && !process.env.NONO_CAP_FILE ? "/tmp" : tmpdir(), "tender-tmux-"));
delete process.env.TMUX;
// Token locks go to the user state dir; keep them out of the developer's.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "tender-state-"));
// A stand-in user manager socket pins SYSTEMD on Linux, so no test depends on (or reaches) the host's user manager.
process.env.XDG_RUNTIME_DIR = mkdtempSync(join(tmpdir(), "tender-runtime-"));
mkdirSync(join(process.env.XDG_RUNTIME_DIR, "systemd"));
writeFileSync(join(process.env.XDG_RUNTIME_DIR, "systemd/private"), "");
// Git in a temp dir must not find a repo above it, such as a home dir under version control with TMPDIR inside it.
process.env.GIT_CEILING_DIRECTORIES = tmpdir();
// A tender session's profile passes git config this way; tests check which of it reaches a child.
for (const k of Object.keys(process.env)) if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(k)) delete process.env[k];
// `bun test --parallel` sets it on a terminal, and a child's `console.error` would come back coloured.
delete process.env.FORCE_COLOR;
// A fixed version, so no test depends on the tags of the clone it runs in.
process.env.TENDER_VERSION = "0.30.2";
// Bun.spawn without `env` hands children the launch-time env, not this one.
const { spawn, spawnSync } = Bun;
const withEnv = <T extends object>(o: T) => ({ env: process.env, ...o });
Bun.spawn = ((a: any, o?: any) => (Array.isArray(a) ? spawn(a, withEnv(o ?? {})) : spawn(withEnv(a)))) as typeof Bun.spawn;
Bun.spawnSync = ((a: any, o?: any) => (Array.isArray(a) ? spawnSync(a, withEnv(o ?? {})) : spawnSync(withEnv(a)))) as typeof Bun.spawnSync;
const DIRS = ["TMUX_TMPDIR", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"];
// Deletes the dirs once this process is gone and its end of the pipe closes: `afterAll` runs after every file with `--no-isolate`, and `bun test` fires no exit event.
spawn(["sh", "-c", 'trap "" INT TERM HUP; cat; rm -rf "$@"', "sh", ...DIRS.map((k) => process.env[k]!)], { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true }).unref();
beforeAll(() => {
  for (const k of DIRS) if (!existsSync(process.env[k]!)) throw new Error(`tests/preload.ts: the ${k} dir is gone, so tests could reach the developer's own`);
});
