import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { memoryDb, openDb, openHubDb } from "../src/db";
import { createIdentity, HubError } from "../src/hub/auth";
import { poll, type Watch } from "../src/hub/intake";
import { hubMarker } from "../src/hub/outbox";
import { serve } from "../src/hub/serve";
import { cancel, claim, findTask, propose, renew } from "../src/hub/tasks";
import { intake } from "../src/intake";
import { watches } from "../src/trackers";
import { github } from "../src/trackers/github";
import { TENDER_DIR } from "../src/util";
import { config, fakeIo, fakeTracker, gh, repoFiles, root, two, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 28, 10);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

// Shaped like the `--jq` output of `gh api --paginate repos/<repo>/issues` and `.../issues/comments`.
type Issue = { number: number; title: string; body: string; html_url: string; state: "open" | "closed"; updated_at: string; labels: string[]; assignees: string[] };
type Comment = { id: number; body: string; created_at: string; updated_at: string; issue_url: string; user: string };
const issue = (n: number, o: Partial<Issue> = {}): Issue => ({ number: n, title: `Fix ${n}`, body: "It breaks.", html_url: `https://github.com/acme/web/issues/${n}`, state: "open", updated_at: iso(0), labels: ["agent"], assignees: [], ...o });
const note = (id: number, n: number, body: string, min: number): Comment => ({ id, body, created_at: iso(min), updated_at: iso(min), issue_url: `https://api.github.com/repos/acme/web/issues/${n}`, user: "nejc" });

function world(issues: Issue[], comments: Comment[] = []) {
  const paths: string[] = [];
  const lines = (xs: { updated_at: string }[], since?: string) => ({ out: xs.filter((x) => !since || x.updated_at >= since).map((x) => JSON.stringify(x)).join("\n") });
  const fake = fakeIo((a) => {
    if (a[1] === "api" && a[2] === "user") return { out: "tender-bot\n" };
    if (a[1] !== "api" || a[2] !== "--paginate") return;
    paths.push(a[3]!);
    const url = new URL(`https://api.github.com/${a[3]}`);
    const since = url.searchParams.get("since") ?? undefined;
    if (url.pathname === "/repos/acme/web/issues/comments") return lines(comments, since);
    if (url.pathname === "/repos/acme/web/issues") return lines(issues.filter((i) => url.searchParams.get("state") === "all" || i.state === "open"), since);
    return { code: 1, err: "gh: Not Found (HTTP 404)" };
  });
  const w: Watch = { adapter: "web", system: "github", tracker: github(gh(), "box", fake.io, true, ["acme/web"]) as Watch["tracker"] };
  return { w, paths, logs: fake.logs };
}

const hub = (db: Database = memoryDb()) => {
  const owner = createIdentity(db, T0, "human", "nejc");
  return { db, owner, agent: createIdentity(db, T0, "agent", "claude", owner) };
};
const tasks = (db: Database) => db.query<{ id: number; state: string; claimed_by: number | null }, []>("SELECT id, state, claimed_by FROM tasks ORDER BY id").all();
const kinds = (db: Database) => db.query<{ kind: string }, []>("SELECT kind FROM events WHERE subject_type = 'task' ORDER BY id").all().map((e) => e.kind);
const tick = (db: Database, w: Watch, min = 1) => poll(db, () => T0 + min * 60_000, w, () => {});
const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof HubError) return e.code;
    throw e;
  }
};

