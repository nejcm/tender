import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { baseBranch, forgeOf } from "../forges";
import type { Io, Repo } from "../types";
import { agentBranch, clean, GIT, Kept, localGit, ours, SLOW_SECS, write } from "../util";
import { nonoRun, withoutSessionSecrets } from "./grants";

const SCAN_CAP = 100_000;
const REFLOG_CAP = 500;
const PUSHED_SECS = 10;
const SHA = /^[0-9a-f]{40,64}$/;

/** Never follows symlinks or leaves the filesystem; macOS's own rm, as a GNU one earlier on PATH refuses `-x`. */
export const rmTree = (dir: string, platform = process.platform) => (platform === "darwin" ? ["/bin/rm", "-rf", "-x", "--", dir] : ["rm", "-rf", "--one-file-system", "--", dir]);

export class KeptClone extends Kept {
  /** `cause`: the error that kept it, unset when it is kept on purpose. */
  constructor(wt: string, readonly reason: string, cause?: unknown) {
    super(`${wt}: keeping clone, ${reason}`);
    if (cause !== undefined) this.cause = cause;
  }
}

const cloneGit = (io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, tenderDir: string, secrets: string[], extra: string[] = [], secs?: number) => {
  // The session controls its .git (config, filters, commondir), so on nono lanes git checks it sandboxed: read-only, no network, no credentials; tender then deletes without git.
  // A planted filter can block git; the runner's deadline kills its whole process group.
  const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
  return (...c: string[]) => ours("git", write(io, [...box, ...GIT, ...extra, "-c", "core.commitGraph=false", `--git-dir=${join(wt, ".git")}`, `--work-tree=${wt}`, "-C", wt, ...c], undefined, secs, { env: localGit(withoutSessionSecrets(secrets)) }));
};

/** The commit the clone last pushed to its PR branch: git names a push in the tracking ref's reflog, where a fetch or pull leaves its own entry. */
export async function pushedHead(io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, branch: string, tenderDir: string, secrets: string[]) {
  try {
    if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) return;
    const git = cloneGit(io, r, wt, tenderDir, secrets, ["--no-replace-objects"], PUSHED_SECS);
    const head = (await git("log", "-g", "--no-show-signature", "-n", "1", "--ignore-missing", "--basic-regexp", "--grep-reflog=^update by push$", "--format=%H", `refs/remotes/origin/${branch}`)).trim();
    return SHA.test(head) ? head : undefined;
  } catch (e) {
    io.log(`${wt}: last push not read: ${clean(((e as Error).message ?? "").split("\n")[0] ?? "")}`);
  }
}

/** So a feedback round parks instead of deleting commits that were never pushed; answers the uncommitted files it will delete, whose own check never parks. */
export async function checkFeedbackClone(io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, branch: string, tenderDir: string, secrets: string[], known: (string | undefined)[]) {
  if (!lstatSync(wt, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new KeptClone(wt, ".git is not a directory");
  if (["info/grafts", "commondir", "worktrees"].some((f) => existsSync(join(wt, ".git", f)))) throw new KeptClone(wt, "a graft file, commondir or linked worktree");
  const git = cloneGit(io, r, wt, tenderDir, secrets, ["--no-replace-objects", "-c", "status.showUntrackedFiles=all"]);
  const tip = `refs/remotes/origin/${branch}`;
  const failed = (e: unknown) => io.log(`${wt}: clone check failed: ${clean(((e as Error).message ?? "").split("\n")[0] ?? "")}`);
  try {
    const tracked = (await git("for-each-ref", "--format=%(objectname)", tip)).trim();
    const reflog = tracked ? (await git("log", "-g", "--no-show-signature", "-n", String(REFLOG_CAP), "--ignore-missing", "--format=%H", tip)).split("\n") : [];
    const pushed = [...new Set([...known, tracked, ...reflog])].filter((h): h is string => !!h && SHA.test(h));
    const out = (await git("rev-list", "--ignore-missing", "HEAD", "--branches", "--not", ...pushed, "--glob=refs/remotes/*", "--")).trim();
    if (out) {
      const n = out.split("\n").length;
      throw new KeptClone(wt, `${n} local commit${n === 1 ? "" : "s"} never pushed`);
    }
    await git("refs", "verify");
  } catch (e) {
    if (e instanceof KeptClone) throw e;
    failed(e);
    throw new KeptClone(wt, "a git check on the clone failed", e);
  }
  // Excluded by path too, as a session can delete the `.gitignore` tender writes there.
  const dirty = await git("status", "--porcelain", "--ignore-submodules=none", "--", ":(top,exclude).tender/run").catch((e) => (failed(e), ""));
  // `git rm --cached` gives its file two records: deleted and untracked.
  return [...new Set(dirty.split("\n").filter(Boolean).map((l) => l.slice(3)))];
}

// Old-form submodules, --separate-git-dir pointers, bare repos and other nested repos hold commits no check here sees.
function nestedGit(wt: string) {
  const dirs = [wt];
  let seen = 0;
  while (dirs.length) {
    const d = dirs.pop()!;
    const kinds = new Map<string, boolean>();
    const entries = readdirSync(d, { withFileTypes: true });
    if ((seen += entries.length) > SCAN_CAP) return `more than ${SCAN_CAP} entries`;
    // Sorted so the same tree always reports the same repo, whatever the filesystem's order.
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name === ".git" && d !== wt) return relative(wt, join(d, e.name));
      kinds.set(e.name, e.isDirectory());
      if (e.isDirectory() && e.name !== ".git") dirs.push(join(d, e.name));
    }
    if (d !== wt && kinds.get("HEAD") === false && kinds.get("objects") && kinds.get("refs")) return relative(wt, d);
  }
}

