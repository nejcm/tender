import { Database } from "bun:sqlite";
import { existsSync, readdirSync, realpathSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoDir } from "./config/config";
import { HUB_BUSY_MS, hubFile, NODE_DB } from "./db";
import { sourceOf, worktreeIds } from "./pass";
import { JOBS } from "./service";
import { windows, winName } from "./session/launcher";
import type { Config, Io } from "./types";
import { clean, diskRepos, dur, mtime, SYSTEMD } from "./util";

type Say = (m: string) => void;

const size = (n: number) => {
  const i = Math.min(4, Math.floor(Math.log2(Math.max(n, 1)) / 10));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${["B", "KiB", "MiB", "GiB", "TiB"][i]}`;
};

function problemIn(file: string, busyMs: number) {
  const db = new Database(file, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${busyMs}`);
    const found = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").get()!.quick_check;
    return found === "ok" ? undefined : clean(found.replace(/^\*\*\*.*\n/, ""));
  } finally {
    db.close();
  }
}

/** Runs `PRAGMA quick_check` read-only on the hub store and `node.db` where they exist; false when one is damaged or unreadable. */
export function storeHealth(cfg: Config, say: Say, busyMs = HUB_BUSY_MS) {
  const hub = hubFile(cfg);
  const node = join(cfg.workspaceRoot, NODE_DB);
  const stores = [
    { name: "hub store", file: hub, fix: `stop the hub and this host's runner, then put a backup back: tender hub restore ${hub}.bak (older ones are in ${hub}.backups)${cfg.hub ? "" : '; it needs a "hub" section: add "hub": {}'}` },
    { name: "node store", file: node, fix: "stop tender runner run and tender node, then delete it with its -wal and -shm: it is created again" },
  ];
  let ok = true;
  for (const { name, file, fix } of stores) {
    const fail = (m: string) => void ((ok = false), say(`${name} ${file} failed: ${m}`));
    try {
      if (!statSync(file, { throwIfNoEntry: false })) continue;
      const problem = problemIn(file, busyMs);
      if (problem) fail(`it is damaged (${problem}); ${fix}`);
    } catch (e) {
      const { code = "", message } = e as NodeJS.ErrnoException;
      if (/^SQLITE_(BUSY|LOCKED|PROTOCOL)/.test(code)) say(`WARN ${name} ${file}: not checked, another process holds it locked`);
      else if (/^SQLITE_(CORRUPT|NOTADB)/.test(code)) fail(`it is damaged (${message}); ${fix}`);
      else fail(`it cannot be read (${message}): check the owner and mode of the file and its folder, and the disk; if it is lost, ${fix}`);
    }
  }
  return ok;
}

/** False when a filesystem holding the hub store has less free space for this user than twice the store with its -wal. */
export function storeDisk(cfg: Config, say: Say, statfs: (path: string) => { blocks: number; bavail: number; bsize: number } = statfsSync) {
  const file = hubFile(cfg);
  let ok = true;
  try {
    const store = statSync(file, { throwIfNoEntry: false });
    if (!store) return true;
    const real = realpathSync(file);
    const needed = 2 * (store.size + (statSync(`${real}-wal`, { throwIfNoEntry: false })?.size ?? 0));
    // Backups go beside a linked store's link, its -wal and a migration beside its target.
    const dirs = new Map([dirname(real), dirname(file)].map((d) => [statSync(d).dev, d]));
    for (const dir of dirs.values()) {
      const { blocks, bavail, bsize } = statfs(dir);
      // Some FUSE filesystems report no sizes at all.
      if (!blocks || bavail * bsize >= needed) continue;
      say(`free disk failed: ${dir} has ${size(bavail * bsize)} free, and a backup or migration of ${file} needs ${size(needed)} (twice the store): free some space there`);
      ok = false;
    }
  } catch (e) {
    say(`WARN free disk for ${file} is unknown: ${(e as Error).message}`);
  }
  return ok;
}

const DU_SECS = 30;