test("one poll over a ready ticket creates one task with an origin ref, and ten more create none", async () => {
  const { db } = hub();
  const { w, paths } = world([issue(12), issue(13, { labels: [] }), issue(14, { assignees: ["alice"] }), issue(15, { labels: ["agent", "needs-human"] }), issue(16, { assignees: ["Tender-Bot"] })]);
  expect(await tick(db, w)).toBe(2);
  for (let i = 0; i < 10; i++) expect(await tick(db, w, 2 + i)).toBe(0);
  expect(tasks(db).map((t) => t.state)).toEqual(["open", "open"]);
  const t = findTask(db, "github:acme/web#12")!;
  expect(t).toMatchObject({ title: "Fix 12", body: "It breaks.", state: "open" });
  expect(findTask(db, "github:acme/web#16")).toBeDefined();
  expect(db.query("SELECT system, kind, external_id, url, role FROM external_refs WHERE task_id = ?").all(t.id)).toEqual([{ system: "github", kind: "ticket", external_id: "acme/web#12", url: "https://github.com/acme/web/issues/12", role: "origin" }]);
  expect(db.query("SELECT kind, name FROM identities WHERE id = ?").get(t.created_by)).toEqual({ kind: "adapter", name: "web" });
  expect(kinds(db)).toEqual(["task.created", "task.created"]);
  expect(paths[0]).toBe("repos/acme/web/issues?state=open&sort=updated&direction=asc&per_page=100");
  // The first poll set the cursor; every later one asks for changes since it, a minute back.
  expect(paths.slice(1, 3)).toEqual([`repos/acme/web/issues?state=all&since=${iso(-1)}&sort=updated&direction=asc&per_page=100`, `repos/acme/web/issues/comments?since=${iso(-1)}&sort=updated&direction=asc&per_page=100`]);
});

test("closed cancels, reassigned away releases and blocks, reopened and handed back reopen", async () => {
  const { db, agent } = hub();
  const twelve = issue(12);
  const { w } = world([twelve]);
  await tick(db, w);
  const id = findTask(db, "github:acme/web#12")!.id;
  const c = claim(db, T0, agent, id);
  const step = async (o: Partial<Issue>, min: number) => {
    Object.assign(twelve, o, { updated_at: iso(min) });
    await tick(db, w, min);
    return findTask(db, `T-${id}`)!;
  };

  expect(await step({ assignees: ["alice"] }, 2)).toMatchObject({ state: "blocked", claimed_by: null, lease_expires_at: null });
  expect(refusal(() => renew(db, T0 + 2 * 60_000, agent, { taskId: id, attemptId: c.attemptId, fence: c.fence }))).toBe("fence_stale");
  expect(db.query("SELECT end_reason FROM attempts WHERE id = ?").get(c.attemptId)).toEqual({ end_reason: "released" });
  expect((await step({ assignees: ["tender-bot"] }, 3)).state).toBe("open");

  expect((await step({ state: "closed" }, 4)).state).toBe("canceled");
  expect((await step({ state: "open" }, 5)).state).toBe("open");
  expect((await step({ state: "closed" }, 6)).state).toBe("canceled");
  // Reopened but assigned to someone else: still not tender's.
  expect((await step({ state: "open", assignees: ["alice"] }, 7)).state).toBe("blocked");
  expect((await step({ state: "closed" }, 8)).state).toBe("canceled");
  expect(kinds(db)).toEqual(["task.created", "task.claimed", "task.blocked", "task.reopened", "task.canceled", "task.reopened", "task.canceled", "task.blocked", "task.canceled"]);
  expect(tasks(db)).toHaveLength(1);
});

test("the hub never writes a state the tracker did not show", async () => {
  const { db, owner } = hub();
  const [a, b, c, d] = [issue(1), issue(2), issue(3), issue(4)];
  const { w } = world([a, b, c, d]);
  await tick(db, w);
  const id = (n: number) => findTask(db, `github:acme/web#${n}`)!.id;
  cancel(db, T0, owner, id(2));
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", [id(3)]);
  db.run("UPDATE tasks SET state = 'in_review' WHERE id = ?", [id(4)]);
  const before = kinds(db).length;
  // Ready label gone: still open and unassigned, so nothing to follow. A human's cancel and the gate's done stand against an open ticket.
  Object.assign(a, { labels: [], updated_at: iso(2) });
  for (const x of [b, c, d]) x.updated_at = iso(2);
  await tick(db, w, 2);
  expect(tasks(db).map((t) => t.state)).toEqual(["open", "canceled", "done", "in_review"]);
  Object.assign(d, { assignees: ["alice"], updated_at: iso(3) });
  Object.assign(c, { state: "closed", updated_at: iso(3) });
  await tick(db, w, 3);
  expect(tasks(db).map((t) => t.state)).toEqual(["open", "canceled", "done", "in_review"]);
  expect(kinds(db).length).toBe(before);
});

