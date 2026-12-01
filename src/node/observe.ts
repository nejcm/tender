import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { MAX_AREA_PATHS } from "../hub/api";
import { nonoRun } from "../session/launcher";
import type { Config, Io } from "../types";
import { GIT, read, TENDER_DIR } from "../util";
import { call } from "./cli";
import { DEAD_MS } from "./client";

export const OBSERVE_MS = 60_000;
type Seen = { repo: string; paths: string[] };

const entries = (out: string) => out.split("\0").filter(Boolean);
// Over the cap a session reports its top-level directories, then the whole repo.
const fit = (paths: string[]) => {
  const top = [...new Set(paths.map((p) => p.replace(/\/.*/s, "/")))];
  return paths.length <= MAX_AREA_PATHS ? paths : top.length <= MAX_AREA_PATHS ? top : ["**"];
};

export async function changed(io: Io, git: string[], ahead: boolean) {
  const paths = entries(await read(io, [...git, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal"])).map((e) => e.slice(3));
  if (ahead) paths.push(...entries(await read(io, [...git, "diff", "--name-only", "-z", "--no-relative", "origin/HEAD...HEAD", "--"]).catch(() => "")));
  return fit([...new Set(paths)]);
}

/** The changed paths of each live session that is not private in its checkout, and of each held worker clone (under the tender-check nono profile on nono lanes, as cleanup reads them). */
export async function observe(cfg: Config, io: Io, db: Database, tenderDir = TENDER_DIR) {
  const out: (Seen & { still?: () => boolean })[] = [];
  const look = (repo: string, git: string[], ahead: boolean, still?: () => boolean) =>
    changed(io, git, ahead).then(
      (paths) => void (paths.length && out.push({ repo, paths, still })),
      (e) => io.log(`observe ${repo}: ${(e as Error).message}`),
    );
  const shared = "dead_at IS NULL AND share IS NOT 'private'";
  for (const s of db.query<{ cli: string; id: string; repo: string; cwd: string }, []>(`SELECT cli, id, repo, cwd FROM sessions WHERE ${shared} AND repo IS NOT NULL AND cwd IS NOT NULL`).all())
    await look(s.repo, [...GIT, "--no-optional-locks", "-C", s.cwd], true, () => db.query(`SELECT 1 FROM sessions WHERE cli = ? AND id = ? AND ${shared}`).get(s.cli, s.id) !== null);
  for (const a of db.query<{ repo: string; ticket: string }, []>("SELECT repo, ticket FROM attempts WHERE state = 'held'").all()) {
    const r = cfg.repos[a.repo];
    const wt = join(repoDir(cfg, a.repo), a.ticket);
    if (!r || !lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) continue;
    // The session controls this .git, so git reads it sandboxed: read-only, no network, no credentials.
    const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
    await look(a.repo, [...box, ...GIT, "--no-optional-locks", "-c", "core.commitGraph=false", `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt], false);
  }
  // Checked after the last read: a session may have gone private while the others were read.
  return out.filter((e) => e.still?.() ?? true).map(({ repo, paths }) => ({ repo, paths }));
}

/** Sends this node's observed areas to the hub, replacing the last report. */
export async function reportObserved(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database) {
  const sessions = await observe(cfg, io, db);
  await call(io, cfg.node, "POST", "/v1/scopes/observed", { sessions, partial: true }, undefined, AbortSignal.timeout(DEAD_MS));
}
