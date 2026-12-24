import { existsSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { forgeOf } from "../forges";
import { type Config, type Io, type Repo, type Session } from "../types";
import { GIT, ours, read, SLOW_SECS, write } from "../util";

/** Clones every allowlisted repo that has no clone yet and still resolves to itself; a failure is logged and retried at its next start. */
export async function cloneAll(cfg: Config, io: Io) {
  for (const r of Object.values(cfg.repos)) await cloned(cfg, io, r).catch((e) => io.log(`clone ${r.key} failed: ${e.message}`));
}

/** Clones `r` if it has no clone yet; false, not cloned, if GitHub now resolves it to another repo (logged by `canonical`). */
export async function cloned(cfg: Config, io: Io, r: Repo) {
  const name = existsSync(r.path) ? r.key : await forgeOf(r.key).canonical(io, r.key, true);
  if (!name) throw new Error(`${r.key}: GitHub lookup failed`);
  if (!forgeOf(r.key).sameRepo(name, r.key)) return false;
  await ensureClone(cfg, io, r);
  return true;
}

// Clone beside the target and rename, so an interrupted clone never looks finished; never deletes anything.
export async function ensureClone(cfg: Config, io: Io, r: Repo) {
  if (existsSync(r.path)) {
    const real = realpathSync(r.path);
    const git = await io.run([...GIT, "-C", r.path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    // Also rejects a subdirectory or linked worktree of another clone, which would share its .git.
    if (git.code !== 0 || git.out.trim() !== join(real, ".git")) throw new Error(`${r.path} is not the top of its own git clone (interrupted clone, subdirectory or worktree?); fix or remove it by hand`);
    const twin = Object.values(cfg.repos).find((o) => o !== r && existsSync(o.path) && realpathSync(o.path) === real);
    if (twin) throw new Error(`${r.path} is the same clone as ${twin.key}'s path`);
    return;
  }
  const tmp = `${r.path}.tmp-${process.pid}-${Date.now()}`;
  await forgeOf(r.key).clone(io, r.key, tmp);
  io.log(`${io.dry ? "dry: " : ""}mv ${tmp} ${r.path}`);
  if (!io.dry) renameSync(tmp, r.path);
}

export async function fetchBranch(io: Io, r: Pick<Session, "key" | "path">, branch: string) {
  const tip = `refs/remotes/origin/${branch}`;
  await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "fetch", "-q", "origin", `+refs/heads/${branch}:${tip}`], undefined, SLOW_SECS);
  return io.dry ? undefined : (await ours("git", read(io, [...GIT, "-C", r.path, "rev-parse", "--verify", tip]))).trim();
}

const NO_LFS = ["-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];

// Shares the base clone's objects (--shared): the session never writes the base, and tender never prunes it (maintenance.auto=false, gc.pruneExpire=never).
export async function cloneSession(io: Io, r: Session, wt: string, branch: string, pushed = false, fetched?: string) {
  const url = (await ours("git", read(io, [...GIT, "-C", r.path, "remote", "get-url", "origin"]))).trim();
  const base = `refs/remotes/origin/${r.baseBranch}`;
  await ours("git", write(io, [...GIT, "-C", r.path, "config", "gc.pruneExpire", "never"]));
  // A feedback round on a runner without the clone goes on from the branch its PR was pushed with.
  const tip = `refs/remotes/origin/${branch}`;
  const from = pushed ? (fetched ?? (await fetchBranch(io, r, branch))) : undefined;
  // Built beside wt and renamed, so a failed step never leaves a half-made clone to reuse; nothing else writes <ID>.tmp.
  const tmp = `${wt}.tmp`;
  if (!io.dry) rmSync(tmp, { recursive: true, force: true });
  try {
    // file:// only for this copy of tender's own clone; the session clone then pushes to the real origin.
    await write(io, [...GIT, "-c", "protocol.file.allow=always", "-c", "advice.detachedHead=false", "clone", "-q", "--shared", "--revision", base, "--", r.path, tmp], undefined, SLOW_SECS);
    for (const a of [["remote", "set-url", "origin", url], ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], ["config", "remote.origin.tagOpt", "--no-tags"], ["update-ref", base, "HEAD"]]) await ours("git", write(io, [...GIT, "-C", tmp, ...a]));
    if (from) await ours("git", write(io, [...GIT, "-C", tmp, "update-ref", tip, from]));
    // The pushed branch's own .lfsconfig names the server a git-lfs filter would call from this host.
    await write(io, [...GIT, ...(from ? NO_LFS : []), "-C", tmp, "switch", "-q", "-c", branch, ...(from ? [from] : [])], undefined, SLOW_SECS);
  } catch (e) {
    if (!io.dry) rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  io.log(`${io.dry ? "dry: " : ""}mv ${tmp} ${wt}`);
  if (!io.dry) renameSync(tmp, wt);
}
