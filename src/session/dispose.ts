import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baseBranch, forgeOf } from "../forges";
import type { Io, Repo } from "../types";
import { agentBranch, GIT, Kept, localGit, SLOW_SECS, write } from "../util";
import { nonoRun, withoutSessionSecrets } from "./launcher";

const SCAN_CAP = 100_000;

// Old-form submodules, --separate-git-dir pointers, bare repos and other nested repos hold commits no check here sees.
function nestedGit(wt: string) {
  const dirs = [wt];
  let seen = 0;
  while (dirs.length) {
    const d = dirs.pop()!;
    const kinds = new Map<string, boolean>();
    // Sorted so the same tree always reports the same repo, whatever the filesystem's order.
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (++seen > SCAN_CAP) return `more than ${SCAN_CAP} entries`;
      if (e.name === ".git" && d !== wt) return join(d, e.name);
      kinds.set(e.name, e.isDirectory());
      if (e.isDirectory() && e.name !== ".git") dirs.push(join(d, e.name));
    }
    // A bare repo has no .git.
    if (d !== wt && kinds.get("HEAD") === false && kinds.get("objects") && kinds.get("refs")) return d;
  }
}

export async function dispose(io: Io, r: Repo, dir: string, id: string, tenderDir: string, secrets: string[]) {
  const wt = join(dir, id);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Kept(`${wt}/.git is not a directory; left in place`);
  // The session controls its .git (config, filters, commondir), so on nono lanes git checks it sandboxed: read-only, no network, no credentials; tender then deletes without git.
  // A planted filter can block git; the runner's deadline kills its whole process group.
  const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
  const git = (...c: string[]) => write(io, [...box, ...GIT, "-c", "status.showUntrackedFiles=all", "-c", "core.commitGraph=false", `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt, ...c], undefined, undefined, { env: localGit(withoutSessionSecrets(secrets)) });
  // Pushed means reachable from the real remote (its HEAD, the branch, the PR head) or the base's refs, never the clone's own refs/remotes.
  const pr = forgeOf(r.key).numberOf(existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8") : "");
  const prHead = pr && forgeOf(r.key).headRef(pr);
  const branch = await baseBranch(io, r);
  const advertised = await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "ls-remote", "origin", "HEAD", "refs/heads/*", ...(prHead ? [prHead] : [])]);
  const remote = new Map(advertised.split("\n").map((l) => l.split("\t").reverse() as [string, string]));
  const known = await write(io, [...GIT, "-C", r.path, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`]);
  // A tip someone else pushed is missing here, and rev-list --ignore-missing would drop it; the clone reads the base's objects.
  const refs = ["HEAD", `refs/heads/${branch}`, `refs/heads/${agentBranch(id)}`, prHead].filter((k): k is string => !!k && remote.has(k));
  if (refs.length) await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "fetch", "--no-tags", "--refmap=", "origin", ...refs], undefined, SLOW_SECS);
  const tips = refs.map((k) => remote.get(k)!);
  const pushed = [...new Set([...tips, ...known.split("\n")])].filter((h) => /^[0-9a-f]{40,64}$/.test(h));
  // A remote-tracking ref counts as pushed only while origin advertises it at the same SHA.
  const tracking = (await git("for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes")).split("\n").filter(Boolean).map((l) => l.split(" "));
  const own = tracking.find(([, ref]) => ref === `refs/remotes/origin/${agentBranch(id)}`)?.[0];
  const unverified = tracking.filter(([sha, ref]) => remote.get(ref.replace(/^refs\/remotes\/origin\//, "refs/heads/")) !== sha).map(([, ref]) => `--exclude=${ref}`);
  // Grafts survive --no-replace-objects, commondir could move them out of reach, and linked worktrees and submodules are not checked.
  if (["info/grafts", "commondir", "worktrees", "modules"].some((f) => existsSync(join(wt, ".git", f)))) throw new Kept(`${wt} has a graft file, commondir, linked worktree or submodule; left in place`);
  // A fresh clone has no tags (--revision, tagOpt=--no-tags), so any tag, stash, note or replace ref is the session's own.
  const checks = [["status", "--porcelain", "--ignore-submodules=none"], ["rev-list", "--ignore-missing", "HEAD", "--branches", ...(own ? [own] : []), "--not", ...pushed, ...unverified, "--glob=refs/remotes/*", "--"], ["for-each-ref", "--format=%(refname)", "refs/tags", "refs/stash", "refs/notes", "refs/replace"], ["refs", "verify"]];
  for (const c of checks) if ((await git(...c)).trim()) throw new Kept(`${wt} has uncommitted, untracked or unpushed work; left in place`);
  // Last before rm, so a repo created during the git checks is still seen.
  let nested: string | undefined;
  try {
    nested = nestedGit(wt);
  } catch (e) {
    nested = `an unreadable path (${(e as Error).message})`;
  }
  if (nested) throw new Kept(`${wt} may hold a nested repository: ${nested}; left in place`);
  // rm never follows symlinks.
  await write(io, ["rm", "-rf", "--one-file-system", "--", wt], undefined, SLOW_SECS);
}
