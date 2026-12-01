import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openHubDb } from "../src/db";
import { backup } from "../src/hub/backup";
import { raw, root, useTempRoot } from "./helpers";

useTempRoot();

test("hub restore refuses while a tender intake, run or prs still writes the store", async () => {
  const cfg = join(root, "tender.json");
  writeFileSync(cfg, JSON.stringify(raw()));
  const store = join(root, "tender.db");
  openHubDb(store).close();
  backup(store);
  const restore = async () => {
    const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), "hub", "restore", `${store}.bak`, "--config", cfg], { stdout: "ignore", stderr: "pipe" });
    const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
    return { code, err };
  };
  const lock = join(root, ".intake.lock");
  writeFileSync(lock, "");
  const holder = Bun.spawn(["flock", lock, "cat"], { stdin: "pipe" });
  try {
    while (Bun.spawnSync(["flock", "-n", lock, "true"]).exitCode === 0) await Bun.sleep(10);
    expect(await restore()).toEqual({ code: 1, err: `a tender intake holds ${lock}; stop it first\n` });
  } finally {
    holder.kill();
    await holder.exited;
  }
  expect((await restore()).code).toBe(0);
});
