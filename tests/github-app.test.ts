import { expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb } from "../src/db";
import { forgeOf } from "../src/forges";
import { appTokenFile } from "../src/forges/github";
import { openPr } from "../src/session/publish";
import { hub } from "../src/hub/api";
import { join as redeem, linkHuman, narrowed, newAgent, ownerToken } from "../src/hub/auth";
import type { GithubApp } from "../src/forges/github/app";
import { readBlockers } from "../src/hub/intake";
import type { Route } from "../src/hub/outbox";
import { cancel, claim, propose, release } from "../src/hub/tasks";
import { NODE_DB } from "../src/node/client";
import { APP_REFRESH_MS } from "../src/node/claim-files";
import { idle, pass } from "../src/pass";
import { resume } from "../src/session/launcher";
import type { Ticket } from "../src/types";
import { config, fakeIo, fakeTracker, noPr, root, ticket, useTempRoot, web, windowsOut, nodeStore, nodeWorker, tenderFixture } from "./helpers";

useTempRoot();

const T0 = Date.now();
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

// A fake GitHub: answers the installation lookup, mints numbered tokens living `life` ms, and knows user 42 as `alice`.
const fakeGithub = (life = 60 * 60_000) => {
  const calls: { method: string; path: string; auth: string; body?: any }[] = [];
  let n = 0;
  const fetch = async (r: Request) => {
    const path = new URL(r.url).pathname;
    calls.push({ method: r.method, path, auth: r.headers.get("authorization") ?? "", body: r.method === "POST" ? await r.json() : undefined });
    if (path === "/repos/acme/web/installation") return Response.json({ id: 77 });
    if (path === "/app/installations/77/access_tokens") return Response.json({ token: `ghs_${++n}`, expires_at: new Date(Date.now() + life).toISOString() }, { status: 201 });
    if (path === "/user/42") return Response.json({ login: "alice", id: 42 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { calls, fetch, mints: () => calls.filter((c) => c.path.endsWith("/access_tokens")).length };
};

const setup = (app?: Omit<GithubApp, "id" | "key">) => {
  const db = memoryDb();
  ownerToken(db, T0, "nejc");
  linkHuman(db, T0, "nejc", "github", "42", "owner");
  const route: Route = (s, id) => (s === "github" && id === "acme/web#1" ? { tracker: fakeTracker({}).tr, ticket: t1() } : undefined);
  const api = hub(db, Date.now, [], () => {}, { route, app: app && { id: 123, key: privateKey, ...app } });
  const { agentId, token } = redeem(db, T0, newAgent(db, T0, "box"));
  const { task } = propose(db, T0, agentId, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const mint = (h: { attempt_id: number; fence: number }) =>
    api.fetch(new Request(`http://hub/v1/tasks/T-${task.id}/github-token`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(h) })).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  return { db, api, agentId, token, task, mint, route };
};

test("the hub mints a token per claim for the claim's repo alone, push and PR rights only, with the task's human as co-author", async () => {
  const gh = fakeGithub();
  const h = setup({ fetch: gh.fetch });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  const got = await h.mint({ attempt_id: c.attemptId, fence: c.fence });
  expect(got).toEqual({ status: 200, body: { token: "ghs_1", expires_at: expect.any(String), co_author: "Co-authored-by: alice <42+alice@users.noreply.github.com>" } });
  const [lookup, mint, user] = gh.calls;
  expect([lookup!.path, mint!.path, user!.path]).toEqual(["/repos/acme/web/installation", "/app/installations/77/access_tokens", "/user/42"]);
  expect(mint!.body).toEqual({ repositories: ["web"], permissions: { contents: "write", pull_requests: "write" } });
  // The App JWT verifies with the App's public key and names it as issuer.
  const jwt = mint!.auth.replace(/^Bearer /, "");
  const [head, claims, sig] = jwt.split(".");
  expect(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, sig!, "base64url")).toBe(true);
  const body = JSON.parse(Buffer.from(claims!, "base64url").toString());
  expect(body.iss).toBe("123");
  expect(body.exp - body.iat).toBeLessThanOrEqual(600);
  expect(user!.auth).toBe("Bearer ghs_1");
  // Never stored for replay, and the key never leaves the hub.
  expect(h.db.query("SELECT body FROM idempotency WHERE body LIKE '%ghs_%'").all()).toEqual([]);
  expect(JSON.stringify(got.body)).not.toContain("PRIVATE KEY");
  expect((await h.mint({ attempt_id: c.attemptId, fence: c.fence })).body.token).toBe("ghs_2");
});

test("a repo GitHub answers for under another name gets no token", async () => {
  const asked: string[] = [];
  const h = setup({
    fetch: async (r) => {
      asked.push(new URL(r.url).pathname);
      return r.redirect === "manual" ? Response.json({ message: "Moved Permanently" }, { status: 301, headers: { location: "https://api.github.com/repositories/9/installation" } }) : Response.json({ id: 77 });
    },
  });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  expect(await h.mint({ attempt_id: c.attemptId, fence: c.fence })).toEqual({ status: 502, body: { error: "github_failed", message: "GitHub GET /repos/acme/web/installation: 301 Moved Permanently (the repo was renamed or moved: put its new name in the config)" } });
  expect(asked).toEqual(["/repos/acme/web/installation"]);
});

test("an interactive token's claim gets no App token, and GitHub is not asked", async () => {
  const gh = fakeGithub();
  const h = setup({ fetch: gh.fetch });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  h.db.run("UPDATE tokens SET scopes = ? WHERE identity_id = ?", [JSON.stringify(narrowed({ interactive: true })), h.agentId]);
  expect(await h.mint({ attempt_id: c.attemptId, fence: c.fence })).toEqual({ status: 404, body: { error: "not_configured", message: "an interactive token gets no App token; use your own gh login" } });
  expect(gh.calls).toEqual([]);
});

test("a stale fence is refused before GitHub is asked; a human with no linked GitHub user gets no trailer", async () => {
  const gh = fakeGithub();
  const h = setup({ fetch: gh.fetch });
  h.db.run("DELETE FROM external_identities");
  const old = claim(h.db, Date.now(), h.agentId, h.task.id);
  release(h.db, Date.now(), h.agentId, { taskId: h.task.id, attemptId: old.attemptId, fence: old.fence, reason: "test" });
  const now = claim(h.db, Date.now(), h.agentId, h.task.id);
  expect(await h.mint({ attempt_id: old.attemptId, fence: old.fence })).toEqual({ status: 409, body: { error: "fence_stale", message: expect.any(String) } });
  expect(gh.calls).toEqual([]);
  expect((await h.mint({ attempt_id: now.attemptId, fence: now.fence })).body).toEqual({ token: "ghs_1", expires_at: expect.any(String) });
});

test("a hub with no App answers not_configured, even to a stale fence, so a node falls back instead of failing closed", async () => {
  const h = setup();
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  expect(await h.mint({ attempt_id: c.attemptId, fence: c.fence })).toEqual({ status: 404, body: { error: "not_configured", message: expect.any(String) } });
  expect(await h.mint({ attempt_id: c.attemptId, fence: c.fence + 1 })).toEqual({ status: 404, body: { error: "not_configured", message: expect.any(String) } });
});

test("a developer session's claim gets no App token, before GitHub is asked", async () => {
  const gh = fakeGithub();
  const h = setup({ fetch: gh.fetch });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id, { session: true });
  expect(await h.mint({ attempt_id: c.attemptId, fence: c.fence })).toEqual({ status: 403, body: { error: "forbidden", message: expect.any(String) } });
  expect(gh.calls).toEqual([]);
});

const t1 = (): Ticket => ({ ...ticket(1), externalId: "acme/web#1" });

const node = (app?: Omit<GithubApp, "id" | "key">, name = "a", commitAuthor = "host", sandbox = "nono") => {
  const h = setup(app);
  const ws = join(root, name);
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "token"), h.token);
  const cfg = config({ workspaceRoot: ws, defaults: { sandbox, commitAuthor }, runner: { hub: "http://hub", token: `file:${join(ws, "token")}` } });
  const live = { wins: [] as string[] };
  const f = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(live.wins) : a[5] === "--quiet" ? { code: 1 } : noPr(a)));
  f.io.fetch = ((r: Request) => h.api.fetch(r)) as typeof fetch;
  const w = nodeWorker({ ...cfg, node: cfg.node! }, f.io, nodeStore(join(ws, NODE_DB)));
  const dir = join(ws, "acme", "web");
  return { ...h, ...f, cfg, w, live, dir, file: appTokenFile(dir, "gh-1"), run: async () => (await readBlockers(h.db, Date.now, h.route, () => {}), pass(cfg, f.io, w, tenderFixture())) };
};

