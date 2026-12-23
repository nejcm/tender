import { expect, setSystemTime, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoDir } from "../src/config/config";
import { claim, LEASE, propose, report } from "../src/hub/tasks";
import { idle } from "../src/pass";
import { launcher } from "../src/session/launcher";
import { INTAKE_KIND } from "../src/protocol";
import { BARE, config, FAKE_TOKEN, fakeIo, fakeTracker, hubPass, hubTracker, noPr, root, ticket, useTempRoot, tenderFixture, web } from "./helpers";
import { nodeSetup, T0, t1 } from "./lifecycle";

useTempRoot();

test("a claim whose answer was lost, then canceled by a human, is not replayed and starts no session", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.drop = "/claim-next";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).toBe("claimed");
  expect((await h.send(h.owner, "/v1/tasks/T-1/cancel")).status).toBe(200);
  a.live.drop = "";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), a.rows(), h.state()]).toEqual([0, [], "canceled"]);
  expect(existsSync(join(repoDir(a.cfg, "acme/web"), "gh-1"))).toBe(false);
});

test("a start that outlives its lease starts no session, and the next node's claim runs alone", async () => {
  const h = nodeSetup();
  const [a, b] = [h.node("a"), h.node("b")];
  a.live.onClone = async () => {
    a.live.onClone = undefined;
    h.step(LEASE + 1);
    h.sweep();
    await a.w.tick();
    expect(a.rows().map((r) => r.state)).toEqual(["lost"]);
    await b.run(fakeTracker({ ready: [t1()] }).tr);
  };
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), b.starts()]).toEqual([0, 1]);
  expect(h.db.query<{ fence: number; claimed_by: number }, []>("SELECT fence, claimed_by FROM tasks").get()).toMatchObject({ fence: 2 });
  expect(b.rows().map((r) => r.state)).toEqual(["held"]);
});

test("hub tasks with a priority start first, then the rest oldest first", async () => {
  const h = nodeSetup();
  const native = () => propose(h.db, T0, 1, { repo: "acme/web", title: "native" }).task.id;
  native();
  propose(h.db, T0, 1, { repo: "acme/web", title: "Fix thing 3", refs: [{ system: "github", externalId: "acme/web#3", kind: "ticket" }] });
  native();
  h.db.run("UPDATE tasks SET priority = 2 WHERE id = 3");
  const a = h.node("a");
  a.cfg.maxConcurrent = 9;
  await a.run(fakeTracker({}).tr);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6])).toEqual(["acme/web/gh-3", "acme/web/gh-1", "acme/web/T-2", "acme/web/T-4"]);
});

// The bodies of the node's claim-next calls.
const pulls = (a: { io: { fetch: typeof fetch } }) => {
  const sent: object[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => (new URL(r.url).pathname.endsWith("/claim-next") && sent.push(await r.clone().json()), fetch0(r))) as typeof fetch;
  return sent;
};

test("a pass pulls its free slots in one claim-next and starts a session per grant; tasks waiting on an open task cost nothing", async () => {
  const h = nodeSetup();
  const blocker = propose(h.db, T0, 1, { repo: "acme/other", title: "blocker" }).task.id;
  for (let i = 0; i < 130; i++) propose(h.db, T0, 1, { repo: "acme/web", title: `waits ${i}`, needs: [blocker] });
  const ready = propose(h.db, T0, 1, { repo: "acme/web", title: "native" }).task.id;
  const a = h.node("a");
  a.cfg.maxConcurrent = 3;
  const sent = pulls(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent).toEqual([{ max: 3, repos: ["acme/web"], intake: true, skip: [] }]);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6])).toEqual(["acme/web/gh-1", `acme/web/T-${ready}`]);
});

test("a grant the host cannot start is given back at once with no orphaning, skipped for the pass, and the next task starts", async () => {
  const h = nodeSetup();
  const next = propose(h.db, T0, 1, { repo: "acme/web", title: "native" }).task.id;
  const a = h.node("a");
  a.cfg.maxConcurrent = 2;
  a.live.wins = ["acme/web/gh-1"];
  const sent = pulls(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent).toEqual([{ max: 1, repos: ["acme/web"], intake: true, skip: [] }, { max: 1, repos: ["acme/web"], intake: true, skip: ["T-1"] }]);
  expect([h.state(), h.count("task.released"), h.count("task.requeued"), a.rows()]).toEqual(["open", 1, 0, [{ attempt_id: 2, fence: 1, state: "held" }]]);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6])).toEqual([`acme/web/T-${next}`]);
});

