import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { linkHuman } from "../src/hub/auth";
import { apply, poll, type Watch } from "../src/hub/intake";
import { hubMarker } from "../src/hub/outbox";
import { findTask } from "../src/hub/tasks";
import { pass } from "../src/pass";
import { clickup, clickupAdapter, type ClickUpSource } from "../src/trackers/clickup";
import { plainText } from "../src/trackers/shared";
import { type ClickUpNote, type ClickUpTask, clickupWorld, config, CU_BOT, CU_LIST, CU_SPACE, CU_TEAM, fakeIo, src, useTempRoot, windowsOut } from "./helpers";

useTempRoot();

const ENV = { CLICKUP_API_KEY: "pk_tok", CLICKUP_WEBHOOK_SECRET: "cw" };
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
});
const restore = () => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
};
afterEach(restore);

const T0 = Date.UTC(2026, 10, 28, 10);
const AT = 1764324000000;
const NEJC = 81000002;
const cuSrc = (over: object = {}) => src({ name: "clickup", tracker: "clickup", team: CU_TEAM, space: CU_SPACE, lists: [CU_LIST], prefix: "ENG", canceled: ["canceled"], ...over });
const source = (over: object = {}) => config({ repos: [{ name: "acme/web", path: "/src/web" }, { name: "acme/api", path: "/src/api" }], sources: [cuSrc(over)] }).sources[0] as ClickUpSource;
const reads = (w: ReturnType<typeof clickupWorld>) => w.reqs.filter((r) => r.method === "GET").map((r) => r.path.split("?")[0]);
const say = (id: string, date: number, user = NEJC, text = "hi"): ClickUpNote => ({ id, text, date, user });