test("on a fresh workspace a worker's first start writes its claim's App token beside the clone (mode 600) and a co-author hook into it", async () => {
  const gh = fakeGithub();
  const n = node({ fetch: gh.fetch }, "a", "agent");
  expect(existsSync(n.dir)).toBe(false);
  await n.run();
  expect(n.cmds.filter((c) => c.startsWith("tmux new-window"))).toHaveLength(1);
  expect(readFileSync(n.file, "utf8")).toBe("ghs_1");
  expect(statSync(n.file).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(n.dir, "gh-1", ".git", "hooks", "prepare-commit-msg"), "utf8")).toContain("--trailer 'Co-authored-by: alice <42+alice@users.noreply.github.com>'");
});

test("with commitAuthor host a start still writes the App token but no co-author hook", async () => {
  const gh = fakeGithub();
  const n = node({ fetch: gh.fetch });
  await n.run();
  expect(readFileSync(n.file, "utf8")).toBe("ghs_1");
  expect(existsSync(join(n.dir, "gh-1", ".git", "hooks", "prepare-commit-msg"))).toBe(false);
  expect(existsSync(join(n.dir, "gh-1", ".git", "hooks", "pre-push"))).toBe(true);
});

test("a live session's App token is minted again before it expires, and not while it has long to live", async () => {
  const gh = fakeGithub(APP_REFRESH_MS + 5 * 60_000);
  const n = node({ fetch: gh.fetch });
  await n.run();
  n.live.wins = ["acme/web/gh-1"];
  await n.w.tick();
  expect(gh.mints()).toBe(1);
  // A shorter-lived token instead of a moved clock, which the hub's lease also reads.
  const short = fakeGithub(APP_REFRESH_MS - 60_000);
  const late = node({ fetch: short.fetch }, "b");
  await late.run();
  late.live.wins = ["acme/web/gh-1"];
  await late.w.tick();
  expect(short.mints()).toBe(2);
  expect(readFileSync(late.file, "utf8")).toBe("ghs_2");
});

