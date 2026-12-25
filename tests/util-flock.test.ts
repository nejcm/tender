import { expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnRun } from "../src/run";
import { flock, flockWithin, passLocked } from "../src/util";
import { config, flockFree, flockHolder, root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "x.lock");
const locked = async <T>(fn: (fd: number) => T | Promise<T>) => {
  const fd = openSync(file(), "a");
  try {
    return await fn(fd);
  } finally {
    closeSync(fd);
  }
};

test("flock excludes another process: shared locks share, an exclusive one refuses both kinds, and closing the fd or killing the holder frees it", async () => {
  await locked((fd) => {
    expect([flock(fd), flockFree(file()), flockFree(file(), true)]).toEqual([true, false, false]);
  });
  expect(flockFree(file())).toBe(true);
  await locked((fd) => {
    expect([flock(fd, true), flockFree(file()), flockFree(file(), true)]).toEqual([true, false, true]);
  });
  for (const [shared, ours] of [[false, [false, false]], [true, [false, true]]] as const) {
    const kill = await flockHolder(file(), shared);
    await locked((fd) => expect([flock(fd), flock(fd, true)]).toEqual([...ours]));
    await kill();
    await locked((fd) => expect(flock(fd)).toBe(true));
  }
});

// macOS has no `flock` command.
test.skipIf(process.platform === "darwin" && !Bun.which("flock"))("flock and util-linux's `flock` command exclude each other", async () => {
  const free = (...mode: string[]) => Bun.spawnSync(["flock", "-n", ...mode, file(), "true"]).exitCode === 0;
  await locked((fd) => expect([flock(fd), free(), free("-s")]).toEqual([true, false, false]));
  await locked((fd) => expect([flock(fd, true), free(), free("-s")]).toEqual([true, false, true]));
  const holder = Bun.spawn(["flock", file(), "sh", "-c", "echo held; exec cat"], { stdin: "pipe", stdout: "pipe" });
  await holder.stdout.getReader().read();
  await locked((fd) => expect([flock(fd), flock(fd, true)]).toEqual([false, false]));
  holder.kill("SIGKILL");
  await holder.exited;
});

test("flock throws on any failure but a held lock, so no caller waits for one that can never come", () => {
  const fd = openSync(root, "r");
  closeSync(fd);
  expect(() => flock(fd)).toThrow("flock failed: errno 9");
});

test("a lock wait gives up at its deadline and takes a lock freed before it", async () => {
  const release = await flockHolder(file());
  await locked(async (fd) => {
    const t = performance.now();
    expect(await flockWithin(fd, 200)).toBe(false);
    expect(performance.now() - t).toBeGreaterThanOrEqual(200);
    const waiting = flockWithin(fd, 10_000);
    await release();
    expect([await waiting, flockFree(file())]).toEqual([true, false]);
  });
});

test("passLocked waits, without blocking the event loop, for the process holding the lock to be killed", async () => {
  const cfg = config();
  const release = await flockHolder(join(root, ".pass.lock"));
  const logs: string[] = [];
  let ran = false;
  const pass = passLocked(cfg, (m) => logs.push(m), async () => (ran = true));
  await Bun.sleep(100);
  expect([ran, logs]).toEqual([false, [`waiting for the poll holding ${join(root, ".pass.lock")}`]]);
  await release();
  expect(await pass).toBe(true);
  expect(flockFree(join(root, ".pass.lock"))).toBe(true);
});

test("a command given a lock holds it until it ends, though the process that took it is killed", async () => {
  const src = JSON.stringify(resolve(import.meta.dir, "../src"));
  const taker = Bun.spawn(["bun", "-e", `const { flock } = await import(${src} + "/util"); const { spawnRun } = await import(${src} + "/run"); const lock = require("fs").openSync(${JSON.stringify(file())}, "a"); flock(lock); await spawnRun(["sh", "-c", "echo $$ >pid.tmp; mv pid.tmp pid; exec sleep 60"], ${JSON.stringify(root)}, 60, { lock });`]);
  const pid = join(root, "pid");
  while (!(await Bun.file(pid).exists())) await Bun.sleep(10);
  taker.kill("SIGKILL");
  await taker.exited;
  expect(flockFree(file())).toBe(false);
  process.kill(Number(await Bun.file(pid).text()), "SIGKILL");
  await locked(async (fd) => expect(await flockWithin(fd, 5000)).toBe(true));
});

test("a command given no lock never inherits one", async () => {
  const fd = openSync(file(), "a");
  flock(fd);
  const run = spawnRun(["sleep", "0.5"]);
  closeSync(fd);
  expect(flockFree(file())).toBe(true);
  await run;
});