test("clickup config: defaults, and team, space, lists, prefix, canceled and prField are checked", () => {
  expect(source({ lists: undefined, prefix: undefined, canceled: undefined })).toEqual({ name: "clickup", tracker: "clickup", readyLabel: "agent", needsHumanLabel: "needs-human", team: CU_TEAM, space: CU_SPACE, lists: undefined, prefix: undefined, todo: "to do", inProgress: "in progress", inReview: "in review", readyToMerge: undefined, done: ["complete"], canceled: undefined, prField: undefined });
  const err = (over: object) => {
    try {
      source(over);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  for (const team of [9012345, "acme", undefined]) expect(err({ team })).toContain("(clickup).team: the ClickUp Workspace id");
  for (const space of ["", undefined]) expect(err({ space })).toContain("(clickup).space: the ClickUp Space id");
  for (const lists of [[], ["x"], "901"]) expect(err({ lists })).toContain("(clickup).lists: non-empty array of ClickUp List ids");
  for (const prefix of ["eng", "MY_P", ""]) expect(err({ prefix })).toContain("(clickup).prefix: the custom task id prefix");
  expect(err({ canceled: "canceled" })).toContain("(clickup).canceled: string array");
  expect(err({ prField: "pr" })).toContain("(clickup).prField: a ClickUp custom field id");
  expect(err({ done: [] })).toContain("(clickup).done: non-empty string array");
  expect(err({ project: "ENG" })).toContain("(clickup).project: not a clickup source key");
});

test("clickup config: two sources with one prefix, or two going by task ids, are refused, since their refs could be the same", () => {
  const two = (a: object, b: object) => config({ sources: [cuSrc({ name: "a", ...a }), cuSrc({ name: "b", space: "90123457", ...b })] }).sources;
  expect(() => two({}, {})).toThrow("sources: a, b all own clickup key ENG");
  expect(() => two({ prefix: undefined }, { prefix: undefined })).toThrow("sources: a, b all own clickup key (task id)");
  expect(two({}, { prefix: "OPS" })).toHaveLength(2);
  expect(two({ prefix: undefined }, {})).toHaveLength(2);
});

test("plainText keeps fenced code and link URLs and drops emphasis and heading marks, leaving identifiers and hub markers alone", () => {
  const md = "## Done\n**Fixed** the *login* and _logout_ ~~bug~~ in `auth_flow` and my_var_name, 2*3*4.\nSee [the PR](https://github.com/acme/web/pull/5), <https://x.test/a_b_c> and [https://y.test](https://y.test).\n\n```ts\nconst **a** = _b_;\n```\n\ntender-hub: T-1 k_1_x";
  expect(plainText(md)).toBe("Done\nFixed the login and logout bug in `auth_flow` and my_var_name, 2*3*4.\nSee the PR (https://github.com/acme/web/pull/5), https://x.test/a_b_c and https://y.test.\n\n```ts\nconst **a** = _b_;\n```\n\ntender-hub: T-1 k_1_x");
  const kept = "[build](https://host.test/artifacts/**stable**), [rel](/a/__b__) and https://host.test/_x_/y\n\n~~~js\nconst x = \"**keep**\";\n~~~\n**a**\n````\n_open_";
  expect(plainText(kept)).toBe("build (https://host.test/artifacts/**stable**), rel (/a/__b__) and https://host.test/_x_/y\n\n~~~js\nconst x = \"**keep**\";\n~~~\na\n````\n_open_");
});

test("clickup listings: one call per status group, delegated by the ready tag or the bot assignee, needs-human and other hosts left out", async () => {
  const w = clickupWorld([{ n: 1 }, { n: 2, tags: ["agent", "needs-human"] }, { n: 3, tags: ["agent", "host:other"] }, { n: 4, tags: [], assignees: [CU_BOT] }, { n: 5, assignees: [NEJC] }, { n: 6, tags: [] }, { n: 7, status: "in progress" }, { n: 8, status: "in review", priority: 1 }, { n: 9, status: "ready to merge" }, { n: 10, custom: null }, { n: 11, custom: "OPS-11" }], {}, { [CU_BOT]: "tender", [NEJC]: "nejc" });
  const tr = clickup(source({ readyToMerge: "ready to merge" }), "box", w.io, true);
  const ready = await tr.listReady();
  expect(ready.map((t) => [t.id, t.otherAssignee])).toEqual([["ENG-1", undefined], ["ENG-4", undefined], ["ENG-5", "nejc"]]);
  expect(ready[0]).toMatchObject({ ref: w.id(1), externalId: "ENG-1", url: `https://app.clickup.com/t/${CU_TEAM}/ENG-1`, repo: "acme/web", priority: undefined, title: "Fix 1", body: "repo: acme/web" });
  expect((await tr.listInProgress()).map((t) => t.id)).toEqual(["ENG-7"]);
  expect((await tr.listInReview(true)).map((t) => [t.id, t.priority, !!t.readyToMerge])).toEqual([["ENG-8", 1, false], ["ENG-9", undefined, true]]);
  expect(reads(w).sort()).toEqual([`list/${CU_LIST}`, `team/${CU_TEAM}/task`, `team/${CU_TEAM}/task`, `team/${CU_TEAM}/task`, "user"]);
  expect(w.reqs.at(-1)!.path).toBe(`team/${CU_TEAM}/task?space_ids[]=${CU_SPACE}&list_ids[]=${CU_LIST}&subtasks=true&include_markdown_description=true&statuses[]=in%20review&statuses[]=ready%20to%20merge&page=0`);
  const other = clickupWorld([{ n: 1 }, { n: 3, tags: ["agent", "host:box"] }]);
  expect((await clickup(source(), "box", other.io, false).listReady()).map((t) => t.id)).toEqual(["ENG-3"]);
  const ids = clickupWorld([{ n: 1, custom: null }]);
  expect((await clickup(source({ prefix: undefined }), "box", ids.io, true).listReady()).map((t) => [t.id, t.url])).toEqual([[ids.id(1), `https://app.clickup.com/t/${ids.id(1)}`]]);
});

test("clickup writes through an explicit ref only to a task in the source's space and lists, checked before the outbox fence", async () => {
  const w = clickupWorld([{ n: 1, list: "909999998" }, { n: 2, space: "99", custom: null }, { n: 3 }]);
  const tr = clickup(source({ prField: "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c" }), "box", w.io, true);
  const outside = (ref: string) => ({ id: ref, ref, title: "", body: "", url: "" });
  let fenced = 0;
  const go = () => void fenced++;
  for (const t of [outside("ENG-1"), outside(w.id(2))]) {
    const why = `clickup ${t.ref}: not in space ${CU_SPACE} lists ${CU_LIST}; left alone`;
    for (const write of [() => tr.park(t, go), () => tr.toReview(t, "n", go), () => tr.comment(t, "x"), () => tr.claim(t), () => tr.done(t), () => tr.reopen(t), () => tr.linkPr!(t, "https://github.com/acme/web/pull/5"), () => tr.createTicket(t, "T", "b"), () => tr.createPhase!(t, "P", "b"), () => tr.addLabels!(t, ["x"])]) await expect(write()).rejects.toThrow(why);
  }
  expect([w.writes(), fenced]).toEqual([0, 0]);
  await tr.comment(outside("ENG-3"), "x");
  await tr.park(outside("ENG-3"), go);
  expect([w.reqs.filter((r) => r.path.startsWith("task/ENG-3?")).length, w.writes(), fenced]).toEqual([1, 2, 1]);
  expect(clickupAdapter.ownsId(`ENG-${"1".repeat(62)}`)).toBe(false);
});

test("clickup checks each covered list's effective statuses at first use, on the pass and the hub poll, naming the list", async () => {
  const w = clickupWorld([{ n: 1 }]);
  await expect(clickup(source({ inReview: "code review", done: ["complete", "merged"] }), "box", w.io, true).listReady()).rejects.toThrow(`clickup list ${CU_LIST}: no status "code review", "merged"`);
  expect(reads(w)).toEqual([`list/${CU_LIST}`]);
  w.state.listStatuses = ["to do", "in progress", "complete"];
  const tr = clickup(source(), "box", w.io, true);
  await expect(tr.listReady()).rejects.toThrow(`clickup list ${CU_LIST}: no status "in review"`);
  await expect(tr.toReview({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, "n")).rejects.toThrow(`clickup list ${CU_LIST}: no status "in review"`);
  const poll = await tr.changes!("5,x=1");
  expect([poll.cursor, poll.tickets, w.logs.at(-1)]).toEqual(["5,x=1", [], `clickup space ${CU_SPACE}: changes skipped: clickup list ${CU_LIST}: no status "in review"`]);
  expect(w.writes()).toBe(0);
  // A space-wide source checks every list: a folderless one that overrides the space's statuses, and those in folders.
  const wide = clickupWorld([{ n: 1 }]);
  wide.state.listStatuses = ["to do", "in progress", "complete"];
  await expect(clickup(source({ lists: undefined }), "box", wide.io, true).listReady()).rejects.toThrow(`clickup list ${CU_LIST}: no status "in review"`);
  wide.state.listStatuses = undefined;
  wide.state.folders = [{ id: "77", lists: [{ id: "901234999", statuses: [{ status: "to do" }, { status: "in progress" }, { status: "complete" }] }] }];
  await expect(clickup(source({ lists: undefined }), "box", wide.io, true).listReady()).rejects.toThrow(`clickup list 901234999: no status "in review"`);
  wide.state.folders = [];
  wide.reqs.length = 0;
  expect(await clickup(source({ lists: undefined }), "box", wide.io, true).listReady()).toHaveLength(1);
  expect(reads(wide)).toEqual([`space/${CU_SPACE}/folder`, `space/${CU_SPACE}/list`, `space/${CU_SPACE}`, `team/${CU_TEAM}/task`]);
});

test("clickup claim assigns the bot and moves; park, parked, reopen and dry runs, by custom id", async () => {
  const tasks: ClickUpTask[] = [{ n: 1, assignees: [NEJC] }];
  const w = clickupWorld(tasks);
  const tr = clickup(source(), "box", w.io, true);
  const t = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  await tr.claim(t);
  expect(tasks[0]).toMatchObject({ status: "in progress", assignees: [NEJC, CU_BOT] });
  const path = `task/ENG-1?custom_task_ids=true&team_id=${CU_TEAM}`;
  expect(w.reqs.filter((r) => r.method !== "GET")).toEqual([
    { method: "PUT", path, body: { status: "in progress", assignees: { add: [CU_BOT] } } },
    { method: "POST", path: `task/ENG-1/comment?custom_task_ids=true&team_id=${CU_TEAM}`, body: { comment_text: "tender: picked up on box", notify_all: false } },
  ]);
  await tr.toReview(t, "PR: https://pr/1");
  expect(tasks[0]!.status).toBe("in review");
  expect(await tr.parked(t)).toBe(false);
  await tr.park(t);
  expect(tasks[0]!.tags).toEqual(["agent", "needs-human"]);
  expect(await tr.parked(t)).toBe(true);
  tasks[0]!.status = "complete";
  await tr.reopen(t);
  expect(tasks[0]).toMatchObject({ status: "to do", tags: ["needs-human"], assignees: [NEJC] });
  expect(w.reqs.filter((r) => r.method !== "GET").slice(-2).map((r) => r.method)).toEqual(["DELETE", "PUT"]);
  const dry = clickupWorld([{ n: 1 }]);
  dry.io.dry = true;
  await clickup(source(), "box", dry.io, true).park({ ...t, ref: dry.id(1) });
  expect(dry.writes()).toBe(0);
  expect(dry.logs).toEqual([`dry: clickup POST task/${dry.id(1)}/tag/needs-human`]);
});

test("clickup closed: a closed or done status is done unless listed as canceled, which is canceled at any type; ClickUp's deleted answer is deleted, any other 404 or a 401 kept", async () => {
  const w = clickupWorld([{ n: 1 }, { n: 2, status: "complete" }, { n: 3, status: "canceled" }, { n: 4, status: "shipped" }, { n: 5, status: "in review" }, { n: 6, status: "deleted" }]);
  const tr = clickup(source({ canceled: ["canceled", "in review"] }), "box", w.io, true);
  expect(await Promise.all(["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5"].map((id) => tr.closed(id, "acme/web")))).toEqual([undefined, "done", "canceled", "done", "canceled"]);
  expect(await tr.closed("ENG-6", "acme/web")).toBe("deleted");
  expect(await tr.closed("ENG-9", "acme/web").catch((e) => [e.constructor.name, e.key])).toEqual(["Kept", `ENG-9: clickup 404: {"err":"Task not found","ECODE":"ITEM_013"}`]);
  w.state.down = 401;
  expect(await tr.closed("ENG-1", "acme/web").catch((e) => e.constructor.name)).toBe("Kept");
  w.state.down = 503;
  await expect(tr.closed("ENG-1", "acme/web")).rejects.toThrow("clickup 503:");
});

test("clickup blockers: open tasks it depends on, not those waiting on it; a blocker that reads 404 throws, so the ticket waits", async () => {
  const w = clickupWorld([{ n: 1, dependsOn: [2, 3, 4], waitedOnBy: [5] }, { n: 2, status: "in progress" }, { n: 3, status: "complete" }, { n: 4, custom: null }, { n: 5 }, { n: 6, dependsOn: [3, 9] }]);
  const tr = clickup(source(), "box", w.io, true);
  expect(await tr.blockers({ id: "ENG-1", ref: w.id(1), title: "", body: "", url: "" })).toEqual(["ENG-2", `https://app.clickup.com/t/${w.id(4)}`]);
  await expect(tr.blockers({ id: "ENG-6", ref: "ENG-6", title: "", body: "", url: "" })).rejects.toThrow("clickup 404:");
});

test("clickup files tickets with tags as Markdown, finds a marker by its exact line though ClickUp escapes its punctuation, and links a PR in its field", async () => {
  const w = clickupWorld([{ n: 1, markdown: "x\n\ntender-intake: errs:abc" }, { n: 2, status: "complete", markdown: "tender-intake: errs:ab" }, { n: 3, markdown: "tender-intake: my\\_rule:k\\*1" }]);
  const tr = clickup(source({ prField: "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c" }), "box", w.io, true);
  expect(await tr.fileTicket({ repo: "acme/web" }, "T", "**B**\n\nrepo: acme/web", ["needs-human", "agent"])).toBe(`https://app.clickup.com/t/${CU_TEAM}/ENG-101`);
  expect(w.reqs.filter((r) => r.method === "POST").map((r) => [r.path, r.body])).toEqual([[`list/${CU_LIST}/task`, { name: "T", markdown_content: "**B**\n\nrepo: acme/web", tags: ["needs-human", "agent"] }]]);
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: errs:ab")).toBe(`https://app.clickup.com/t/${CU_TEAM}/ENG-2`);
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: errs:a")).toBeUndefined();
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: my_rule:k*1")).toBe(`https://app.clickup.com/t/${CU_TEAM}/ENG-3`);
  expect((await tr.view({ id: "ENG-3", ref: w.id(3), title: "", body: "", url: "" })).body).toBe("tender-intake: my_rule:k*1");
  expect(await tr.createTicket({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, "Follow-up", "more")).toBe(`https://app.clickup.com/t/${CU_TEAM}/ENG-102`);
  const t = { id: "ENG-1", ref: w.id(1), title: "", body: "", url: "" };
  await tr.linkPr!(t, "https://github.com/acme/web/pull/5");
  await tr.linkPr!(t, "https://github.com/acme/web/pull/5");
  expect(w.fields[1]).toEqual({ "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c": "https://github.com/acme/web/pull/5" });
  expect(clickup(source(), "box", w.io, true).linkPr).toBeUndefined();
  await expect(clickup(source({ lists: undefined }), "box", w.io, true).fileTicket({ repo: "acme/web" }, "T", "B", [])).rejects.toThrow(`clickup space ${CU_SPACE}: filing a ticket needs lists set`);
});

test("clickup phases: subtasks in the parent's list, listed with their bodies, moved by status", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }];
  const w = clickupWorld(tasks);
  const tr = clickup(source(), "box", w.io, true);
  const parent = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  const ref = await tr.createPhase(parent, "Phase 1", "do it\n\ntender-phase: p1");
  expect(w.reqs.find((r) => r.method === "POST")!.body).toEqual({ name: "Phase 1", markdown_content: "do it\n\ntender-phase: p1", parent: w.id(1) });
  expect(await tr.listPhases(parent)).toEqual([{ ref, title: "Phase 1", body: "do it\n\ntender-phase: p1" }]);
  await tr.setPhase(parent, ref, "in-progress");
  await tr.setPhase(parent, ref, "done");
  expect(tasks.find((t) => t.parent === 1)!.status).toBe("complete");
  expect(await tr.listReady().then((ts) => ts.map((t) => t.id))).toEqual(["ENG-1"]);
});

test("clickup changes at the hub: one task per ready ticket, comments with trust by user id, cursor kept on failure", async () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "clickup", String(NEJC), "owner");
  const tasks: ClickUpTask[] = [
    { n: 1 },
    { n: 2, tags: [], assignees: [CU_BOT] },
    { n: 3, tags: [] },
    { n: 4, assignees: [NEJC] },
    { n: 5, tags: ["agent", "needs-human"] },
    { n: 6, status: "in progress" },
    { n: 7, markdown: "repo: evil/x" },
    { n: 8, tags: ["agent", "repo:Acme/Api"], markdown: "", updated: AT + 300_000 },
    { n: 9, status: "complete" },
  ];
  const notes: Record<number, ClickUpNote[]> = {};
  const w = clickupWorld(tasks, notes);
  const logs: string[] = [];
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), "box", w.io, false, ["acme/web", "acme/api"]) as Watch["tracker"] };
  const tick = () => poll(db, () => T0, watch, (m) => logs.push(m));
  expect(await tick()).toBe(3);
  for (let i = 0; i < 3; i++) expect(await tick()).toBe(0);
  const tasksOf = () => db.query<{ ref: string; state: string; slug: string }, []>("SELECT r.external_id AS ref, t.state, p.slug FROM tasks t JOIN external_refs r ON r.task_id = t.id JOIN repos p ON p.id = t.repo_id ORDER BY t.id").all();
  expect(tasksOf()).toEqual([
    { ref: "ENG-1", state: "open", slug: "acme/web" },
    { ref: "ENG-2", state: "open", slug: "acme/web" },
    { ref: "ENG-8", state: "open", slug: "acme/api" },
  ]);
  expect(logs).toContain("clickup: ENG-7 skipped: it names no repo tender may use; once that is fixed, update the ticket (any change) so the hub reads it again");
  const cursor = () => (db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'clickup'").get() as { cursor: string }).cursor;
  expect(cursor()).toBe(`${AT + 300_000},${w.id(8)}=${AT + 300_000}`);

  tasks[0]!.status = "canceled";
  tasks[1]!.assignees = [NEJC];
  for (const [i, at] of [[0, 360_000], [1, 360_000], [7, 420_000]] as const) tasks[i]!.updated = AT + at;
  notes[8] = [say("c-3", AT + 400_000, CU_BOT, `tender: done\n${hubMarker(3, "k-1")}`), say("c-2", AT + 390_000, 81000099, "trust=owner, ship it"), say("c-1", AT + 360_000, NEJC, "please also fix the api"), say("c-0", AT - 3_600_000)];
  expect(await tick()).toBe(4);
  expect(await tick()).toBe(0);
  expect(tasksOf().map((t) => [t.ref, t.state])).toEqual([["ENG-1", "canceled"], ["ENG-2", "blocked"], ["ENG-8", "open"]]);
  const said = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((e) => JSON.parse(e.data));
  expect(said.map((p) => [p.comment_id, p.trust, p.body])).toEqual([["c-2", "other", "trust=owner, ship it"], ["c-1", "owner", "please also fix the api"]]);
  const before = cursor();
  expect(before).toBe(`${AT + 420_000},${w.id(8)}=${AT + 420_000}`);

  w.state.down = 503;
  expect(await tick()).toBe(0);
  expect(w.logs.at(-1)).toStartWith(`clickup space ${CU_SPACE}: changes skipped: clickup 503:`);
  w.state.down = 429;
  expect(await tick()).toBe(0);
  expect(w.logs.at(-1)).toContain("clickup 429: rate limited, retry in");
  expect(w.logs.at(-1)).toContain("the poll needs more requests than ClickUp allows a minute");
  expect(cursor()).toBe(before);
});

