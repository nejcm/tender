import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openHubDb } from "../src/db";
import { backup } from "../src/hub/backup";
import { tokenLock } from "../src/node/cli";
import { CLI_TIMEOUT, raw, root, useTempRoot } from "./helpers";

useTempRoot();

const tender = async (...args: string[]) => {
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), ...args, "--config", join(root, "tender.json")], { stdout: "ignore", stderr: "pipe" });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  return { code, err };
};

const holding = async (lock: string, shared: boolean, fn: () => Promise<void>) => {
  writeFileSync(lock, "");
  const holder = Bun.spawn(["flock", ...(shared ? ["-s"] : []), lock, "cat"], { stdin: "pipe" });
  try {
    while (Bun.spawnSync(["flock", "-n", lock, "true"]).exitCode === 0) await Bun.sleep(10);
    await fn();
  } finally {
    holder.kill();
    await holder.exited;
  }
};

test("hub restore and the store's admin writes, and open or resume, never overlap", async () => {
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw()));
  const store = join(root, "tender.db");
  openHubDb(store).close();
  backup(store);
  await holding(`${store}.admin.lock`, true, async () => {
    expect(await tender("hub", "restore", `${store}.bak`)).toEqual({ code: 1, err: `a hub owner-token, agent new, pool, hub link or intake, or on a local hub a task, asks, msg, why, prs, status, watch, runner open or runner resume, holds ${store}.admin.lock; let it finish first\n` });
  });
  await holding(`${store}.admin.lock`, false, async () => {
    expect(await tender("hub", "owner-token", "nejc")).toEqual({ code: 1, err: `hub restore is replacing ${store}, or a starting hub serve or runner run is migrating it; run this again after it\n` });
  });
  const pass = join(root, ".pass.lock");
  await holding(pass, false, async () => {
    expect(await tender("hub", "restore", `${store}.bak`)).toEqual({ code: 1, err: `a tender runner open or runner resume holds ${pass}; stop it first\n` });
  });
  expect((await tender("hub", "owner-token", "nejc")).code).toBe(0);
  expect((await tender("hub", "restore", `${store}.bak`)).code).toBe(0);
}, CLI_TIMEOUT);

test("a join and a run of one token exclude each other by the token's lock; the workspace run lock alone blocks no join", async () => {
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  const lock = tokenLock(join(root, "node.token"));
  await holding(lock, false, async () => {
    expect(await tender("join", "tdj_x")).toEqual({ code: 1, err: `a tender runner run or another join holds ${lock}; stop it first\n` });
    expect(await tender("runner", "run")).toEqual({ code: 1, err: `a tender join or another tender runner run holds ${lock}; stop it first\n` });
  });
  await holding(join(root, ".lock"), false, async () => {
    expect((await tender("join", "tdj_x")).err).not.toContain("holds");
  });
}, CLI_TIMEOUT);

test("a run through a token symlink takes its target's lock, the one a join of the target takes", async () => {
  mkdirSync(join(root, "secret"));
  writeFileSync(join(root, "secret", "node.token"), "tdr_x\n");
  symlinkSync(join(root, "secret", "node.token"), join(root, "node.token"));
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  const lock = tokenLock(join(root, "secret", "node.token"));
  await holding(lock, false, async () => {
    expect(await tender("runner", "run")).toEqual({ code: 1, err: `a tender join or another tender runner run holds ${lock}; stop it first\n` });
  });
}, CLI_TIMEOUT);

test("a run whose token's directory does not exist yet says it has no token", async () => {
  const token = join(root, "missing", "node.token");
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: `file:${token}` } })));
  expect(await tender("runner", "run")).toMatchObject({ code: 1, err: expect.stringContaining(`no hub token at ${token}`) });
}, CLI_TIMEOUT);

test("a token on a read-only mount, such as a Kubernetes Secret, is locked in the workspace: the run gets past the lock", async () => {
  mkdirSync(join(root, "secret"));
  writeFileSync(join(root, "secret", "node.token"), "tdr_x\n");
  chmodSync(join(root, "secret"), 0o500);
  symlinkSync(join(root, "secret", "node.token"), join(root, "node.token"));
  writeFileSync(join(root, "tender.json"), JSON.stringify(raw({ runner: { hub: "http://127.0.0.1:9", token: "file:node.token" } })));
  try {
    const lock = tokenLock(join(root, "secret", "node.token"));
    await holding(lock, false, async () => {
      expect(await tender("runner", "run")).toEqual({ code: 1, err: `a tender join or another tender runner run holds ${lock}; stop it first\n` });
    });
  } finally {
    chmodSync(join(root, "secret"), 0o700);
  }
}, CLI_TIMEOUT);

test("a join through a config with another workspace still meets the run's lock of the same token, and sends the hub nothing", async () => {
  let calls = 0;
  const hub = Bun.serve({ port: 0, fetch: () => (calls++, Response.json({ error: "join_code_invalid" }, { status: 401 })) });
  try {
    const token = join(root, "shared", "node.token");
    mkdirSync(join(root, "shared"));
    for (const [cfg, ws] of [["tender.json", "ws-a"], ["other.json", "ws-b"]]) writeFileSync(join(root, cfg), JSON.stringify(raw({ workspaceRoot: join(root, ws), runner: { hub: hub.url.origin, token: `file:${token}` } })));
    const lock = tokenLock(token);
    await holding(lock, false, async () => {
      const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "join", "tdj_x", "--config", join(root, "other.json")], { stdout: "ignore", stderr: "pipe" });
      const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
      expect({ code, err }).toEqual({ code: 1, err: `a tender runner run or another join holds ${lock}; stop it first\n` });
    });
    expect(calls).toBe(0);
  } finally {
    hub.stop(true);
  }
}, CLI_TIMEOUT);

test("a relative XDG_STATE_HOME is ignored: the same token's lock is the home state dir's from any working directory", () => {
  const token = join(root, "node.token");
  const lockIn = (cwd: string) => {
    mkdirSync(join(root, cwd), { recursive: true });
    const p = Bun.spawnSync(["bun", "-e", `console.log(require(${JSON.stringify(resolve(import.meta.dir, "../src/node/cli.ts"))}).tokenLock(${JSON.stringify(token)}))`], { cwd: join(root, cwd), env: { ...process.env, HOME: join(root, "home"), XDG_STATE_HOME: "state" } });
    return p.stdout.toString().trim();
  };
  expect(lockIn("srv")).toStartWith(join(root, "home", ".local", "state", "tender", ".token-"));
  expect(lockIn("op")).toBe(lockIn("srv"));
});
