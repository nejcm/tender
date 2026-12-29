import { existsSync, lstatSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { baseBranch, forgeOf } from "../forges";
import type { Io, Repo } from "../types";
import { agentBranch, clean, GIT, Kept, localGit, once, ours, removeTree, SLOW_SECS, write } from "../util";
import { nonoRun, withoutSessionSecrets } from "./grants";
import { trashOf } from "./windows";

const SCAN_CAP = 100_000;
const REFLOG_CAP = 500;
const PUSHED_SECS = 10;
const SHA = /^[0-9a-f]{40,64}$/;

export class KeptClone extends Kept {
  /** `cause`: the error that kept it, unset when it is kept on purpose. */
  constructor(wt: string, readonly reason: string, cause?: unknown) {
    super(`${wt}: keeping clone, ${reason}`);
    if (cause !== undefined) this.cause = cause;
  }
}

/** Renamed first, so a delete cut short leaves no half-deleted clone under the ticket's name. */
export async function removeClone(io: Io, wt: string) {
  if (io.dry) return removeTree(io, existsSync(wt) ? wt : trashOf(wt));
  const trash = trashOf(wt);
  try {
    await removeTree(io, trash);
    if (!existsSync(wt)) return;
    renameSync(wt, trash);
    await removeTree(io, trash);
  } catch (e) {
    once(io, `${trash}: ${clean((e as Error).message)}`);
    throw new KeptClone(wt, `${basename(trash)} could not be deleted`, e);
  }
}

type Git = (...c: string[]) => Promise<string>;

const cloneGit = (io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, tenderDir: string, secrets: string[], extra: string[] = [], secs?: number, gitDir = join(wt, ".git")): Git => {
  // The session controls its .git (config, filters, commondir), so on nono lanes git checks it sandboxed: read-only, no network, no credentials; tender then deletes without git.
  // A planted filter can block git; the runner's deadline kills its whole process group.
  const box = r.sandbox === "nono" ? nonoRun("tender-check", tenderDir, [["--read", wt], ["--read", join(r.path, ".git", "objects")]]) : [];
  return (...c: string[]) => ours("git", write(io, [...box, ...GIT, ...extra, "-c", "core.commitGraph=false", `--git-dir=${gitDir}`, `--work-tree=${wt}`, "-C", wt, ...c], undefined, secs, { env: localGit(withoutSessionSecrets(secrets)) }));
};

/** The commit the clone last pushed to its PR branch: git names a push in the tracking ref's reflog, where a fetch or pull leaves its own entry. */
export async function pushedHead(io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, branch: string, tenderDir: string, secrets: string[]) {
  try {
    if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) return;
    const git = cloneGit(io, r, wt, tenderDir, secrets, ["--no-replace-objects"], PUSHED_SECS);
    const head = (await git("log", "-g", "--no-show-signature", "-n", "1", "--ignore-missing", "--basic-regexp", "--grep-reflog=^update by push$", "--format=%H", `refs/remotes/origin/${branch}`)).trim();
    return SHA.test(head) ? head : undefined;
  } catch (e) {
    io.log(`${wt}: last push not read: ${lastLine(e)}`);
  }
}

const GRAFTS = ["info/grafts", "commondir", "worktrees"];
const GRAFTED = "a graft file, commondir or linked worktree";

// Unlike existsSync, throws for one behind a directory it cannot read.
const holds = (gitDir: string, ...names: string[]) => names.some((f) => !!lstatSync(join(gitDir, f), { throwIfNoEntry: false }));

// `status` and `stash list` show neither; a merge's is a root ref, which is no file in a reftable repo.
const AUTOSTASH = "uncommitted changes in the autostash of an unfinished rebase or merge";
const autostashed = async (git: Git, gitDir: string) => holds(gitDir, "rebase-merge/autostash", "rebase-apply/autostash") || !!(await git("for-each-ref", "--include-root-refs", "--format=%(refname)", "MERGE_AUTOSTASH")).trim();

const never = (n: number) => `${n} local commit${n === 1 ? "" : "s"} never pushed`;

// The last line: nono prints its banner before the reason, and its report after a command that failed.
const lastLine = (e: unknown) => clean(((e as Error).message ?? "").split(/\n+Command exited with code \d/)[0]!.trim().split("\n").at(-1) ?? "");
const checkFailed = (io: Io, wt: string, e: unknown) => once(io, `${wt}: clone check failed: ${lastLine(e)}`);

// Only the log says how it failed: git's message can name what the session chose.
async function checked<T>(io: Io, wt: string, f: () => T | Promise<T>) {
  try {
    return await f();
  } catch (e) {
    if (e instanceof KeptClone) throw e;
    checkFailed(io, wt, e);
    throw new KeptClone(wt, "a git check on the clone failed", e);
  }
}

// A name that is not UTF-8 is read with U+FFFD in it, which can lead to another directory of that name.
const garbled = (name: string) => name.includes("\uFFFD");

// Each before the ones nested in it.
function submodules(wt: string) {
  const found: string[] = [];
  const dirs: string[] = [];
  const into = (gitDir: string) => holds(gitDir, "modules") && dirs.push(join(gitDir, "modules"));
  into(join(wt, ".git"));
  let seen = 0;
  for (const d of dirs) {
    // Throws for one listed but not found again.
    const st = lstatSync(d);
    const entries = st.isDirectory() ? readdirSync(d, { withFileTypes: true }) : [];
    if ((seen += entries.length) > SCAN_CAP) throw new KeptClone(wt, `more than ${SCAN_CAP} entries in .git/modules`);
    if (entries.some((e) => e.name === "HEAD") && entries.some((e) => e.name === "objects" && e.isDirectory())) {
      found.push(d);
      into(d);
    } else if (!st.isDirectory() || entries.some((e) => !e.isDirectory())) throw new KeptClone(wt, "a submodule directory git did not make");
    else if (entries.some((e) => garbled(e.name))) throw new KeptClone(wt, "a submodule directory whose name is not UTF-8");
    else for (const e of entries) dirs.push(join(d, e.name));
  }
  return found;
}

