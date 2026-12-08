import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Any real tmux a test reaches gets a throwaway server, never the developer's: a server inherits the env of the test that started it.
process.env.TMUX_TMPDIR = mkdtempSync(join(tmpdir(), "tender-tmux-"));
delete process.env.TMUX;
// Token locks go to the user state dir; keep them out of the developer's.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "tender-state-"));
// Bun.spawn without `env` hands children the launch-time env, not this one.
const { spawn, spawnSync } = Bun;
const withEnv = <T extends object>(o: T) => ({ env: process.env, ...o });
Bun.spawn = ((a: any, o?: any) => (Array.isArray(a) ? spawn(a, withEnv(o ?? {})) : spawn(withEnv(a)))) as typeof Bun.spawn;
Bun.spawnSync = ((a: any, o?: any) => (Array.isArray(a) ? spawnSync(a, withEnv(o ?? {})) : spawnSync(withEnv(a)))) as typeof Bun.spawnSync;
afterAll(() => {
  for (const d of [process.env.TMUX_TMPDIR!, process.env.XDG_STATE_HOME!]) rmSync(d, { recursive: true, force: true });
});
