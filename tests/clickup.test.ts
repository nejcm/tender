import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { linkHuman } from "../src/hub/auth";
import { apply, poll, type Watch } from "../src/hub/intake";
import { hubMarker } from "../src/hub/outbox";
import { findTask } from "../src/hub/tasks";
import { clickup, clickupAdapter, type ClickUpSource } from "../src/trackers/clickup";
import { plainText } from "../src/trackers/shared";
import { type ClickUpNote, type ClickUpTask, clickupWorld, config, CU_AUTHOR, CU_BOT, CU_LIST, CU_SPACE, CU_TEAM, fakeIo, src, useTempRoot } from "./helpers";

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
const source = (over: object = {}) => config({ repos: [{ name: "acme/web", path: "/src/web" }, { name: "acme/api", path: "/src/api" }], hub: { sources: [cuSrc(over)] } }).sources[0] as ClickUpSource;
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
  const two = (a: object, b: object) => config({ hub: { sources: [cuSrc({ name: "a", ...a }), cuSrc({ name: "b", space: "90123457", ...b })] } }).sources;
  expect(() => two({}, {})).toThrow("sources: a, b all own clickup key ENG");
  expect(() => two({ prefix: undefined }, { prefix: undefined })).toThrow("sources: a, b all own clickup key (task id)");
  expect(two({}, { prefix: "OPS" })).toHaveLength(2);
  expect(two({ prefix: undefined }, {})).toHaveLength(2);
});

test("plainText breaks a tender marker that dropping Markdown would form, and keeps one that stood as is", () => {
  const md = "tender-**intake**-recheck: errs:a\ntender-~~in~~take: errs:b\ntender-[hub](hub): T-2 x\n\ntender-hub: T-1 ask:3";
  expect(plainText(md)).toBe("tender_intake-recheck: errs:a\ntender_intake: errs:b\ntender_hub: T-2 x\n\ntender-hub: T-1 ask:3");
});

test("clickup ticket: a source going by task ids derives the task's URL without its team", () => {
  expect(clickupAdapter.ticket(source({ prefix: undefined }), "86c1a2b3")?.url).toBe("https://app.clickup.com/t/86c1a2b3");
});

test("plainText keeps fenced code and link URLs and drops emphasis and heading marks, leaving identifiers and hub markers alone", () => {
  const md = "## Done\n**Fixed** the *login* and _logout_ ~~bug~~ in `auth_flow` and my_var_name, 2*3*4.\nSee [the PR](https://github.com/acme/web/pull/5), <https://x.test/a_b_c> and [https://y.test](https://y.test).\n\n```ts\nconst **a** = _b_;\n```\n\ntender-hub: T-1 k_1_x";
  expect(plainText(md)).toBe("Done\nFixed the login and logout bug in `auth_flow` and my_var_name, 2*3*4.\nSee the PR (https://github.com/acme/web/pull/5), https://x.test/a_b_c and https://y.test.\n\n```ts\nconst **a** = _b_;\n```\n\ntender-hub: T-1 k_1_x");
  const kept = "[build](https://host.test/artifacts/**stable**), [rel](/a/__b__) and https://host.test/_x_/y\n\n~~~js\nconst x = \"**keep**\";\n~~~\n**a**\n````\n_open_";
  expect(plainText(kept)).toBe("build (https://host.test/artifacts/**stable**), rel (/a/__b__) and https://host.test/_x_/y\n\n~~~js\nconst x = \"**keep**\";\n~~~\na\n````\n_open_");
});

test.each([
  ["a [ inside a label", "[[a](https://x.test/1)", "[a (https://x.test/1)"],
  ["a link right after one with a space in its URL", "[a]([b c](https://x.test/1)", "[a](b c (https://x.test/1)"],
  ["a [ inside a URL", "[a](/x[b](https://x.test/1)", "a (/x[b](https://x.test/1)"],
  ["a title, after a link that is none", '[a](/x y) [b](/z "t")', "[a](/x y) b (/z)"],
  ["a link inside an unclosed title", '[a](/x "t [b](/z)', '[a](/x "t b (/z)'],
  ["an autolink after an unclosed one", "<https://a.test <https://b.test>", "<https://a.test https://b.test"],
  ["** and __ crossing", "**a __b** c__", "a __b c__"],
  ["a ** left open before a pair of __", "**a __b__", "**a b"],
  ["a second ** opener inside a pair", "**a **b**", "a **b"],
  ["a ** closed only on the next line", "**a\n**b**", "**a\nb"],
  ["a closer before a word character", "**a**b **c**", "a**b **c"],
  ["*** around a word", "***a***", "a"],
  ["typed NUL characters", "https://x.test a \x000\x00 b \x005\x00 c", "https://x.test a 0 b 5 c"],
])("plainText converts %s", (_, md, text) => {
  expect(plainText(md)).toBe(text);
});

