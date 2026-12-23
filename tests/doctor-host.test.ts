import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, openNodeDb } from "../src/db";
import { doctor } from "../src/doctor";
import { keptClones, lingering, storeDisk, storeHealth } from "../src/doctor-host";
import type { Config } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { BARE, config, fakeIo, root, useTempRoot, windowsOut, worktree } from "./helpers";

useTempRoot();

const hubDb = () => join(root, "tender.db");
const nodeDb = () => join(root, "node.db");

function damage(file: string) {
  const bytes = readFileSync(file);
  for (let at = 4096; at < bytes.length; at += 4096) bytes.fill(0xff, at, at + 200);
  writeFileSync(file, bytes);
}

function health(cfg: Config = config()) {
  const lines: string[] = [];
  return { ok: storeHealth(cfg, (m) => lines.push(m)), lines };
}

test("store health: missing stores are not created, and whole ones pass unchanged without a line", () => {
  expect(health()).toEqual({ ok: true, lines: [] });
  expect([hubDb(), nodeDb()].map((f) => existsSync(f))).toEqual([false, false]);
  openDb(hubDb()).close();
  openNodeDb(nodeDb()).close();
  const before = [hubDb(), nodeDb()].map((f) => readFileSync(f));
  expect(health()).toEqual({ ok: true, lines: [] });
  expect([hubDb(), nodeDb()].map((f) => readFileSync(f))).toEqual(before);
});

test("store health: a store beside a live writer, mid-transaction included, passes, and the writer goes on", () => {
  const db = openDb(hubDb());
  try {
    db.run("BEGIN IMMEDIATE");
    db.run("CREATE TABLE probe (x)");
    const before = [hubDb(), `${hubDb()}-wal`].map((f) => readFileSync(f));
    expect(health()).toEqual({ ok: true, lines: [] });
    expect([hubDb(), `${hubDb()}-wal`].map((f) => readFileSync(f))).toEqual(before);
    db.run("COMMIT");
  } finally {
    db.close();
  }
});

test("store health: a damaged store fails with its file, first problem and remedy", () => {
  openDb(hubDb()).close();
  openNodeDb(nodeDb()).close();
  damage(hubDb());
  writeFileSync(nodeDb(), "not a database ".repeat(400));
  const { ok, lines } = health();
  expect(ok).toBe(false);
  expect(lines.length).toBe(2);
  expect(lines[0]).toMatch(/^hub store .*tender\.db failed: it is damaged \(.+\); .*tender hub restore .*tender\.db\.bak/);
  expect(lines[0]).not.toContain("***");
  expect(lines[0]).not.toContain('"hub": {}');
  expect(lines[1]).toMatch(/^node store .*node\.db failed: it is damaged \(file is not a database\); .*delete it with its -wal and -shm/);
  expect(health(config(BARE)).lines[0]).toContain('add "hub": {}');
});

test.skipIf(process.getuid!() === 0)("store health: a store this user cannot read fails, but is not called damaged", () => {
  openDb(hubDb()).close();
  chmodSync(hubDb(), 0);
  const { ok, lines } = health();
  expect(ok).toBe(false);
  expect(lines).toEqual([expect.stringContaining("failed: it cannot be read (unable to open database file)")]);
});

test("store health: a store that stays locked is a warning, not damage", () => {
  const db = new Database(hubDb(), { create: true });
  try {
    db.run("CREATE TABLE t (x)");
    db.run("BEGIN EXCLUSIVE");
    expect(health()).toEqual({ ok: true, lines: [`WARN hub store ${hubDb()}: not checked, another process holds it locked`] });
  } finally {
    db.close();
  }
}, 15_000);

test("free disk: fails under twice the store with its -wal, and a filesystem that reports no sizes passes", () => {
  const disk = (bytes: number, blocks = 1) => {
    const lines: string[] = [];
    const asked: string[] = [];
    const ok = storeDisk(config(), (m) => lines.push(m), (dir) => (asked.push(dir), { blocks, bavail: bytes, bsize: 1 }));
    return { ok, lines, asked };
  };
  expect(disk(0)).toEqual({ ok: true, lines: [], asked: [] });
  writeFileSync(hubDb(), Buffer.alloc(3 << 20));
  writeFileSync(`${hubDb()}-wal`, Buffer.alloc(1 << 20));
  expect(disk(8 << 20)).toEqual({ ok: true, lines: [], asked: [root] });
  expect(disk((8 << 20) - 1)).toMatchObject({ ok: false, lines: [expect.stringMatching(/^free disk failed: .* free, and a backup or migration of .*tender\.db needs 8\.0 MiB/)] });
  expect(disk(0, 0).ok).toBe(true);
});

const kept = async (respond: Parameters<typeof fakeIo>[0]) => {
  const { io, cmds } = fakeIo(respond);
  const lines: string[] = [];
  await keptClones(config(), io, (m) => lines.push(m), Date.UTC(2026, 0, 11));
  return { lines, cmds };
};
const clone = (id: string, day: number) => {
  worktree(id);
  writeFileSync(join(root, "acme/web", `${id}.sh`), "");
  const at = new Date(Date.UTC(2026, 0, day));
  utimesSync(join(root, "acme/web", `${id}.sh`), at, at);
};

