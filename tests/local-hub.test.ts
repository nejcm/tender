import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hubFile } from "../src/db";
import { authenticate, join as redeem, newAgent, SESSION_LIFE } from "../src/hub/auth";
import { gate } from "../src/hub/gate";
import { claim, LEASE, propose, sweep } from "../src/hub/tasks";
import { localHub } from "../src/local";
import { NODE_DB, openNodeDb } from "../src/node/client";
import { call, say, task } from "../src/node/cli";
import { worker } from "../src/node/worker";
import { pass } from "../src/pass";
import { config, fakeIo, fakeTracker, noPr, raw, root, useTempRoot, windowsOut } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const PR = "https://github.com/acme/web/pull/1";
const ok = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" };

const single = (at = T0) => {
  const clock = { at };
  const now = () => clock.at;
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const repos = [{ name: "acme/web", path: join(root, "src-web"), baseBranch: "main", autoMerge: "all" }];
  const cfg = config({ workspaceRoot: ws, maxConcurrent: 4, repos, sources: [] });
  expect(cfg.node).toBeUndefined();
  const local = localHub(cfg, () => {}, { node: true, now });
  const live = { wins: [] as string[], opened: new Map<string, string>() };
  const gh = { pr: { number: 1, url: PR, state: "OPEN", isDraft: false, isCrossRepository: false, baseRefName: "main", baseRefOid: "f".repeat(40), headRefOid: "a".repeat(40), headRefName: "agent/T-1", mergeable: "MERGEABLE", additions: 3, deletions: 1, changedFiles: 1, statusCheckRollup: [ok], labels: [] } as Record<string, unknown>, merged: false };
  const node = fakeIo((a) => {
    if (a[1] === "pr" && a[2] === "view") return { out: JSON.stringify(gh.pr) };
    if (a[1] === "list-windows") return windowsOut(live.wins);
    if (a[1] === "list-panes") return { out: `%5 0 ${join(ws, "acme/web/T-1")}.sh\n` };
    if (a[1] === "pr" && a[2] === "list") return { out: JSON.stringify(live.opened.has(a[6]!) ? [{ url: live.opened.get(a[6]!), state: "OPEN" }] : []) };
    if (a[3] === "ls-remote" && a.at(-1)?.startsWith("refs/heads/agent/")) return { out: `${"a".repeat(40)}\t${a.at(-1)}\n` };
    if (a[1] === "api" && a[4]?.endsWith("/pulls")) {
      live.opened.set(a.find((x) => x.startsWith("head="))!.slice(5), PR);
      return { out: JSON.stringify({ html_url: PR }) };
    }
    return a[5] === "--quiet" ? { code: 1 } : noPr(a);
  });
  node.io.fetch = local.route(node.io.fetch);
  const run = { ...cfg, node: local.node };
  const f = fakeTracker({});
  let wk = worker(run, node.io, openNodeDb(join(ws, NODE_DB)));
  const once = async () => {
    await wk.tick();
    await pass(run, node.io, () => f.tr, "/tender", async () => "idle", wk);
  };
  // A new process: a fresh worker over the same node.db and tender.db.
  const restart = () => (wk = worker(run, node.io, openNodeDb(join(ws, NODE_DB))));
  const hubIo = fakeIo((a) =>
    a[1] === "pr" && a[2] === "view" ? { out: JSON.stringify(gh.merged ? { ...gh.pr, state: "MERGED", mergedAt: new Date(T0).toISOString() } : gh.pr) }
    : a[1] === "pr" && a[2] === "merge" ? void (gh.merged = true)
    : a[1] === "api" && a[2] === "--paginate" ? { out: JSON.stringify({ filename: "src/a.ts", status: "modified", additions: 3, deletions: 1 }) }
    : a[1] === "api" && a[2] === "graphql" ? { out: "[]" }
    : undefined);
  const owner = { fetch: local.route((() => Promise.reject(new Error("no network"))) as unknown as typeof fetch) };
  const cli = (sub: string, args: string[]) => task(owner, local.owner, sub, args, {});
  const row = () => local.db.query<{ state: string; paused: number }, []>("SELECT state, paused FROM tasks WHERE id = 1").get()!;
  const writePr = () => {
    mkdirSync(join(ws, "acme/web/T-1/.tender/run"), { recursive: true });
    writeFileSync(join(ws, "acme/web/T-1/.tender/run/pr.md"), "Native work\n\nDone.");
  };
  const starts = () => node.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" -n ")[1]!.split(" ")[0]);
  const tick = () => sweep(local.db, now());
  return { owner, clock, cfg, ws, local, live, node, f, gh, once, restart, tick, hubIo, round: () => gate(local.db, now, cfg, hubIo.io, () => undefined), cli, row, writePr, starts, pulls: () => node.cmds.filter((c) => c.includes("/pulls")) };
};