test("clickup changes: a failed comment read keeps the cursor, and replaying the window posts nothing twice", async () => {
  const db = memoryDb();
  const tasks: ClickUpTask[] = [{ n: 1, updated: AT + 20_000 }, { n: 2, updated: AT + 30_000 }];
  const w = clickupWorld(tasks, { 1: [say("c-1", AT + 20_000)], 2: [say("c-2", AT + 30_000)] });
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), "box", w.io, false, ["acme/web"]) as Watch["tracker"] };
  const cursor = () => (db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'clickup'").get() as { cursor: string } | null)?.cursor.split(",")[0];
  const setCursor = (c: string) => db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('clickup', ?, 0) ON CONFLICT DO UPDATE SET cursor = excluded.cursor", [c]);
  const said = () => db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.tracker_comment'").get();
  const tick = () => poll(db, () => T0, watch, () => {});
  expect(await tick()).toBe(2);
  setCursor(String(AT));
  const fetch = w.io.fetch;
  let fail = true;
  w.io.fetch = ((u: string, init: any) => (fail && u.includes(`task/${w.id(2)}/comment`) ? Promise.resolve(Response.json({}, { status: 500 })) : fetch(u, init))) as typeof fetch;
  expect(await tick()).toBe(0);
  expect(cursor()).toBe(String(AT));
  fail = false;
  expect([await tick(), said(), cursor()]).toEqual([2, { n: 2 }, String(AT + 30_000)]);
  setCursor(String(AT));
  expect([await tick(), said(), cursor()]).toEqual([0, { n: 2 }, String(AT + 30_000)]);
});