test("kept clones: counts the clones with no running session, not doctor's scratch dirs, sidecars or base clones, and names the oldest", async () => {
  mkdirSync(join(root, ".doctor-abc/wt"), { recursive: true });
  mkdirSync(join(root, "repos/acme/web"), { recursive: true });
  expect(await kept(() => undefined)).toEqual({ lines: [], cmds: [] });
  for (const [id, day] of [["T-1", 1], ["T-2", 5], ["T-3", 9]] as const) clone(id, day);
  mkdirSync(join(root, "acme/web/T-2.tmpdir"));
  // A window can outlive its ended session for a moment.
  writeFileSync(join(root, "acme/web/T-3.ended"), "");
  const { lines, cmds } = await kept((a) => (a[0] === "tmux" ? windowsOut(["acme/web/T-1", "acme/web/T-3"]) : a[0] === "du" ? { out: "1024\ta\n1024\tb\n2048\ttotal\n" } : undefined));
  expect(lines).toEqual([expect.stringContaining(`kept clones: 2 with no running session, 2.0 MiB, oldest started 6d0h ago (${join(root, "acme/web/T-2")}), `)]);
  expect(cmds.at(-1)!.split(" ").slice(3).sort()).toEqual([join(root, "acme/web/T-2"), join(root, "acme/web/T-3")]);
  expect((await kept((a) => (a[0] === "tmux" ? windowsOut(["acme/web/T-1", "acme/web/T-2"]) : undefined))).lines[0]).toContain("kept clones: 1 ");
});

test("kept clones: a size that takes too long or cannot be read, and sessions tmux cannot list, are said", async () => {
  clone("T-1", 1);
  const gone = { code: 1, err: "no server running on /tmp/x" };
  expect((await kept((a) => (a[0] === "tmux" ? gone : { code: 124, err: "du -skcx -- timed out after 30s" }))).lines).toEqual([expect.stringContaining("1 with no running session, size unknown (du -skcx -- timed out after 30s), oldest")]);
  expect((await kept((a) => (a[0] === "tmux" ? { code: 124, err: "timed out" } : undefined))).lines).toEqual(["kept clones: not counted, tmux could not list the running sessions"]);
});

test("lingering: fails only on a headless host with an enabled tender unit, warns when one of the two holds", async () => {
  const run = async (o: { user?: { code?: number; out?: string }; type?: string; enabled?: boolean }, platform: NodeJS.Platform = "linux") => {
    const { io, cmds } = fakeIo((a) =>
      a[1] === "show-user" ? (o.user ?? { out: `Linger=no\nSessions=${o.type ? "2 1" : ""}\n` })
      : a[1] === "show-session" ? { out: `Type=${o.type}\n\nType=unspecified\n` }
      : o.enabled ? { out: "tender-run.service enabled enabled\ntender-backup.timer enabled enabled\n" } : { code: 1 });
    const lines: string[] = [];
    return { ok: await lingering(io, platform, (m) => lines.push(m)), lines, cmds };
  };
  const warned = { ok: true, lines: [expect.stringMatching(/^WARN lingering is off: .*`loginctl enable-linger`$/)] };
  for (const type of ["tty", undefined])
    expect(await run({ type, enabled: true })).toMatchObject({ ok: false, lines: [expect.stringMatching(/^lingering failed: .*tender-run\.service, tender-backup\.timer.*`loginctl enable-linger`$/)] });
  expect(await run({ type: "tty" })).toMatchObject(warned);
  for (const type of ["x11", "wayland", "mir"]) {
    expect(await run({ type, enabled: true })).toMatchObject(warned);
    expect(await run({ type })).toMatchObject({ ok: true, lines: [] });
  }
  for (const user of [{ out: "Linger=yes\nSessions=\n" }, { code: 127 }]) expect(await run({ user, enabled: true })).toMatchObject({ ok: true, lines: [] });
  expect(await run({ type: "tty", enabled: true }, "darwin")).toEqual({ ok: true, lines: [], cmds: [] });
});

test("doctor: a failed host check fails the run, and a warning does not", async () => {
  const cfg = config({ defaults: { sandbox: "none" } });
  const lines: string[] = [];
  const run = (enabled: string) => doctor(cfg, fakeIo((a) => (a[1] === "show-user" ? { out: "Linger=no\nSessions=\n" } : a[0] === "systemctl" ? { out: enabled } : undefined)).io, TENDER_DIR, (m) => lines.push(m), "linux");
  expect(await run("")).toBe(true);
  expect(lines).toContainEqual(expect.stringMatching(/^WARN lingering is off/));
  expect(await run("tender-run.service enabled enabled\n")).toBe(false);
  writeFileSync(hubDb(), "not a database ".repeat(400));
  expect(await run("")).toBe(false);
});
