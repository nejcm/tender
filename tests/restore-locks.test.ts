import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openHubDb } from "../src/db";
import { backup } from "../src/hub/backup";
import { CLI_TIMEOUT, raw, root, useTempRoot } from "./helpers";

useTempRoot();

const tender = async (cfg: string, ...args: string[]) => {
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), ...args, "--config", cfg], { stdout: "ignore", stderr: "pipe" });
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

test("hub restore refuses while a tender run or prs still writes the store", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const store = join(root, "tender.db");
  openHubDb(store).close();
  backup(store);
  const lock = join(root, ".prs.lock");
  await holding(lock, false, async () => expect(await tender(cfg, "hub", "restore", `${store}.bak`)).toEqual({ code: 1, err: `a tender prs holds ${lock}; stop it first\n` }));
  expect((await tender(cfg, "hub", "restore", `${store}.bak`)).code).toBe(0);
}, CLI_TIMEOUT);

test("tender intake locks the store, not its workspace: two workspaces on one hub.db never overlap, nor overlap a restore", async () => {
  const store = join(root, "shared", "hub.db");
  mkdirSync(join(root, "shared"));
  openHubDb(store).close();
  const cfg = (ws: string) => {
    mkdirSync(join(root, ws));
    writeFileSync(join(root, `${ws}.json`), JSON.stringify(raw({ workspaceRoot: join(root, ws), hub: { db: store } })));
    return join(root, `${ws}.json`);
  };
  const [a, b] = [cfg("a"), cfg("b")];
  await holding(join(root, "a", ".intake.lock"), false, async () => expect((await tender(b, "intake")).code).toBe(0));
  await holding(`${store}.intake.lock`, false, async () => expect(await tender(a, "intake")).toEqual({ code: 1, err: `another tender intake holds ${store}.intake.lock\n` }));
  await holding(`${store}.admin.lock`, false, async () => expect(await tender(b, "intake")).toEqual({ code: 1, err: `hub restore is replacing ${store}, or a starting hub serve or runner run is migrating it; run this again after it\n` }));
}, CLI_TIMEOUT);