test("a remote hub with no App grants a runner's claim, whose session starts on the host's gh login: its token file says `host`, over one left by an earlier claim", async () => {
  const n = node();
  mkdirSync(n.dir, { recursive: true });
  writeFileSync(n.file, "");
  await n.run();
  expect(n.cmds.filter((c) => c.startsWith("tmux new-window"))).toHaveLength(1);
  expect([readFileSync(n.file, "utf8"), statSync(n.file).mode & 0o777]).toEqual(["host", 0o600]);
  n.live.wins = ["acme/web/gh-1"];
  await n.w.tick();
  expect(readFileSync(n.file, "utf8")).toBe("host");
  expect(n.db.query("SELECT state, claimed_by FROM tasks WHERE id = 1").get()).toMatchObject({ claimed_by: n.agentId });
});

// The hub as restarted without `hub.githubApp`.
const dropApp = (n: ReturnType<typeof node>) => {
  const real = n.io.fetch;
  n.io.fetch = ((r: Request) => (r.url.endsWith("/github-token") ? Promise.resolve(Response.json({ error: "not_configured", message: "no App" }, { status: 404 })) : real(r))) as typeof fetch;
};

test("a hub that loses its App never moves a running session to the host's gh login: its token file stays, and the failed refresh is logged once", async () => {
  const n = node({ fetch: fakeGithub(APP_REFRESH_MS - 60_000).fetch });
  await n.run();
  n.live.wins = ["acme/web/gh-1"];
  dropApp(n);
  await n.w.tick();
  await n.w.fresh("acme/web", "gh-1");
  expect(readFileSync(n.file, "utf8")).toBe("ghs_1");
  expect(n.logs.filter((l) => l.includes("no GitHub App any more"))).toHaveLength(1);
});

