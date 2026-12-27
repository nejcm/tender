import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkFeedbackClone, dispose, KeptClone, pushedHead, rmTree } from "../src/session/dispose";
import { cloneSession } from "../src/session/clone";
import { secretNames } from "../src/session/grants";
import type { Io, Session } from "../src/types";
import { agentBranch, GIT, Kept } from "../src/util";
import { CLI_TIMEOUT, config, fakeIo, root, tenderFixture, noSessionSecrets, repoSecret, SESSION_SECRETS, useTempRoot, web, withEnv } from "./helpers";

useTempRoot();

const sh = (...a: string[]) => shEnv(process.env as Record<string, string>, ...a);
const shEnv = (env: Record<string, string> | undefined, ...a: string[]) => Bun.spawnSync(a, { env, stdout: "pipe", stderr: "pipe" });
const git = (dir: string, ...a: string[]) => expect(sh("git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a).exitCode).toBe(0);
const real = (x: string[], env?: Record<string, string>) => {
  const argv = x[0] === "nono" ? x.slice(x.indexOf("--") + 1) : x[0] === "git" ? [...GIT, "-c", "protocol.file.allow=always", ...x.slice(1)] : x;
  const r = shEnv(env, ...argv);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

test("rmTree stays on one filesystem with each platform's own flag, and on macOS runs the system rm", () => {
  expect(rmTree("/ws/a", "linux")).toEqual(["rm", "-rf", "--one-file-system", "--", "/ws/a"]);
  expect(rmTree("/ws/a", "darwin")).toEqual(["/bin/rm", "-rf", "-x", "--", "/ws/a"]);
});

// The first made the launcher's way, the rest copies of it, which take one git command instead of eight.
async function clones(io: Io, r: Session, dir: string, ids: number[]) {
  const [first, ...rest] = ids.map((n) => join(dir, `gh-${n}`));
  if (first) await cloneSession(io, r, first, agentBranch(`gh-${ids[0]}`));
  for (const [i, wt] of rest.entries()) {
    cpSync(first!, wt, { recursive: true });
    git(wt, "branch", "-m", agentBranch(`gh-${ids[i + 1]}`));
  }
}

// Session clones from a base clone of a local origin; `hook` sees every command first.
async function fixture(ids: number[], hook: (x: string[], env?: Record<string, string>) => unknown = () => undefined, gh: (x: string[]) => { code?: number; out?: string } = () => ({ out: "null" })) {
  const origin = join(root, "origin.git");
  const base = join(root, "src-web");
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  git(base, "commit", "-q", "--allow-empty", "-m", "i");
  git(base, "push", "-q", "origin", "HEAD:main");
  const { io } = fakeIo((x, o) => (hook(x, o?.env), x[0] === "gh" ? gh(x) : real(x, o?.env)));
  const c = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main" }] });
  const r = web(c);
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  await clones(io, r as Session, dir, ids);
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

test("a session clone runs the host's git-lfs filter on its base, never on the branch a session pushed", async () => {
  const ran = join(root, "lfs-ran");
  writeFileSync(join(root, "gitconfig"), `[filter "lfs"]\n\tclean = cat\n\tsmudge = "cat; echo %f >> ${ran}; true"\n\trequired = true\n`);
  await withEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig") }, async () => {
    const { base, r } = await fixture([]);
    writeFileSync(join(base, ".gitattributes"), "*.bin filter=lfs\n");
    writeFileSync(join(base, "kept.bin"), "kept");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "base");
    git(base, "push", "-q", "origin", "HEAD:main");
    writeFileSync(join(base, ".lfsconfig"), "[lfs]\n\turl = https://elsewhere.example\n");
    writeFileSync(join(base, "pushed.bin"), "pointer");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "work");
    git(base, "push", "-q", "origin", `HEAD:${agentBranch("gh-1")}`);
    rmSync(ran, { force: true });
    const wt = join(root, "acme/web/gh-1");
    await cloneSession(fakeIo((x, o) => real(x, { ...process.env, ...o?.env } as Record<string, string>)).io, r as Session, wt, agentBranch("gh-1"), true);
    expect(readFileSync(ran, "utf8")).toBe("kept.bin\n");
    expect(readFileSync(join(wt, "pushed.bin"), "utf8")).toBe("pointer");
    expect(shEnv(process.env as Record<string, string>, "git", "-C", wt, "status", "--porcelain").stdout.toString()).toBe("");
  });
});