export async function dispose(io: Io, r: Repo, dir: string, id: string, tenderDir: string, secrets: string[]) {
  const wt = join(dir, id);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new KeptClone(wt, ".git is not a directory");
  const git = cloneGit(io, r, wt, tenderDir, secrets, ["-c", "status.showUntrackedFiles=all"]);
  // Pushed means reachable from the real remote (its HEAD, the branch, the PR head) or the base's refs, never the clone's own refs/remotes.
  const pr = forgeOf(r.key).numberOf(existsSync(join(dir, `${id}.pr`)) ? readFileSync(join(dir, `${id}.pr`), "utf8").trim() : "");
  const prHead = pr && forgeOf(r.key).headRef(pr);
  const branch = await baseBranch(io, r);
  const advertised = await write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "ls-remote", "origin", "HEAD", "refs/heads/*", ...(prHead ? [prHead] : [])]);
  const remote = new Map(advertised.split("\n").map((l) => l.split("\t").reverse() as [string, string]));
  const known = await ours("git", write(io, [...GIT, "-C", r.path, "for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${branch}`]));
  // A tip someone else pushed is missing here, and rev-list --ignore-missing would drop it; the clone reads the base's objects.
  const refs = ["HEAD", `refs/heads/${branch}`, `refs/heads/${agentBranch(id)}`, prHead].filter((k): k is string => !!k && remote.has(k));
  const fetchBase = (what: string[]) => write(io, [...GIT, ...forgeOf(r.key).gitAuth, "-C", r.path, "fetch", "--no-tags", "--refmap=", "origin", ...what], undefined, SLOW_SECS);
  if (refs.length) await fetchBase(refs);
  const tips = refs.map((k) => remote.get(k)!);
  const pushed = [...new Set([...tips, ...known.split("\n")])].filter((h) => SHA.test(h));
  // A remote-tracking ref counts as pushed only while origin advertises it at the same SHA.
  const tracking = (await git("for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes")).split("\n").filter(Boolean).map((l) => l.split(" "));
  const own = tracking.find(([, ref]) => ref === `refs/remotes/origin/${agentBranch(id)}`)?.[0];
  const unverified = tracking.filter(([sha, ref]) => remote.get(ref.replace(/^refs\/remotes\/origin\//, "refs/heads/")) !== sha).map(([, ref]) => `--exclude=${ref}`);
  // Grafts survive --no-replace-objects, commondir could move them out of reach, and linked worktrees and submodules are not checked.
  if (["info/grafts", "commondir", "worktrees", "modules"].some((f) => existsSync(join(wt, ".git", f)))) throw new KeptClone(wt, "a graft file, commondir, linked worktree or submodule");
  // A fresh clone has no tags (--revision, tagOpt=--no-tags), so any tag, stash, note or replace ref is the session's own.
  const commits = (out: string) => out.trim().split("\n").length;
  const prTips = async () => (prHead && remote.has(prHead) ? ` (PR #${pr}: head ${remote.get(prHead)!.slice(0, 7)}, clone tip ${(await git("rev-parse", "HEAD")).trim().slice(0, 7)})` : "");
  const unpushed = (gone: string[] = []) => ["rev-list", "--ignore-missing", "HEAD", "--branches", ...(own ? [own] : []), "--not", ...pushed, ...gone, ...unverified, "--glob=refs/remotes/*", "--"];
  const keepIf = (out: string, why: string) => {
    if (out.trim()) throw new KeptClone(wt, why);
  };
  keepIf(await git("status", "--porcelain", "--ignore-submodules=none"), "uncommitted or untracked changes");
  let ahead = await git(...unpushed());
  // A rebase force-pushed elsewhere leaves the clone on the PR's old head: GitHub's own record that it had that head is the proof, never the clone's reflog.
  if (pr && ahead.trim()) {
    const replaced = (await forgeOf(r.key).replacedHeads(io, r.key, pr).catch(() => [])).filter((h) => SHA.test(h));
    if (replaced.length) ahead = await git(...unpushed(replaced));
    // One someone else pushed on top of the clone's commits may be here in no repo yet. One at a time, newest first: git fetches none when GitHub no longer has one of them.
    for (const h of replaced.reverse()) if (ahead.trim() && (await fetchBase([h]).then(() => true, () => false))) ahead = await git(...unpushed(replaced));
  }
  if (ahead.trim()) keepIf(ahead, `${commits(ahead)} local commit${commits(ahead) === 1 ? "" : "s"} not on any remote branch${await prTips()}`);
  const checks: [string[], string][] = [
    [["for-each-ref", "--format=%(refname)", "refs/tags", "refs/stash", "refs/notes", "refs/replace"], "local tags, stash, notes or replace refs"],
    [["refs", "verify"], "refs that fail git refs verify"],
  ];
  for (const [c, why] of checks) keepIf(await git(...c), why);
  // Last before rm, so a repo created during the git checks is still seen.
  let nested: string | undefined;
  let unread: unknown;
  try {
    nested = nestedGit(wt);
  } catch (e) {
    unread = e;
    nested = `an unreadable path (${(e as Error).message})`;
  }
  if (nested) throw new KeptClone(wt, `may hold a nested repository: ${nested}`, unread);
  await ours("rm", write(io, rmTree(wt), undefined, SLOW_SECS));
}
