import { expect, test } from "bun:test";
import { memoryDb, tx } from "../src/db";
import { hub } from "../src/hub/api";
import { OBSERVED_MS } from "../src/hub/areas";
import { ask, hold } from "../src/hub/asks";
import { authenticate, newAgent, ownerToken, join as redeem } from "../src/hub/auth";
import { post } from "../src/hub/messages";
import { claim, findTask, propose, report } from "../src/hub/tasks";
import { inbox } from "../src/ui/hub";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const DAY = 86_400_000;
type Item = Record<string, unknown> & { kind: string; repo: string; task: string };

// Alice's laptop covers only acme/web; her second agent and Bob's laptop cover every repo.
function hubOf() {
  const db = memoryDb();
  const owner = ownerToken(db, T0, "alice");
  ownerToken(db, T0, "bob");
  const tokens = {
    owner,
    laptop: redeem(db, T0, newAgent(db, T0, "alice-laptop", "alice", { interactive: true, repos: ["acme/web"] })).token,
    wide: redeem(db, T0, newAgent(db, T0, "alice-wide", "alice", { interactive: true })).token,
    bob: redeem(db, T0, newAgent(db, T0, "bob-laptop", "bob", { interactive: true })).token,
  };
  const who = (t: keyof typeof tokens) => authenticate(db, T0, tokens[t]);
  let now = T0;
  const api = hub(db, () => now);
  const call = (t: keyof typeof tokens, method: string, path: string, body?: object) =>
    api.fetch(new Request(`http://hub${path}`, { method, headers: { authorization: `Bearer ${tokens[t]}`, "idempotency-key": crypto.randomUUID() }, body: body && JSON.stringify(body) }));
  const page = async (t: keyof typeof tokens, after = 0) => {
    const r = await call(t, "GET", `/v1/status?inbox=${after}`);
    expect(r.status).toBe(200);
    return ((await r.json()) as { inbox: { items: Item[]; next: number | null } }).inbox;
  };
  // A task reserved for `t`'s human, claimed by `t`, then blocked on a question or in review with a PR.
  const work = (t: "laptop" | "wide" | "bob", repo: string, end: "ask" | "review") => {
    const me = who(t);
    const task = propose(db, T0, me.identityId, { repo, title: `${end} in ${repo}`, reservedFor: me.ownerId! }).task.id;
    const c = claim(db, T0, me.identityId, task, { reservedOnly: true });
    if (end === "ask") ask(db, T0, me.identityId, { taskId: task, attemptId: c.attemptId, fence: c.fence, question: `Which way in ${repo}?` });
    else report(db, T0, me.identityId, { taskId: task, attemptId: c.attemptId, fence: c.fence, outcome: "in_review", pr: `https://github.com/${repo}/pull/${task}` });
    return task;
  };
  const mention = (t: keyof typeof tokens, task: number, body: string, at = T0) => tx(db, () => post(db, at, who(t), findTask(db, `T-${task}`)!, { kind: "question", body, mentions: ["owner"] }));
  return { db, api, tokens, who, call, page, work, mention, later: (ms: number) => (now += ms) };
}