test("every git read of the session's clone runs in the C locale with lazy fetch and transports off and no tracker, agent or repo secrets", async () => {
  const envs: (Record<string, string> | undefined)[] = [];
  await withEnv({ ...SESSION_SECRETS, LC_ALL: "de_DE.UTF-8", LC_MESSAGES: "de_DE.UTF-8" }, async () => {
    const { r, outcomes } = await fixture([1], (x, env) => x.some((a) => a.startsWith("--git-dir=")) && envs.push(env));
    r.secrets = repoSecret;
    expect(await outcomes()).toEqual(["removed"]);
  });
  expect(envs.length).toBeGreaterThan(3);
  for (const e of envs) {
    noSessionSecrets(e);
    expect(Object.entries(e!).filter(([k]) => k.startsWith("LC_"))).toEqual([["LC_ALL", "C"]]);
  }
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
  // On macOS git status reads the replaced tree without failing.
  const treeReplaced = process.platform === "darwin" ? kept(wt10, "local tags, stash, notes or replace refs") : "git failed";
  expect(await outcomes()).toEqual([changes(wt1), unpushed(wt2), unpushed(wt3), "removed", "removed", "removed", kept(wt7, "local tags, stash, notes or replace refs"), changes(wt8), graft(wt9), treeReplaced, "git failed", graft(wt12)]);
  expect(wts.map(existsSync)).toEqual([true, true, true, false, false, false, true, true, true, true, true, true]);
}, CLI_TIMEOUT);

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
  const held = [nested(wt1, "sub/.git"), "removed", nested(wt3, "node_modules/vendor/.git"), "removed", nested(wt5, "project/.git"), nested(wt6, "late/.git"), nested(wt7, "cache/remote.git")];
  expect(await outcomes()).toEqual(held);
  expect((await outcomes()).filter((_, i) => held[i] !== "removed")).toEqual(held.filter((o) => o !== "removed"));
  expect(wts.map(existsSync)).toEqual([true, false, true, false, true, true, true]);
  expect(existsSync(join(base, "elsewhere/.git"))).toBe(true);
}, CLI_TIMEOUT);

test("removes a clone whose commits a person built on before the PR merged and its branch was deleted, and keeps one with work beyond that PR, naming the PR head and clone tip only when origin advertises that head", async () => {
  const { origin, wts, outcomes } = await fixture([1, 2, 3]);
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
  git(origin, "update-ref", "-d", "refs/heads/agent/gh-3");
  writeFileSync(join(root, "acme/web/gh-1.pr"), "https://github.com/acme/web/pull/8");
  writeFileSync(join(root, "acme/web/gh-2.pr"), "https://github.com/acme/web/pull/9");
  writeFileSync(join(root, "acme/web/gh-3.pr"), "https://github.com/acme/web/pull/10");
  const short = (dir: string) => sh("git", "-C", dir, "rev-parse", "--short=7", "HEAD").stdout.toString().trim();
  expect(await outcomes()).toEqual(["removed", kept(wts[1]!, `1 local commit not on any remote branch (PR #9: head ${short(person)}, clone tip ${short(wts[1]!)})`), unpushed(wts[2]!)]);
}, CLI_TIMEOUT);

test("removes a clone whose commits a rebase force-pushed off a merged PR, as GitHub records them; keeps one with work beyond them, with an unmerged PR or a failed lookup, or whose own reflog alone says pushed", async () => {
  const pushedOff = (state: string, ...oids: (string | null)[]) => ({ out: JSON.stringify({ state, timelineItems: { nodes: oids.map((oid) => ({ beforeCommit: oid && { oid } })) } }) });
  const answers: Record<string, { code?: number; out?: string }> = {};
  const { origin, wts, outcomes } = await fixture([1, 2, 3, 4, 5, 6], undefined, (x) => answers[x.find((a) => a.startsWith("p="))!]!);
  const tips = wts.map((wt, i) => {
    const branch = `refs/heads/agent/gh-${i + 1}`;
    git(wt, "commit", "-q", "--allow-empty", "-m", `session ${i + 1}`);
    git(wt, "-c", "protocol.file.allow=always", "push", "-q", "-u", "origin", `HEAD:${branch}`);
    git(origin, "update-ref", "-d", branch);
    writeFileSync(join(root, `acme/web/gh-${i + 1}.pr`), `https://github.com/acme/web/pull/${i + 1}`);
    return sh("git", "-C", wt, "rev-parse", "HEAD").stdout.toString().trim();
  });
  git(wts[1]!, "commit", "-q", "--allow-empty", "-m", "never pushed");
  Object.assign(answers, { "p=1": pushedOff("MERGED", null, "f".repeat(40), tips[0]!), "p=2": pushedOff("MERGED", tips[1]!), "p=3": pushedOff("CLOSED", tips[2]!), "p=4": { code: 1 }, "p=5": pushedOff("MERGED"), "p=6": pushedOff("MERGED", "--all") });
  expect(await outcomes()).toEqual(["removed", ...wts.slice(1).map(unpushed)]);
}, CLI_TIMEOUT);

