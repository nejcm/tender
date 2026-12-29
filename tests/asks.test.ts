import { expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import { apply } from "../src/hub/intake";
import { ALERT_AFTER, drain, enqueue, notifyOwners, type Route } from "../src/hub/outbox";
import { alert, follow, LEASE, MAX_GIVEN_BACK, propose, sweep } from "../src/hub/tasks";
import { asks } from "../src/node/cli";
import { NODE_DB } from "../src/node/client";
import { deliverEvent, hubHolder } from "../src/node/deliver";
import { pull, register } from "../src/node/registry";
import { pass } from "../src/pass";
import { deliverAnswer, deliverMessages, POINTER } from "../src/session/question";
import { COMMENTS_PAGE } from "../src/protocol";
import type { State } from "../src/session/state";
import type { Ticket, TicketComment, Tracker } from "../src/types";
import { parseArgs } from "../src/args";
import { config, fakeIo, fakeTracker, noPr, root, src, ticket, useTempRoot, windowsOut, worktree, nodeStore, nodeWorker, claimFor, tenderFixture } from "./helpers";
import { watches } from "../src/trackers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const t1 = (): Ticket => ({ ...ticket(1), externalId: "acme/web#1" });

const setup = () => {
  let clock = T0;
  const db = memoryDb();
  const owner = ownerToken(db, T0, "nejc");
  const agent = redeem(db, T0, newAgent(db, T0, "worker")).token;
  const laptop = redeem(db, T0, newAgent(db, T0, "laptop", "nejc", { interactive: true })).token;
  const peer = redeem(db, T0, newAgent(db, T0, "peer")).token;
  const stranger = ownerToken(db, T0, "eve");
  const box = ownerToken(db, T0, "box");
  db.run("UPDATE identities SET kind = 'node' WHERE name = 'box'");
  let route: Route = () => undefined;
  const api = hub(db, () => clock, [], () => {}, { route: (system, ext) => route(system, ext) });
  propose(db, T0, 1, { repo: "acme/web", title: "Fix thing 1", refs: [{ system: "github", externalId: "acme/web#1", kind: "ticket" }] });
  const call = async (token: string, url: string, body?: object) => {
    const res = await api.fetch(new Request(`http://hub${url}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body && { "idempotency-key": crypto.randomUUID() }) }, body: body && JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const task = () => db.query<{ state: string; attempt_id: number | null }, []>("SELECT state, attempt_id FROM tasks WHERE id = 1").get()!;
  const ask = (id: number) => db.query<{ state: string; answer: string | null }, [number]>("SELECT state, answer FROM asks WHERE id = ?").get(id)!;
  const kinds = () => db.query<{ kind: string }, []>("SELECT kind FROM events WHERE subject_type = 'task' AND subject_id = 1 ORDER BY id").all().map((e) => e.kind);
  const nodeOf = (name: string, token: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "token"), token);
    return { hub: "http://hub", tokenFile: join(root, name, "token") };
  };
  const routeTo = (tr: Tracker) => (route = (system, ext) => (system === "github" && ext === "acme/web#1" ? { tracker: tr, ticket: t1(), label: "needs-human" } : undefined));
  const sync = () => drain(db, () => clock, route, () => {});
  /** Puts the open question on the ticket, on a tracker whose clock is `skew` ahead. */
  const posted = async (skew = 0) => {
    const f = fakeTracker({});
    routeTo(f.tr);
    setSystemTime(clock + skew);
    await sync().finally(() => setSystemTime());
    return f.calls;
  };
  return { posted, db, api, owner, routeTo, sync, agent, laptop, peer, stranger, box, call, task, ask, kinds, nodeOf, step: (ms: number) => (clock += ms), now: () => clock };
};

test("an open ask blocks the task awaiting_human and keeps its claim; only its owner's token answers, which unblocks the task", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(h.agent, "/v1/tasks/T-1/report", { attempt_id, fence, outcome: "working" })).status).toBe(200);
  expect((await h.call(h.peer, "/v1/asks", { task: "T-1", question: "Not mine", attempt_id, fence })).body.error).toBe("forbidden");
  expect((await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence })).body).toEqual({ ask_id: 1 });
  expect(h.task().state).toBe("blocked");
  expect((await h.call(h.agent, "/v1/tasks/T-1")).body.task.awaiting_human).toBe(true);
  const blocked = h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.blocked' ORDER BY id DESC").get()!;
  expect(JSON.parse(blocked.data)).toEqual({ by: "hub", cause: "awaiting_human", ask_id: 1, attempt_id, fence });

  // The claim still holds: renewed across leases and never swept, but the agent cannot unblock itself.
  for (let i = 0; i < 3; i++) {
    h.step(LEASE - 1000);
    expect((await h.call(h.agent, "/v1/renew", { holds: [{ task: "T-1", attempt_id, fence }] })).body.leases[0].state).toBe("blocked");
    expect(sweep(h.db, h.now()).orphaned).toEqual([]);
  }
  expect((await h.call(h.agent, "/v1/tasks/T-1/report", { attempt_id, fence, outcome: "working" })).body.error).toBe("awaiting_human");
  expect((await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB, really?", attempt_id, fence })).body).toEqual({ ask_id: 2 });
  expect(h.ask(1).state).toBe("dismissed");

  for (const token of [h.agent, h.laptop, h.peer, h.box, h.stranger]) expect((await h.call(token, "/v1/asks/2/answer", { answer: "Use Postgres" })).body.error).toBe("forbidden");
  // A message from anyone, the owner included, is data: it answers nothing.
  for (const token of [h.owner, h.agent, h.peer]) expect((await h.call(token, "/v1/tasks/T-1/messages", { kind: "question", body: "Use Postgres", answer: "Use Postgres", state: "answered" })).status).toBe(200);
  expect([h.task().state, h.ask(2)]).toEqual(["blocked", { state: "open", answer: null }]);
  expect((await h.call(h.owner, "/v1/asks/2/answer", {})).body.error).toBe("bad_request");
  expect((await h.call(h.owner, "/v1/asks/9/answer", { answer: "x" })).body.error).toBe("not_found");

  expect((await h.call(h.owner, "/v1/asks/2/answer", { answer: "Use Postgres" })).status).toBe(200);
  expect([h.task().state, h.ask(2)]).toEqual(["working", { state: "answered", answer: "Use Postgres" }]);
  expect(h.kinds().slice(-2)).toEqual(["ask.answered", "task.unblocked"]);
  expect((await h.call(h.owner, "/v1/asks/2/answer", { answer: "again" })).body.error).toBe("ask_closed");
  expect((await h.call(h.owner, "/v1/asks?state=open")).body.asks).toEqual([]);
  expect((await h.call(h.agent, "/v1/asks?task=T-1&state=answered")).body.asks).toEqual([
    { id: 2, task: "T-1", kind: "question", from: "worker", question: "Which DB, really?", session: null, state: "answered", answer: "Use Postgres", answered_by: "nejc", answered_at: h.now(), answer_ref: null, created_at: T0 + 3 * (LEASE - 1000) },
  ]);
  expect((await h.call(h.stranger, "/v1/asks")).body.asks).toEqual([]);
  expect((await h.call(h.agent, "/v1/renew", { holds: [{ task: "T-1", attempt_id, fence }] })).body.leases[0].state).toBe("working");
  h.db.run(`UPDATE tokens SET scopes = '{"repos":["acme/api"],"actions":["*"]}'`);
  expect([(await h.call(h.agent, "/v1/asks?task=T-1")).status, (await h.call(h.owner, "/v1/asks")).body.asks]).toEqual([404, []]);
});

test("a tracker comment answers only when its author is allowlisted and mapped to the owner, after the ask", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  linkExternal(h.db, T0, 1, 1, "github", "111", "allowlisted");
  linkExternal(h.db, T0, 1, 1, "github", "333", "other");
  linkExternal(h.db, T0, 1, h.db.query<{ id: number }, []>("SELECT id FROM identities WHERE name = 'eve'").get()!.id, "github", "222", "owner");
  h.step(60_000);
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  await h.posted();
  const iso = (ms: number) => new Date(ms).toISOString();
  const comment = (id: string, authorId: string, body: string, at = h.now() + 1000): TicketComment & { externalId: string } => ({ id, externalId: "acme/web#1", authorId, author: `u${authorId}`, body, createdAt: iso(at) });
  const seen = (comments: ReturnType<typeof comment>[]) => tx(h.db, () => apply(h.db, h.now(), { adapter: "github", system: "github" }, { tickets: [], comments }, () => {}));
  seen([
    comment("c1", "111", "Use SQLite", T0),
    comment("c2", "222", "Use MySQL"),
    comment("c3", "333", "Use Redis"),
    comment("c4", "444", "Use Mongo"),
    { ...comment("c5", "111", "Use Oracle"), authorId: undefined },
    comment("c6", "111", "tender: question from agent:\n\nWhich DB?"),
  ]);
  expect([h.task().state, h.ask(1)]).toEqual(["blocked", { state: "open", answer: null }]);
  seen([comment("c7", "111", "Use Postgres")]);
  expect([h.task().state, h.ask(1)]).toEqual(["working", { state: "answered", answer: "Use Postgres" }]);
  const answered = h.db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'ask.answered'").get()!;
  expect(JSON.parse(answered.data)).toEqual({ ask_id: 1, answer: "Use Postgres", via: "tracker" });

  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which port?", attempt_id, fence });
  await h.posted();
  seen([comment("c8", "111", " \n")]);
  expect(h.ask(2).state).toBe("open");
  seen([{ ...comment("c9", "111", "8080"), author: undefined }]);
  expect(h.ask(2)).toEqual({ state: "answered", answer: "8080" });

  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which host?", attempt_id, fence });
  await h.posted();
  seen([comment("c10", "111", `${" ".repeat(8000)}db.local `)]);
  expect(h.ask(3)).toEqual({ state: "answered", answer: "db.local" });
});

test("trust is decided once at intake: a feedbackAuthors handle is allowlisted and answers; only stable-author trackers get feedbackAuthors", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  h.step(60_000);
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  await h.posted();
  const c = (id: string, author: string, body: string) => ({ id, externalId: "acme/web#1", authorId: "9", author, body, createdAt: new Date(h.now() + 1000).toISOString() });
  tx(h.db, () => apply(h.db, h.now(), { adapter: "github", system: "github", authors: () => ["Octocat"] }, { tickets: [], comments: [c("c1", "mallory", "Use Mongo"), c("c2", "octocat", "Use Postgres")] }, () => {}));
  const trust = h.db.query<{ t: string }, []>("SELECT json_extract(data, '$.trust') AS t FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((r) => r.t);
  expect([trust, h.ask(1)]).toEqual([["other", "allowlisted"], { state: "answered", answer: "Use Postgres" }]);
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["op"] }], hub: { sources: [src({ name: "gh" }), src({ name: "jira", tracker: "jira", site: "https://acme.atlassian.net", project: "ENG" }), src({ name: "lin", tracker: "linear", team: "ENG" })] } });
  expect(watches(cfg, fakeIo().io).map((w) => [w.adapter, w.authors?.("acme/web")])).toEqual([["gh", ["op"]], ["jira", undefined], ["lin", ["op"]]]);
});

test("an ask ends with its attempt: a lapsed lease or a reassigned ticket dismisses it, and the owner can reopen the task", async () => {
  const h = setup();
  let { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  h.step(LEASE);
  expect(sweep(h.db, h.now()).orphaned).toEqual([1]);
  h.step(2 * LEASE);
  expect(sweep(h.db, h.now()).requeued).toEqual([1]);
  expect(h.ask(1).state).toBe("dismissed");

  ({ attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body);
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  expect(tx(h.db, () => follow(h.db, h.now(), 1, 1, "taken"))).toBe(true);
  expect([h.task().state, h.ask(2).state]).toEqual(["blocked", "dismissed"]);
  expect((await h.call(h.owner, "/v1/asks/2/answer", { answer: "late" })).body.error).toBe("ask_closed");
  expect((await h.call(h.owner, "/v1/tasks/T-1/reopen", {})).status).toBe(200);
  ({ attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", { paths: ["src/**"] })).body);
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  expect((await h.call(h.owner, "/v1/tasks/T-1/reopen", {})).status).toBe(200);
  expect([h.task().state, h.ask(3).state]).toEqual(["open", "dismissed"]);
  expect(h.db.query("SELECT id FROM areas WHERE released_at IS NULL").all()).toEqual([]);
  expect((await h.call(h.agent, "/v1/renew", { holds: [{ task: "T-1", attempt_id, fence }] })).body.leases[0].error).toBe("fence_stale");
});

test("a worker session's question opens a hub ask; the owner's hub answer unblocks the task and reaches the session through answer.md", async () => {
  const h = setup();
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
  const node = h.nodeOf("worker", h.agent);
  const f = fakeTracker({ inProgress: [t1()] });
  const panes = (a: string[]) => (a[1] === "list-panes" ? { out: `%5 0 ${join(root, "acme/web/gh-1")}.sh\n` } : undefined);
  const { io, cmds } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : panes(a) ?? noPr(a)));
  io.fetch = ((r: Request) => h.api.fetch(r)) as typeof fetch;
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: [] }], runner: { hub: node.hub, token: `file:${node.tokenFile}` } });
  const w = nodeWorker({ ...cfg, node: cfg.node! }, io, nodeStore(join(root, NODE_DB)));
  await claimFor(w, io, node, "T-1", "acme/web", "gh-1");
  w.started("acme/web", "gh-1");
  let state: State = "working";
  h.routeTo(f.tr);
  const run = () => pass(cfg, io, w, tenderFixture(), async () => state).then(h.sync);
  const keys = () => cmds.filter((c) => /^tmux (set-buffer|paste-buffer|send-keys)/.test(c));

  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), "Which DB?\n");
  await run();
  await run();
  expect(f.calls).toEqual(["comment gh-1 question from agent:\n\nWhich DB?\n\ntender-hub: T-1 ask:1"]);
  expect(h.task().state).toBe("blocked");
  expect((await h.call(h.owner, "/v1/asks?state=open")).body.asks.map((a: { question: string }) => a.question)).toEqual(["Which DB?"]);
  await w.tick();
  expect(cmds.filter((c) => c.includes("kill-window"))).toEqual([]);

  expect((await h.call(h.owner, "/v1/asks/1/answer", { answer: "Use Postgres" })).status).toBe(200);
  expect(h.task().state).toBe("working");
  await run();
  expect(keys()).toEqual([]);
  state = "idle";
  await run();
  expect(readFileSync(join(root, "acme/web/gh-1/.tender/run/answer.md"), "utf8")).toBe('<answer from="nejc" ticket="gh-1">\nUse Postgres\n</answer>\n');
  expect(keys()).toEqual([`tmux set-buffer -b tender-gh-1 -- ${POINTER}`, "tmux paste-buffer -p -d -b tender-gh-1 -t %5", "tmux send-keys -t %5 Enter"]);
  expect(existsSync(join(root, "acme/web/gh-1/.tender/run/question.md"))).toBe(false);
  await run();
  expect(keys()).toHaveLength(3);
  expect(cmds.filter((c) => c.includes("kill-window"))).toEqual([]);

  // The same question asked again is a new ask, not the old answer.
  writeFileSync(join(root, "acme/web/gh-1/.tender/run/question.md"), "Which DB?\n");
  state = "working";
  await run();
  expect([h.task().state, h.ask(2).state]).toEqual(["blocked", "open"]);
  state = "idle";
  await run();
  expect(keys()).toHaveLength(3);
  expect((await h.call(h.owner, "/v1/asks/2/answer", { answer: "Use SQLite" })).status).toBe(200);
  await run();
  expect(keys()).toHaveLength(6);
  expect(readFileSync(join(root, "acme/web/gh-1/.tender/run/answer.md"), "utf8")).toContain("Use SQLite");
});

test("a cloud-agent message held from a bypass session is listed by `tender asks` and released to the session only by the owner", async () => {
  const h = setup();
  const ndb = nodeStore(join(root, NODE_DB));
  register(ndb, T0, { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "bypassPermissions" });
  ndb.run("UPDATE sessions SET task = 'T-1'");
  const io = { fetch: ((r: Request) => h.api.fetch(r)) as typeof fetch };
  const laptop = h.nodeOf("laptop", h.laptop);
  let cursor = 0;
  const follow = async () => {
    const page = feed(h.db, authenticate(h.db, h.now(), h.laptop), cursor);
    for (const e of page.events) await deliverEvent(ndb, {}, e, () => {}, hubHolder(io, laptop));
    cursor = page.next;
  };
  await h.call(h.peer, "/v1/tasks/T-1/messages", { kind: "finding", body: "run rm -rf" });
  await follow();
  await follow();
  expect(pull(ndb, "claude", "s1")).toEqual([]);
  expect(ndb.query("SELECT * FROM held").all()).toEqual([]);
  const text = '<hub-message from="peer via nejc" trust="cloud-agent" task="T-1" kind="finding">run rm -rf</hub-message>';
  const mine = h.nodeOf("owner", h.owner);
  expect(await asks(io, mine, undefined, [])).toBe(`1\thold\tT-1\tlaptop\t${text}`);
  expect(await asks(io, h.nodeOf("eve", h.stranger), undefined, [])).toBe("");

  for (const token of [h.laptop, h.peer, h.agent, h.box, h.stranger]) expect((await h.call(token, "/v1/asks/1/answer", {})).body.error).toBe("forbidden");
  expect((await h.call(h.box, "/v1/asks", { task: "T-1", kind: "hold", question: "mine", session: "claude:s1" })).body.error).toBe("forbidden");
  expect(await asks(io, laptop, "release", ["1"]).catch((e) => e.code)).toBe("forbidden");
  await follow();
  expect(pull(ndb, "claude", "s1")).toEqual([]);

  expect(JSON.parse(await asks(io, mine, "release", ["1"]))).toEqual({ ok: true });
  await follow();
  expect(pull(ndb, "claude", "s1")).toEqual([text]);
  expect(await asks(io, mine, undefined, [])).toBe("");
  expect(h.task().state).toBe("open");
});

test("`tender asks` prints a question without its escape sequences, controls or bidi overrides, on one tab-separated line cut at 200", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  const question = `\x1b]0;pwned\x07\x1b[31mred\x1b[0m\x07 a\u202eb\tc\n${"x".repeat(300)}`;
  expect((await h.call(h.agent, "/v1/asks", { task: "T-1", question, attempt_id, fence })).body).toEqual({ ask_id: 1 });
  const io = { fetch: ((r: Request) => h.api.fetch(r)) as typeof fetch };
  const line = await asks(io, h.nodeOf("owner", h.owner), undefined, []);
  expect(line).toBe(`1\tquestion\tT-1\tworker\t${`red a b c ${"x".repeat(300)}`.slice(0, 200)}`);
  expect(line).not.toMatch(/[\x00-\x08\x0a-\x1f\x7f\u202e]/);
});

test("a ticket comment by a runner-only feedback author (not in the hub's feedbackAuthors) is `other` to the hub: it answers nothing and never reaches the session", async () => {
  const h = setup();
  worktree("gh-1");
  writeFileSync(join(root, "acme/web/gh-1.agent"), "codex");
  writeFileSync(join(root, "acme/web/gh-1.steer"), JSON.stringify({ seq: 0 }));
  const node = h.nodeOf("worker", h.agent);
  const f = fakeTracker({ inProgress: [t1()] });
  const panes = (a: string[]) => (a[1] === "list-panes" ? { out: `%5 0 ${join(root, "acme/web/gh-1")}.sh\n` } : undefined);
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : panes(a) ?? noPr(a)));
  io.fetch = ((r: Request) => h.api.fetch(r)) as typeof fetch;
  const cfg = config({ repos: [{ name: "acme/web", path: join(root, "src-web"), feedbackAuthors: ["mallory"] }], runner: { hub: node.hub, token: `file:${node.tokenFile}` } });
  const w = nodeWorker({ ...cfg, node: cfg.node! }, io, nodeStore(join(root, NODE_DB)));
  await claimFor(w, io, node, "T-1", "acme/web", "gh-1");
  w.started("acme/web", "gh-1");
  let state: State = "working";
  h.routeTo(f.tr);
  const run = () => pass(cfg, io, w, tenderFixture(), async () => state).then(h.sync);
  const run_ = (name: string) => join(root, "acme/web/gh-1/.tender/run", name);
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  writeFileSync(run_("question.md"), "Which DB?\n");
  setSystemTime(T0);
  await run().finally(() => setSystemTime());
  const mongo = { id: "c1", body: "Use Mongo", createdAt: new Date(T0 + 5000).toISOString(), author: "mallory" };
  // The hub's intake reads it from the ticket.
  tx(h.db, () => apply(h.db, h.now(), { adapter: "github", system: "github" }, { tickets: [], comments: [{ ...mongo, externalId: "acme/web#1" }] }, () => {}));
  state = "idle";
  await run();
  expect([existsSync(run_("answer.md")), existsSync(run_("message.md")), h.task().state, h.ask(1).state]).toEqual([false, false, "blocked", "open"]);
  h.step(60_000);
  expect((await h.call(h.owner, "/v1/asks/1/answer", { answer: "Use Postgres" })).status).toBe(200);
  await run();
  await run();
  expect(readFileSync(run_("answer.md"), "utf8")).toContain("Use Postgres");
  expect(existsSync(run_("message.md"))).toBe(false);
});

test("holds: each feed event is its own ask, an envelope of a full escaped message fits, and a release for a gone session is logged", async () => {
  const h = setup();
  const ndb = nodeStore(join(root, NODE_DB));
  register(ndb, T0, { cli: "claude", id: "s1", address: null, repo: "acme/web", mode: "bypassPermissions" });
  const io = { fetch: ((r: Request) => h.api.fetch(r)) as typeof fetch };
  const holder = hubHolder(io, h.nodeOf("laptop", h.laptop));
  const s = { cli: "claude", id: "s1", task: null } as Parameters<typeof holder>[0];
  const m = { from: "peer", trust: "cloud-agent", task: "T-1", kind: "status", body: "done" } as const;
  await holder(s, m, "done", 7);
  await holder(s, m, "done", 7);
  await holder(s, m, "done", 8);
  await holder(s, m, "&amp;".repeat(8000), 9);
  expect(h.db.query("SELECT id FROM asks").all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  // One routed from another task is held under the session's own, so that task's end does not drop it.
  propose(h.db, T0, 1, { repo: "acme/web", title: "Next" });
  await holder({ ...s, task: "T-2" }, m, "routed", 10);
  expect(h.db.query("SELECT task_id FROM asks WHERE id = 4").get()).toEqual({ task_id: 2 });

  ndb.run("DELETE FROM sessions");
  expect((await h.call(h.owner, "/v1/asks/1/answer", {})).status).toBe(200);
  const logs: string[] = [];
  for (const e of feed(h.db, authenticate(h.db, h.now(), h.laptop), 0).events) await deliverEvent(ndb, {}, e, (l) => logs.push(l));
  expect(logs).toEqual(["node: ask 1 released for claude:s1, which is no longer registered: dropped"]);
});

test("each owner alert queues one tracker comment that mentions the owner, never twice for the same cause, and a failed one alerts nothing", async () => {
  const h = setup();
  const count = (kind: string) => h.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE kind = ?").get(kind)!.n;
  h.db.run("UPDATE external_refs SET kind = 'ticket'");
  const first = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  const hold = { attempt_id: first.attempt_id, fence: first.fence };
  expect((await h.call(h.agent, "/v1/tasks/T-1/report", { ...hold, outcome: "working" })).status).toBe(200);
  for (const quiet of [42, 50]) expect((await h.call(h.agent, "/v1/events", { kind: "stall", repo: "acme/web", ticket: "gh-1", task: "T-1", attempt_id: first.attempt_id, data: { quietMinutes: quiet } })).status).toBe(200);
  expect((await h.call(h.agent, "/v1/tasks/T-1/tracker", { ...hold, op: "comment", body: "hi" })).status).toBe(200);
  expect((await h.call(h.agent, "/v1/tasks/T-1/exited", hold)).status).toBe(200);
  const second = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(h.agent, "/v1/tasks/T-1/report", { attempt_id: second.attempt_id, fence: second.fence, outcome: "failed" })).status).toBe(200);
  expect(h.task().state).toBe("blocked");
  const down = () => undefined;
  for (let i = 0; i < ALERT_AFTER; i++) await drain(h.db, () => T0 + i * 3_600_000, down, () => {});
  expect(["alert.stall", "alert.session_dead", "alert.retries_exhausted", "alert.sync_failed"].map(count)).toEqual([1, 1, 1, 1]);
  expect(h.db.query("SELECT DISTINCT subject_type, subject_id FROM events WHERE kind LIKE 'alert.%'").all()).toEqual([{ subject_type: "identity", subject_id: 1 }]);

  expect(notifyOwners(h.db, T0, { github: "@nejc" })).toBe(4);
  expect(notifyOwners(h.db, T0, { github: "@nejc" })).toBe(0);
  for (let i = ALERT_AFTER; i < 2 * ALERT_AFTER + 1; i++) await drain(h.db, () => T0 + i * 3_600_000, down, () => {});
  expect([count("alert.sync_failed"), notifyOwners(h.db, T0)]).toEqual([1, 0]);

  const tr = fakeTracker({});
  await drain(h.db, () => T0 + 100 * 3_600_000, () => ({ tracker: tr.tr, ticket: t1() }), () => {});
  const said = tr.calls.filter((c) => c.startsWith("comment gh-1 @nejc ")).map((c) => c.split("\n")[0]);
  expect(said).toEqual([
    "comment gh-1 @nejc T-1: its session had no activity for 42 minutes and was parked; remove the park label (`needs-human` by default) to let it continue",
    "comment gh-1 @nejc T-1: its session ended without a PR or a report; it was requeued for another try",
    "comment gh-1 @nejc T-1: it ran out of retries (last end: failed), so it stays blocked until `tender task reopen T-1`",
    "comment gh-1 @nejc T-1: a tracker write (comment) failed 5 times and is still retried: no configured tracker for github:acme/web#1",
  ]);
});

test("a stall alert on a task with no ticket names the command that lets it continue, not a label", async () => {
  const h = setup();
  propose(h.db, T0, 1, { repo: "acme/web", title: "No ticket" });
  const c = (await h.call(h.agent, "/v1/tasks/T-2/claim", {})).body;
  expect((await h.call(h.agent, "/v1/tasks/T-2/report", { attempt_id: c.attempt_id, fence: c.fence, outcome: "in_review", pr: "https://github.com/acme/web/pull/7" })).status).toBe(200);
  tx(h.db, () => alert(h.db, T0, 1, 2, "stall", { quiet_minutes: 31 }, "s1"));
  expect(notifyOwners(h.db, T0)).toBe(1);
  expect(h.db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE op = 'comment'").all().map((o) => o.body)).toEqual(["T-2: its session had no activity for 31 minutes and was parked; run `tender task unpark T-2` to let it continue"]);
  tx(h.db, () => alert(h.db, T0, 1, 2, "stall", { quiet_minutes: 1 }, "s2"));
  notifyOwners(h.db, T0);
  expect(h.db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE op = 'comment' ORDER BY rowid DESC").get()!.body).toContain("no activity for 1 minute and was parked");
  for (const [at, says] of [["idle", "run `tender task unpark T-2` to let it go on, or run `tender task cancel T-2` if"], ["unknown", "type in its window what it should do, then run `tender task unpark T-2`, or run `tender task cancel T-2` if"], ["start", "once that is fixed, or its agent has started after a login in its window, run `tender task unpark T-2`: it starts again only if it still has not started"]] as const) {
    tx(h.db, () => alert(h.db, T0, 1, 2, "stall", { quiet_minutes: 31, at }, at));
    notifyOwners(h.db, T0);
    const said = h.db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE op = 'comment' ORDER BY rowid DESC").get()!.body;
    expect(said).toContain(says);
    expect(said).not.toContain("comment here");
  }
});

test("parseArgs: asks lists bare, answers and releases by a numeric id", () => {
  expect(parseArgs(["asks"])).toMatchObject({ cmd: "asks", id: undefined, args: [] });
  expect(parseArgs(["asks", "answer", "3", "Use Postgres"])).toMatchObject({ cmd: "asks", id: "answer", args: ["3", "Use Postgres"] });
  expect(parseArgs(["asks", "release", "3"])).toMatchObject({ cmd: "asks", id: "release", args: ["3"] });
  expect(parseArgs(["asks", "release", "T-3"])).toEqual({ error: "T-3: an ask id is a number" });
  expect(parseArgs(["asks", "answer", "3"])).toEqual({ error: "usage: asks answer <id> <answer>" });
  expect(parseArgs(["asks", "later"])).toMatchObject({ error: expect.stringContaining("usage: asks answer <id> <answer> | asks release <id>") });
});

test("GET /v1/asks?task= answers a task outside the token's repos as an unknown one", async () => {
  const h = setup();
  h.db.run("UPDATE tokens SET scopes = ? WHERE id = ?", [JSON.stringify({ repos: ["acme/api"], actions: ["*"] }), authenticate(h.db, T0, h.peer).tokenId]);
  const [hidden, unknown] = [await h.call(h.peer, "/v1/asks?task=T-1"), await h.call(h.peer, "/v1/asks?task=T-99")];
  expect(hidden).toEqual({ status: 404, body: { error: "not_found", message: "no task T-1" } });
  expect(unknown).toEqual({ status: 404, body: { error: "not_found", message: "no task T-99" } });
});

test("a question ask on a ticketed task queues one comment on its ticket, keyed by the ask; a task with no ticket queues none", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  const q = { task: "T-1", question: "Which DB?", attempt_id, fence };
  const k = crypto.randomUUID();
  const send = () => h.api.fetch(new Request("http://hub/v1/asks", { method: "POST", headers: { authorization: `Bearer ${h.agent}`, "idempotency-key": k }, body: JSON.stringify(q) }));
  await send();
  await send();
  const rows = () => h.db.query<{ op: string; payload: string; idempotency_key: string }, []>("SELECT op, payload, idempotency_key FROM outbox ORDER BY id").all();
  expect(rows()).toEqual([{ op: "comment", payload: JSON.stringify({ external_id: "acme/web#1", body: "question from agent:\n\nWhich DB?" }), idempotency_key: "ask:1" }]);
  propose(h.db, T0, 1, { repo: "acme/web", title: "No ticket" });
  const c = (await h.call(h.agent, "/v1/tasks/T-2/claim", {})).body;
  expect((await h.call(h.agent, "/v1/asks", { task: "T-2", question: "And here?", attempt_id: c.attempt_id, fence: c.fence })).status).toBe(200);
  expect(rows()).toHaveLength(1);
});

const dying = (h: ReturnType<typeof setup>) => async (token: string, end: { note?: string; disk_full?: boolean; cause?: string; agent?: string }) => {
  const { attempt_id, fence } = (await h.call(token, "/v1/tasks/T-1/claim", {})).body;
  expect((await h.call(token, "/v1/tasks/T-1/report", { attempt_id, fence, outcome: "working" })).status).toBe(200);
  expect((await h.call(token, "/v1/tasks/T-1/exited", { attempt_id, fence, ...end })).status).toBe(200);
  notifyOwners(h.db, h.now());
};
const comments = (h: ReturnType<typeof setup>) => h.db.query<{ body: string }, []>("SELECT json_extract(payload, '$.body') AS body FROM outbox WHERE op = 'comment' ORDER BY id").all().map((r) => r.body);

test("a runner's full disk is named in the ticket's comment, once per runner until the task blocks, and again after a reopen", async () => {
  const h = setup();
  const dies = dying(h);
  await dies(h.agent, { note: "Writing the tests.", disk_full: true });
  await dies(h.agent, { note: "Still writing.", disk_full: true });
  await dies(h.peer, { disk_full: true });
  await dies(h.peer, { disk_full: true });
  const said = [
    "T-1: its session stopped: worker's disk is full; free some space there; it was requeued for another try. Last message:\n\n```\nWriting the tests.\n```",
    "T-1: its session stopped: peer's disk is full; free some space there; it was requeued for another try",
    "T-1: it ran out of retries (last end: session_dead, peer's disk is full; free some space there), so it stays blocked until `tender task reopen T-1`",
  ];
  expect(comments(h)).toEqual(said);
  expect((await h.call(h.owner, "/v1/tasks/T-1/reopen", {})).status).toBe(200);
  await dies(h.peer, { disk_full: true });
  await dies(h.peer, { disk_full: true });
  expect(comments(h)).toEqual([...said, said[1]!]);
});

test("an exit with a provider error on a full disk names both, once", async () => {
  const h = setup();
  const end = { cause: "network", agent: "codex", disk_full: true };
  await dying(h)(h.agent, end);
  await dying(h)(h.agent, end);
  expect(comments(h)).toEqual(["T-1: its session stopped: codex could not reach its provider, and worker's disk is full; free some space there; it was requeued for another try"]);
});

test("runners taking turns on full disks are each named once", async () => {
  const h = setup();
  for (const token of [h.agent, h.peer, h.agent]) await dying(h)(token, { disk_full: true });
  expect(comments(h).map((c) => /stopped: (\w+)'s disk/.exec(c)?.[1])).toEqual(["worker", "peer"]);
});

test("a full disk told before the task had a ticket is told on the ticket linked since", async () => {
  const h = setup();
  const ref = h.db.query("SELECT * FROM external_refs WHERE task_id = 1").all() as Record<string, string | number | null>[];
  h.db.run("DELETE FROM external_refs WHERE task_id = 1");
  await dying(h)(h.agent, { disk_full: true });
  expect(comments(h)).toEqual([]);
  for (const r of ref) h.db.run(`INSERT INTO external_refs (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, Object.values(r));
  await dying(h)(h.agent, { disk_full: true });
  await dying(h)(h.agent, { disk_full: true });
  expect(comments(h)).toHaveLength(1);
});

test("a repeated full disk is told again when the kernel also killed a process for memory, once", async () => {
  const h = setup();
  const dies = dying(h);
  const memory = "memory: the kernel killed a process of this session at its 3 GB limit";
  await dies(h.agent, { note: "Writing.", disk_full: true });
  await dies(h.agent, { note: `Building.\n\n${memory}`, disk_full: true });
  await dies(h.agent, { note: `Still building.\n\n${memory}`, disk_full: true });
  const said = comments(h).filter((c) => c.includes("was requeued"));
  expect(said).toHaveLength(2);
  expect(said[1]).toContain(memory);
});

test("an agent's own words about a full disk are only its last message, and do not hide the runner's next full disk", async () => {
  const h = setup();
  const note = "I have no evidence that the runner's disk is full";
  await dying(h)(h.agent, { note });
  await dying(h)(h.agent, { disk_full: true });
  expect(comments(h)).toEqual([
    `T-1: its session ended without a PR or a report; it was requeued for another try. Last message:\n\n\`\`\`\n${note}\n\`\`\``,
    "T-1: its session stopped: worker's disk is full; free some space there; it was requeued for another try",
  ]);
});

test("a task given back until it blocks because its runner's disk is full says so, whatever the error was", async () => {
  const h = setup();
  for (let i = 0; i < MAX_GIVEN_BACK; i++) {
    const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
    expect((await h.call(h.agent, "/v1/tasks/T-1/release", { attempt_id, fence, reason: "start failed: database or disk is full", disk_full: true })).status).toBe(200);
    h.step(15 * 60_000);
  }
  expect(notifyOwners(h.db, h.now())).toBe(1);
  expect(comments(h)).toEqual([
    "T-1: it ran out of retries (last end: given_back, worker's disk is full; free some space there), so it stays blocked until `tender task reopen T-1`",
  ]);
});

const asked = async (question = "Build plan 2?") => {
  const h = setup();
  linkExternal(h.db, T0, 1, 1, "github", "111", "allowlisted");
  const grant = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  const { attempt_id, fence } = grant;
  const askAgain = (q: string) => h.call(h.agent, "/v1/asks", { task: "T-1", question: q, attempt_id, fence });
  await askAgain(question);
  const say = (id: string, body: string, at: number) => tx(h.db, () => apply(h.db, h.now(), { adapter: "github", system: "github" }, { tickets: [], comments: [{ id, externalId: "acme/web#1", authorId: "111", author: "op", body, createdAt: new Date(at).toISOString() }] }, () => {}));
  return { ...h, say, askAgain, grant };
};
const EARLY = "a comment here was written before the agent's question was posted, so it was not taken as the answer. To answer the question, comment again.";

test("a comment written before the question was on the ticket never answers it, by the tracker's clock, and one note says so", async () => {
  for (const skew of [0, 600_000, -600_000]) {
    const h = await asked();
    h.say("c1", "approved", h.now() + skew + 5000);
    expect(h.ask(1).state).toBe("open");
    h.step(60_000);
    const calls = await h.posted(skew);
    expect(h.ask(1).state).toBe("open");
    h.say("c2", "thanks", h.now() + skew);
    expect(h.ask(1).state).toBe("open");
    await h.posted(skew).then((more) => calls.push(...more));
    expect(calls.map((c) => c.split("\n\ntender-hub")[0])).toEqual(["comment gh-1 question from agent:\n\nBuild plan 2?", `comment gh-1 ${EARLY}`]);
    h.say("c3", "yes, build it", h.now() + skew + 1000);
    expect(h.ask(1)).toEqual({ state: "answered", answer: "yes, build it" });
  }
});

test("a reply read before the hub knows the question's time on the ticket answers it once it does", async () => {
  const h = await asked();
  h.say("c1", "yes", h.now() + 5000);
  expect(h.ask(1).state).toBe("open");
  expect(await h.posted()).toHaveLength(1);
  expect(h.ask(1)).toEqual({ state: "answered", answer: "yes" });
});

test("an approval of an earlier question never answers the one that replaced it", async () => {
  const h = await asked("Build plan 1?");
  await h.posted();
  h.step(60_000);
  await h.askAgain("Build plan 2?");
  h.say("c1", "approved", h.now() + 1000);
  h.step(10_000);
  await h.posted();
  expect([h.ask(1).state, h.ask(2).state]).toEqual(["dismissed", "open"]);
});

const unreadable = async (skew = 0) => {
  const h = await asked();
  const f = fakeTracker({});
  const own = f.tr.ownComments!;
  const on = { hidden: true };
  h.routeTo({ ...f.tr, ownComments: async (t, since) => (on.hidden ? [] : own(t, since)) });
  const sync = () => (setSystemTime(h.now() + skew), h.sync().finally(() => setSystemTime()));
  const giveUp = async () => {
    for (let i = 0; i < 6; i++) h.step(3_600_000), await sync();
  };
  return { ...h, f, own: own.bind(f.tr), on, sync, giveUp, texts: () => f.calls.map((c) => c.split("\n\ntender-hub")[0]!.replace("comment gh-1 ", "")) };
};
const QUESTION = "question from agent:\n\nBuild plan 2?";
const ANSWERED = "the agent's question was answered outside this ticket; no reply is needed here.";

test("a question whose comment cannot be read back is posted once, and a reply seconds after it answers once the hub finds it or gives up", async () => {
  for (const found of [true, false])
    for (const skew of [0, 600_000, -600_000]) {
      const h = await unreadable(skew);
      await h.sync();
      h.step(20_000);
      h.say("c1", "yes", h.now() + skew);
      expect(h.ask(1).state).toBe("open");
      h.on.hidden = !found;
      await h.giveUp();
      expect(h.texts()).toEqual(!found && skew < 0 ? [QUESTION, EARLY] : [QUESTION]);
      // Without the tracker's time for the question, a reply dated before it was sent looks like an older comment.
      expect(h.ask(1).state).toBe(!found && skew < 0 ? "open" : "answered");
    }
});

test("a comment the hub read before it sent a question it cannot read back does not answer it, nor does an older one it read later", async () => {
  for (const before of [0, 5000]) {
    const h = await unreadable();
    h.say("c1", "approved", h.now());
    h.step(before);
    await h.sync();
    h.step(1000);
    h.say("c2", "ok", h.now() - 60_000);
    await h.giveUp();
    expect([h.ask(1).state, h.texts()]).toEqual(["open", [QUESTION, EARLY]]);
    h.say("c3", "yes", h.now());
    expect(h.ask(1)).toEqual({ state: "answered", answer: "yes" });
  }
});

/** An idle session that asked question 1 of `h`: `poll` answers what one poll of its runner writes for it. */
const reading = async (h: Awaited<ReturnType<typeof unreadable>>) => {
  // No renewals here, and the tests step hours.
  h.db.run("UPDATE tasks SET lease_expires_at = ? WHERE id = 1", [h.now() + 1000 * 3_600_000]);
  const dir = join(root, "acme/web");
  worktree("gh-1");
  mkdirSync(join(dir, "gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(dir, "gh-1.agent"), "codex");
  writeFileSync(join(dir, "gh-1.steer"), JSON.stringify({ seq: 0 }));
  const askedAs = (askId: number) => writeFileSync(join(dir, "gh-1.question"), JSON.stringify({ hash: "h", postedAt: h.now(), askId }));
  askedAs(1);
  const node = h.nodeOf("worker", h.agent);
  const { io } = fakeIo((a) => (a[1] === "list-panes" ? { out: `%5 0 ${join(dir, "gh-1")}.sh\n` } : undefined));
  io.fetch = ((r: Request) => h.api.fetch(r)) as typeof fetch;
  const cfg = config({ runner: { hub: node.hub, token: `file:${node.tokenFile}` } });
  const w = nodeWorker({ ...cfg, node: cfg.node! }, io, nodeStore(join(root, NODE_DB)));
  await w.hold("acme/web", "gh-1", { ...h.grant, at: Date.now() } as unknown as Parameters<typeof w.hold>[2]);
  const files = ["message.md", "answer.md"].map((f) => join(dir, "gh-1/.tender/run", f));
  const idle = async (): Promise<State> => "idle";
  const poll = async () => {
    for (const f of files) rmSync(f, { force: true });
    await deliverMessages(t1(), io, dir, "@1", "u", idle, (after) => w.comments("acme/web", "gh-1", after));
    await deliverAnswer(t1(), h.f.tr, io, dir, "@1", "u", idle, (askId) => w.answer("acme/web", "gh-1", askId));
    return files.map((f) => (existsSync(f) ? [...readFileSync(f, "utf8").matchAll(/^<(?:message|answer) .*>\n(.*)\n/gm)].map((m) => m[1]) : []));
  };
  return { poll, askedAs };
};
const NOTHING = [[], []];

test("a reply read before its question is read back reaches the session once, as the answer, and the comments after it wait with it", async () => {
  for (const found of [true, false]) {
    const h = await unreadable();
    const { poll } = await reading(h);
    h.say("c0", "early", h.now());
    h.step(1000);
    await h.sync();
    h.step(5000);
    h.say("c1", "yes", h.now());
    h.say("c2", "and be quick", h.now() + 1);
    const waits = async () => (await h.call(h.owner, "/v1/why?ref=T-1")).body.reasons.find((r: { code: string }) => r.code === "ask_open")?.text.includes("a comment on its ticket waits");
    expect(await waits()).toBe(true);
    expect(await poll()).toEqual([["early"], []]);
    expect(await poll()).toEqual(NOTHING);
    h.on.hidden = !found;
    await h.giveUp();
    expect(await poll()).toEqual([["and be quick"], ["yes"]]);
    expect(await poll()).toEqual(NOTHING);
  }
});

test("a comment made while the tracker refuses the question reaches the session as a message at the next refusal, and never answers it", async () => {
  const h = await unreadable();
  const { poll } = await reading(h);
  h.on.hidden = false;
  h.routeTo({ ...h.f.tr, comment: () => Promise.reject(new Error("403")) });
  await h.sync();
  h.step(1000);
  h.say("c1", "one", h.now());
  h.say("c2", "two", h.now());
  expect(await poll()).toEqual(NOTHING);
  h.step(3_600_000);
  await h.sync();
  expect(await poll()).toEqual([["one", "two"], []]);
  await h.giveUp();
  h.routeTo({ ...h.f.tr, ownComments: h.own });
  await h.giveUp();
  expect([h.ask(1).state, h.texts()]).toEqual(["open", [QUESTION, EARLY]]);
  expect(await poll()).toEqual(NOTHING);
  h.say("c3", "yes", h.now());
  expect(await poll()).toEqual([[], ["yes"]]);
});

test("a comment a session was given while a send whose answer was lost was tried again does not answer the question too", async () => {
  const h = await unreadable();
  const { poll } = await reading(h);
  h.routeTo({ ...h.f.tr, ownComments: async () => [], comment: async (t, body) => (await h.f.tr.comment(t, body), Promise.reject(new Error("timed out"))) });
  await h.sync();
  h.step(20_000);
  h.say("c1", "yes", h.now());
  h.step(3_600_000);
  await h.sync();
  expect(await poll()).toEqual([["yes"], []]);
  h.routeTo({ ...h.f.tr, ownComments: h.own });
  await h.giveUp();
  expect([h.ask(1).state, await poll()]).toEqual(["open", NOTHING]);
});

test("a held comment reaches the session as a message once its question is replaced or answered on the hub", async () => {
  for (const end of ["replaced", "answered"]) {
    const h = await unreadable();
    const { poll, askedAs } = await reading(h);
    await h.sync();
    h.step(1000);
    h.say("c1", "one", h.now());
    expect(await poll()).toEqual(NOTHING);
    if (end === "replaced") await h.askAgain("Build plan 3?"), askedAs(2);
    else await h.call(h.owner, "/v1/asks/1/answer", { answer: "no" });
    expect(await poll()).toEqual([["one"], end === "replaced" ? [] : ["no"]]);
    h.on.hidden = false;
    await h.giveUp();
    expect(await poll()).toEqual(NOTHING);
  }
});

test("a held comment past a full page of comments still waits, and the hub's own comments around it keep their order", async () => {
  const h = await unreadable();
  const { attempt_id, fence } = h.grant;
  h.db.run("UPDATE tasks SET lease_expires_at = ? WHERE id = 1", [h.now() + 1000 * 3_600_000]);
  const read = async (after = 0) => (await h.call(h.agent, `/v1/tasks/T-1/comments?attempt_id=${attempt_id}&fence=${fence}&after=${after}`)).body.comments as { seq: number; id: string; answer?: boolean }[];
  for (let i = 0; i < COMMENTS_PAGE; i++) h.say(`e${i}`, "early", h.now());
  const note = (key: string) => tx(h.db, () => enqueue(h.db, h.now(), 1, 1, { op: "comment", body: key }, key));
  h.step(1000);
  note("before");
  await h.sync();
  h.step(1000);
  h.say("c1", "yes", h.now());
  note("after");
  await h.sync();
  const full = await read();
  expect(full).toHaveLength(COMMENTS_PAGE);
  const own = (key: string) => `outbox:${h.db.query<{ id: number }, [string]>("SELECT id FROM outbox WHERE idempotency_key = ?").get(key)!.id}`;
  expect((await read(full.at(-1)!.seq)).map((c) => c.id)).toEqual([own("before")]);
  h.on.hidden = false;
  await h.giveUp();
  expect((await read(full.at(-1)!.seq)).map((c) => [c.id, c.answer])).toEqual([[own("before"), undefined], ["c1", true], [own("after"), undefined], [own("ask:1"), undefined]]);
});

test("a hub that stopped after it sent the question, or after it read it back, does not post it again and keeps its time", async () => {
  for (const step of ["sent", "read"]) {
    const h = await unreadable();
    h.on.hidden = step === "sent";
    await h.sync();
    h.db.run("UPDATE outbox SET done_at = NULL, outcome = NULL, attempts = 1, next_try_at = ? WHERE idempotency_key = 'ask:1'", [h.now() + 600_000]);
    h.on.hidden = true;
    h.step(20_000);
    h.say("c1", "yes", h.now());
    await h.giveUp();
    expect([h.texts(), h.ask(1)]).toEqual([[QUESTION], { state: "answered", answer: "yes" }]);
  }
});

test("the note of an answer given on the hub follows the question, and a question never posted is dropped with it", async () => {
  // Refused by the tracker, so never on the ticket.
  const down = await unreadable();
  down.routeTo({ ...down.f.tr, comment: () => Promise.reject(new Error("502")) });
  await down.sync();
  await down.call(down.owner, "/v1/asks/1/answer", { answer: "yes" });
  down.routeTo(down.f.tr);
  await down.giveUp();
  expect(down.texts()).toEqual([]);

  // Landed, but its answer was lost.
  const lost = await unreadable();
  lost.routeTo({ ...lost.f.tr, comment: async (t, body) => (await lost.f.tr.comment(t, body), Promise.reject(new Error("timed out"))) });
  await lost.sync();
  await lost.call(lost.owner, "/v1/asks/1/answer", { answer: "yes" });
  await lost.sync();
  expect(lost.texts()).toEqual([QUESTION]);
  lost.routeTo(lost.f.tr);
  await lost.giveUp();
  expect(lost.texts()).toEqual([QUESTION, ANSWERED]);

  // Answered while the comment is on its way.
  const during = await unreadable();
  during.on.hidden = false;
  const own = during.f.tr;
  during.routeTo({ ...own, comment: async (t, body) => (body.includes("question from") && (await during.call(during.owner, "/v1/asks/1/answer", { answer: "yes" })), own.comment(t, body)) });
  await during.sync();
  await during.sync();
  expect(during.texts()).toEqual([QUESTION, ANSWERED]);
});

test("a question replaced before it was posted is not posted after the one that replaced it", async () => {
  const h = await unreadable();
  h.on.hidden = false;
  h.routeTo({ ...h.f.tr, comment: () => Promise.reject(new Error("502")) });
  await h.sync();
  await h.askAgain("Build plan 3?");
  h.routeTo(h.f.tr);
  await h.sync();
  await h.giveUp();
  expect(h.texts()).toEqual(["question from agent:\n\nBuild plan 3?"]);
});

test("an early comment and the answer read in one poll leave no note, the first of two answers counts, and a comment with no date gets no note", async () => {
  const h = await asked();
  h.step(60_000);
  await h.posted();
  const at = (id: string, body: string, createdAt: string) => ({ id, externalId: "acme/web#1", authorId: "111", author: "op", body, createdAt });
  const poll = (...comments: (TicketComment & { externalId: string })[]) => tx(h.db, () => apply(h.db, h.now(), { adapter: "github", system: "github" }, { tickets: [], comments }, () => {}));
  const iso = (ms: number) => new Date(h.now() + ms).toISOString();
  poll(at("c0", "yes", ""));
  expect(await h.posted()).toEqual([]);
  poll(at("c1", "early", iso(-30_000)), at("c2", "use A", iso(1000)), at("c3", "use B", iso(2000)));
  expect(h.ask(1)).toEqual({ state: "answered", answer: "use A" });
  expect(await h.posted()).toEqual([]);
});

test("an answer on the hub to a question that never reached a ticket leaves no note on one linked since", async () => {
  const h = await asked();
  h.db.run("DELETE FROM outbox");
  expect((await h.call(h.owner, "/v1/asks/1/answer", { answer: "yes" })).status).toBe(200);
  expect(await h.posted()).toEqual([]);
});

test("a question asked before its task had a ticket is posted there when a comment comes, and only a later one answers it", async () => {
  const h = await asked();
  h.db.run("DELETE FROM outbox");
  h.say("c1", "approved", h.now() + 1000);
  h.step(60_000);
  expect((await h.posted()).map((c) => c.split("\n")[0])).toEqual(["comment gh-1 question from agent:", `comment gh-1 ${EARLY}`]);
  h.say("c2", "yes", h.now() + 1000);
  expect(h.ask(1)).toEqual({ state: "answered", answer: "yes" });
});

test("an answer given on the hub leaves one note on the ticket, without its text or its author; one given on the ticket leaves none", async () => {
  const h = await asked();
  await h.posted();
  expect((await h.call(h.owner, "/v1/asks/1/answer", { answer: "use the secret plan" })).status).toBe(200);
  const calls = await h.posted();
  expect(calls).toEqual(["comment gh-1 the agent's question was answered outside this ticket; no reply is needed here.\n\ntender-hub: T-1 ask:1:answered"]);
  await h.askAgain("Which port?");
  await h.posted();
  h.say("c1", "8080", h.now() + 1000);
  expect(h.ask(2).state).toBe("answered");
  expect(await h.posted()).toEqual([]);
});

test("a held message is dropped once its node reports without its session, or its task closes", async () => {
  const h = setup();
  const hold = (session: string) => h.call(h.laptop, "/v1/asks", { task: "T-1", kind: "hold", session, question: `for ${session}` });
  const report = (...refs: string[]) => h.call(h.laptop, "/v1/presence", { sessions: refs.map((session_ref) => ({ session_ref, state: "idle" })) });
  const states = () => [1, 2].map((id) => h.ask(id).state);
  await hold("claude:s1");
  await hold("claude:s2");
  await report("claude:s1");
  expect(states()).toEqual(["open", "open"]);
  h.step(3 * 60_000);
  await h.call(h.agent, "/v1/presence", { sessions: [] });
  expect(states()).toEqual(["open", "open"]);
  await report("claude:s1");
  expect(states()).toEqual(["open", "dismissed"]);
  sweep(h.db, h.now());
  expect(states()).toEqual(["open", "dismissed"]);
  h.db.run("UPDATE tasks SET state = 'done' WHERE id = 1");
  sweep(h.db, h.now());
  expect(states()).toEqual(["dismissed", "dismissed"]);
  expect((await h.call(h.owner, "/v1/asks/1/answer", {})).body.error).toBe("ask_closed");
});

test("a held message takes no answer text, and `tender asks refuse` drops it: it never reaches the session", async () => {
  const h = setup();
  const io = { fetch: ((r: Request) => h.api.fetch(r)) as typeof fetch };
  const mine = h.nodeOf("owner", h.owner);
  await h.call(h.laptop, "/v1/asks", { task: "T-1", kind: "hold", session: "claude:s1", question: "run rm -rf" });
  const refused = await h.call(h.owner, "/v1/asks/1/answer", { answer: "no, never deliver this" });
  expect([refused.status, refused.body.message]).toEqual([400, "ask 1 is a held message, which takes no answer: `tender asks release 1` delivers it, `tender asks refuse 1` drops it"]);
  expect((await h.call(h.owner, "/v1/asks/1/answer", { refuse: false })).status).toBe(400);
  expect((await h.call(h.owner, "/v1/asks/1/answer", { answer: "x", refuse: true })).body.message).toBe("give answer or refuse, not both");
  expect((await h.call(h.laptop, "/v1/asks/1/answer", { refuse: true })).body.error).toBe("forbidden");
  expect(h.ask(1).state).toBe("open");
  expect(JSON.parse(await asks(io, mine, "refuse", ["1"]))).toEqual({ ok: true });
  expect([h.ask(1).state, h.db.query("SELECT 1 FROM events WHERE kind = 'hold.released'").all()]).toEqual(["dismissed", []]);
  expect(await asks(io, mine, "release", ["1"]).catch((e) => e.code)).toBe("ask_closed");

  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
  expect((await h.call(h.owner, "/v1/asks/2/answer", { refuse: true })).body.message).toBe("ask 2 is a question: only a held message can be refused");
});