test("a developer with an open ask, a blocked reserved task and a PR in review sees all three, and nothing from repos outside the token or other humans", async () => {
  const h = hubOf();
  const blocked = h.work("laptop", "acme/web", "ask");
  const review = h.work("laptop", "acme/web", "review");
  const apiBlocked = h.work("wide", "acme/api", "ask");
  h.work("wide", "acme/api", "review");
  const bobs = h.work("bob", "acme/web", "ask");
  h.work("bob", "acme/web", "review");
  hold(h.db, T0, h.who("laptop").identityId, blocked, "claude:s1", "held for alice");
  h.mention("bob", blocked, "@alice which endpoint?");
  h.mention("bob", apiBlocked, "api question");
  h.mention("laptop", bobs, "for bob");
  h.mention("bob", review, "too old", T0 - 8 * DAY);

  const web = await h.page("laptop");
  expect(web.next).toBeNull();
  expect(web.items).toEqual([
    { kind: "ask", id: 1, repo: "acme/web", task: `T-${blocked}`, ask: "question", from: "alice-laptop", session: null, text: "Which way in acme/web?", at: T0 },
    { kind: "ask", id: 4, repo: "acme/web", task: `T-${blocked}`, ask: "hold", from: "alice-laptop", session: "claude:s1", text: "held for alice", at: T0 },
    { kind: "blocked", repo: "acme/web", task: `T-${blocked}`, title: "ask in acme/web", at: T0 },
    { kind: "in_review", repo: "acme/web", task: `T-${review}`, title: "review in acme/web", prs: [`https://github.com/acme/web/pull/${review}`], at: T0 },
    { kind: "mention", repo: "acme/web", task: `T-${blocked}`, count: 1, message_id: 1, from: "bob-laptop via bob", text: "@alice which endpoint?", at: T0 },
  ]);
  expect(JSON.stringify(web)).not.toContain("acme/api");

  // The same human through a token that covers both repos, and through her own owner token.
  const wide = await h.page("wide");
  expect(wide.items.map((i) => `${i.kind} ${i.repo}`)).toEqual(["ask acme/web", "ask acme/api", "ask acme/web", "blocked acme/web", "blocked acme/api", "in_review acme/web", "in_review acme/api", "mention acme/api", "mention acme/web"]);
  expect((await h.page("owner")).items).toEqual(wide.items);

  const bob = await h.page("bob");
  expect(bob.items.map((i) => `${i.kind} ${i.task}`)).toEqual([`ask T-${bobs}`, `blocked T-${bobs}`, `in_review T-${bobs + 1}`, `mention T-${bobs}`]);

  const plain = (await (await h.call("laptop", "GET", "/v1/status")).json()) as object;
  expect(plain).not.toHaveProperty("inbox");
  for (const bad of ["-1", "x", "1e3", ""]) expect((await h.call("laptop", "GET", `/v1/status?inbox=${bad}`)).status).toBe(400);
});

test("inbox overlaps are the current ones: a notice whose sessions stopped reporting drops off", async () => {
  const h = hubOf();
  const [mine, theirs] = [h.work("laptop", "acme/web", "ask"), h.work("bob", "acme/web", "ask")];
  const seen = (t: "laptop" | "bob", ref: string, task: number) => h.call(t, "POST", "/v1/scopes/observed", { sessions: [{ repo: "acme/web", session_ref: ref, task: `T-${task}`, paths: ["src/auth/login.ts"] }] });
  expect((await seen("laptop", "claude:s1", mine)).status).toBe(200);
  expect((await seen("bob", "claude:s2", theirs)).status).toBe(200);
  const overlap = (await h.page("laptop")).items.filter((i) => i.kind === "overlap");
  expect(overlap).toEqual([{ kind: "overlap", session: "claude:s1", repo: "acme/web", task: `T-${mine}`, other: `T-${theirs}`, by: "bob", files: "1", dirs: ["src/auth/"] }]);
  expect((await h.page("bob")).items.filter((i) => i.kind === "overlap").map((i) => i.session)).toEqual(["claude:s2"]);

  h.later(OBSERVED_MS + 1);
  expect(h.db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.overlap'").get()).toEqual({ n: 2 });
  expect((await h.page("laptop")).items.filter((i) => i.kind === "overlap")).toEqual([]);
});

test("inbox pages by offset, and tender inbox prints a page and how to get the next", async () => {
  const h = hubOf();
  const task = h.work("laptop", "acme/web", "ask");
  for (let i = 0; i < 55; i++) hold(h.db, T0, h.who("laptop").identityId, task, "claude:s1", `held ${i}`);
  const first = await h.page("laptop");
  expect(first.items).toHaveLength(50);
  expect(first.next).toBe(50);
  const second = await h.page("laptop", 50);
  expect(second.items).toHaveLength(7);
  expect(second.next).toBeNull();
  expect([...first.items, ...second.items].map((i) => `${i.kind} ${i.id ?? ""}`)).toEqual([...Array.from({ length: 56 }, (_, n) => `ask ${n + 1}`), "blocked "]);

  const node = { hub: "http://hub", tokenFile: `${root}/node.token` };
  await Bun.write(node.tokenFile, `${h.tokens.laptop}\n`);
  const io = { fetch: ((r: Request) => h.api.fetch(r)) as typeof fetch };
  const out = (await inbox(io, node)).split("\n");
  expect(out[0]).toBe(`ask 1  acme/web  T-${task}  question  from alice-laptop  Which way in acme/web?`);
  expect(out[1]).toBe(`ask 2  acme/web  T-${task}  hold  from alice-laptop  claude:s1  held 0`);
  expect(out.at(-1)).toBe("more: tender inbox --after 50");
  expect((await inbox(io, node, 50)).split("\n").slice(-2)).toEqual([`ask 56  acme/web  T-${task}  hold  from alice-laptop  claude:s1  held 54`, `blocked acme/web  T-${task}  ask in acme/web`]);
});