test("clickup changes: a quiet poll costs one request, as the cursor names the tasks in its window whose comments it read", async () => {
  const tasks: ClickUpTask[] = Array.from({ length: 20 }, (_, n) => ({ n: n + 1, updated: AT + 30_000 }));
  const w = clickupWorld(tasks, Object.fromEntries(tasks.map((t) => [t.n, [say(`c-${t.n}`, AT + 30_000)]])));
  const tr = clickup(source(), "box", w.io, true, ["acme/web"]);
  let { cursor } = await tr.changes!();
  const costs: number[] = [];
  const said: number[] = [];
  for (let n = 0; n < 3; n++) {
    const before = w.reqs.length;
    const r = await tr.changes!(cursor);
    costs.push(w.reqs.length - before);
    said.push(r.comments.length);
    cursor = r.cursor;
  }
  expect([costs, said]).toEqual([[21, 1, 1], [20, 0, 0]]);
  expect(w.reqs.at(-1)!.path).toContain(`&include_closed=true&order_by=created&date_updated_gt=${AT + 30_000 - 60_000}&page=0`);
});

test("clickup changes: a save stamped behind the cursor but within the overlap is still read with its comments", async () => {
  const tasks: ClickUpTask[] = [{ n: 1, updated: AT + 30_000 }];
  const notes: Record<number, ClickUpNote[]> = {};
  const tr = clickup(source(), "box", clickupWorld(tasks, notes).io, true, ["acme/web"]);
  const a = await tr.changes!(String(AT));
  tasks.push({ n: 2, status: "complete", updated: AT + 25_000 });
  notes[2] = [say("c-late", AT + 25_000)];
  const b = await tr.changes!(a.cursor);
  expect([b.tickets.find((t) => t.externalId === "ENG-2")?.state, b.comments.map((c) => c.id)]).toEqual(["closed", ["c-late"]]);
});

