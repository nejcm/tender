import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openHubDb } from "../src/db";
import { backup, restore } from "../src/hub/backup";
import { propose } from "../src/hub/tasks";
import { CLI_TIMEOUT, root, useTempRoot } from "./helpers";

useTempRoot();

const src = (f: string) => JSON.stringify(resolve(import.meta.dir, "../src", f));
// Its tasks, then the event that marks a restore: without that, an old store that lost its -wal looks like the new one.
const titles = (file: string) => {
  const db = new Database(file, { readonly: true });
  try {
    expect(db.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    return db.query<{ title: string }, []>("SELECT title FROM (SELECT title FROM tasks ORDER BY id) UNION ALL SELECT kind FROM events WHERE kind = 'hub.restored'").all().map((t) => t.title);
  } finally {
    db.close();
  }
};

// Restores over a copy of `live` once per file operation. `dead` is the directory as a kill before that operation leaves it, `failed` as its failure does.
const SWEEP = `
const fs = require("node:fs");
const { join } = require("node:path");
const [live, out, broken] = process.argv.slice(1);
const real = { ...fs };
let step = 0, at = -1, snap = "";
for (const op of ["chmodSync", "copyFileSync", "fsyncSync", "mkdirSync", "openSync", "renameSync", "rmSync"])
  fs[op] = (...a) => {
    if (step++ === at) {
      if (snap) real.cpSync(snap, join(out, "dead-" + at), { recursive: true });
      throw Object.assign(new Error("EIO: injected, " + op), { code: "EIO" });
    }
    if (broken && op === "renameSync" && a[1].endsWith("/hub.db")) throw Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });
    return real[op](...a);
  };
const { restore } = await import(${src("hub/backup.ts")});
const run = (n) => {
  const dir = join(out, "failed-" + n);
  real.cpSync(live, dir, { recursive: true });
  [step, at, snap] = [0, n, dir];
  try {
    restore(join(dir, "hub.db.bak"), join(dir, "hub.db"));
    return { ok: true, steps: step };
  } catch (e) {
    return { ok: false, steps: step, error: e.message };
  }
};
const all = run(-1);
console.log(JSON.stringify([all, ...Array.from({ length: all.steps }, (_, n) => run(n))]));
`;

async function sweep(live: string, broken = "") {
  const p = Bun.spawn(["bun", "-e", SWEEP, live, root, broken], { stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (!out) throw new Error(err);
  const [all, ...runs] = JSON.parse(out) as { ok: boolean; steps: number; error?: string }[];
  expect(all).toMatchObject(broken ? { ok: false, error: expect.stringMatching(new RegExp(broken)) } : { ok: true });
  expect(runs.length).toBeGreaterThan(8);
  return runs.map((r, n) => ({ ...r, n, dead: join(root, `dead-${n}`, "hub.db"), failed: join(root, `failed-${n}`, "hub.db") }));
}

const MOUNTED = "hub\\.db cannot be replaced: EBUSY.* mount its directory instead$";
const OLD = ["kept", "only in the -wal"];
const NEW = ["kept", "hub.restored"];

// As a hub killed with SIGKILL leaves it: the newest commit is only in the -wal.
async function killedHub() {
  const file = join(root, "live", "hub.db");
  mkdirSync(join(root, "live"));
  const script = `const { openHubDb } = await import(${src("db.ts")}); const { propose } = await import(${src("hub/tasks.ts")}); const db = openHubDb(${JSON.stringify(file)}); propose(db, 1, 1, { repo: "acme/web", title: "only in the -wal" }); process.kill(process.pid, "SIGKILL")`;
  const db = openHubDb(file);
  propose(db, 1, 1, { repo: "acme/web", title: "kept" });
  backup(file);
  db.close();
  await Bun.spawn(["bun", "-e", script]).exited;
  expect(existsSync(`${file}-wal`)).toBe(true);
  return file;
}

test("a restore killed or failed at any step leaves the whole old store or the whole new one", async () => {
  const file = await killedHub();
  const seen = new Set<string>();
  for (const r of await sweep(join(file, ".."))) {
    const dead = titles(r.dead);
    expect([OLD, NEW]).toContainEqual(dead);
    seen.add(dead.join());
    expect({ n: r.n, error: r.error, has: titles(r.failed) }).toEqual({ n: r.n, error: r.error, has: r.ok ? NEW : expect.any(Array) });
    if (!r.ok) expect([OLD, NEW]).toContainEqual(titles(r.failed));
  }
  expect(seen.size).toBe(2);
}, CLI_TIMEOUT);

test("a restore over a store mounted as a single file fails with what to mount instead, and at any step keeps the whole old store", async () => {
  const file = await killedHub();
  for (const r of await sweep(join(file, ".."), MOUNTED)) expect([r.ok, titles(r.dead), titles(r.failed)]).toEqual([false, OLD, OLD]);
}, CLI_TIMEOUT);

test("a restore over a damaged store works, and one that is killed or fails loses no byte of it, nor its -wal when the store cannot be renamed over", async () => {
  const file = await killedHub();
  writeFileSync(file, Buffer.alloc(20_000, "damaged"));
  for (const s of ["", "-wal"]) chmodSync(file + s, 0o644);
  const was = ["", "-wal"].map((s) => readFileSync(file + s));
  const whole = (f: string) => ["", "-wal"].every((s, i) => existsSync(f + s) && readFileSync(f + s).equals(was[i]!));
  const mounted = await sweep(join(file, ".."), MOUNTED);
  expect(whole(join(root, "failed--1", "hub.db"))).toBe(true);
  const lost = mounted.filter((r) => !whole(r.failed));
  // Only where putting the -wal back is what fails.
  expect(lost.map((r) => [r.error, whole(`${r.failed}.damaged.1`)])).toEqual([["EIO: injected, renameSync", true]]);
  for (const d of readdirSync(root)) if (/^(dead|failed)-/.test(d)) rmSync(join(root, d), { recursive: true });
  for (const r of await sweep(join(file, ".."))) {
    for (const f of [r.dead, r.failed]) {
      const kept = existsSync(`${f}.damaged.1`);
      expect({ n: r.n, whole: whole(kept ? `${f}.damaged.1` : f) }).toEqual({ n: r.n, whole: true });
      if (kept) expect(["", "-wal"].map((s) => statSync(`${f}.damaged.1${s}`).mode & 0o777)).toEqual([0o600, 0o600]);
    }
  }
  const done = join(root, "failed--1", "hub.db");
  openHubDb(done).close();
  expect(titles(done)).toEqual(NEW);
}, CLI_TIMEOUT);

test("a restore refuses a store another process still reads, and leaves it whole", async () => {
  const file = await killedHub();
  const reader = new Database(file, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT 1 FROM tasks").all();
  try {
    expect(() => restore(`${file}.bak`, file)).toThrow("checking it or writing its -wal into it failed: it is in use");
  } finally {
    reader.close();
  }
  expect(titles(file)).toEqual(OLD);
}, CLI_TIMEOUT);

test("a store cut short whose -wal holds every page is not damaged", async () => {
  const file = await killedHub();
  const all = new Database(file);
  all.run("VACUUM");
  const wal = readFileSync(`${file}-wal`);
  all.close();
  writeFileSync(file, "cut");
  writeFileSync(`${file}-wal`, wal);
  const said: string[] = [];
  restore(`${file}.bak`, file, Date.now(), (l) => said.push(l));
  expect([titles(file), said, existsSync(`${file}.damaged.1`)]).toEqual([NEW, [], false]);
});

test("an empty store with a -wal beside it is kept, not taken for one without data", async () => {
  const file = await killedHub();
  const wal = readFileSync(`${file}-wal`);
  writeFileSync(file, "");
  restore(`${file}.bak`, file);
  expect([titles(file), readFileSync(`${file}.damaged.1-wal`).equals(wal)]).toEqual([NEW, true]);
});

test("a live store that cannot be checked, as with a killed write still to roll back, is neither replaced nor touched", async () => {
  const file = await killedHub();
  const db = new Database(file);
  db.run("PRAGMA journal_mode = DELETE");
  db.close();
  await Bun.spawn(["bun", "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(file)}); db.run("PRAGMA cache_size = 1"); db.run("BEGIN"); for (let i = 0; i < 2000; i++) db.run("INSERT INTO repos (slug) VALUES (?)", ["r".repeat(200) + i]); process.kill(process.pid, "SIGKILL")`]).exited;
  const bytes = () => [file, `${file}-journal`].map((f) => readFileSync(f));
  const was = bytes();
  expect(() => restore(`${file}.bak`, file)).toThrow("checking it or writing its -wal into it failed");
  expect([bytes(), existsSync(`${file}.damaged.1`)]).toEqual([was, false]);
});