test("a repo at its own maxConcurrent gets no session from the pull, only its intake work, so another repo's task starts", async () => {
  const h = nodeSetup();
  const api = propose(h.db, T0, 1, { repo: "acme/api", title: "api" }).task.id;
  const web = propose(h.db, T0, 1, { repo: "acme/web", title: "web" }).task.id;
  const judge = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "nobody", model: "m", prompt: "p" }), kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" }).task.id;
  const a = h.node("a");
  a.cfg.repos["acme/api"] = { ...a.cfg.repos["acme/web"]!, key: "acme/api" };
  a.cfg.repos["acme/web"]!.maxConcurrent = 1;
  a.cfg.maxConcurrent = 4;
  a.live.wins = ["acme/web/gh-9"];
  const sent = pulls(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent[0]).toEqual({ max: 3, repos: ["acme/web", "acme/api"], limits: { "acme/web": 0 }, intake: true, skip: [] });
  expect([a.cmds.some((c) => c.includes(`acme/api/T-${api}`)), h.state()]).toEqual([true, "open"]);
  const state = (id: number) => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  for (let i = 0; i < 100 && state(judge) !== "done"; i++) await Bun.sleep(1);
  expect([state(judge), state(web)]).toEqual(["done", "open"]);
});

test("under the review cap a pass pulls only intake work and feedback rounds, the same for an unsandboxed repo", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.cfg.maxInReview = 0;
  const sent = pulls(a);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent).toEqual([{ max: 2, repos: ["acme/web"], review_full: ["acme/web"], intake: true, skip: [] }]);
  expect([a.starts(), h.state()]).toEqual([0, "open"]);
  a.cfg.repos["acme/web"]!.sandbox = "none";
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent.at(-1)).toEqual({ max: 2, repos: ["acme/web"], review_full: ["acme/web"], intake: true, skip: [] });
  expect([a.starts(), h.state()]).toEqual([0, "open"]);
  a.cfg.maxInReview = undefined;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(sent.at(-1)).toEqual({ max: 2, repos: ["acme/web"], intake: true, skip: [] });
});

const NIGHT = { opens: "22:00", closes: "07:00", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], timezone: "UTC" };
const DAY_TIME = Date.UTC(2026, 11, 23, 12);
const NIGHT_TIME = Date.UTC(2026, 11, 23, 22);
const taskState = (h: ReturnType<typeof nodeSetup>, id: number) => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
const windowsOf = (a: { cmds: string[] }) => a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6]);

test("outside the start window a pass starts feedback rounds and intake runs but no new task; at the open the next pass starts it", async () => {
  const h = nodeSetup();
  const round = propose(h.db, T0, 1, { repo: "acme/web", title: "round" }).task.id;
  h.db.run("UPDATE tasks SET feedback = 'fix the test' WHERE id = ?", [round]);
  const judge = propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "nobody", model: "m", prompt: "p" }), kind: INTAKE_KIND, dedupeKey: "intake:judge:x@1" }).task.id;
  const a = h.node("a");
  a.cfg.maxConcurrent = 4;
  a.cfg.startWindow = NIGHT;
  const sent = pulls(a);
  try {
    setSystemTime(DAY_TIME);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect(sent[0]).toEqual({ max: 4, repos: ["acme/web"], review_full: ["acme/web"], intake: true, skip: [] });
    expect([windowsOf(a), h.state()]).toEqual([[`acme/web/T-${round}`], "open"]);
    for (let i = 0; i < 100 && taskState(h, judge) !== "done"; i++) await Bun.sleep(1);
    expect(taskState(h, judge)).toBe("done");
    a.live.wins = [`acme/web/T-${round}`];
    setSystemTime(NIGHT_TIME);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect(sent.at(-1)).toEqual({ max: 3, repos: ["acme/web"], intake: true, skip: [] });
    expect(windowsOf(a)).toEqual([`acme/web/T-${round}`, "acme/web/gh-1"]);
  } finally {
    setSystemTime();
  }
});