const resuming = (n: ReturnType<typeof node>) => resume(n.cfg, n.io, { key: "acme/web", id: "gh-1" }, tenderFixture(), (open) => n.w.resumed("acme/web", "gh-1", open), () => n.w.seated("acme/web", "gh-1"));

test("a resume mints one App token, a lapsed lease revived on the way, and one whose claim was canceled opens no session and marks the claim lost, on either sandbox", async () => {
  for (const sandbox of ["nono", "none"]) {
    const start = async (name: string) => {
      const gh = fakeGithub();
      const n = node({ fetch: gh.fetch }, `${sandbox}-${name}`, "host", sandbox);
      await n.run();
      writeFileSync(join(n.dir, "gh-1.handoff"), "claude\n");
      return { gh, n, starts: () => n.cmds.filter((c) => c.startsWith("tmux new-window")).length };
    };
    const lapsed = await start("lapsed");
    lapsed.n.db.run("UPDATE tasks SET lease_expires_at = ?", [Date.now() - 1]);
    await resuming(lapsed.n);
    expect([lapsed.starts(), lapsed.gh.mints(), readFileSync(lapsed.n.file, "utf8")]).toEqual([2, 2, "ghs_2"]);

    const gone = await start("gone");
    cancel(gone.n.db, Date.now(), 1, gone.n.task.id);
    await expect(resuming(gone.n)).rejects.toThrow("hub claim no longer holds");
    expect([gone.starts(), gone.n.w.mine("acme/web", "gh-1"), readFileSync(gone.n.file, "utf8")]).toEqual([1, false, ""]);
  }
});

test("a resume on sandbox none settles the App token before it builds the session's script: an emptied file is minted again, and one from a hub that lost its App becomes `host`", async () => {
  for (const [name, lost] of [["emptied", false], ["lost", true]] as const) {
    const n = node({ fetch: fakeGithub().fetch }, name, "host", "none");
    await n.run();
    writeFileSync(join(n.dir, "gh-1.handoff"), "claude\n");
    if (lost) dropApp(n);
    else writeFileSync(n.file, "");
    await resuming(n);
    expect(n.cmds.filter((c) => c.startsWith("tmux new-window"))).toHaveLength(2);
    expect([readFileSync(n.file, "utf8"), readFileSync(join(n.dir, "gh-1.sh"), "utf8").includes("GIT_CONFIG_COUNT")]).toEqual([lost ? "host" : "ghs_2", !lost]);
  }
});

test("a refused claim is logged once per pass, however many pulls between passes it answers", async () => {
  const n = node();
  const real = n.io.fetch;
  n.io.fetch = ((r: Request) => (r.url.includes("/v1/claim-next") ? Promise.resolve(Response.json({ error: "paused", message: "no" }, { status: 409 })) : real(r))) as typeof fetch;
  await n.run();
  await idle(n.cfg, n.io, n.w, 0, tenderFixture());
  await idle(n.cfg, n.io, n.w, 0, tenderFixture());
  await n.run();
  expect(n.logs.filter((l) => l.startsWith("not claimed: hub: paused:"))).toHaveLength(2);
});

const prIo = () => {
  const envs: (string | undefined)[] = [];
  const f = fakeIo((a) => (a[3] === "ls-remote" ? { out: `${"b".repeat(40)}\trefs/heads/agent/gh-1\n` } : a[1] === "api" && a[4] === "repos/acme/web/pulls" ? { out: JSON.stringify({ number: 7, html_url: "https://github.com/acme/web/pull/7" }) } : noPr(a)));
  const run = f.io.run;
  f.io.run = (argv, cwd, secs, opts) => (argv.includes("repos/acme/web/pulls") && envs.push(opts?.env?.GH_TOKEN), run(argv, cwd, secs, opts));
  return { ...f, envs };
};