test.each([
  ["![", 50_000, ""],
  ["[a](", 30_000, ""],
  ["[a](", 30_000, " b)"],
  ["<https://a", 25_000, ""],
  [" **a __b", 18_000, ""],
  [" **a", 40_000, " **"],
])("plainText handles a long line of unclosed %p, %d times, before %p", (opener, times, end) => {
  const md = `x${opener.repeat(times)}${end}`;
  const started = performance.now();
  expect(plainText(md) === md).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("clickup changes: delegated by the ready tag or the bot assignee; needs-human and another assignee are not ready; a task with no custom id is left out", async () => {
  const w = clickupWorld([{ n: 1 }, { n: 2, tags: ["agent", "needs-human"] }, { n: 4, tags: [], assignees: [CU_BOT] }, { n: 5, assignees: [NEJC] }, { n: 6, tags: [] }, { n: 8, status: "in review", priority: 1 }, { n: 10, custom: null }, { n: 11, custom: "OPS-11" }], {}, { [CU_BOT]: "tender", [NEJC]: "nejc" });
  const { tickets } = await clickup(source(), w.io, ["acme/web"]).changes!();
  const by = (id: string) => tickets.find((t) => t.id === id)!;
  expect(tickets.map((t) => [t.id, t.state, t.otherAssignee]).sort()).toEqual([["ENG-1", "ready", undefined], ["ENG-2", "open", undefined], ["ENG-4", "ready", undefined], ["ENG-5", "open", "nejc"], ["ENG-6", "open", undefined], ["ENG-8", "open", undefined]]);
  expect(by("ENG-1")).toMatchObject({ ref: w.id(1), externalId: "ENG-1", url: `https://app.clickup.com/t/${CU_TEAM}/ENG-1`, repo: "acme/web", priority: undefined, title: "Fix 1", body: "repo: acme/web", authorId: String(CU_AUTHOR) });
  expect((await clickup(source(), w.io, ["acme/web"]).view(by("ENG-5"))).authorId).toBe(String(CU_AUTHOR));
  expect(by("ENG-8").priority).toBe(1);
  const ids = clickupWorld([{ n: 1, custom: null }]);
  expect((await clickup(source({ prefix: undefined }), ids.io, ["acme/web"]).changes!()).tickets.map((t) => [t.id, t.url])).toEqual([[ids.id(1), `https://app.clickup.com/t/${ids.id(1)}`]]);
});

test("clickup writes through an explicit ref only to a task in the source's space and lists, checked before the outbox fence", async () => {
  const w = clickupWorld([{ n: 1, list: "909999998" }, { n: 2, space: "99", custom: null }, { n: 3 }]);
  const tr = clickup(source({ prField: "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c" }), w.io);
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

test("clickup reads a task named by a ref only in the source's space and lists: no title, labels, blockers, state or comments of another", async () => {
  const w = clickupWorld([{ n: 1, list: "909999998", dependsOn: [3] }, { n: 2, space: "99", custom: null, status: "complete" }, { n: 3 }], { 1: [say("c-1", AT)], 2: [say("c-2", AT)], 3: [say("c-3", AT)] });
  const tr = clickup(source(), w.io);
  const at = (ref: string) => ({ id: ref, ref, title: "", body: "", url: "" });
  for (const t of [at("ENG-1"), at(w.id(2))])
    for (const read of [() => tr.view(t), () => tr.parked(t), () => tr.blockers(t), () => tr.closed(t.id, "acme/web"), () => tr.comments(t, 0), () => tr.ownComments(t, 0)]) await expect(read()).rejects.toThrow(`clickup ${t.ref}: not in space ${CU_SPACE} lists ${CU_LIST}; left alone`);
  expect(reads(w).filter((p) => p.endsWith("/comment"))).toEqual([]);
  expect((await tr.comments(at("ENG-3"), 0)).map((c) => c.id)).toEqual(["c-3"]);
});

test("clickup checks each covered list's effective statuses at first use, on a move and the hub poll, naming the list", async () => {
  const w = clickupWorld([{ n: 1 }]);
  const one = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  await expect(clickup(source({ inReview: "code review", done: ["complete", "merged"] }), w.io).toReview(one, "n")).rejects.toThrow(`clickup list ${CU_LIST}: no status "code review", "merged"`);
  expect(reads(w)).toEqual([`list/${CU_LIST}`, "task/ENG-1"]);
  w.state.listStatuses = ["to do", "in progress", "complete"];
  const tr = clickup(source(), w.io);
  await expect(tr.toReview(one, "n")).rejects.toThrow(`clickup list ${CU_LIST}: no status "in review"`);
  const poll = await tr.changes!("5,x=1");
  expect([poll.cursor, poll.tickets, w.logs.at(-1)]).toEqual(["5,x=1", [], `clickup space ${CU_SPACE}: changes skipped: clickup list ${CU_LIST}: no status "in review"`]);
  expect(w.writes()).toBe(0);
  // A space-wide source checks every list: a folderless one that overrides the space's statuses, and those in folders.
  const wide = clickupWorld([{ n: 1 }]);
  wide.state.listStatuses = ["to do", "in progress", "complete"];
  await expect(clickup(source({ lists: undefined }), wide.io).toReview(one, "n")).rejects.toThrow(`clickup list ${CU_LIST}: no status "in review"`);
  wide.state.listStatuses = undefined;
  wide.state.folders = [{ id: "77", lists: [{ id: "901234999", statuses: [{ status: "to do" }, { status: "in progress" }, { status: "complete" }] }] }];
  await expect(clickup(source({ lists: undefined }), wide.io).toReview(one, "n")).rejects.toThrow(`clickup list 901234999: no status "in review"`);
  wide.state.folders = [];
  wide.reqs.length = 0;
  expect((await clickup(source({ lists: undefined }), wide.io, ["acme/web"]).changes!()).tickets).toHaveLength(1);
  expect(reads(wide)).toEqual([`space/${CU_SPACE}/folder`, `space/${CU_SPACE}/list`, `space/${CU_SPACE}`, `team/${CU_TEAM}/task`]);
});

test("clickup claim assigns the bot and moves; park, parked, reopen and dry runs, by custom id", async () => {
  const tasks: ClickUpTask[] = [{ n: 1, assignees: [NEJC] }];
  const w = clickupWorld(tasks);
  const tr = clickup(source(), w.io);
  const t = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  await tr.claim(t, "box");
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
  await clickup(source(), dry.io).park({ ...t, ref: dry.id(1) });
  expect(dry.writes()).toBe(0);
  expect(dry.logs).toEqual([`dry: clickup POST task/${dry.id(1)}/tag/needs-human`]);
});

test("clickup closed: a closed or done status is done unless listed as canceled, which is canceled at any type; ClickUp's deleted answer is deleted, any other 404 or a 401 kept", async () => {
  const w = clickupWorld([{ n: 1 }, { n: 2, status: "complete" }, { n: 3, status: "canceled" }, { n: 4, status: "shipped" }, { n: 5, status: "in review" }, { n: 6, status: "deleted" }]);
  const tr = clickup(source({ inReview: "in progress", canceled: ["canceled", "in review"] }), w.io);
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
  const tr = clickup(source(), w.io);
  expect(await tr.blockers({ id: "ENG-1", ref: w.id(1), title: "", body: "", url: "" })).toEqual(["ENG-2", `https://app.clickup.com/t/${w.id(4)}`]);
  await expect(tr.blockers({ id: "ENG-6", ref: "ENG-6", title: "", body: "", url: "" })).rejects.toThrow("clickup 404:");
});

test("clickup files tickets with tags as Markdown, finds a marker by its exact line though ClickUp escapes its punctuation, and links a PR in its field", async () => {
  const w = clickupWorld([{ n: 1, markdown: "x\n\ntender-intake: errs:abc" }, { n: 2, status: "complete", markdown: "tender-intake: errs:ab" }, { n: 3, markdown: "tender-intake: my\\_rule:k\\*1" }]);
  const tr = clickup(source({ prField: "0f6a5b7c-1d2e-4f3a-8b9c-0d1e2f3a4b5c" }), w.io);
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
  expect(clickup(source(), w.io).linkPr).toBeUndefined();
  await expect(clickup(source({ lists: undefined }), w.io).fileTicket({ repo: "acme/web" }, "T", "B", [])).rejects.toThrow(`clickup space ${CU_SPACE}: filing a ticket needs lists set`);
});

test("clickup phases: subtasks in the parent's list, listed with their bodies, moved by status", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }];
  const w = clickupWorld(tasks);
  const tr = clickup(source(), w.io);
  const parent = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  const ref = await tr.createPhase(parent, "Phase 1", "do it\n\ntender-phase: p1");
  expect(w.reqs.find((r) => r.method === "POST")!.body).toEqual({ name: "Phase 1", markdown_content: "do it\n\ntender-phase: p1", parent: w.id(1) });
  expect(await tr.listPhases(parent)).toEqual([{ ref, title: "Phase 1", body: "do it\n\ntender-phase: p1" }]);
  await tr.setPhase(parent, ref, "in-progress");
  await tr.setPhase(parent, ref, "done");
  expect(tasks.find((t) => t.parent === 1)!.status).toBe("complete");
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
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), w.io, ["acme/web", "acme/api"]) as Watch["tracker"] };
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
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), w.io, ["acme/web"]) as Watch["tracker"] };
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
  const tr = clickup(source(), w.io, ["acme/web"]);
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
  const tr = clickup(source(), clickupWorld(tasks, notes).io, ["acme/web"]);
  const a = await tr.changes!(String(AT));
  tasks.push({ n: 2, status: "complete", updated: AT + 25_000 });
  notes[2] = [say("c-late", AT + 25_000)];
  const b = await tr.changes!(a.cursor);
  expect([b.tickets.find((t) => t.externalId === "ENG-2")?.state, b.comments.map((c) => c.id)]).toEqual(["closed", ["c-late"]]);
});