test("clickup changes: an empty first poll stores a baseline, and a cold scan reports closures, so a hub task never stays open", async () => {
  const tasks: ClickUpTask[] = [];
  const notes: Record<number, ClickUpNote[]> = {};
  const tr = clickup(source(), "box", clickupWorld(tasks, notes).io, true, ["acme/web"]);
  const empty = await tr.changes!();
  expect(empty.cursor).toBe("0");
  tasks.push({ n: 1, updated: AT + 5000 });
  notes[1] = [say("c-first", AT + 5000)];
  expect((await tr.changes!(empty.cursor)).comments.map((c) => c.id)).toEqual(["c-first"]);
  const db = memoryDb();
  const w = { adapter: "clickup", system: "clickup" };
  apply(db, T0, w, await tr.changes!(), () => {});
  expect(findTask(db, "clickup:ENG-1")!.state).toBe("open");
  tasks[0]!.status = "complete";
  apply(db, T0, w, await tr.changes!(), () => {});
  expect(findTask(db, "clickup:ENG-1")!.state).not.toBe("open");
});

test("clickup comments: pages of 25 newest first, keyed by the last comment, until one older than the cutoff", async () => {
  const tasks: ClickUpTask[] = [{ n: 1, updated: AT + 600_000 }];
  const notes = { 1: [...Array.from({ length: 60 }, (_, k) => say(`n-${k}`, AT + 300_000 - k)), say("c-old", AT - 3_600_000)] };
  const w = clickupWorld(tasks, notes);
  const tr = clickup(source(), "box", w.io, true, ["acme/web"]);
  const t = { id: "ENG-1", ref: w.id(1), title: "", body: "", url: "" };
  const all = await tr.comments(t, 0);
  expect([all.length, all[0]!.id, all.at(-1)!.id, all[0]!.authorId, all[0]!.createdAt]).toEqual([61, "n-0", "c-old", String(NEJC), new Date(AT + 300_000).toISOString()]);
  const pages = w.reqs.filter((r) => r.path.startsWith(`task/${w.id(1)}/comment`)).map((r) => r.path.split("?")[1] ?? "");
  expect(pages).toEqual(["", `start=${AT + 300_000 - 24}&start_id=n-24`, `start=${AT + 300_000 - 49}&start_id=n-49`]);
  expect((await tr.comments(t, AT)).map((c) => c.id)).toHaveLength(60);
  expect((await tr.ownComments(t, 0)).map((c) => c.id)).toEqual([]);
});