test("tender opens the PR with GH_TOKEN set to the claim's App token, the shared login when its file says `host`, and refuses an emptied or missing one", async () => {
  const dir = join(root, "acme/web");
  mkdirSync(join(dir, "gh-1", ".tender/run"), { recursive: true });
  const t = { ...ticket(1), repo: "acme/web" };
  const c = config();
  writeFileSync(join(dir, "gh-1", ".tender/run/pr.md"), "feat: one\n");
  writeFileSync(appTokenFile(dir, "gh-1"), "ghs_app");
  const a = prIo();
  await openPr(web(c), t, a.io, dir);
  expect(a.envs).toEqual(["ghs_app"]);
  writeFileSync(join(dir, "gh-1", ".tender/run/pr.md"), "feat: two\n");
  writeFileSync(appTokenFile(dir, "gh-1"), "");
  await expect(openPr(web(c), t, prIo().io, dir)).rejects.toThrow("refused this claim a GitHub token");
  rmSync(appTokenFile(dir, "gh-1"));
  await expect(openPr(web(c), t, prIo().io, dir)).rejects.toThrow(/gh-1\.ghtoken is missing.*`tender runner open gh-1` and then `tender runner resume gh-1`/);
  writeFileSync(appTokenFile(dir, "gh-1"), "host");
  const b = prIo();
  await openPr(web(c), t, b.io, dir);
  expect(b.envs).toEqual([undefined]);
});