test("no node, no sources: tender task new, a run pass picks it up, reports it in review and the embedded gate merges it, with zero tracker calls", async () => {
  const h = single();
  expect(hubFile(h.cfg)).toBe(join(h.ws, "tender.db"));
  expect(existsSync(join(h.ws, "owner.token")) && existsSync(join(h.ws, "node.token"))).toBe(true);
  expect(await h.cli("new", ["acme/web", "Native work"])).toContain(`"id": "T-1"`);
  await h.once();
  expect(h.row().state).toBe("claimed");
  expect(h.starts()).toEqual(["acme/web/T-1"]);
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  expect(h.row().state).toBe("in_review");
  expect(h.pulls()).toHaveLength(1);
  expect(await h.round()).toBeGreaterThan(0);
  expect(h.row().state).toBe("done");
  expect(h.f.calls).toEqual([]);
});

test("park and unpark through tender task with the local owner token hold the task back and release it", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.cli("park", ["T-1"]);
  await h.once();
  expect(h.row()).toEqual({ state: "open", paused: 1 });
  expect(await h.cli("ls", [])).toContain("T-1\topen paused");
  await h.cli("unpark", ["T-1"]);
  await h.once();
  expect(h.row()).toEqual({ state: "claimed", paused: 0 });
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  await h.cli("park", ["T-1"]);
  await h.round();
  expect(h.row()).toEqual({ state: "in_review", paused: 1 });
  await h.cli("unpark", ["T-1"]);
  await h.round();
  expect(h.row().state).toBe("done");
});

test("a local run's start gates, and its feed follow brings a gate bounce and a tender msg to the session", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  h.gh.pr = { ...h.gh.pr, statusCheckRollup: [{ ...ok, conclusion: "FAILURE" }] };
  await say(h.owner, h.local.owner, "T-1", "status", "rebase on main first");
  const stop = h.local.start({ ...h.hubIo.io, fetch: h.local.route(h.hubIo.io.fetch) });
  try {
    const inbox = () => openNodeDb(join(h.ws, NODE_DB)).query<{ text: string }, []>("SELECT text FROM ticket_inbox").all().map((r) => r.text).join("\n");
    for (let i = 0; !inbox().includes("not merged"); i++) {
      if (i > 200) throw new Error(`no bounce in the inbox: ${inbox()}`);
      await Bun.sleep(10);
    }
    expect(inbox()).toContain("rebase on main first");
  } finally {
    stop();
  }
  // The failed check goes out as PR feedback first; the hub messages follow a pass behind it.
  await h.once();
  await h.once();
  const message = readFileSync(join(h.ws, "acme/web/T-1/.tender/run/message.md"), "utf8");
  expect(message).toContain(`kind="gate">not merged: 1 check(s) failed`);
  expect(message).toContain("rebase on main first");
});