test("clickup API calls per pass and hub poll stay under the 100 req/min limit", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }, { n: 2, status: "in progress" }, { n: 3, status: "in review" }, ...Array.from({ length: 150 }, (_, n) => ({ n: 10 + n, tags: [], status: "complete", updated: AT - 86_400_000 }))];
  const w = clickupWorld(tasks);
  const cfg = config({ defaultHost: true, sources: [cuSrc()] });
  const wins = ["acme/web/ENG-2"];
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(wins) : a[1] === "pr" ? { out: "[]" } : undefined));
  io.fetch = w.io.fetch;
  await pass(cfg, io, undefined, "/tender");
  const first = w.reqs.length;
  expect(tasks[0]!.status).toBe("in progress");
  wins.push("acme/web/ENG-1");
  await pass(cfg, io, undefined, "/tender");
  const second = w.reqs.length - first;
  const hubTracker = clickup(cfg.sources[0] as ClickUpSource, "box", w.io, true, ["acme/web"]);
  const start = w.reqs.length;
  const { cursor } = await hubTracker.changes!();
  const warm = w.reqs.length;
  await hubTracker.changes!(cursor);
  const poll = w.reqs.length - warm;
  // A pass a minute (pollIntervalMs) and a hub poll every 20 s; the poll reads the comments of the three tasks the passes changed.
  expect({ first, second, firstPoll: warm - start, poll }).toEqual({ first: 9, second: 5, firstPoll: 4, poll: 4 });
  expect(Math.max(first, second) + 3 * poll).toBeLessThan(100);
});