test("the poll resumes from tracker_cursors after a restart", async () => {
  const file = join(root, "tender.db");
  let { db } = hub(openHubDb(file));
  const twelve = issue(12, { updated_at: iso(5) });
  await tick(db, world([twelve, issue(13, { labels: [] })]).w);
  expect(db.query("SELECT adapter_id, cursor FROM tracker_cursors").all()).toEqual([{ adapter_id: "web", cursor: JSON.stringify({ "acme/web": iso(5) }) }]);
  db.close();

  db = openHubDb(file);
  Object.assign(twelve, { state: "closed", updated_at: iso(30) });
  const later = world([twelve, issue(14, { updated_at: iso(31) })]);
  expect(await tick(db, later.w, 32)).toBe(2);
  expect(later.paths[0]).toBe(`repos/acme/web/issues?state=all&since=${iso(4)}&sort=updated&direction=asc&per_page=100`);
  expect(tasks(db).map((t) => t.state)).toEqual(["canceled", "open"]);
  expect(JSON.parse(db.query<{ cursor: string }, []>("SELECT cursor FROM tracker_cursors").get()!.cursor)).toEqual({ "acme/web": iso(31) });
  db.close();
});

test("a failed listing keeps the cursor where it was", async () => {
  const { db } = hub();
  const ok = world([issue(12, { updated_at: iso(5) })]);
  await tick(db, ok.w);
  const cursor = db.query("SELECT cursor FROM tracker_cursors").get();
  const fake = fakeIo((a) => (a[1] === "api" && a[2] === "--paginate" ? { code: 1, err: "gh: Bad credentials (HTTP 401)" } : undefined));
  expect(await tick(db, { ...ok.w, tracker: github(gh(), "box", fake.io, true, ["acme/web"]) as Watch["tracker"] }, 2)).toBe(0);
  expect(db.query("SELECT cursor FROM tracker_cursors").get()).toEqual(cursor);
  expect(fake.logs.some((l) => l.startsWith("repo acme/web: changes skipped: gh api --paginate"))).toBe(true);
});

test("a comment carrying the hub marker is never ingested as a human comment", async () => {
  const { db } = hub();
  const twelve = issue(12);
  const comments: Comment[] = [];
  const { w } = world([twelve], comments);
  await tick(db, w);
  const id = findTask(db, "github:acme/web#12")!.id;
  comments.push(note(1, 12, `tender: on it\n\n${hubMarker(id, "k-1")}`, 2), note(2, 12, "Please also fix the footer.", 2), note(3, 99, "not a task", 2));
  twelve.updated_at = iso(2);
  expect(await tick(db, w, 3)).toBe(1);
  // The overlap sees the same comments again; each is added once.
  expect(await tick(db, w, 4)).toBe(0);
  const rows = db.query<{ actor_id: number; data: string }, [number]>("SELECT actor_id, data FROM events WHERE kind = 'task.tracker_comment' AND subject_id = ?").all(id);
  expect(rows.map((r) => JSON.parse(r.data))).toEqual([{ comment_id: "2", author: "nejc", trust: "other", body: "Please also fix the footer.", created_at: iso(2) }]);
});

test("hub serve polls the configured GitHub source on start", async () => {
  const cfg = two();
  const ws = watches(cfg, fakeIo().io);
  expect(ws.map((x) => [x.adapter, x.system])).toEqual([["gh", "github"]]);
  const { db } = hub();
  const s = serve(db, "127.0.0.1", 0, () => {}, undefined, [world([issue(12)]).w]);
  try {
    const until = Date.now() + 5000;
    while (!findTask(db, "github:acme/web#12") && Date.now() < until) await Bun.sleep(10);
    expect(findTask(db, "github:acme/web#12")?.state).toBe("open");
  } finally {
    await s.stop();
  }
});