test("outside the start window every repo below its own cap is review_full, and a full one keeps its intake", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  for (const key of ["acme/api", "acme/cli"]) a.cfg.repos[key] = { ...a.cfg.repos["acme/web"]!, key };
  a.cfg.repos["acme/cli"]!.maxConcurrent = 1;
  a.cfg.maxConcurrent = 4;
  a.cfg.startWindow = NIGHT;
  a.live.wins = ["acme/cli/gh-9"];
  const sent = pulls(a);
  try {
    setSystemTime(DAY_TIME);
    await a.run(fakeTracker({ ready: [t1()] }).tr);
    expect(sent).toEqual([{ max: 3, repos: ["acme/web", "acme/api", "acme/cli"], limits: { "acme/cli": 0 }, review_full: ["acme/web", "acme/api"], intake: true, skip: [] }]);
  } finally {
    setSystemTime();
  }
});

test("a new task granted after the start window closed is given back and not started; a feedback round granted then starts", async () => {
  const h = nodeSetup();
  h.db.run("UPDATE tasks SET state = 'canceled'");
  const work = propose(h.db, T0, 1, { repo: "acme/web", title: "new" }).task.id;
  const round = propose(h.db, T0, 1, { repo: "acme/web", title: "round" }).task.id;
  h.db.run("UPDATE tasks SET feedback = 'fix the test' WHERE id = ?", [round]);
  const a = h.node("a");
  a.cfg.maxConcurrent = 3;
  a.cfg.startWindow = NIGHT;
  const sent = pulls(a);
  try {
    setSystemTime(NIGHT_TIME);
    await idle(a.cfg, a.io, a.w, 0, tenderFixture(), (f) => (setSystemTime(DAY_TIME), f()));
    expect(sent).toEqual([{ max: 3, repos: ["acme/web"], intake: true, skip: [] }]);
    expect([windowsOf(a), taskState(h, work), h.count("task.released")]).toEqual([[`acme/web/T-${round}`], "open", 1]);
    expect(a.logs.filter((l) => l.includes("gave back"))).toEqual([`[tender] gave back T-${work}: outside the start window`]);
  } finally {
    setSystemTime();
  }
});

test("a dry run outside the start window logs no start; inside it logs one", async () => {
  const cfg = { ...config(), startWindow: NIGHT };
  const starts = async (at: number) => {
    const { io, logs } = fakeIo(noPr, true);
    const { tr } = hubTracker({ ready: [ticket(1)] });
    setSystemTime(at);
    await hubPass(cfg, io, () => tr, tenderFixture());
    return logs.filter((l) => l.includes("dry: tmux new-window")).length;
  };
  try {
    expect([await starts(DAY_TIME), await starts(NIGHT_TIME)]).toEqual([0, 1]);
  } finally {
    setSystemTime();
  }
});

test("between passes the poll ends when the start window opens or closes, after 1 s at the least", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const waits: unknown[] = [];
  const w = { ...a.w, next: async (o: { wait?: number }) => (waits.push(o.wait), []), refusedToken: () => "token_revoked" as const };
  const poll = async (at: number) => (setSystemTime(at), await idle(a.cfg, a.io, w, 25, tenderFixture()));
  try {
    await poll(NIGHT_TIME - 10_000);
    a.cfg.startWindow = NIGHT;
    for (const before of [60_000, 10_000, 200]) await poll(NIGHT_TIME - before);
    await poll(NIGHT_TIME + 9 * 3_600_000 - 5_000);
    expect(waits).toEqual([25, 25, 10, 1, 5]);
  } finally {
    setSystemTime();
  }
});

test("between passes the runner waits on claim-next and starts a task within a second of it opening", async () => {
  const h = nodeSetup();
  h.db.run("UPDATE tasks SET state = 'canceled'");
  const a = h.node("a");
  const waiting = idle(a.cfg, a.io, a.w, 5, tenderFixture());
  await Bun.sleep(20);
  const opened = Date.now();
  expect((await h.send(h.owner, "/v1/tasks/propose", { repo: "acme/web", title: "new" })).status).toBe(200);
  await waiting;
  expect(Date.now() - opened).toBeLessThan(1000);
  expect(a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6])).toEqual(["acme/web/T-2"]);
});

test("a pull refused for the write rate starts nothing and ends the pass's pulls", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const sent: string[] = [];
  const fetch0 = a.io.fetch;
  a.io.fetch = (async (r: Request) => {
    if (!r.url.endsWith("/claim-next")) return fetch0(r);
    sent.push(r.url);
    return Response.json({ error: "rate_limited", message: "more than 120 writes a minute" }, { status: 429 });
  }) as typeof fetch;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([sent.length, a.starts()]).toEqual([1, 0]);
});

