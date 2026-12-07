import { expect, test } from "bun:test";
import { join } from "node:path";
import { HUB_BUSY_MS } from "../src/db";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("node.db waits for another writer's lock as long as the hub's store does", async () => {
  const file = join(root, NODE_DB);
  openNodeDb(file).close();
  const script = `const { Database } = await import("bun:sqlite"); const db = new Database(${JSON.stringify(file)}); db.run("BEGIN IMMEDIATE"); console.log("locked"); Bun.sleepSync(600); db.run("COMMIT");`;
  const holder = Bun.spawn(["bun", "-e", script], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  await reader.read();
  const db = openNodeDb(file);
  expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: HUB_BUSY_MS });
  db.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-1', 1, 1, 'held', NULL, NULL)");
  expect(db.query("SELECT count(*) AS n FROM attempts").get()).toEqual({ n: 1 });
  db.close();
  await holder.exited;
});