test("a crash mid-session: the lease lapses, the sweeper orphans the task, and the restarted run takes it again", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  expect(h.row().state).toBe("claimed");
  h.clock.at += LEASE + 1;
  h.tick();
  expect(h.row().state).toBe("orphaned");
  // Down for good: with no heartbeat the sweeper requeues it after two more leases.
  h.clock.at += 2 * LEASE;
  h.tick();
  expect(h.row().state).toBe("orphaned");
  h.restart();
  await h.once();
  expect([h.row().state, h.starts()]).toEqual(["claimed", ["acme/web/T-1", "acme/web/T-1"]]);
});

test("a crash whose tmux session survived the lease: the restarted run stops it and takes the task again", async () => {
  const h = single();
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.clock.at += LEASE + 1;
  h.tick();
  expect(h.row().state).toBe("orphaned");
  h.restart();
  await h.once();
  // The lapsed lease stops the surviving session, as on any worker host down past a lease; its exit proof requeues the task.
  expect([h.row().state, h.node.logs.some((l) => l.startsWith("stopped acme/web/T-1: T-1 lease lost"))]).toEqual(["orphaned", true]);
  h.live.wins = [];
  await h.once();
  expect([h.row().state, h.starts()]).toEqual(["claimed", ["acme/web/T-1", "acme/web/T-1"]]);
});

test("a second start reuses the store and both tokens", async () => {
  const h = single();
  const tokens = () => [readFileSync(join(h.ws, "owner.token"), "utf8"), readFileSync(join(h.ws, "node.token"), "utf8")];
  const before = tokens();
  localHub(h.cfg, () => {}, { node: true, now: () => h.clock.at });
  expect(tokens()).toEqual(before);
});

test("tender task without a run mints only the owner token, so it never revokes a running run's node token", () => {
  const ws = join(root, "task-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], sources: [] });
  localHub(cfg, () => {});
  expect([existsSync(join(ws, "owner.token")), existsSync(join(ws, "node.token"))]).toEqual([true, false]);
});

test("the node token survives past SESSION_LIFE: the route re-mints it, and a caller holding the old one (the feed) gets the new one", async () => {
  const h = single();
  const old = readFileSync(h.local.node.tokenFile, "utf8").trim();
  h.clock.at += SESSION_LIFE.ttl + 1;
  expect(() => authenticate(h.local.db, h.clock.at, old)).toThrow("token unknown or expired");
  const io = { fetch: h.local.route((() => Promise.reject(new Error("no network"))) as unknown as typeof fetch) };
  expect(await call(io, h.local.node, "GET", "/v1/feed?wait=0", undefined, old)).toHaveProperty("events");
  const fresh = readFileSync(h.local.node.tokenFile, "utf8").trim();
  expect(fresh).not.toBe(old);
  expect(await call(io, h.local.node, "GET", "/v1/feed?wait=0", undefined, old)).toHaveProperty("events");
  expect(readFileSync(h.local.node.tokenFile, "utf8").trim()).toBe(fresh);
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  expect(h.row().state).toBe("claimed");
});

// The real CLI over the harness's workspace, with tmux, systemctl, codex and gh stubbed; tmux calls are logged.
const cli = (h: ReturnType<typeof single>) => {
  const file = join(root, "tender.json");
  writeFileSync(file, JSON.stringify(raw({ workspaceRoot: h.ws, maxConcurrent: 4, sources: [], defaults: { sandbox: "none" }, repos: [{ name: "acme/web", path: join(root, "src-web"), baseBranch: "main", autoMerge: "all" }] })));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const tmuxLog = join(root, "tmux.log");
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> ${tmuxLog}\nexit 0\n`, { mode: 0o755 });
  for (const b of ["systemctl", "codex"]) writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // tender's git refuses file:// remotes; the test's origin is a local bare repo.
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a; do shift; [ "$a" = protocol.file.allow=never ] && a=protocol.file.allow=always; set -- "$@" "$a"; done\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` };
  const run = (...argv: string[]) => {
    const p = Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), ...argv, "--config", file], { env });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  return { run, tmux: () => (existsSync(tmuxLog) ? readFileSync(tmuxLog, "utf8") : "") };
};

