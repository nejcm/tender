import { expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, openHubDb } from "../src/db";
import { backup, restore } from "../src/hub/backup";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const mode = (f: string) => (statSync(f).mode & 0o777).toString(8);

test("new stores, their -wal and -shm, backups and restored stores are readable by their owner alone", () => {
  const prior = process.umask(0o022);
  try {
    const file = join(root, "hub.db");
    const db = openHubDb(file);
    db.run("INSERT INTO events (at, host, repo, ticket, kind) VALUES ('t', 'box', 'acme/web', 'gh-1', 'start')");
    expect([mode(file), mode(`${file}-wal`), mode(`${file}-shm`)]).toEqual(["600", "600", "600"]);
    const node = openNodeDb(join(root, NODE_DB));
    expect(mode(join(root, NODE_DB))).toBe("600");
    node.close();
    expect(mode(backup(file))).toBe("600");
    expect(readdirSync(root).filter((f) => f.startsWith(".backup-"))).toEqual([]);
    db.close();
    restore(`${file}.bak`, file);
    expect(mode(file)).toBe("600");
    expect(readdirSync(root).filter((f) => f.startsWith(".restore-"))).toEqual([]);

    const old = join(root, "old.db");
    writeFileSync(old, "", { mode: 0o644 });
    openDb(old).close();
    expect(mode(old)).toBe("644");
  } finally {
    process.umask(prior);
  }
});
