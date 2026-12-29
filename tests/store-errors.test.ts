import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hubFile, openHubDb } from "../src/db";
import { backup, restore } from "../src/hub/backup";
import { propose } from "../src/hub/tasks";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { lockFd } from "../tender";
import { CLI_TIMEOUT, config, flockHolder, raw, root, useTempRoot } from "./helpers";

useTempRoot();

const tender = async (hub: object, ...argv: string[]) => {
  const cfg = join(root, `${Bun.hash(JSON.stringify(hub))}.json`);
  writeFileSync(cfg, JSON.stringify(raw({ runner: undefined, hub: { sources: [], ...hub } })));
  const p = Bun.spawn(["bun", resolve(import.meta.dir, "../tender.ts"), ...argv, "--config", cfg], { env: { ...process.env, HOME: root }, stdout: "ignore", stderr: "pipe" });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  return { code, lines: err.trimEnd().split("\n").map((l) => l.replace(/^\d{4}-\S+ /, "").replace(`${cfg}: `, "")) };
};
const store = () => join(root, "hub.db");

test("hub serve on a port in use says so in one line, after a warning that it starts empty beside a backup", async () => {
  openHubDb(store()).close();
  backup(store());
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const hub = { db: store(), listen: `127.0.0.1:${taken.port}` };
  try {
    const inUse = expect.stringMatching(/^Failed to start server\. Is port \d+ in use\?$/);
    expect(await tender(hub, "hub", "serve")).toEqual({ code: 1, lines: [inUse] });
    for (const none of ["", "x"]) {
      writeFileSync(store(), none);
      expect(await tender(hub, "hub", "serve")).toEqual({ code: 1, lines: [expect.stringMatching(/^WARN .*hub\.db is missing or empty.* tender hub restore .*hub\.db\.bak$/), inUse] });
    }
  } finally {
    await taken.stop(true);
  }
}, CLI_TIMEOUT);

test("a lock that cannot be opened stops hub serve and intake with one line", async () => {
  for (const lock of ["lock", "intake.lock"]) mkdirSync(`${store()}.${lock}`);
  const [a, b] = await Promise.all([tender({ db: store() }, "hub", "serve"), tender({ db: store() }, "intake")]);
  expect(a).toEqual({ code: 1, lines: [expect.stringContaining(`${store()}.lock could not be locked: EISDIR`)] });
  expect(b).toEqual({ code: 1, lines: [expect.stringContaining(`${store()}.intake.lock could not be locked: EISDIR`)] });
}, CLI_TIMEOUT);

test("a damaged store stops hub serve, stats and intake with one line that names it and the way back; a damaged node store names itself", async () => {
  writeFileSync(store(), "not a database ".repeat(400));
  const said = `${store()}: file is not a database; put a backup back with tender hub restore <file>`;
  const [serve, stats, intake] = await Promise.all([["hub", "serve"], ["stats"], ["intake"]].map((a) => tender({ db: store() }, ...a)));
  expect(serve).toEqual({ code: 1, lines: [`store not migrated: ${said}`] });
  expect(stats).toEqual({ code: 1, lines: [said] });
  expect(intake).toEqual({ code: 1, lines: [said] });
  const node = join(root, NODE_DB);
  writeFileSync(node, "not a database ".repeat(400));
  expect(() => openNodeDb(node)).toThrow(`${node}: file is not a database; delete it and its -wal and -shm to start fresh`);
}, CLI_TIMEOUT);

test("a refused restore names the file it was given, not its working copy", () => {
  openHubDb(store()).close();
  const [gone, junk] = [join(root, "gone.bak"), join(root, "junk.bak")];
  writeFileSync(junk, "not a database ".repeat(400));
  expect(() => restore(gone, store())).toThrow(new Error(`${gone} could not be copied: ENOENT: no such file or directory`));
  expect(() => restore(junk, store())).toThrow(new Error(`${junk}: file is not a database`));
});

test("an error of the disk while a copy is checked is not called a file that is no store", () => {
  const db = openHubDb(store());
  backup(store());
  db.run("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  db.run("VACUUM INTO ?", [join(root, "full.bak")]);
  expect(() => backup(store())).toThrow(new Error(`${store()}: database or disk is full`));
  db.close();
  expect(() => restore(join(root, "full.bak"), store())).toThrow(new Error(`${join(root, "full.bak")}: database or disk is full`));
});

test("a restore clears what a killed one left behind", () => {
  openHubDb(store()).close();
  backup(store());
  mkdirSync(`${store()}.restoring`);
  writeFileSync(join(`${store()}.restoring`, "store"), "half a copy");
  restore(`${store()}.bak`, store());
  expect(readdirSync(root).filter((f) => f.startsWith("hub.db")).sort()).toEqual(["hub.db", "hub.db.bak"]);
});

test("a store reached through a link has one lock and one set of files, and a restore keeps the link", async () => {
  mkdirSync(join(root, "disk"));
  const [link, target] = [store(), join(root, "disk/real.db")];
  const db = openHubDb(target);
  propose(db, 1, 1, { repo: "acme/web", title: "kept" });
  db.close();
  symlinkSync(target, link);
  expect(hubFile(config({ hub: { db: link } }))).toBe(target);
  const release = await flockHolder(`${target}.lock`);
  try {
    const [serve, put] = await Promise.all([tender({ db: link }, "hub", "serve"), tender({ db: link }, "hub", "restore", "x")]);
    expect(serve).toEqual({ code: 1, lines: [`another hub serve, restore or local tender runner run holds ${target}.lock; stop it first`] });
    expect(put).toEqual({ code: 1, lines: [`hub serve or a local tender runner run holds ${target}.lock; stop it first`] });
  } finally {
    await release();
  }
  expect((await tender({ db: link }, "hub", "backup")).code).toBe(0);
  expect((await tender({ db: link }, "hub", "restore", `${target}.bak`)).code).toBe(0);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readdirSync(root).filter((f) => f.startsWith("hub.db"))).toEqual(["hub.db"]);
  const now = openHubDb(target);
  expect(now.query("SELECT kind FROM events ORDER BY id DESC LIMIT 1").get()).toEqual({ kind: "hub.restored" });
  now.close();
}, CLI_TIMEOUT);

test("a lock file is its owner's alone, so no other user can hold it", () => {
  const prior = process.umask(0o022);
  try {
    lockFd(`${store()}.lock`);
    expect(statSync(`${store()}.lock`).mode & 0o777).toBe(0o600);
    expect(existsSync(store())).toBe(false);
  } finally {
    process.umask(prior);
  }
});