test("maxInReview counts only this node's hub tasks in review", async () => {
  const h = nodeSetup();
  const other = propose(h.db, T0, 1, { repo: "acme/web", title: "theirs" }).task.id;
  const b = h.node("b");
  const bId = h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'b'").get()!.id;
  const c = claim(h.db, T0, bId, other);
  report(h.db, T0, bId, { taskId: other, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/9" });
  void b;
  const a = h.node("a");
  a.cfg.maxInReview = 1;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(a.starts()).toBe(1);
});

test("maxInReview counts the node's sessions still on their way to a PR, in a pass and the next", async () => {
  const h = nodeSetup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "second" });
  const a = h.node("a");
  a.cfg.maxInReview = 1;
  const windows = () => a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6]);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(windows()).toEqual(["acme/web/gh-1"]);
  a.live.wins = ["acme/web/gh-1"];
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(windows()).toEqual(["acme/web/gh-1"]);
});

test("a grant for a repo exactly at its own maxInReview is given back", async () => {
  const h = nodeSetup();
  const second = propose(h.db, T0, 1, { repo: "acme/web", title: "second" }).task.id;
  const a = h.node("a");
  a.cfg.repos["acme/web"]!.maxInReview = 1;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.db.query("SELECT state FROM tasks WHERE id = ?").get(second)]).toEqual([1, { state: "open" }]);
});

test("maxInReview does not count a claim the node released or whose session died", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.cfg.maxInReview = 1;
  const windows = () => a.cmds.filter((c) => c.startsWith("tmux new-window")).map((c) => c.split(" ")[6]);
  const github = a.w.github;
  a.w.github = async () => {
    throw new Error("app down");
  };
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([windows(), h.state()]).toEqual([[], "open"]);
  a.w.github = github;
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(windows()).toEqual(["acme/web/gh-1"]);
  h.step(1000);
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(h.state()).not.toBe("working");
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect(windows()).toEqual(["acme/web/gh-1", "acme/web/gh-1"]);
});

test("a start that throws before its claim is held gives the grant back", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.w.hold = async () => {
    throw new Error("disk full");
  };
  await a.run(fakeTracker({ ready: [t1()] }).tr);
  expect([a.starts(), h.state(), h.count("task.released"), a.logs.some((l) => l.includes("gave back T-1: start failed: disk full"))]).toEqual([0, "open", 1, true]);
});

test("between passes a grant the host cannot start is given back once, then passed over, and the wait is slept out", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  a.live.wins = ["acme/web/gh-1"];
  a.cfg.maxConcurrent = 2;
  const sent = pulls(a);
  const t0 = Date.now();
  await idle(a.cfg, a.io, a.w, 0.3, tenderFixture());
  expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  await idle(a.cfg, a.io, a.w, 0.1, tenderFixture());
  expect([h.count("task.claimed"), h.count("task.released"), sent.map((b) => (b as { skip: string[] }).skip)]).toEqual([1, 1, [[], ["T-1"]]]);
});

test("between passes a throw inside the pass lock gives every grant back, then rethrows", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const flock = idle(a.cfg, a.io, a.w, 0, tenderFixture(), async () => {
    throw new Error("flock failed");
  });
  expect(flock).rejects.toThrow("flock failed");
  await flock.catch(() => {});
  expect([a.starts(), h.state(), h.count("task.released"), a.logs.some((l) => l.includes("gave back T-1: pass lock: flock failed"))]).toEqual([0, "open", 1, true]);
});

test("a pass lock error too long for the hub gives the grant back once, cut without splitting a token", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const lead = `flock failed ${".".repeat(460)} `;
  await idle(a.cfg, a.io, a.w, 0, tenderFixture(), async () => {
    throw new Error(`${lead}${FAKE_TOKEN} ${"x".repeat(60_000)}`);
  }).catch(() => {});
  await a.w.tick();
  expect([h.state(), h.count("task.claimed"), h.count("task.released"), a.logs.filter((l) => l.includes("not given back"))]).toEqual(["open", 1, 1, []]);
  const { reason } = JSON.parse(h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.released'").get()!.data);
  expect(reason).toBe(`pass lock: ${lead}[redacted] xxxx`);
});