// What the claim's token file makes each reader use: the seven nono captures, the PR open and a none lane's git.
const readers = async (content: string | undefined) => {
  const dir = mkdtempSync(join(root, "file-"));
  const wt = join(dir, "gh-1");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\necho HOSTLOGIN\n", { mode: 0o755 });
  if (content !== undefined) writeFileSync(appTokenFile(dir, "gh-1"), content);
  const env = { ...forgeOf().sessionEnv(wt, true), PATH: `${join(dir, "bin")}:/usr/bin:/bin` };
  const used: Record<string, string> = {};
  for (const a of ["claude", "codex", "antigravity", "push"])
    for (const [k, c] of Object.entries<{ command: string[] }>(JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")).credential_capture)) {
      const r = Bun.spawnSync(c.command, { env, stderr: "ignore" });
      used[`${a} ${k}`] = r.exitCode ? "refused" : r.stdout.toString().trim().replace(/^x-access-token:/, "");
    }
  const f = prIo();
  used.pr = await forgeOf().openPr(f.io, dir, { repo: "acme/web", id: "gh-1", base: "main", title: "t", body: "b" }).then(() => f.envs[0] ?? "HOSTLOGIN", () => "refused");
  try {
    const none = forgeOf().sessionEnv(wt, false);
    const p = Bun.spawnSync(["git", "-c", "credential.helper=!echo username=x; echo password=HOSTLOGIN; true", "credential", "fill"], { env: { PATH: process.env.PATH!, HOME: dir, GIT_TERMINAL_PROMPT: "0", ...none }, stdin: Buffer.from("protocol=https\nhost=github.com\n\n"), stderr: "ignore" });
    used.none = /^password=(.*)$/m.exec(p.stdout.toString())?.[1] ?? "refused";
  } catch {
    used.none = "refused";
  }
  return used;
};

test("every reader of a claim's token file takes the same meaning from it, and only `host` means the host's login", async () => {
  for (const [content, want] of [["ghs_app", "ghs_app"], ["ghs_app\n", "ghs_app"], ["host", "HOSTLOGIN"], ["host\n", "HOSTLOGIN"], ["", "refused"], [undefined, "refused"], ["\n", "refused"], ["  ", "refused"], ["host ", "refused"], ["ghs_a b", "refused"]] as const) {
    const used = await readers(content);
    expect([content, Object.keys(used).length, [...new Set(Object.values(used))]]).toEqual([content, 9, [want]]);
  }
});

test("every capture profile reads the claim's token file, and caches it for less than a refresh", () => {
  for (const [a, keys] of [["claude", ["github", "github_git"]], ["codex", ["github", "github_git"]], ["antigravity", ["github", "github_git"]], ["push", ["github_git"]]] as const) {
    const p = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")).credential_capture;
    for (const k of keys) {
      expect(p[k].cache_ttl_secs).toBeLessThan(APP_REFRESH_MS / 1000);
      expect(p[k].command.join(" ")).toContain('"${GH_CONFIG_DIR:?}token"');
      expect(p[k].command.join(" ")).toContain("env -u GH_CONFIG_DIR gh auth token");
    }
  }
});

test("the capture reads the file the worker writes, under the GH_CONFIG_DIR the launcher exports, and fails closed on an emptied one", () => {
  const dir = join(root, "couple");
  const file = appTokenFile(dir, "gh-1");
  mkdirSync(dir, { recursive: true });
  // The launcher's export, pinned byte for byte in pass.test.ts.
  const env = { GH_CONFIG_DIR: `${join(dir, "gh-1")}.gh`, PATH: "/usr/bin:/bin" };
  const capture = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", "tender-claude.json"), "utf8")).credential_capture.github.command;
  const run = () => Bun.spawnSync(capture, { env });
  writeFileSync(file, "ghs_9");
  expect(run().stdout.toString()).toBe("ghs_9");
  writeFileSync(file, "");
  expect(run().exitCode).not.toBe(0);
});

test("with a `host` file the capture runs gh without the session's GH_CONFIG_DIR, so a plaintext hosts.yml login is found", () => {
  const dir = join(root, "plaintext");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf %s "${GH_CONFIG_DIR-unset}"\n', { mode: 0o755 });
  writeFileSync(appTokenFile(dir, "gh-1"), "host");
  const env = { GH_CONFIG_DIR: `${join(dir, "gh-1")}.gh`, PATH: `${bin}:/usr/bin:/bin` };
  for (const [a, k, want] of [["claude", "github", "unset"], ["claude", "github_git", "x-access-token:unset"], ["codex", "github", "unset"], ["codex", "github_git", "x-access-token:unset"], ["antigravity", "github", "unset"], ["antigravity", "github_git", "x-access-token:unset"], ["push", "github_git", "x-access-token:unset"]]) {
    const capture = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")).credential_capture[k].command;
    expect(Bun.spawnSync(capture, { env }).stdout.toString()).toBe(want);
  }
});

test("every capture leaves the directory nono was started from before it looks up gh", () => {
  const dir = join(root, "clone");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\npwd\n", { mode: 0o755 });
  writeFileSync(appTokenFile(dir, "gh-1"), "host");
  for (const a of ["claude", "codex", "antigravity", "push"]) {
    const captures = JSON.parse(readFileSync(join(import.meta.dir, "..", "nono", `tender-${a}.json`), "utf8")).credential_capture;
    for (const c of Object.values<{ command: string[] }>(captures)) expect(Bun.spawnSync(c.command, { cwd: dir, env: { GH_CONFIG_DIR: `${join(dir, "gh-1")}.gh`, PATH: `${bin}:/usr/bin:/bin` } }).stdout.toString().trim()).toMatch(/^(x-access-token:)?\/$/);
  }
});

test("a GitHub token minted while its claimant's token is revoked is not returned", async () => {
  const gh = fakeGithub();
  let h: ReturnType<typeof setup>;
  h = setup({ fetch: (r) => (h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = ?", [T0, h.agentId]), gh.fetch(r)) });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  const got = await h.mint({ attempt_id: c.attemptId, fence: c.fence });
  expect([got.status, got.body.error, got.body.token]).toEqual([401, "token_revoked", undefined]);
  expect(gh.mints()).toBe(1);
});

test("a GitHub token minted while its attempt lost its standing is not returned", async () => {
  const gh = fakeGithub();
  let h: ReturnType<typeof setup>;
  h = setup({ fetch: (r) => (h.db.run("UPDATE tasks SET fence = fence + 1 WHERE id = ?", [h.task.id]), gh.fetch(r)) });
  const c = claim(h.db, Date.now(), h.agentId, h.task.id);
  const got = await h.mint({ attempt_id: c.attemptId, fence: c.fence });
  expect([got.status, got.body.error, got.body.token]).toEqual([409, "fence_stale", undefined]);
});
