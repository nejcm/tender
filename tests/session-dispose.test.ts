import { expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispose } from "../src/session/dispose";
import { cloneSession, secretNames } from "../src/session/launcher";
import type { Session } from "../src/types";
import { agentBranch, GIT, Kept } from "../src/util";
import { config, fakeIo, root, tenderFixture, noSessionSecrets, repoSecret, SESSION_SECRETS, useTempRoot, web, withEnv } from "./helpers";

useTempRoot();

const sh = (...a: string[]) => shEnv(undefined, ...a);
const shEnv = (env: Record<string, string> | undefined, ...a: string[]) => Bun.spawnSync(a, { env, stdout: "pipe", stderr: "pipe" });
const git = (dir: string, ...a: string[]) => expect(sh("git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a).exitCode).toBe(0);
const real = (x: string[], env?: Record<string, string>) => {
  const argv = x[0] === "nono" ? x.slice(x.indexOf("--") + 1) : x[0] === "git" ? [...GIT, "-c", "protocol.file.allow=always", ...x.slice(1)] : x;
  const r = shEnv(env, ...argv);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

// Session clones made the launcher's way from a base clone of a local origin; `hook` sees every command first.
async function fixture(ids: number[], hook: (x: string[], env?: Record<string, string>) => unknown = () => undefined) {
  const origin = join(root, "origin.git");
  const base = join(root, "src-web");
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  git(base, "commit", "-q", "--allow-empty", "-m", "i");
  git(base, "push", "-q", "origin", "HEAD:main");
  const { io } = fakeIo((x, o) => (hook(x, o?.env), real(x, o?.env)));
  const c = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main" }] });
  const r = web(c);
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  for (const n of ids) await cloneSession(io, r as Session, join(dir, `gh-${n}`), agentBranch(`gh-${n}`));
  const tenderDir = tenderFixture();
  // A failed git check keeps the clone too.
  const outcome = (n: number) => dispose(io, r, dir, `gh-${n}`, tenderDir, secretNames(c)).then(() => "removed", (e) => (e instanceof Kept ? e.key : "git failed"));
  const outcomes = async () => {
    const all: string[] = [];
    for (const n of ids) all.push(await outcome(n));
    return all;
  };
  return { origin, base, r, wts: ids.map((n) => join(dir, `gh-${n}`)), outcomes };
}

test("every git read of the session's clone runs with lazy fetch and transports off and no tracker, agent or repo secrets", async () => {
  const envs: (Record<string, string> | undefined)[] = [];
  await withEnv(SESSION_SECRETS, async () => {
    const { r, outcomes } = await fixture([1], (x, env) => x.some((a) => a.startsWith("--git-dir=")) && envs.push(env));
    r.secrets = repoSecret;
    expect(await outcomes()).toEqual(["removed"]);
  });
  expect(envs.length).toBeGreaterThan(3);
  for (const e of envs) noSessionSecrets(e);
});

const kept = (wt: string, reason: string) => `${wt}: keeping clone, ${reason}`;
const changes = (wt: string) => kept(wt, "uncommitted or untracked changes");
const unpushed = (wt: string) => kept(wt, "1 local commit not on any remote branch");

test("keeps work the session's own config or refs would hide: untracked files, forged remote refs, a detached HEAD, replace refs, grafts, a moved core.worktree, a tree replace ref, a broken ref name, a linked worktree; fetched published branches and a merged PR's head counts as pushed, and a commit only another tool's ref holds is not the session's", async () => {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const { origin, base, wts, outcomes } = await fixture(ids);
  const [wt1, wt2, wt3, wt4, wt5, wt6, wt7, wt8, wt9, wt10, wt11, wt12] = wts as [string, string, string, string, string, string, string, string, string, string, string, string];
  git(wt1, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(wt1, "new"), "x");
  git(wt2, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt2, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(wt3, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt3, "switch", "-q", "--detach");
  git(wt3, "branch", "-f", "agent/gh-3", "origin/main");
  git(wt4, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt4, "update-ref", "refs/keep/x", "HEAD");
  git(wt4, "reset", "-q", "--hard", "origin/main");
  git(wt5, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt5, "-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:refs/heads/agent/gh-5", "HEAD:refs/pull/7/head");
  git(origin, "update-ref", "-d", "refs/heads/agent/gh-5");
  writeFileSync(join(root, "acme/web/gh-5.pr"), "https://github.com/acme/web/pull/7");
  git(wt6, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt6, "-c", "protocol.file.allow=always", "push", "-q", "-u", "origin", "HEAD:refs/heads/agent/gh-6");
  git(wt7, "commit", "-q", "--allow-empty", "-m", "c");
  git(wt7, "replace", "--graft", "origin/main", "HEAD");
  mkdirSync(join(wt8, "sub"));
  git(wt8, "config", "core.worktree", join(wt8, "sub"));
  writeFileSync(join(wt8, "new"), "x");
  git(wt9, "commit", "-q", "--allow-empty", "-m", "c");
  writeFileSync(join(wt9, ".git/info/grafts"), `${Bun.spawnSync(["git", "-C", wt9, "rev-parse", "origin/main"]).stdout.toString().trim()} ${Bun.spawnSync(["git", "-C", wt9, "rev-parse", "HEAD"]).stdout.toString().trim()}\n`);
  git(base, "switch", "-q", "-c", "other");
  git(base, "commit", "-q", "--allow-empty", "-m", "published");
  git(base, "-c", "protocol.file.allow=always", "push", "-q", "origin", "other");
  git(wt6, "-c", "protocol.file.allow=always", "fetch", "-q", "origin");
  writeFileSync(join(wt10, "staged"), "x");
  git(wt10, "add", "staged");
  git(wt10, "replace", "HEAD^{tree}", Bun.spawnSync(["git", "-C", wt10, "write-tree"]).stdout.toString().trim());
  git(wt11, "commit", "-q", "--allow-empty", "-m", "c");
  writeFileSync(join(wt11, ".git/refs/heads/bad..x"), Bun.spawnSync(["git", "-C", wt11, "rev-parse", "HEAD"]).stdout.toString());
  git(wt11, "reset", "-q", "--hard", "origin/main");
  git(wt12, "worktree", "add", "-q", "-b", "lw", join(wt12, "lw"));
  writeFileSync(join(wt12, ".git/info/exclude"), "lw\n");
  writeFileSync(join(wt12, "lw/new"), "x");
  const graft = (wt: string) => kept(wt, "a graft file, commondir, linked worktree or submodule");
  expect(await outcomes()).toEqual([changes(wt1), unpushed(wt2), unpushed(wt3), "removed", "removed", "removed", kept(wt7, "local tags, stash, notes or replace refs"), changes(wt8), graft(wt9), "git failed", "git failed", graft(wt12)]);
  expect(wts.map(existsSync)).toEqual([true, true, true, false, false, false, true, true, true, true, true, true]);
});

test("keeps a clone holding a nested repository, node_modules included, or a .git file pointer, a bare repo, or one made during the git checks, with the same key every time; a symlinked repo does not keep it", async () => {
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const late = (x: string[]) => x.at(-1) === "verify" && x.includes(`--work-tree=${join(root, "acme/web/gh-6")}`) && !existsSync(join(root, "acme/web/gh-6/late")) && git(join(root, "acme/web/gh-6"), "init", "-q", "late");
  const { base, wts, outcomes } = await fixture(ids, late);
  const [wt1, , wt3, wt4, wt5, wt6, wt7] = wts as [string, string, string, string, string, string, string];
  git(wt1, "init", "-q", "sub");
  git(join(wt1, "sub"), "commit", "-q", "--allow-empty", "-m", "local only");
  git(wt1, "add", "sub");
  git(wt1, "commit", "-q", "-m", "gitlink");
  git(wt1, "-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:refs/heads/agent/gh-1");
  writeFileSync(join(wt3, ".git/info/exclude"), "node_modules\n");
  git(wt3, "init", "-q", "node_modules/vendor");
  git(join(wt3, "node_modules/vendor"), "commit", "-q", "--allow-empty", "-m", "local only");
  git(base, "init", "-q", "elsewhere");
  writeFileSync(join(wt4, ".git/info/exclude"), "link\n");
  symlinkSync(join(base, "elsewhere"), join(wt4, "link"));
  writeFileSync(join(wt5, ".git/info/exclude"), "project\n.store\n");
  git(wt5, "init", "-q", "--separate-git-dir=.store", "project");
  git(join(wt5, "project"), "commit", "-q", "--allow-empty", "-m", "local only");
  writeFileSync(join(wt6, ".git/info/exclude"), "late\n");
  writeFileSync(join(wt7, ".git/info/exclude"), "cache\n");
  git(wt7, "init", "-q", "--bare", "cache/remote.git");
  git(wt7, "commit", "-q", "--allow-empty", "-m", "local only");
  git(wt7, "-c", "protocol.file.allow=always", "push", "-q", join(wt7, "cache/remote.git"), "HEAD:refs/heads/x");
  git(wt7, "reset", "-q", "--hard", "origin/main");
  const nested = (wt: string, p: string) => kept(wt, `may hold a nested repository: ${p}`);
  const held = [nested(wt1, join(wt1, "sub/.git")), "removed", nested(wt3, join(wt3, "node_modules/vendor/.git")), "removed", nested(wt5, join(wt5, "project/.git")), nested(wt6, join(wt6, "late/.git")), nested(wt7, join(wt7, "cache/remote.git"))];
  expect(await outcomes()).toEqual(held);
  expect((await outcomes()).filter((_, i) => held[i] !== "removed")).toEqual(held.filter((o) => o !== "removed"));
  expect(wts.map(existsSync)).toEqual([true, false, true, false, true, true, true]);
  expect(existsSync(join(base, "elsewhere/.git"))).toBe(true);
});

test("removes a clone whose commits a person built on before the PR merged and its branch was deleted, and keeps one with work beyond that PR", async () => {
  const { origin, wts, outcomes } = await fixture([1, 2]);
  const person = join(root, "person");
  for (const [i, wt] of wts.entries()) {
    git(wt, "commit", "-q", "--allow-empty", "-m", `session ${i + 1}`);
    git(wt, "-c", "protocol.file.allow=always", "push", "-q", "-u", "origin", `HEAD:refs/heads/agent/gh-${i + 1}`);
  }
  expect(sh("git", "clone", "-q", "-b", "agent/gh-1", origin, person).exitCode).toBe(0);
  git(person, "commit", "-q", "--allow-empty", "-m", "person");
  git(person, "-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:refs/heads/agent/gh-1", "HEAD:refs/pull/8/head", "HEAD:refs/pull/9/head");
  git(origin, "update-ref", "-d", "refs/heads/agent/gh-1");
  git(origin, "update-ref", "-d", "refs/heads/agent/gh-2");
  writeFileSync(join(root, "acme/web/gh-1.pr"), "https://github.com/acme/web/pull/8");
  writeFileSync(join(root, "acme/web/gh-2.pr"), "https://github.com/acme/web/pull/9");
  expect(await outcomes()).toEqual(["removed", unpushed(wts[1]!)]);
});

test("removes a handed-off clone despite another tool's refs, stale remote-tracking refs and an origin/main fetched past the base's; keeps local work and the session's own branch deleted unmerged; a file named HEAD or a ref that shortens to the session's tracking ref changes nothing", async () => {
  const { origin, wts, outcomes } = await fixture([1, 2, 3, 4, 5, 6, 7]);
  const [wt1, wt2, wt3, wt4, wt5, wt6, wt7] = wts as [string, string, string, string, string, string, string];
  const person = join(root, "person");
  const fetch = (wt: string) => git(wt, "-c", "protocol.file.allow=always", "fetch", "-q", "origin");
  const push = (dir: string, ...refs: string[]) => git(dir, "-c", "protocol.file.allow=always", "push", "-q", "origin", ...refs);
  git(wt1, "commit", "-q", "--allow-empty", "-m", "checkpoint");
  git(wt1, "update-ref", "refs/t3/orchestration-v2/checkpoints/x", "HEAD");
  git(wt1, "reset", "-q", "--hard", "origin/main");
  expect(sh("git", "clone", "-q", origin, person).exitCode).toBe(0);
  git(person, "switch", "-q", "-c", "fix/other");
  git(person, "commit", "-q", "--allow-empty", "-m", "squash-merged");
  push(person, "fix/other");
  fetch(wt2);
  git(origin, "update-ref", "-d", "refs/heads/fix/other");
  git(person, "switch", "-q", "main");
  git(person, "commit", "-q", "--allow-empty", "-m", "x");
  push(person, "main");
  fetch(wt3);
  git(wt3, "merge", "-q", "--ff-only", "origin/main");
  git(person, "commit", "-q", "--allow-empty", "-m", "y");
  push(person, "main");
  git(wt4, "switch", "-q", "-c", "side");
  git(wt4, "commit", "-q", "--allow-empty", "-m", "local");
  git(wt4, "switch", "-q", "agent/gh-4");
  git(wt4, "update-ref", "refs/t3/orchestration-v2/checkpoints/x", "side");
  git(wt5, "commit", "-q", "--allow-empty", "-m", "session");
  push(wt5, "-u", "HEAD:refs/heads/agent/gh-5");
  git(wt5, "switch", "-q", "--detach", "origin/main");
  git(wt5, "branch", "-q", "-D", "agent/gh-5");
  git(origin, "update-ref", "-d", "refs/heads/agent/gh-5");
  writeFileSync(join(wt6, "HEAD"), "x");
  git(wt6, "add", "HEAD");
  git(wt6, "commit", "-q", "-m", "file named HEAD");
  push(wt6, "HEAD:refs/heads/agent/gh-6");
  git(wt7, "commit", "-q", "--allow-empty", "-m", "checkpoint");
  git(wt7, "update-ref", "refs/refs/remotes/origin/agent/gh-7", "HEAD");
  git(wt7, "reset", "-q", "--hard", "origin/main");
  expect(await outcomes()).toEqual(["removed", "removed", "removed", unpushed(wt4), unpushed(wt5), "removed", "removed"]);
});