test("a replaced head someone else pushed, which neither clone has, proves the commits under it once fetched; a head GitHub no longer has does not stop that, but alone it keeps the clone, as work beyond the head does", async () => {
  const gone = "f".repeat(40);
  const answers: Record<string, string[]> = {};
  const { origin, wts, outcomes } = await fixture([1, 2, 3, 4], undefined, (x) => ({ out: JSON.stringify({ state: "MERGED", timelineItems: { nodes: answers[x.find((a) => a.startsWith("p="))!]!.map((oid) => ({ beforeCommit: { oid } })) } }) }));
  for (const [i, wt] of wts.entries()) {
    const branch = `agent/gh-${i + 1}`;
    git(wt, "commit", "-q", "--allow-empty", "-m", `session ${i + 1}`);
    git(wt, "-c", "protocol.file.allow=always", "push", "-q", "-u", "origin", `HEAD:refs/heads/${branch}`);
    const person = join(root, `person-${i}`);
    expect(sh("git", "clone", "-q", "-b", branch, origin, person).exitCode).toBe(0);
    git(person, "commit", "-q", "--allow-empty", "-m", "person");
    git(person, "push", "-q", "origin", branch);
    const theirs = sh("git", "-C", person, "rev-parse", "HEAD").stdout.toString().trim();
    answers[`p=${i + 1}`] = [[theirs], [theirs], [gone, theirs, gone], [gone]][i]!;
    git(origin, "update-ref", "-d", `refs/heads/${branch}`);
    writeFileSync(join(root, `acme/web/gh-${i + 1}.pr`), `https://github.com/acme/web/pull/${i + 1}`);
  }
  git(wts[1]!, "commit", "-q", "--allow-empty", "-m", "never pushed");
  expect(await outcomes()).toEqual(["removed", unpushed(wts[1]!), "removed", unpushed(wts[3]!)]);
}, CLI_TIMEOUT);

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
}, CLI_TIMEOUT);

