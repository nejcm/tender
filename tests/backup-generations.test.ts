import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { backup, restore } from "../src/hub/backup";
import { propose } from "../src/hub/tasks";
import { IN_NONO, root, useTempRoot } from "./helpers";

useTempRoot();

const file = () => join(root, "hub.db");
const dir = () => `${file()}.backups`;
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const backupAt = (time: string) => utimesSync(backup(file()), new Date(time), new Date(time));
const tasks = () => {
  const db = openHubDb(file());
  const titles = db.query<{ title: string }, []>("SELECT title FROM tasks").all().map((t) => t.title);
  db.close();
  return titles;
};

test("bad data backed up over and over leaves the hour's first copy, which restores", () => {
  const db = openHubDb(file());
  propose(db, Date.now(), 1, { repo: "acme/web", title: "good" });
  backupAt("2026-12-22T10:05:00Z");
  db.run("DELETE FROM tasks");
  for (let minute = 10; minute < 50; minute++) backupAt(`2026-12-22T10:${minute}:00Z`);
  db.close();
  expect(readdirSync(dir()).sort()).toEqual(["2026-12-22T10.bak"]);
  expect([mode(dir()), mode(join(dir(), "2026-12-22T10.bak"))]).toEqual(["700", "600"]);

  restore(`${file()}.bak`, file());
  expect(tasks()).toEqual([]);
  restore(join(dir(), "2026-12-22T10.bak"), file());
  expect(tasks()).toEqual(["good"]);
});

test("a failed backup keeps the last one and every generation", () => {
  openHubDb(file()).close();
  backupAt("2026-12-22T10:05:00Z");
  backupAt("2026-12-22T11:05:00Z");
  writeFileSync(file(), "");
  expect(() => backup(file())).toThrow("not a tender store");
  expect(readdirSync(dir())).toEqual(["2026-12-22T10.bak"]);
  expect(statSync(`${file()}.bak`).mtime).toEqual(new Date("2026-12-22T11:05:00Z"));
});

test.skipIf(process.getuid!() === 0)("a backup that cannot keep the last one as a generation leaves it in place", () => {
  openHubDb(file()).close();
  backupAt("2026-12-22T10:05:00Z");
  mkdirSync(dir());
  chmodSync(dir(), 0o500);
  try {
    expect(() => backup(file())).toThrow("EACCES");
  } finally {
    chmodSync(dir(), 0o700);
  }
  expect(statSync(`${file()}.bak`).mtime).toEqual(new Date("2026-12-22T10:05:00Z"));
});

test("the newest 24 generations and the first of each of the newest 7 days are kept, and no other file is touched", () => {
  openHubDb(file()).close();
  mkdirSync(dir());
  const two = (n: number) => String(n).padStart(2, "0");
  for (let day = 1; day <= 10; day++) for (let hour = 0; hour < 24; hour++) writeFileSync(join(dir(), `2026-12-${two(day)}T${two(hour)}.bak`), "");
  writeFileSync(join(dir(), "2026-12-01-before-cleanup.bak"), "");
  backup(file());
  const left = readdirSync(dir()).sort();
  expect(left.filter((f) => !f.startsWith("2026-12-10"))).toEqual(["2026-12-01-before-cleanup.bak", "2026-12-04T00.bak", "2026-12-05T00.bak", "2026-12-06T00.bak", "2026-12-07T00.bak", "2026-12-08T00.bak", "2026-12-09T00.bak"]);
  expect(left.filter((f) => f.startsWith("2026-12-10"))).toHaveLength(24);
});

test("copies named past the current hour push out no generation, and stay", () => {
  openHubDb(file()).close();
  mkdirSync(dir());
  const names = (date: string) => Array.from({ length: 24 }, (_, hour) => `${date}T${String(hour).padStart(2, "0")}.bak`);
  const future = [...names("2999-01-01"), ...names("2999-01-02")];
  for (const n of [...names("2026-12-01"), ...names("2026-12-02"), ...future]) writeFileSync(join(dir(), n), "");
  backup(file());
  expect(readdirSync(dir()).sort()).toEqual(["2026-12-01T00.bak", ...names("2026-12-02"), ...future]);
});

test("a backup waits for a running one, then clears what a killed one left behind", async () => {
  openHubDb(file()).close();
  const writing = `${file()}.bak.writing`;
  mkdirSync(writing);
  writeFileSync(join(writing, "store"), "being written");
  const seen = join(root, "seen");
  const other = Bun.spawn(["flock", root, "sh", "-c", `echo locked; sleep 0.5; cat '${writing}/store' >'${seen}'`], { stdout: "pipe" });
  await other.stdout.getReader().read();
  backup(file());
  expect(readFileSync(seen, "utf8")).toBe("being written");
  expect(readdirSync(root).filter((f) => f.startsWith("hub.db.bak"))).toEqual(["hub.db.bak"]);
});

const otherDisk = ["/dev/shm", "/tmp"].find((d) => ![undefined, statSync(tmpdir()).dev].includes(statSync(d, { throwIfNoEntry: false })?.dev));
test.skipIf(IN_NONO || !otherDisk)("where no hard link can be made, the last backup is copied into its generation, once an hour", () => {
  const far = mkdtempSync(join(otherDisk!, "tender-"));
  try {
    symlinkSync(far, dir());
    const db = openHubDb(file());
    propose(db, Date.now(), 1, { repo: "acme/web", title: "good" });
    backupAt("2026-12-22T10:05:00Z");
    db.run("DELETE FROM tasks");
    db.close();
    backupAt("2026-12-22T10:35:00Z");
    backup(file());
    expect(readdirSync(far)).toEqual(["2026-12-22T10.bak"]);
    expect(mode(join(far, "2026-12-22T10.bak"))).toBe("600");
    restore(join(dir(), "2026-12-22T10.bak"), file());
    expect(tasks()).toEqual(["good"]);
  } finally {
    rmSync(far, { recursive: true, force: true });
  }
});