test("between passes a throw still waits out the rest of the wait, so the run loop never spins", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  const t0 = Date.now();
  await idle(a.cfg, a.io, a.w, 0.3, tenderFixture(), async () => {
    throw new Error("flock failed");
  }).catch(() => {});
  expect([Date.now() - t0 >= 250, h.count("task.released")]).toEqual([true, 1]);
});

test("a pull whose token the hub refused waits out no pull window, so the run's shutdown starts at once", async () => {
  const h = nodeSetup();
  const a = h.node("a");
  await a.w.tick();
  h.db.run("UPDATE tokens SET revoked_at = ? WHERE identity_id = (SELECT id FROM identities WHERE name = 'a')", [T0]);
  const t0 = Date.now();
  await idle(a.cfg, a.io, a.w, 2, tenderFixture());
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(a.w.refusedToken()).toBe("token_revoked");
});

test("an intake run holds a host slot: a window opened before the lock gives back the grants that no longer fit, intake or session", async () => {
  const h = nodeSetup();
  h.db.run("UPDATE tasks SET state = 'canceled'");
  const state = (id: number) => h.db.query<{ state: string }, [number]>("SELECT state FROM tasks WHERE id = ?").get(id)!.state;
  const judge = () => propose(h.db, T0, 1, { repo: "acme/web", title: "judge", body: JSON.stringify({ ask: "verdict", agent: "nobody", model: "m", prompt: "p" }), kind: INTAKE_KIND, dedupeKey: `intake:judge:x@${Math.random()}`, priority: 1 }).task.id;
  const a = h.node("a");
  const opened = (f: () => Promise<void>) => ((a.live.wins = ["acme/web/gh-9"]), f());
  const first = judge();
  const work = propose(h.db, T0, 1, { repo: "acme/web", title: "new" }).task.id;
  a.cfg.maxConcurrent = 2;
  await idle(a.cfg, a.io, a.w, 0, tenderFixture(), opened);
  for (let i = 0; i < 100 && a.w.intakeRuns(); i++) await Bun.sleep(1);
  expect([state(first), state(work), a.starts()]).toEqual(["done", "open", 0]);
  h.db.run("UPDATE tasks SET state = 'canceled' WHERE id = ?", [work]);
  a.live.wins = [];
  a.cfg.maxConcurrent = 1;
  const second = judge();
  await idle(a.cfg, a.io, a.w, 0, tenderFixture(), opened);
  expect(state(second)).toBe("open");
  expect(a.logs.filter((l) => l.includes("gave back"))).toEqual([`[tender] gave back T-${work}: acme/web is at its cap`, `[tender] gave back T-${second}: this host is at its cap`]);
});

test("commitAuthor host exports the host's git identity as author and committer, tender's when the host has none; agent keeps tender's author", () => {
  const script = (commitAuthor: string) => launcher({ ...web(config({ repos: [{ name: "acme/web", path: "/src/web", sandbox: "none", commitAuthor }], ...BARE })), agent: "claude", model: "claude-opus-5-5" }, "/w", "/p", "u.scope", "/tender", "/b/bun");
  const exported = (commitAuthor: string) => script(commitAuthor).split("\n").find((l) => l.startsWith("export GIT_AUTHOR_NAME="))!;
  expect(exported("agent")).toStartWith("export GIT_AUTHOR_NAME='Tender Claude (claude-opus-5-5)' GIT_AUTHOR_EMAIL=tender@tender.invalid GIT_COMMITTER_NAME=");
  const line = exported("host");
  for (const v of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) expect(line).toContain(` ${v}="\${${v}:-$(cd / && git config `);
  const home = join(root, "ident");
  const repo = join(home, "r");
  const commit = () => {
    const p = Bun.spawnSync(["bash", "-c", `${line}\ngit -c commit.gpgsign=false commit -q --allow-empty -m c && git log -1 --format='%an <%ae>|%cn <%ce>'`], { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    expect(p.exitCode).toBe(0);
    return p.stdout.toString().trim();
  };
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(commit()).toBe("Tender Claude (claude-opus-5-5) <tender@tender.invalid>|Tender Claude (claude-opus-5-5) <tender@tender.invalid>");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Op\n\temail = op@example.com\n");
  expect(commit()).toBe("Op <op@example.com>|Op <op@example.com>");
  writeFileSync(join(repo, ".git", "config"), "[user]\n\tname = Agent\n\temail = agent@example.com\n", { flag: "a" });
  expect(commit()).toBe("Op <op@example.com>|Op <op@example.com>");
});