const inReview = async (h: ReturnType<typeof single>) => {
  await h.cli("new", ["acme/web", "Native work"]);
  await h.once();
  h.live.wins = ["acme/web/T-1"];
  h.writePr();
  await h.once();
  expect(h.row().state).toBe("in_review");
};

test("tender open on a local hub pauses the task, so the embedded gate holds the handed-off PR", async () => {
  const h = single(Date.now());
  await inReview(h);
  const r = cli(h).run("open", "T-1", "--tool", "t3");
  expect([r.code, r.err]).toEqual([0, expect.stringContaining("run `tender task unpark T-1` once its PR may merge")]);
  expect(existsSync(join(h.ws, "acme/web/T-1.handoff"))).toBe(true);
  h.clock.at = Date.now();
  await h.round();
  expect(h.row()).toEqual({ state: "in_review", paused: 1 });
}, 20_000);

test("tender resume on a local hub checks the hub's task first: a hand-off canceled meanwhile opens no window and keeps its marker", async () => {
  const h = single(Date.now());
  const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a]).exitCode).toBe(0);
  git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git("init", "-q", "-b", "main", join(root, "src-web"));
  git("-C", join(root, "src-web"), "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", join(root, "src-web"), "remote", "add", "origin", join(root, "origin.git"));
  git("-C", join(root, "src-web"), "push", "-q", "origin", "main");
  await inReview(h);
  const c = cli(h);
  expect(c.run("open", "T-1", "--tool", "t3").code).toBe(0);
  await h.cli("cancel", ["T-1"]);
  const r = c.run("resume", "T-1");
  expect(c.tmux()).not.toContain("new-window");
  expect(existsSync(join(h.ws, "acme/web/T-1.handoff"))).toBe(true);
  expect(r).toEqual({ code: 1, err: "T-1: its hub claim no longer holds or is unconfirmed, so no session started\n" });
}, 30_000);

test("a local hub given a GitHub App mints a claim's repo token through the route, as hub serve does", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const github = async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (path === "/repos/acme/web/installation") return Response.json({ id: 77 });
    if (path === "/app/installations/77/access_tokens") return Response.json({ token: "ghs_1", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  const ws = join(root, "app-ws");
  const cfg = config({ workspaceRoot: ws, repos: [{ name: "acme/web", path: join(root, "src-web") }], sources: [] });
  const local = localHub(cfg, () => {}, { app: { id: 123, key: privateKey, fetch: github } });
  const { agentId, token } = redeem(local.db, Date.now(), newAgent(local.db, Date.now(), "box"));
  const { task } = propose(local.db, Date.now(), agentId, { repo: "acme/web", title: "Native work" });
  const c = claim(local.db, Date.now(), agentId, task.id);
  const r = await local.route(fetch)(`http://tender.local/v1/tasks/T-${task.id}/github-token`, { method: "POST", headers: { authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ attempt_id: c.attemptId, fence: c.fence }) });
  expect([r.status, ((await r.json()) as { token: string }).token]).toEqual([200, "ghs_1"]);
});

test("tender run on a local hub reads hub.githubApp's key and refuses a bad one before opening the store", () => {
  const file = join(root, "tender.json");
  const ws = join(root, "bad-ws");
  writeFileSync(join(root, "app.pem"), "not a key\n");
  writeFileSync(file, JSON.stringify(raw({ workspaceRoot: ws, sources: [], hub: { githubApp: { id: 1, key: `file:${join(root, "app.pem")}` } }, repos: [{ name: "acme/web", path: join(root, "src-web") }] })));
  const p = Bun.spawnSync(["bun", resolve(import.meta.dir, "../tender.ts"), "run", "--config", file], { env: { ...process.env, HOME: root }, timeout: 10_000 });
  expect(p.exitCode).toBe(1);
  expect(existsSync(join(ws, "tender.db"))).toBe(false);
}, 15_000);
