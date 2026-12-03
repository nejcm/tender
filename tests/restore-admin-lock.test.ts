import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openHubDb } from "../src/db";
import { backup } from "../src/hub/backup";
import { raw, root, useTempRoot } from "./helpers";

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
    expect(await tender("hub", "restore", `${store}.bak`)).toEqual({ code: 1, err: `a hub owner-token, agent new or hub link, or on a local hub a task, asks, msg, prs, open or resume, holds ${store}.admin.lock; let it finish first\n` });
  });
  await holding(`${store}.admin.lock`, false, async () => {
    expect(await tender("hub", "owner-token", "nejc")).toEqual({ code: 1, err: `hub restore is replacing ${store}; run this again after it\n` });
  });
  const pass = join(root, ".pass.lock");
  await holding(pass, false, async () => {
    expect(await tender("hub", "restore", `${store}.bak`)).toEqual({ code: 1, err: `a tender open or resume holds ${pass}; stop it first\n` });
  });
  expect((await tender("hub", "owner-token", "nejc")).code).toBe(0);
  expect((await tender("hub", "restore", `${store}.bak`)).code).toBe(0);
});