test("checkFeedbackClone keeps never-pushed commits (branch, detached HEAD, side branch, amended, replace graft) and grafts/bad .git, while allowing force-pushed history, untracked/modified files, nested repos and submodules", async () => {
  const origin = join(root, "origin.git");
  const base = join(root, "src-web");
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  git(base, "commit", "-q", "--allow-empty", "-m", "base");
  git(base, "push", "-q", "origin", "HEAD:main");
  const baseSha = sh("git", "-C", base, "rev-parse", "HEAD").stdout.toString().trim();
  const envs: (Record<string, string> | undefined)[] = [];
  const { io } = fakeIo((x, o) => {
    if (x.some((a) => a.startsWith("--git-dir="))) envs.push(o?.env);
    return real(x, o?.env);
  });
  const c = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main" }] });
  const r = web(c);
  r.secrets = repoSecret;
  const dir = join(root, "acme/web");
  mkdirSync(dir, { recursive: true });
  const tenderDir = tenderFixture();
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  await clones(io, r as Session, dir, ids);
  const wts = ids.map((n) => join(dir, `gh-${n}`));
  const [wt1, wt2, wt3, wt4, wt5, wt6, wt7, wt8, wt9, wt10] = wts as [string, string, string, string, string, string, string, string, string, string];
  const push = (wt: string, ...args: string[]) => git(wt, "-c", "protocol.file.allow=always", "push", "-q", "origin", ...args);
  const check = (n: number, remoteTip?: string) =>
    checkFeedbackClone(io, r, join(dir, `gh-${n}`), agentBranch(`gh-${n}`), tenderDir, secretNames(c), [baseSha, remoteTip]).then(
      () => "ok",
      (e) => (e instanceof KeptClone ? e.reason : `err:${(e as Error).message}`),
    );

  git(wt1, "commit", "-q", "--allow-empty", "-m", "local 1");
  git(wt1, "commit", "-q", "--allow-empty", "-m", "local 2");
  git(wt2, "commit", "-q", "--allow-empty", "-m", "v1");
  push(wt2, "HEAD:refs/heads/agent/gh-2");
  git(wt2, "commit", "-q", "--allow-empty", "--amend", "-m", "v2");
  git(wt3, "switch", "-q", "--detach");
  git(wt3, "commit", "-q", "--allow-empty", "-m", "detached");
  git(wt4, "switch", "-q", "-c", "wip");
  git(wt4, "commit", "-q", "--allow-empty", "-m", "side");
  git(wt4, "switch", "-q", "agent/gh-4");
  git(wt5, "commit", "-q", "--allow-empty", "-m", "hidden");
  git(wt5, "replace", "--graft", baseSha, "HEAD");
  git(wt6, "commit", "-q", "--allow-empty", "-m", "old pushed");
  push(wt6, "HEAD:refs/heads/agent/gh-6");
  const other = join(root, "other");
  expect(sh("git", "clone", "-q", origin, other).exitCode).toBe(0);
  git(other, "switch", "-q", "-c", "agent/gh-6", "origin/main");
  git(other, "commit", "-q", "--allow-empty", "-m", "rebased by someone else");
  push(other, "-f", "HEAD:refs/heads/agent/gh-6");
  const forced6 = sh("git", "-C", other, "rev-parse", "HEAD").stdout.toString().trim();
  git(wt7, "commit", "-q", "--allow-empty", "-m", "old pushed 7");
  push(wt7, "HEAD:refs/heads/agent/gh-7");
  git(other, "switch", "-q", "-c", "agent/gh-7", "origin/main");
  git(other, "commit", "-q", "--allow-empty", "-m", "rebased 7");
  push(other, "-f", "HEAD:refs/heads/agent/gh-7");
  const forced7 = sh("git", "-C", other, "rev-parse", "HEAD").stdout.toString().trim();
  git(wt7, "-c", "protocol.file.allow=always", "fetch", "-q", "origin");
  writeFileSync(join(wt8, "HEAD"), "tracked");
  git(wt8, "add", "HEAD");
  git(wt8, "commit", "-q", "-m", "pushed with file named HEAD");
  push(wt8, "HEAD:refs/heads/agent/gh-8");
  writeFileSync(join(wt8, "HEAD"), "dirty");
  writeFileSync(join(wt8, "untracked.txt"), "scratch");
  mkdirSync(join(wt8, "node_modules/pkg"), { recursive: true });
  git(wt8, "init", "-q", "node_modules/pkg");
  mkdirSync(join(wt8, ".git/modules/sub"), { recursive: true });
  git(wt8, "update-ref", "refs/t3/checkpoints/x", "HEAD");
  git(wt8, "tag", "local-tag");
  git(wt9, "commit", "-q", "--allow-empty", "-m", "pushed by url");
  git(wt9, "-c", "protocol.file.allow=always", "push", "-q", origin, "HEAD:refs/heads/agent/gh-9");
  git(base, "-c", "protocol.file.allow=always", "fetch", "-q", "origin", "+refs/heads/agent/gh-9:refs/remotes/origin/agent/gh-9");
  const tip9 = sh("git", "-C", base, "rev-parse", "refs/remotes/origin/agent/gh-9").stdout.toString().trim();
  writeFileSync(join(wt10, ".git/info/grafts"), `${baseSha} ${baseSha}\n`);

  const got = await withEnv(SESSION_SECRETS, async () => [
    await check(1),
    await check(2),
    await check(3),
    await check(4),
    await check(5),
    await check(6, forced6),
    await check(7, forced7),
    await check(8),
    await check(9, tip9),
    await check(10),
  ]);
  expect(got).toEqual([
    "2 local commits never pushed",
    "1 local commit never pushed",
    "1 local commit never pushed",
    "1 local commit never pushed",
    "1 local commit never pushed",
    "ok",
    "ok",
    "ok",
    "ok",
    "a graft file, commondir or linked worktree",
  ]);
  expect(envs.length).toBeGreaterThan(0);
  for (const e of envs) noSessionSecrets(e);
}, CLI_TIMEOUT);

