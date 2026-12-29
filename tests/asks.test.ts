import { expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { authenticate, join as redeem, linkExternal, newAgent, ownerToken } from "../src/hub/auth";
import { feed } from "../src/hub/feed";
import { apply } from "../src/hub/intake";
import { ALERT_AFTER, drain, notifyOwners, type Route } from "../src/hub/outbox";
import { alert, follow, LEASE, MAX_GIVEN_BACK, propose, sweep } from "../src/hub/tasks";
import { asks } from "../src/node/cli";
import { NODE_DB } from "../src/node/client";
import { deliverEvent, hubHolder } from "../src/node/deliver";
import { pull, register } from "../src/node/registry";
import { pass } from "../src/pass";
import { POINTER } from "../src/session/question";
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
  return { db, api, owner, routeTo, sync, agent, laptop, peer, stranger, box, call, task, ask, kinds, nodeOf, step: (ms: number) => (clock += ms), now: () => clock };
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
  seen([comment("c8", "111", " \n")]);
  expect(h.ask(2).state).toBe("open");
  seen([{ ...comment("c9", "111", "8080"), author: undefined }]);
  expect(h.ask(2)).toEqual({ state: "answered", answer: "8080" });

  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which host?", attempt_id, fence });
  seen([comment("c10", "111", `${" ".repeat(8000)}db.local `)]);
  expect(h.ask(3)).toEqual({ state: "answered", answer: "db.local" });
});

test("trust is decided once at intake: a feedbackAuthors handle is allowlisted and answers; only stable-author trackers get feedbackAuthors", async () => {
  const h = setup();
  const { attempt_id, fence } = (await h.call(h.agent, "/v1/tasks/T-1/claim", {})).body;
  h.step(60_000);
  await h.call(h.agent, "/v1/asks", { task: "T-1", question: "Which DB?", attempt_id, fence });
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
  const s = { cli: "claude", id: "s1" } as Parameters<typeof holder>[0];
  const m = { from: "peer", trust: "cloud-agent", task: "T-1", kind: "status", body: "done" } as const;
  await holder(s, m, "done", 7);
  await holder(s, m, "done", 7);
  await holder(s, m, "done", 8);
  await holder(s, m, "&amp;".repeat(8000), 9);
  expect(h.db.query("SELECT id FROM asks").all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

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
  for (const [at, says] of [["idle", "run `tender task unpark T-2` to let it go on, or close the ticket"], ["start", "once that is fixed, or its agent has started after a login in its window, run `tender task unpark T-2`: it starts again only if it still has not started"]] as const) {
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