const RULE = "intake:\n  - name: errs\n    run: .tender/intake/errs.sh\n    autoLabel: [{ minEvents: 100 }]\n";
const finding = (key: string, events = 1) => JSON.stringify({ key, title: `Err ${key}`, body: "boom", facts: { events } });

function rule(out: string, over: object = {}) {
  repoFiles["config.yaml"] = RULE;
  const { io, logs } = fakeIo((a) => (a.some((x) => x.endsWith("/clone/.tender/intake/errs.sh")) ? { out } : undefined));
  const { tr, calls } = fakeTracker({});
  const cfg = config({ intake: { enabled: ["acme/web:errs"], host: "box" }, ...over });
  return { logs, filed: () => calls.filter((c) => c.startsWith("intake ")), go: (min: number) => intake(cfg, io, TENDER_DIR, { now: T0 + min * 60_000, only: "errs", tracker: () => tr }) };
}
const intakeTasks = (db: Database) =>
  db
    .query<{ id: number; state: string; dedupe_key: string | null; ref: string; role: string; by: string }, []>(
      "SELECT t.id, t.state, t.dedupe_key, r.external_id AS ref, r.role, i.name AS by FROM tasks t JOIN external_refs r ON r.task_id = t.id JOIN identities i ON i.id = t.created_by ORDER BY t.id",
    )
    .all();

test("intake: a finding yields one task with dedupe_key rule:key however often the rule runs, and a shadow one waits for the tracker", async () => {
  const file = join(root, "hub", "hub.db");
  const r = rule([finding("a", 500), finding("b")].join("\n"), { hub: { db: file } });
  for (let i = 0; i < 5; i++) await r.go(i * 60);
  expect(r.filed()).toHaveLength(2);
  const db = openHubDb(file);
  try {
    expect(intakeTasks(db)).toEqual([
      { id: 1, state: "open", dedupe_key: "acme/web:errs:a", ref: "acme/web#101", role: "origin", by: "web" },
      { id: 2, state: "blocked", dedupe_key: "acme/web:errs:b", ref: "acme/web#102", role: "origin", by: "web" },
    ]);
    // A human hands the shadow ticket over: the poll opens its task and creates no other.
    const { w } = world([issue(101), issue(102)]);
    expect(await tick(db, w)).toBe(1);
    expect(tasks(db).map((t) => t.state)).toEqual(["open", "open"]);
    expect(kinds(db)).toEqual(["task.created", "task.created", "task.blocked", "task.reopened"]);
  } finally {
    db.close();
  }
});

test("intake: existing intake_seen rows map to tasks without re-filing", async () => {
  const db = openDb(join(root, "tender.db"));
  const seen = (key: string, n: number, state: string) => db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, last_seen_at, state) VALUES ('acme/web:errs', ?, ?, ?, ?, ?)", [key, `https://github.com/acme/web/issues/${n}`, iso(0), iso(0), state]);
  seen("a", 7, "open");
  seen("b", 8, "closed");
  seen("c", 9, "reopened");
  // The poll got to c's ticket first.
  const owner = createIdentity(db, T0, "human", "nejc");
  propose(db, T0, owner, { repo: "acme/web", title: "Fix 9", refs: [{ system: "github", externalId: "acme/web#9", kind: "ticket" }] });
  db.close();
  const r = rule([finding("a", 500), finding("b"), finding("c")].join("\n"));
  await r.go(0);
  await r.go(60);
  expect(r.filed()).toEqual([]);
  const hubDb = openHubDb(join(root, "tender.db"));
  try {
    expect(intakeTasks(hubDb)).toEqual([
      { id: 1, state: "open", dedupe_key: "acme/web:errs:c", ref: "acme/web#9", role: "origin", by: "nejc" },
      { id: 2, state: "blocked", dedupe_key: "acme/web:errs:a", ref: "acme/web#7", role: "origin", by: "web" },
    ]);
  } finally {
    hubDb.close();
  }
});