test("checkFeedbackClone wraps corrupt-ref git failures as KeptClone", async () => {
  const origin = join(root, "origin-corrupt.git");
  const base = join(root, "src-web-corrupt");
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  git(base, "commit", "-q", "--allow-empty", "-m", "base");
  git(base, "push", "-q", "origin", "HEAD:main");
  const baseSha = sh("git", "-C", base, "rev-parse", "HEAD").stdout.toString().trim();
  const { io } = fakeIo((x, o) => real(x, o?.env));
  const c = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main" }] });
  const r = web(c);
  const dir = join(root, "acme/web-corrupt");
  mkdirSync(dir, { recursive: true });
  const tenderDir = tenderFixture();
  const ids = [1, 2];
  for (const n of ids) await cloneSession(io, r as Session, join(dir, `gh-${n}`), agentBranch(`gh-${n}`));
  const [wt1, wt2] = ids.map((n) => join(dir, `gh-${n}`)) as [string, string];

  writeFileSync(join(wt1, ".git/refs/heads/bad"), "ping @someone see [here](https://x.example)\n");
  writeFileSync(join(wt2, ".git/refs/heads/sym"), "ref: refs/heads/../x\n");

  const check = (n: number) =>
    checkFeedbackClone(io, r, join(dir, `gh-${n}`), agentBranch(`gh-${n}`), tenderDir, secretNames(c), [baseSha]).then(
      () => ({ kind: "ok" as const, reason: "" }),
      (e) => ({ kind: e instanceof KeptClone ? ("kept" as const) : ("err" as const), reason: e instanceof KeptClone ? e.reason : (e as Error).message }),
    );

  const r1 = await check(1);
  const r2 = await check(2);
  expect(r1.kind).toBe("kept");
  expect(r2.kind).toBe("kept");
  for (const x of [r1, r2]) expect(x.reason).toBe("a git check on the clone failed");
});

