import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { ownerToken } from "../src/hub/auth";
import { backup, restore } from "../src/hub/backup";
import { ID_GAP } from "../src/protocol";
import { propose } from "../src/hub/tasks";
import { follow, NODE_DB } from "../src/node/client";
import { root, useTempRoot, nodeStore } from "./helpers";

useTempRoot();

test("after a hub restore the node skips the backup's events it already delivered, even across a restart", async () => {
  const file = join(root, "hub.db");
  let db = openHubDb(file);
  const node = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, `${ownerToken(db, Date.now(), "nejc")}\n`);
  const task = (title: string) => propose(db, Date.now(), 1, { repo: "acme/web", title });
  const head = () => db.query<{ id: number }, []>("SELECT max(id) AS id FROM events").get()!.id;
  const io = { log: () => {}, fetch: ((r: Request) => hub(db).fetch(r)) as typeof fetch };
  const got: number[] = [];
  const run = (until: number) => {
    const stop = new AbortController();
    const nodeDb = nodeStore(join(root, NODE_DB));
    return follow(io, node, nodeDb, (e) => (got.push(e.id), e.id >= until && stop.abort()), stop.signal, async () => {}).finally(() => nodeDb.close());
  };

  task("a");
  backup(file);
  task("lost");
  await run(head());
  db.close();
  restore(`${file}.bak`, file);
  db = openHubDb(file);
  got.length = 0;
  task("new");
  await run(head());
  expect(got.length).toBeGreaterThan(0);
  expect(got.every((id) => id > ID_GAP)).toBe(true);

  const nodeDb: Database = nodeStore(join(root, NODE_DB));
  nodeDb.run("UPDATE feed_cursor SET event_id = 1");
  nodeDb.close();
  got.length = 0;
  task("after restart");
  await run(head());
  expect(got.length).toBeGreaterThan(0);
  expect(got.every((id) => id > ID_GAP)).toBe(true);
});