test("clickup changes: an empty first poll stores a baseline, and a cold scan reports closures, so a hub task never stays open", async () => {
  const tasks: ClickUpTask[] = [];
  const notes: Record<number, ClickUpNote[]> = {};
  const tr = clickup(source(), clickupWorld(tasks, notes).io, ["acme/web"]);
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
  const tr = clickup(source(), w.io, ["acme/web"]);
  const t = { id: "ENG-1", ref: w.id(1), title: "", body: "", url: "" };
  const all = await tr.comments(t, 0);
  expect([all.length, all[0]!.id, all.at(-1)!.id, all[0]!.authorId, all[0]!.createdAt]).toEqual([61, "n-0", "c-old", String(NEJC), new Date(AT + 300_000).toISOString()]);
  const pages = w.reqs.filter((r) => r.path.startsWith(`task/${w.id(1)}/comment`)).map((r) => r.path.split("?")[1] ?? "");
  expect(pages).toEqual(["", `start=${AT + 300_000 - 24}&start_id=n-24`, `start=${AT + 300_000 - 49}&start_id=n-49`]);
  expect((await tr.comments(t, AT)).map((c) => c.id)).toHaveLength(60);
  expect((await tr.ownComments(t, 0)).map((c) => c.id)).toEqual([]);
});

