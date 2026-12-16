import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../config/config";
import { MAX_AREA_PATHS } from "../protocol";
import { nonoRun, secretNames, withoutSessionSecrets } from "../session/launcher";
import type { Config, Io } from "../types";
import { GIT, localGit, read, TENDER_DIR } from "../util";
import { call } from "./cli";
import { DEAD_MS } from "./client";

export const OBSERVE_MS = 60_000;
type Seen = { repo: string; paths: string[]; session_ref?: string; task?: string; attempt?: number; truncated?: true };

const entries = (out: string) => out.split("\0").filter(Boolean);
// Over the cap a session reports its top-level directories, then the whole repo.
const fit = (paths: string[]) => {
  const top = [...new Set(paths.map((p) => p.replace(/\/.*/s, "/")))];
  return paths.length <= MAX_AREA_PATHS ? paths : top.length <= MAX_AREA_PATHS ? top : ["**"];
};

async function listed(io: Io, git: string[], ahead: boolean, env?: Record<string, string>) {
  const paths = entries(await read(io, [...git, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal"], undefined, undefined, { env })).map((e) => e.slice(3));
  if (ahead) paths.push(...entries(await read(io, [...git, "diff", "--name-only", "-z", "--no-relative", "origin/HEAD...HEAD", "--"], undefined, undefined, { env }).catch(() => "")));
  return [...new Set(paths)];
}

export const changed = (io: Io, git: string[], ahead: boolean, env?: Record<string, string>) => listed(io, git, ahead, env).then(fit);

/** The changed paths of each live session that is not private in its checkout, and of each held worker clone (under the tender-check nono profile on nono lanes, as cleanup reads them); with `full`, each session's ref, the task of either, a clone's attempt and whether its paths were cut to directories, unless its task, checkout or attempt changed while it was read. */
export async function observe(cfg: Config, io: Io, db: Database, tenderDir = TENDER_DIR, full = false) {
  const out: { seen: Seen; was: string; now: () => string | null }[] = [];
  const look = (repo: string, git: string[], ahead: boolean, more: { session_ref?: string; task?: string | null; attempt?: number }, was: string, now: () => string | null, env?: Record<string, string>) =>
    listed(io, git, ahead, env).then(
      (all) => {
        const paths = fit(all);
        if (!paths.length) return;
        const truncated = full && paths !== all ? { truncated: true as const } : {};
        const extra = full ? { ...(more.session_ref && { session_ref: more.session_ref }), ...(more.task && { task: more.task }), ...(more.attempt && { attempt: more.attempt }) } : {};
        out.push({ seen: { repo, paths, ...extra, ...truncated }, was, now });
      },
      (e) => io.log(`observe ${repo}: ${(e as Error).message}`),
    );
  const shared = "dead_at IS NULL AND share IS NOT 'private'";
  const live = withoutSessionSecrets(secretNames(cfg));
  for (const s of db.query<{ cli: string; id: string; repo: string; cwd: string; task: string | null }, []>(`SELECT cli, id, repo, cwd, task FROM sessions WHERE ${shared} AND repo IS NOT NULL AND cwd IS NOT NULL`).all())
    await look(s.repo, [...GIT, "--no-optional-locks", "-C", s.cwd], true, { session_ref: `${s.cli}:${s.id}`, task: s.task }, JSON.stringify([s.task, s.cwd]), () => {
      const r = db.query<{ task: string | null; cwd: string }, [string, string]>(`SELECT task, cwd FROM sessions WHERE cli = ? AND id = ? AND ${shared}`).get(s.cli, s.id);
      return r && JSON.stringify([r.task, r.cwd]);
    }, live);
  for (const a of db.query<{ repo: string; ticket: string; task: string; attempt_id: number }, []>("SELECT repo, ticket, task, attempt_id FROM attempts WHERE state = 'held'").all()) {
    const r = cfg.repos[a.repo];
    const wt = join(repoDir(cfg, a.repo), a.ticket);
    if (!r || !lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) continue;
    // The session controls this .git, so git reads it sandboxed: read-only, no network, no credentials.
    const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
    await look(a.repo, [...box, ...GIT, "--no-optional-locks", "-c", "core.commitGraph=false", `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt], false, { task: a.task, attempt: a.attempt_id }, JSON.stringify([a.task, a.attempt_id]), () => {
      const r = db.query<{ task: string; attempt_id: number }, [string, string]>("SELECT task, attempt_id FROM attempts WHERE repo = ? AND ticket = ? AND state = 'held'").get(a.repo, a.ticket);
      return JSON.stringify(r && [r.task, r.attempt_id]);
    }, localGit(withoutSessionSecrets(Object.keys(r.secrets))));
  }
  // Checked after the last read: a session may have gone private, or a tend moved it to another task, while the others were read; moved paths still count for conflicts, attributed to nothing.
  return out.flatMap(({ seen: { repo, paths, truncated }, seen, was, now }) => {
    const is = now();
    return is === null ? [] : [is === was ? seen : { repo, paths, ...(truncated && { truncated }) }];
  });
}

/** Sends this node's observed areas to the hub, replacing the last report. */
export async function reportObserved(cfg: Config & { node: NonNullable<Config["node"]> }, io: Io, db: Database) {
  const sessions = await observe(cfg, io, db, TENDER_DIR, true);
  await call(io, cfg.node, "POST", "/v1/scopes/observed", { sessions, partial: true }, undefined, AbortSignal.timeout(DEAD_MS));
}