test("checkFeedbackClone passes --no-show-signature on git log -g so hostile gpg.program never runs", async () => {
  const origin = join(root, "origin-gpg.git");
  const base = join(root, "src-web-gpg");
  expect(sh("git", "init", "-q", "--bare", "-b", "main", origin).exitCode).toBe(0);
  expect(sh("git", "clone", "-q", origin, base).exitCode).toBe(0);
  git(base, "commit", "-q", "--allow-empty", "-m", "base");
  git(base, "push", "-q", "origin", "HEAD:main");
  const baseSha = sh("git", "-C", base, "rev-parse", "HEAD").stdout.toString().trim();
  const logCalls: string[][] = [];
  const { io } = fakeIo((x, o) => {
    if (x.includes("log") && x.includes("-g")) logCalls.push(x);
    return real(x, o?.env);
  });
  const c = config({ repos: [{ name: "acme/web", path: base, baseBranch: "main" }] });
  const r = web(c);
  const dir = join(root, "acme/web-gpg");
  mkdirSync(dir, { recursive: true });
  const tenderDir = tenderFixture();
  const wt = join(dir, "gh-1");
  await cloneSession(io, r as Session, wt, agentBranch("gh-1"));

  const rawCommit = sh("git", "-C", wt, "cat-file", "commit", "HEAD").stdout.toString();
  const signedBody = rawCommit.replace(/\n\n/, "\ngpgsig -----BEGIN PGP SIGNATURE-----\n fake\n -----END PGP SIGNATURE-----\n\n");
  const signedSha = Bun.spawnSync(["git", "-C", wt, "hash-object", "-t", "commit", "-w", "--stdin"], { stdin: new TextEncoder().encode(signedBody), stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
  git(wt, "reset", "-q", "--hard", signedSha);
  git(wt, "-c", "protocol.file.allow=always", "push", "-q", "origin", "HEAD:refs/heads/agent/gh-1");
  const marker = join(root, "gpg-ran");
  const gpgScript = join(root, "fake-gpg.sh");
  writeFileSync(gpgScript, `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  git(wt, "config", "log.showSignature", "true");
  git(wt, "config", "gpg.program", gpgScript);

  await checkFeedbackClone(io, r, wt, agentBranch("gh-1"), tenderDir, secretNames(c), [baseSha]);
  expect(existsSync(marker)).toBe(false);
  expect(logCalls.length).toBeGreaterThan(0);
  expect(logCalls.every((argv) => argv.includes("--no-show-signature"))).toBe(true);
});

test("pushedHead: the clone's own newest push, forced and merged ones too, never a commit it only fetched or pulled", async () => {
  const { origin, r, wts } = await fixture([1]);
  const wt = wts[0]!;
  const branch = agentBranch("gh-1");
  const tenderDir = tenderFixture();
  const commit = (dir: string, m: string) => (git(dir, "commit", "-q", "--allow-empty", "-m", m), sh("git", "-C", dir, "rev-parse", "HEAD").stdout.toString().trim());
  const found = () => pushedHead(fakeIo((x, o) => real(x, o?.env)).io, r, wt, branch, tenderDir, []);
  const other = join(root, "other");
  const foreign = (m: string) => {
    git(other, "pull", "-q", "origin", branch);
    const sha = commit(other, m);
    git(other, "push", "-q", "origin", `HEAD:${branch}`);
    return sha;
  };
  commit(wt, "local only");
  expect(await found()).toBeUndefined();
  const first = commit(wt, "a");
  git(wt, "push", "-q", "-u", "origin", branch);
  expect(await found()).toBe(first);
  git(wt, "config", "grep.patternType", "fixed");
  expect(sh("git", "clone", "-q", "-b", branch, origin, other).exitCode).toBe(0);
  const theirs = foreign("theirs");
  git(wt, "fetch", "-q", "origin");
  expect(await found()).toBe(first);
  git(wt, "pull", "-q", "origin", branch);
  git(wt, "push", "-q", "origin", branch);
  expect(sh("git", "-C", wt, "rev-parse", "HEAD").stdout.toString().trim()).toBe(theirs);
  expect(await found()).toBe(first);
  foreign("theirs again");
  commit(wt, "b");
  git(wt, "pull", "-q", "--no-rebase", "--no-edit", "origin", branch);
  const merged = commit(wt, "after the merge");
  git(wt, "push", "-q", "origin", branch);
  expect(await found()).toBe(merged);
  git(wt, "reset", "-q", "--hard", first);
  const forced = commit(wt, "c");
  git(wt, "push", "-q", "--force", "origin", branch);
  expect(await found()).toBe(forced);
  git(wt, "reset", "-q", "--hard", first);
  git(wt, "push", "-q", "--force-with-lease", "origin", branch);
  expect(await found()).toBe(first);
});

test("pushedHead: a git that fails or answers no commit, or a .git that is no directory, gives none", async () => {
  const { r, wts } = await fixture([1]);
  const wt = wts[0]!;
  const found = (out: { code?: number; out?: string }) => {
    const { io, logs } = fakeIo(() => out);
    return pushedHead(io, r, wt, "agent/gh-1", "/tender", []).then((head) => [head, logs.filter((l) => l.includes("last push not read")).length]);
  };
  expect(await found({ out: `${"a".repeat(40)}\n` })).toEqual(["a".repeat(40), 0]);
  expect(await found({ out: "warning: x" })).toEqual([undefined, 0]);
  expect(await found({ code: 128 })).toEqual([undefined, 1]);
  rmSync(join(wt, ".git"), { recursive: true });
  expect(await found({ out: "a".repeat(40) })).toEqual([undefined, 0]);
});

test("a directory over the scan's cap keeps the clone before its entries are sorted or read", async () => {
  const { wts, outcomes } = await fixture([1]);
  const flat = join(wts[0]!, "flat");
  writeFileSync(join(wts[0]!, ".git/info/exclude"), "flat\n");
  mkdirSync(join(flat, ".git"), { recursive: true });
  // An empty slot throws when read as an entry.
  const list = fs.readdirSync;
  const listed = spyOn(fs, "readdirSync").mockImplementation(((dir: string, o: object) => (dir === flat ? new Array(100_001) : list(dir, o as never))) as never);
  try {
    expect(await outcomes()).toEqual([`${wts[0]}: keeping clone, may hold a nested repository: more than 100000 entries`]);
  } finally {
    listed.mockRestore();
  }
});