const gitlinks = (tree: string) => [...tree.matchAll(/^160000 commit ([0-9a-f]+)\t/gm)].map((m) => m[1]!);

// The session chose a submodule's name and remote, so the name stays in the log and tender never contacts the remote: pushed means on one of its remote-tracking refs, or in `pins`, which gains those of the submodules in this one.
async function checkSubmodule(io: Io, wt: string, m: string, git: Git, pins: string[]) {
  const keep = (why: string) => {
    once(io, `${wt}: submodule ${clean(relative(join(wt, ".git/modules"), m))}: ${why}`);
    return new KeptClone(wt, `${why} in a submodule`);
  };
  if (holds(m, ...GRAFTS)) throw keep(GRAFTED);
  if (await autostashed(git, m)) throw keep(AUTOSTASH);
  const out = (await git("rev-list", "--ignore-missing", "HEAD", "--branches", "--not", ...pins, "--glob=refs/remotes/*", "--")).trim();
  if (out) throw keep(never(out.split("\n").length));
  await git("refs", "verify");
  if (!pins.length || !holds(m, "modules")) return;
  const here = (await git("rev-list", "--no-walk", "--ignore-missing", ...pins, "--")).split("\n").filter(Boolean);
  for (const p of here) pins.push(...gitlinks(await git("ls-tree", "-r", p)));
}

/** So a feedback round parks instead of deleting commits that were never pushed; answers the uncommitted files it will delete, whose own check never parks. */
export async function checkFeedbackClone(io: Io, r: Pick<Repo, "sandbox" | "path">, wt: string, branch: string, tenderDir: string, secrets: string[], base?: string, fetched?: string) {
  if (!lstatSync(wt, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new KeptClone(wt, ".git is not a directory");
  const git = cloneGit(io, r, wt, tenderDir, secrets, ["--no-replace-objects", "-c", "status.showUntrackedFiles=all"]);
  const tip = `refs/remotes/origin/${branch}`;
  await checked(io, wt, async () => {
    if (holds(join(wt, ".git"), ...GRAFTS)) throw new KeptClone(wt, GRAFTED);
    const tracked = (await git("for-each-ref", "--format=%(objectname)", tip)).trim();
    const reflog = tracked ? (await git("log", "-g", "--no-show-signature", "-n", String(REFLOG_CAP), "--ignore-missing", "--format=%H", tip)).split("\n") : [];
    const pushed = [...new Set([base, fetched, tracked, ...reflog])].filter((h): h is string => !!h && SHA.test(h));
    const out = (await git("rev-list", "--ignore-missing", "HEAD", "--branches", "--not", ...pushed, "--glob=refs/remotes/*", "--")).trim();
    if (out) throw new KeptClone(wt, never(out.split("\n").length));
    if (await autostashed(git, join(wt, ".git"))) throw new KeptClone(wt, AUTOSTASH);
    const modules = submodules(wt);
    // What the PR started from came from the submodule's remote, on a branch there or not; what the PR itself pins may be only here.
    const fork = modules.length && base ? (await git("merge-base", base, "HEAD")).trim() : "";
    const pins = SHA.test(fork) ? gitlinks(await ours("git", write(io, [...GIT, "-C", r.path, "ls-tree", "-r", fork]))) : [];
    for (const m of modules) await checkSubmodule(io, wt, m, cloneGit(io, r, wt, tenderDir, secrets, ["--no-replace-objects"], undefined, m), pins);
    await git("refs", "verify");
  });
  // Excluded by path too, as a session can delete the `.gitignore` tender writes there.
  const dirty = await git("status", "--porcelain", "--ignore-submodules=none", "--", ":(top,exclude).tender/run").catch((e) => (checkFailed(io, wt, e), ""));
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
      if ((e.name === ".git" && d !== wt) || (e.isDirectory() && garbled(e.name))) return relative(wt, join(d, e.name));
      kinds.set(e.name, e.isDirectory());
      if (e.isDirectory() && e.name !== ".git") dirs.push(join(d, e.name));
    }
    if (d !== wt && kinds.get("HEAD") === false && kinds.get("objects") && kinds.get("refs")) return relative(wt, d);
  }
}

export async function dispose(io: Io, r: Repo, dir: string, id: string, tenderDir: string, secrets: string[]) {
  const wt = join(dir, id);
  // It passed every check before its rename.
  if (!existsSync(wt) && existsSync(trashOf(wt))) return removeClone(io, wt);
  if (!lstatSync(join(wt, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new KeptClone(wt, ".git is not a directory");
  const inClone = cloneGit(io, r, wt, tenderDir, secrets, ["-c", "status.showUntrackedFiles=all"]);
  const git: Git = (...c) => checked(io, wt, () => inClone(...c));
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
  if (await checked(io, wt, () => holds(join(wt, ".git"), ...GRAFTS, "modules"))) throw new KeptClone(wt, "a graft file, commondir, linked worktree or submodule");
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
  if (await checked(io, wt, () => autostashed(git, join(wt, ".git")))) throw new KeptClone(wt, AUTOSTASH);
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
  await removeClone(io, wt);
}