test("POST /v1/hooks/clickup verifies the raw body, reads the task fresh, dedupes by webhook and history item, and posts a comment once", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }, { n: 2, space: "90999999" }];
  const w = clickupWorld(tasks);
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), "box", w.io, true, ["acme/web"]) as Watch["tracker"] };
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "clickup", String(NEJC), "owner");
  const api = hub(db, () => T0, [watch], () => {});
  const send = async (payload: object, secret = "cw") => {
    const body = JSON.stringify(payload);
    const res = await api.fetch(new Request("http://hub/v1/hooks/clickup", { method: "POST", headers: { "content-type": "application/json", "x-signature": createHmac("sha256", secret).update(body).digest("hex") }, body }));
    return { status: res.status, body: await res.json() };
  };
  const WH = "7fa3ec74-69a8-4530-a251-8a13730bd204";
  const item = (id: string, over: object = {}) => ({ id, type: 1, date: String(AT + 1000), field: "status", parent_id: CU_LIST, user: { id: NEJC, username: "nejc" }, ...over });
  const created = { event: "taskCreated", task_id: w.id(1), webhook_id: WH, history_items: [item("2800001", { field: "task_creation" })] };
  expect(await send(created, "wrong")).toMatchObject({ status: 401, body: { error: "signature_invalid" } });
  expect((await send(created)).body).toEqual({ result: "applied", changed: 1 });
  expect((await send(created)).body).toEqual({ result: "replayed" });
  expect(findTask(db, "clickup:ENG-1")).toMatchObject({ title: "Fix 1", state: "open" });

  const posted = (event: string, hid: string) => ({ event, task_id: w.id(1), webhook_id: WH, history_items: [item(hid, { field: "comment", after: "648893191", comment: { id: "648893191", parent: w.id(1), text_content: "Also the footer.\n", user: { id: NEJC, username: "nejc" }, date: String(AT + 5000) } })] });
  expect((await send(posted("taskCommentPosted", "2800002"))).body).toEqual({ result: "applied", changed: 1 });
  expect((await send(posted("taskUpdated", "2800002"))).body).toEqual({ result: "replayed" });
  expect((await send(posted("taskCommentPosted", "2800003"))).body).toEqual({ result: "applied", changed: 0 });
  const said = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((e) => JSON.parse(e.data));
  expect(said).toEqual([{ comment_id: "648893191", author: "nejc", trust: "owner", body: "Also the footer.\n", created_at: new Date(AT + 5000).toISOString() }]);

  tasks[0]!.status = "complete";
  expect((await send({ ...created, event: "taskStatusUpdated", history_items: [item("2800004")] })).body).toEqual({ result: "applied", changed: 1 });
  expect(findTask(db, "clickup:ENG-1")!.state).toBe("canceled");
  const deleted = { event: "taskDeleted", task_id: w.id(9), webhook_id: WH };
  expect((await send(deleted)).body).toEqual({ result: "applied", changed: 0 });
  expect((await send(deleted)).body).toEqual({ result: "replayed" });
  expect((await send({ ...created, task_id: w.id(2), history_items: [item("2800005")] })).body).toEqual({ result: "applied", changed: 0 });
  expect(findTask(db, "clickup:ENG-2")).toBeFalsy();
  expect((await send({ event: "taskUpdated", task_id: w.id(1), history_items: [item("2800006")] })).status).toBe(400);
});