/** Prints one line on the session clones with no running session: count, size with their `<ID>.*` files and folders, the oldest, and free disk. Never fails. */
export async function keptClones(cfg: Config, io: Io, say: Say, now = Date.now()) {
  try {
    const clones = diskRepos(cfg).flatMap((key) => {
      const dir = repoDir(cfg, key);
      return worktreeIds(dir).filter((id) => sourceOf(dir, id) !== undefined).map((id) => ({ key, id, dir, wt: join(dir, id) }));
    });
    if (!clones.length) return;
    const wins = await windows(cfg, io, 10);
    if (!wins.listed && !wins.absent) return say("kept clones: not counted, tmux could not list the running sessions");
    const kept = clones.filter(({ key, id, dir }) => existsSync(join(dir, `${id}.ended`)) || !wins.has(winName(key, id)));
    if (!kept.length) return;
    const aged = kept.map(({ id, dir, wt }) => ({ wt, at: mtime(join(dir, `${id}.sh`)) ?? mtime(wt) ?? now }));
    const oldest = aged.reduce((a, b) => (b.at < a.at ? b : a));
    const paths = kept.flatMap(({ id, dir, wt }) => [wt, ...readdirSync(dir).filter((f) => f.startsWith(`${id}.`)).map((f) => join(dir, f))]);
    const du = await io.run(["du", "-skcx", "--", ...paths], undefined, DU_SECS);
    const total = /^(\d+)\t/.exec(du.out.trimEnd().split("\n").at(-1)!)?.[1];
    const measured = du.code === 0 && total ? size(Number(total) * 1024) : `size unknown (${clean(du.err.trim().split("\n").at(-1)!) || "du printed no total"})`;
    const { bavail, bsize } = statfsSync(cfg.workspaceRoot);
    say(`kept clones: ${kept.length} with no running session, ${measured}, oldest started ${dur(Math.max(0, now - oldest.at))} ago (${oldest.wt}), ${size(bavail * bsize)} free on that disk`);
  } catch (e) {
    say(`kept clones: not measured, ${(e as Error).message}`);
  }
}

const UNITS = Object.keys(JOBS).flatMap((n) => [`tender-${n}.service`, `tender-${n}.timer`]);

/** Says when this user's lingering is off; false when that keeps an enabled tender unit from starting on a headless host. */
export async function lingering(io: Io, platform: NodeJS.Platform, say: Say) {
  if (platform !== "linux" || !SYSTEMD) return true;
  const user = await io.run(["loginctl", "show-user", `${process.getuid!()}`, "-p", "Linger", "-p", "Sessions"], undefined, 10);
  if (user.code !== 0 || !/^Linger=no$/m.test(user.out)) return true;
  const sessions = /^Sessions=(.*)$/m.exec(user.out)?.[1]?.split(" ").filter(Boolean);
  const types = sessions?.length ? await io.run(["loginctl", "show-session", ...sessions, "-p", "Type"], undefined, 10) : undefined;
  const headless = types ? types.code === 0 && !/^Type=(x11|wayland|mir)$/m.test(types.out) : sessions !== undefined;
  const listed = await io.run(["systemctl", "--user", "list-unit-files", "--no-legend", "--state=enabled", ...UNITS], undefined, 10);
  const enabled = [...listed.out.matchAll(/^(\S+)\s+enabled\b/gm)].map((m) => m[1]!);
  const fix = "run `loginctl enable-linger`";
  if (headless && enabled.length) {
    say(`lingering failed: it is off on this headless host, so nothing starts ${enabled.join(", ")} at boot, and logging out stops them: ${fix}`);
    return false;
  }
  if (headless || enabled.length) say(`WARN lingering is off: tender's user services and sessions stop when you log out, and services start only when you log in: ${fix}`);
  return true;
}

/** Doctor's checks of the host itself: stores, free disk, kept clones and lingering; true if none fail. */
export async function hostHealth(cfg: Config, io: Io, say: Say, platform: NodeJS.Platform) {
  const stores = storeHealth(cfg, say);
  const disk = storeDisk(cfg, say);
  await keptClones(cfg, io, say);
  return (await lingering(io, platform, say)) && stores && disk;
}