test("clickup API calls per hub poll and outbox moves stay under the 100 req/min limit", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }, { n: 2, status: "in progress" }, { n: 3, status: "in review" }, ...Array.from({ length: 150 }, (_, n) => ({ n: 10 + n, tags: [], status: "complete", updated: AT - 86_400_000 }))];
  const w = clickupWorld(tasks);
  const tr = clickup(source(), w.io, ["acme/web"]);
  const start = w.reqs.length;
  const { cursor, tickets } = await tr.changes!();
  const warm = w.reqs.length;
  await tr.changes!(cursor);
  const poll = w.reqs.length - warm;
  const t = tickets.find((x) => x.state === "ready")!;
  const listed = w.reqs.length;
  await tr.claim(t);
  await tr.toReview(t, "PR opened");
  const moves = w.reqs.length - listed;
  // A hub poll every 20 s, and a minute's outbox moves for one ticket.
  expect({ firstPoll: warm - start, poll, moves }).toEqual({ firstPoll: 3, poll: 4, moves: 5 });
  expect(3 * poll + moves).toBeLessThan(100);
});

test("POST /v1/hooks/clickup verifies the raw body, reads the task fresh, dedupes by webhook and history item, and posts a comment once", async () => {
  const tasks: ClickUpTask[] = [{ n: 1 }, { n: 2, space: "90999999" }];
  const w = clickupWorld(tasks);
  const watch: Watch = { adapter: "clickup", system: "clickup", tracker: clickup(source(), w.io, ["acme/web"]) as Watch["tracker"] };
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
  expect(findTask(db, "clickup:ENG-1")).toMatchObject({ title: "Fix 1", state: "open", author_tracker: "clickup", author_id: String(CU_AUTHOR) });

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
  const tr = clickup(source(), clickupWorld([]).io);
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("{}")]);
  const sig = createHmac("sha256", "cw").update(body).digest("hex");
  expect(await tr.verifyWebhook!(new Request("http://hub/", { method: "POST", headers: { "x-signature": sig }, body }))).toBe(true);
});

