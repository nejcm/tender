import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkFeedbackClone, dispose, KeptClone, pushedHead, removeClone } from "../src/session/dispose";
import { cloneSession } from "../src/session/clone";
import { secretNames } from "../src/session/grants";
import type { Io, Session } from "../src/types";
import { agentBranch, GIT, Kept, removeTree, rmTree } from "../src/util";
import { CLI_TIMEOUT, config, fakeIo, root, tenderFixture, noSessionSecrets, repoSecret, SESSION_SECRETS, useTempRoot, web, withEnv } from "./helpers";

useTempRoot();

const sh = (...a: string[]) => shEnv(process.env as Record<string, string>, ...a);
const shEnv = (env: Record<string, string> | undefined, ...a: string[]) => Bun.spawnSync(a, { env, stdout: "pipe", stderr: "pipe" });
const git = (dir: string, ...a: string[]) => expect(sh("git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a).exitCode).toBe(0);
const real = (x: string[], env?: Record<string, string>) => {
  // fakeIo runs it.
  if (x.join("\0") === rmTree(x.at(-1)!).join("\0")) return;
  const argv = x[0] === "nono" ? x.slice(x.indexOf("--") + 1) : x[0] === "git" ? [...GIT, "-c", "protocol.file.allow=always", ...x.slice(1)] : x;
  const r = shEnv(env, ...argv);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

test("rmTree stays on one filesystem with each platform's own flag, and on macOS runs the system rm", () => {
  expect(rmTree("/ws/a", "linux")).toEqual(["rm", "-rf", "--one-file-system", "--", "/ws/a"]);
  expect(rmTree("/ws/a", "darwin")).toEqual(["/bin/rm", "-rf", "-x", "--", "/ws/a"]);
});

test("a tree with read-only and unreadable directories is deleted whole, and nothing a symlink in it names is touched", async () => {
  const tree = join(root, "tree");
  const outside = join(root, "outside");
  for (const d of [outside, join(tree, "a/mod/deep"), join(tree, "a/shut")]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f"), "x");
  }
  symlinkSync(outside, join(tree, "a/mod/link"));
  symlinkSync(outside, join(tree, "a/link"));
  // macOS cannot open a mode 0 directory to unlock it.
  const shut = process.platform === "linux" ? 0 : 0o555;
  for (const [d, mode] of [["a/mod/deep", 0o555], ["a/mod", 0o555], ["a/shut", shut], ["a", 0o555]] as const) chmodSync(join(tree, d), mode);
  chmodSync(outside, 0o555);
  try {
    await removeTree(fakeIo((x) => real(x)).io, tree);
    expect(existsSync(tree)).toBe(false);
    expect([readdirSync(outside), statSync(outside).mode & 0o777]).toEqual([["f"], 0o555]);
  } finally {
    chmodSync(outside, 0o755);
  }
});

test("a clone whose delete was cut short is finished by the next cleanup, and one that cannot be deleted says so", async () => {
  const { wts, outcomes } = await fixture([1, 2]);
  const [wt1, wt2] = wts as [string, string];
  renameSync(wt1, `${wt1}.trash`);
  rmSync(join(`${wt1}.trash`, ".git"), { recursive: true });
  // Without its `.git` one is still kept: it may hold work no check here can see.
  rmSync(join(wt2, ".git"), { recursive: true });
  expect(await outcomes()).toEqual(["removed", `${wt2}: keeping clone, .git is not a directory`]);
  expect([existsSync(`${wt1}.trash`), existsSync(wt2)]).toEqual([false, true]);
  const { io, logs } = fakeIo((x) => (x[0] === rmTree("")[0] ? { code: 1, err: "rm: cannot remove 'x': Operation not permitted" } : undefined));
  await expect(removeClone(io, wt2)).rejects.toThrow(`${wt2}: keeping clone, gh-2.trash could not be deleted`);
  expect([existsSync(wt2), existsSync(`${wt2}.trash`), logs.some((l) => l.includes("Operation not permitted"))]).toEqual([false, true, true]);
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
  const treeReplaced = process.platform === "darwin" ? kept(wt10, "local tags, stash, notes or replace refs") : kept(wt10, failed);
  expect(await outcomes()).toEqual([changes(wt1), unpushed(wt2), unpushed(wt3), "removed", "removed", "removed", kept(wt7, "local tags, stash, notes or replace refs"), changes(wt8), graft(wt9), treeReplaced, kept(wt11, failed), graft(wt12)]);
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
    checkFeedbackClone(io, r, join(dir, `gh-${n}`), agentBranch(`gh-${n}`), tenderDir, secretNames(c), baseSha, remoteTip).then(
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

const file = ["-c", "protocol.file.allow=always"];
const failed = "a git check on the clone failed";
const feedback = (f: Awaited<ReturnType<typeof fixture>>, n: number) =>
  checkFeedbackClone(fakeIo((x, o) => real(x, o?.env)).io, f.r, join(root, `acme/web/gh-${n}`), agentBranch(`gh-${n}`), tenderFixture(), [], sh("git", "-C", f.base, "rev-parse", "HEAD").stdout.toString().trim()).then(() => "ok", (e) => (e as KeptClone).reason);

test("uncommitted work in the autostash of a paused rebase or merge keeps the clone, at cleanup and before a feedback round", async () => {
  const f = await fixture([1, 2, 3]);
  const [wt1, wt2, wt3] = f.wts as [string, string, string];
  const push = (wt: string, n: number) => git(wt, ...file, "push", "-q", "origin", `HEAD:refs/heads/agent/gh-${n}`);
  for (const [i, wt] of f.wts.entries()) {
    writeFileSync(join(wt, "a"), "a\n");
    git(wt, "add", "a");
    git(wt, "commit", "-q", "-m", "a");
    git(wt, "commit", "-q", "--allow-empty", "-m", "b");
    push(wt, i + 1);
  }
  writeFileSync(join(wt1, "a"), "uncommitted\n");
  git(wt1, "-c", "sequence.editor=sed -i.bak 1ibreak", "rebase", "-q", "-i", "--autostash", "HEAD~1");
  writeFileSync(join(wt2, "a"), "uncommitted\n");
  git(wt2, "update-ref", "MERGE_AUTOSTASH", sh("git", "-C", wt2, "-c", "user.name=t", "-c", "user.email=t@t", "stash", "create").stdout.toString().trim());
  git(wt2, "checkout", "-q", "a");
  for (const wt of [wt1, wt2]) expect(sh("git", "-C", wt, "status", "--porcelain").stdout.toString() + sh("git", "-C", wt, "stash", "list").stdout.toString()).toBe("");
  const why = "uncommitted changes in the autostash of an unfinished rebase or merge";
  expect([await feedback(f, 1), await feedback(f, 2), await feedback(f, 3)]).toEqual([why, why, "ok"]);
  expect(await f.outcomes()).toEqual([kept(wt1, why), kept(wt2, why), "removed"]);
  expect(existsSync(wt3)).toBe(false);
  chmodSync(join(wt1, ".git/rebase-merge"), 0);
  try {
    expect([await feedback(f, 1), (await f.outcomes())[0]]).toEqual([failed, kept(wt1, failed)]);
  } finally {
    chmodSync(join(wt1, ".git/rebase-merge"), 0o755);
  }
}, CLI_TIMEOUT);

test("a submodule keeps its clone at cleanup; before a feedback round only for commits never pushed, or when it cannot be checked, for a reason that names no path", async () => {
  const f = await fixture([1, 2, 3, 4, 5, 6, 7, 8]);
  const lib = join(root, "lib");
  expect(sh("git", "init", "-q", "-b", "main", lib).exitCode).toBe(0);
  git(lib, "commit", "-q", "--allow-empty", "-m", "one");
  for (const wt of f.wts) git(wt, ...file, "submodule", "--quiet", "add", `file://${lib}`, "libs/x");
  const [, wt2, wt3, wt4, wt5, wt6, wt7, wt8] = f.wts as [string, string, string, string, string, string, string, string];
  for (const wt of [wt2, wt3]) git(join(wt, "libs/x"), "commit", "-q", "--allow-empty", "-m", "local");
  git(join(wt3, "libs/x"), "tag", "mine");
  git(join(wt3, "libs/x"), "reset", "-q", "--hard", "origin/main");
  writeFileSync(join(wt4, "libs/x/f"), "x");
  git(join(wt4, "libs/x"), "stash", "-q", "-u");
  for (const [i, wt] of f.wts.entries()) {
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "bump");
    git(wt, ...file, "push", "-q", "origin", `HEAD:refs/heads/agent/gh-${i + 1}`);
  }
  writeFileSync(join(wt5, ".git/modules/note"), "x");
  // A commit only a ref git cannot read holds.
  writeFileSync(join(wt6, ".git/modules/libs/x/refs/heads/bad..x"), sh("git", "-C", join(wt6, "libs/x"), "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", "-m", "hidden", "HEAD^{tree}").stdout.toString());
  const [locked, big] = [join(wt7, ".git/modules/locked"), join(wt8, ".git/modules/big")];
  for (const d of [locked, big]) mkdirSync(d);
  chmodSync(locked, 0);
  const list = fs.readdirSync;
  const listed = spyOn(fs, "readdirSync").mockImplementation(((dir: string, o: object) => (dir === big ? new Array(100_001) : list(dir, o as never))) as never);
  try {
    const rounds: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) rounds.push(await feedback(f, n));
    expect(rounds).toEqual(["ok", "1 local commit never pushed in a submodule", "ok", "ok", "a submodule directory git did not make", failed, failed, "more than 100000 entries in .git/modules"]);
    expect(await f.outcomes()).toEqual(f.wts.map((wt) => kept(wt, "a graft file, commondir, linked worktree or submodule")));
  } finally {
    listed.mockRestore();
    chmodSync(locked, 0o755);
  }
}, CLI_TIMEOUT);

// APFS takes no such name.
test.skipIf(process.platform === "darwin")("a directory whose name is not UTF-8 keeps the clone, one with the name it is read as beside it or not: a submodule's before a feedback round, a nested repository's at cleanup; a file with such a name does not", async () => {
  const f = await fixture([1, 2, 3, 4]);
  const [wt1, wt2, wt3, wt4] = f.wts as [string, string, string, string];
  const lib = join(root, "lib");
  expect(sh("git", "init", "-q", "-b", "main", lib).exitCode).toBe(0);
  git(lib, "commit", "-q", "--allow-empty", "-m", "one");
  const raw = (script: string, ...a: string[]) => expect(sh("sh", "-ec", `n=$(printf 'x\\377'); ${script}`, "sh", ...a).exitCode).toBe(0);
  raw('git -C "$1" -c protocol.file.allow=always submodule --quiet add --name "$n" "file://$2" x', wt1, lib);
  git(wt2, ...file, "submodule", "--quiet", "add", `file://${lib}`, "x");
  raw('mkdir "$1/modules"; git init -q --bare "$1/modules/$n"', join(wt2, ".git/modules/x"));
  git(join(wt1, "x"), "commit", "-q", "--allow-empty", "-m", "local");
  for (const wt of [wt3, wt4]) writeFileSync(join(wt, ".git/info/exclude"), "x*\n");
  raw('git init -q "$1/$n"', wt3);
  raw('echo > "$1/$n"', wt4);
  for (const d of [join(wt1, ".git/modules"), wt3]) mkdirSync(join(d, "x\uFFFD"));
  for (const n of [1, 2]) {
    git(f.wts[n - 1]!, "commit", "-q", "-am", "x");
    git(f.wts[n - 1]!, ...file, "push", "-q", "origin", `HEAD:refs/heads/agent/gh-${n}`);
  }
  const why = "a submodule directory whose name is not UTF-8";
  expect([await feedback(f, 1), await feedback(f, 2)]).toEqual([why, why]);
  expect((await f.outcomes()).slice(2)).toEqual([kept(wt3, "may hold a nested repository: x\uFFFD"), "removed"]);
}, CLI_TIMEOUT);

test("work in a nested submodule, and an autostash or linked worktree of a submodule, keep the clone before a feedback round", async () => {
  const f = await fixture([1, 2, 3, 4]);
  for (const [name, inner] of [["inner", ""], ["lib", "inner"]] as const) {
    const seed = join(root, `${name}-seed`);
    expect(sh("git", "init", "-q", "--bare", "-b", "main", join(root, `${name}.git`)).exitCode).toBe(0);
    expect(sh("git", "clone", "-q", join(root, `${name}.git`), seed).exitCode).toBe(0);
    writeFileSync(join(seed, "a"), "a\n");
    git(seed, "add", "a");
    if (inner) git(seed, ...file, "submodule", "--quiet", "add", `file://${root}/${inner}.git`, "deep");
    git(seed, "commit", "-q", "-m", "one");
    git(seed, "push", "-q", "origin", "HEAD:main");
  }
  for (const [i, wt] of f.wts.entries()) {
    git(wt, ...file, "submodule", "--quiet", "add", `file://${root}/lib.git`, "x");
    git(wt, ...file, "submodule", "--quiet", "update", "--init", "--recursive");
    git(wt, "commit", "-q", "-m", "x");
    git(wt, ...file, "push", "-q", "origin", `HEAD:refs/heads/agent/gh-${i + 1}`);
  }
  const [wt1, wt2, wt3] = f.wts.map((wt) => join(wt, "x")) as [string, string, string];
  git(join(wt1, "deep"), "commit", "-q", "--allow-empty", "-m", "local");
  writeFileSync(join(wt2, "a"), "uncommitted\n");
  git(wt2, "update-ref", "MERGE_AUTOSTASH", sh("git", "-C", wt2, "-c", "user.name=t", "-c", "user.email=t@t", "stash", "create").stdout.toString().trim());
  git(wt2, "checkout", "-q", "a");
  git(wt3, "worktree", "add", "-q", "--detach", join(root, "linked"));
  const why = ["1 local commit never pushed in a submodule", "uncommitted changes in the autostash of an unfinished rebase or merge in a submodule", "a graft file, commondir or linked worktree in a submodule"];
  expect([await feedback(f, 1), await feedback(f, 2), await feedback(f, 3), await feedback(f, 4)]).toEqual([...why, "ok"]);
}, CLI_TIMEOUT);

test("a fork point that is no commit id never reaches the base clone's git", async () => {
  const f = await fixture([1]);
  const wt = f.wts[0]!;
  const lib = join(root, "lib");
  expect(sh("git", "init", "-q", "-b", "main", lib).exitCode).toBe(0);
  git(lib, "commit", "-q", "--allow-empty", "-m", "one");
  git(wt, ...file, "submodule", "--quiet", "add", `file://${lib}`, "libs/x");
  git(wt, "commit", "-q", "-am", "x");
  git(wt, ...file, "push", "-q", "origin", "HEAD:refs/heads/agent/gh-1");
  const { io, cmds } = fakeIo((x, o) => (x.includes("merge-base") ? { out: "--name-only\n" } : real(x, o?.env)));
  const at = sh("git", "-C", f.base, "rev-parse", "HEAD").stdout.toString().trim();
  expect(await checkFeedbackClone(io, f.r, wt, agentBranch("gh-1"), tenderFixture(), [], at)).toEqual([]);
  expect(cmds.some((c) => c.includes("merge-base"))).toBe(true);
  expect(cmds.filter((c) => c.includes("--name-only"))).toEqual([]);
}, CLI_TIMEOUT);

test("before a feedback round, a submodule commit pinned where the PR left the base counts as pushed, on a remote branch or not; one the PR pins does not", async () => {
  const { base, r } = await fixture([]);
  const at = (dir: string) => sh("git", "-C", dir, "rev-parse", "HEAD").stdout.toString().trim();
  // Each release is a commit its remote has only under a tag.
  const release = (dir: string, tag: string, ...how: string[]) => {
    git(dir, "checkout", "-q", "--detach");
    git(dir, "commit", "-q", "--allow-empty", "-a", "-m", tag, ...how);
    git(dir, "tag", tag);
    git(dir, "push", "-q", "origin", tag);
  };
  const [inner, lib] = ["inner", "lib"].map((name) => {
    const seed = join(root, name);
    expect(sh("git", "init", "-q", "--bare", "-b", "main", `${seed}.git`).exitCode).toBe(0);
    expect(sh("git", "clone", "-q", `${seed}.git`, seed).exitCode).toBe(0);
    git(seed, "commit", "-q", "--allow-empty", "-m", "one");
    git(seed, "push", "-q", "origin", "HEAD:main");
    return seed;
  }) as [string, string];
  release(inner, "v1");
  git(lib, ...file, "submodule", "--quiet", "add", `file://${inner}.git`, "deep");
  git(join(lib, "deep"), "checkout", "-q", at(inner));
  git(lib, "add", "-A");
  release(lib, "v1");
  const v1 = at(lib);
  git(base, ...file, "submodule", "--quiet", "add", `file://${lib}.git`, "libs/x");
  git(join(base, "libs/x"), "checkout", "-q", "v1");
  git(base, "commit", "-q", "-am", "v1");
  // A PR from before the base moved the submodule and took a release that is not built on v1.
  git(base, "push", "-q", "origin", `HEAD:${agentBranch("gh-1")}`);
  release(lib, "v2", "--amend");
  git(join(base, "libs/x"), ...file, "fetch", "-q", "--tags");
  git(join(base, "libs/x"), "checkout", "-q", "v2");
  git(base, "mv", "libs/x", "libs/y");
  git(base, "commit", "-q", "-am", "v2");
  git(base, "push", "-q", "origin", "HEAD:main");
  // tender's base clones have none checked out.
  git(base, "submodule", "--quiet", "deinit", "--all");
  rmSync(join(base, ".git/modules"), { recursive: true });
  const { io } = fakeIo((x, o) => real(x, o?.env));
  const wts = [1, 2, 3, 4].map((n) => join(root, `acme/web/gh-${n}`)) as [string, string, string, string];
  for (const [i, wt] of wts.entries()) {
    await cloneSession(io, r as Session, wt, agentBranch(`gh-${i + 1}`), i === 0);
    git(wt, ...file, "submodule", "--quiet", "update", "--init", "--recursive");
  }
  const [old, , own, nested] = wts;
  expect(at(join(old, "libs/x"))).toBe(v1);
  for (const d of [join(own, "libs/y"), join(nested, "libs/y/deep")]) git(d, "commit", "-q", "--allow-empty", "-m", "local");
  for (const [i, wt] of wts.entries()) {
    git(wt, "commit", "-q", "--allow-empty", "-am", "bump");
    git(wt, ...file, "push", "-q", "origin", `HEAD:refs/heads/agent/gh-${i + 1}`);
  }
  const round = (wt: string, i: number) => checkFeedbackClone(io, r, wt, agentBranch(`gh-${i + 1}`), tenderFixture(), [], at(base)).then(() => "ok", (e) => (e as KeptClone).reason);
  const never = "1 local commit never pushed in a submodule";
  expect(await Promise.all(wts.map(round))).toEqual(["ok", "ok", never, never]);
  // A squash merge leaves the merge base where it was.
  git(base, ...file, "fetch", "-q", "origin", agentBranch("gh-3"));
  git(base, "merge", "-q", "--squash", "FETCH_HEAD");
  git(base, "commit", "-q", "-m", "squashed");
  git(base, "push", "-q", "origin", "HEAD:main");
  expect(await round(own, 2)).toBe(never);
}, CLI_TIMEOUT);

test("a dry cleanup of a clone whose delete was cut short names what it would delete", async () => {
  const wt = join(root, "acme/web/gh-1");
  mkdirSync(`${wt}.trash`, { recursive: true });
  const { io, logs } = fakeIo();
  await removeClone({ ...io, dry: true }, wt);
  expect(logs).toEqual([expect.stringContaining(rmTree(`${wt}.trash`).join(" "))]);
  expect(existsSync(`${wt}.trash`)).toBe(true);
});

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
    checkFeedbackClone(io, r, join(dir, `gh-${n}`), agentBranch(`gh-${n}`), tenderDir, secretNames(c), baseSha).then(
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

  await checkFeedbackClone(io, r, wt, agentBranch("gh-1"), tenderDir, secretNames(c), baseSha);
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
  const found = (out: { code?: number; out?: string; err?: string }) => {
    const { io, logs } = fakeIo(() => out);
    return pushedHead(io, r, wt, "agent/gh-1", "/tender", []).then((head) => [head, logs.filter((l) => l.includes("last push not read"))]);
  };
  expect(await found({ out: `${"a".repeat(40)}\n` })).toEqual(["a".repeat(40), []]);
  expect(await found({ out: "warning: x" })).toEqual([undefined, []]);
  expect(await found({ code: 128, err: "nono v1\n\nfatal: bad object\n\nCommand exited with code 128.\n\nNo path denials were observed during this session.\nThe failure may be unrelated to sandbox restrictions.\n" })).toEqual([undefined, [`${wt}: last push not read: fatal: bad object`]]);
  rmSync(join(wt, ".git"), { recursive: true });
  expect(await found({ out: "a".repeat(40) })).toEqual([undefined, []]);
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