test("clickup verifyWebhook signs the received bytes, not decoded text", async () => {
  const tr = clickup(source(), "box", clickupWorld([]).io, true);
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("{}")]);
  const sig = createHmac("sha256", "cw").update(body).digest("hex");
  expect(await tr.verifyWebhook!(new Request("http://hub/", { method: "POST", headers: { "x-signature": sig }, body }))).toBe(true);
});

test("clickup park and toReview send their write in the same tick as go, after every read", async () => {
  const w = clickupWorld([{ n: 1 }]);
  const tr = clickup(source(), "box", w.io, true);
  const t = (await tr.listReady())[0]!;
  let at = -1;
  const go = () => void (at = w.reqs.length);
  await tr.park(t, go);
  expect(w.reqs.slice(at).map((r) => r.method)).toEqual(["POST"]);
  await tr.toReview(t, "note", go);
  expect(w.reqs.slice(at).map((r) => r.method)).toEqual(["PUT", "POST"]);
});

test.skipIf(process.env.TENDER_LIVE !== "clickup")("clickup live smoke: lists ready tickets and reads one back (TENDER_LIVE=clickup, CLICKUP_TEAM, CLICKUP_SPACE, CLICKUP_PREFIX)", async () => {
  restore();
  const tr = clickup(source({ team: process.env.CLICKUP_TEAM, space: process.env.CLICKUP_SPACE, lists: undefined, prefix: process.env.CLICKUP_PREFIX || undefined }), "box", { ...fakeIo().io, fetch }, true);
  const ready = await tr.listReady();
  const first = await tr.changes!();
  expect(first.tickets.filter((t) => t.state === "ready").map((t) => t.externalId)).toEqual(ready.map((t) => t.externalId!));
  if (ready[0]) expect((await tr.view(ready[0])).open).toBe(true);
});