test("clickup park and toReview send their write in the same tick as go, after every read", async () => {
  const w = clickupWorld([{ n: 1 }]);
  const tr = clickup(source(), w.io, ["acme/web"]);
  const t = (await tr.changes!()).tickets[0]!;
  let at = -1;
  const go = () => void (at = w.reqs.length);
  await tr.park(t, go);
  expect(w.reqs.slice(at).map((r) => r.method)).toEqual(["POST"]);
  await tr.toReview(t, "note", go);
  expect(w.reqs.slice(at).map((r) => r.method)).toEqual(["PUT", "POST"]);
});

test.skipIf(process.env.TENDER_LIVE !== "clickup")("clickup live smoke: reads ready tickets and reads one back (TENDER_LIVE=clickup, CLICKUP_TEAM, CLICKUP_SPACE, CLICKUP_PREFIX)", async () => {
  restore();
  const tr = clickup(source({ team: process.env.CLICKUP_TEAM, space: process.env.CLICKUP_SPACE, lists: undefined, prefix: process.env.CLICKUP_PREFIX || undefined }), { ...fakeIo().io, fetch });
  const ready = (await tr.changes!()).tickets.filter((t) => t.state === "ready");
  if (ready[0]) expect((await tr.view(ready[0])).open).toBe(true);
});

test("clickup removeLabels deletes only the named tags", async () => {
  const tasks: ClickUpTask[] = [{ n: 1, tags: ["agent", "needs-human", "bug"] }];
  const w = clickupWorld(tasks);
  await clickup(source(), w.io).removeLabels({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, ["needs-human"]);
  expect(w.reqs.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`)).toEqual([`DELETE task/ENG-1/tag/needs-human?custom_task_ids=true&team_id=${CU_TEAM}`]);
  expect(tasks[0]!.tags).toEqual(["agent", "bug"]);
});

test("clickup changes: a failed read says so, a read that worked does not", async () => {
  const w = clickupWorld([{ n: 1 }]);
  const tr = clickup(source(), w.io);
  expect(await tr.changes!()).not.toHaveProperty("failed");
  w.state.down = 503;
  expect(await tr.changes!("5")).toEqual({ tickets: [], comments: [], cursor: "5", failed: true });
});

test("clickup: a listing or comment read that is handed the same page twice fails instead of never ending", async () => {
  const at = Date.UTC(2026, 10, 28, 10);
  const w = clickupWorld(Array.from({ length: 100 }, (_, i) => ({ n: i + 1 })), { 1: Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, text: "hi", date: at, user: NEJC })) });
  const real = w.io.fetch as any;
  let left = 0;
  w.io.fetch = (async (url: string, init: any) => {
    if (!left--) throw new Error("asked for too many pages");
    return real(url.replace(/([?&])(page|start|start_id)=[^&]*/g, "$1"), init);
  }) as any;
  const tr = clickup(source(), w.io);
  left = 10;
  expect((await tr.changes!()).failed).toBe(true);
  expect(w.logs.join("\n")).toContain("the server gave the same page twice");
  left = 10;
  await expect(tr.comments({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, at - 1)).rejects.toThrow("the server gave the same page twice");
});
