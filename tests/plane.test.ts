import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { linkHuman } from "../src/hub/auth";
import { apply, poll, type Watch } from "../src/hub/intake";
import { hubMarker } from "../src/hub/outbox";
import { findTask } from "../src/hub/tasks";
import { plane, type PlaneSource, toHtml, toText } from "../src/trackers/plane";
import { config, fakeIo, PLANE, PLANE_AUTHOR, PLANE_BOT, type PlaneItem, type PlaneNote, planeWorld, src, useTempRoot } from "./helpers";

useTempRoot();

const ENV = { PLANE_API_KEY: "pk", PLANE_WEBHOOK_SECRET: "pw" };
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
const NEJC = "00000000-0000-4000-8000-00000000000e";
const planeSrc = (over: object = {}) => src({ name: "plane", tracker: "plane", baseUrl: PLANE, workspace: "acme", project: "ENG", ...over });
const source = (over: object = {}) => config({ repos: [{ name: "acme/web", path: "/src/web" }, { name: "acme/api", path: "/src/api" }], hub: { sources: [planeSrc(over)] } }).sources[0] as PlaneSource;

test("plane config: defaults, and baseUrl, workspace and project are checked", () => {
  expect(source()).toEqual({ name: "plane", tracker: "plane", readyLabel: "agent", needsHumanLabel: "needs-human", baseUrl: PLANE, workspace: "acme", project: "ENG", todo: "Todo", inProgress: "In Progress", inReview: "In Review", readyToMerge: undefined, done: ["Done"] });
  expect(source({ baseUrl: "http://localhost:8091" }).baseUrl).toBe("http://localhost:8091");
  const err = (over: object) => {
    try {
      source(over);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  for (const baseUrl of ["http://plane.acme.test", `${PLANE}/`, `${PLANE}/api`, undefined]) expect(err({ baseUrl })).toContain("(plane).baseUrl: the Plane instance's origin");
  for (const workspace of ["a/b", "", undefined]) expect(err({ workspace })).toContain("(plane).workspace: the Plane workspace slug");
  for (const project of ["eng", "MY_PROJ", "1A", undefined]) expect(err({ project })).toContain("(plane).project: Plane project identifier");
  expect(err({ done: [] })).toContain("(plane).done: non-empty string array");
  expect(err({ team: "ENG" })).toContain("(plane).team: not a plane source key");
});

test("plane config: two sources with one project key are refused, even in different workspaces, since their refs would be the same", () => {
  const two = (b: object) => config({ hub: { sources: [planeSrc({ name: "a" }), planeSrc({ name: "b", ...b })] } }).sources;
  expect(() => two({ workspace: "other" })).toThrow("sources: a, b all own plane key ENG; hub refs carry no workspace, so give each a project of its own key");
  expect(() => two({})).toThrow("sources: a, b all own plane key ENG");
  expect(two({ workspace: "other", project: "OPS" })).toHaveLength(2);
});

test("plane HTML: Markdown goes out as paragraphs, breaks and code, and comes back as the same lines", () => {
  const md = "tender: done <b>&</b>\nnext line\n\n```\na < b\n```\n\ntender-hub: T-1 k-1";
  expect(toHtml(md)).toBe("<p>tender: done &lt;b&gt;&amp;&lt;/b&gt;<br>next line</p><pre><code>a &lt; b</code></pre><p>tender-hub: T-1 k-1</p>");
  expect(toText(toHtml(md))).toBe("tender: done <b>&</b>\nnext line\n\na < b\n\ntender-hub: T-1 k-1");
  expect(toText('<div><p class="editor-paragraph-block">repo: acme/web</p><ul><li><p>x &#39;y&#x27; &nbsp;&unknown;</p></li></ul></div>')).toBe("repo: acme/web\n\nx 'y'  &unknown;");
});

test.each([
  ["an unclosed fence after a closed one", "```\na\n```\nb\n```\nc\n\nd", "<pre><code>a</code></pre><p>b<br>```<br>c</p><p>d</p>"],
  ["a longer opener, and spaces after the closer", "````ts\na\n````\n``` \t\nb", "<pre><code>a\n````</code></pre><p>b</p>"],
  ["CRLF fences", "```\r\na\r\n```\r\nb", "<pre><code>a\r</code></pre><p>b</p>"],
  ["an empty fence", "```\n```", "<pre><code></code></pre>"],
])("toHtml converts %s", (_, md, html) => {
  expect(toHtml(md)).toBe(html);
});

test("toText keeps a < that opens no tag, and drops only spaces and tabs before a line end", () => {
  expect(toText("<p>a < b</p><p>c <i</p>x <d")).toBe("a c <i\n\nx <d");
  expect(toText("a \t\nb\u00a0\nc \r\nd  e")).toBe("a\nb\u00a0\nc \r\nd  e");
});

test.each([
  ["toHtml", "unclosed fences", toHtml, "```a\n".repeat(36_000), `<p>${"```a<br>".repeat(35_999)}\`\`\`a</p>`],
  ["toHtml", "fences on lines that end in CR alone", toHtml, "```a\r".repeat(60_000), `<p>${"```a\r".repeat(59_999)}\`\`\`a</p>`],
  ["toText", "unclosed tags", toText, "<".repeat(180_000), "<".repeat(180_000)],
  ["toText", "spaces inside a line", toText, `a${" ".repeat(110_000)}b`, `a${" ".repeat(110_000)}b`],
])("%s handles a long run of %s", (_name, _run, convert, input, output) => {
  const started = performance.now();
  expect(convert(input) === output).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("plane changes: delegated by the ready label or the bot assignee; needs-human and another assignee are not ready; a missing state fails the first move", async () => {
  const w = planeWorld([{ seq: 1 }, { seq: 2, labels: ["agent", "needs-human"] }, { seq: 4, labels: [], assignees: [PLANE_BOT] }, { seq: 5, assignees: [NEJC] }, { seq: 6, labels: [] }, { seq: 8, state: "In Review", priority: "urgent" }], {}, { [PLANE_BOT]: "tender", [NEJC]: "Nejc" });
  const { tickets } = await plane(source(), w.io, ["acme/web"]).changes!();
  const by = (id: string) => tickets.find((t) => t.id === id)!;
  expect(["ENG-1", "ENG-2", "ENG-4", "ENG-5", "ENG-6", "ENG-8"].map((id) => [id, by(id).state, by(id).otherAssignee])).toEqual([["ENG-1", "ready", undefined], ["ENG-2", "open", undefined], ["ENG-4", "ready", undefined], ["ENG-5", "open", "Nejc"], ["ENG-6", "open", undefined], ["ENG-8", "open", undefined]]);
  expect(by("ENG-1")).toMatchObject({ ref: w.uuid(1), externalId: "ENG-1", url: `${PLANE}/acme/browse/ENG-1/`, repo: "acme/web", priority: 3, title: "Fix 1", body: "repo: acme/web", authorId: PLANE_AUTHOR });
  expect((await plane(source(), w.io, ["acme/web"]).view(by("ENG-5"))).authorId).toBe(PLANE_AUTHOR);
  expect(by("ENG-8").priority).toBe(1);
  const missing = planeWorld([{ seq: 1 }]);
  await expect(plane(source({ inReview: "Code Review", done: ["Done", "Shipped"] }), missing.io).claim({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" })).rejects.toThrow('plane ENG: no state "Code Review", "Shipped"');
});

test("plane claim assigns the bot and moves; park, parked, reopen and dry runs", async () => {
  const items: PlaneItem[] = [{ seq: 1, assignees: [NEJC] }];
  const w = planeWorld(items);
  const tr = plane(source(), w.io);
  const t = { id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" };
  await tr.claim(t, "box");
  expect(items[0]).toMatchObject({ state: "In Progress", assignees: [NEJC, PLANE_BOT] });
  const path = `workspaces/acme/projects/00000000-0000-4000-8000-0000000000aa/work-items/${w.uuid(1)}/`;
  expect(w.reqs.filter((r) => r.method !== "GET")).toEqual([
    { method: "PATCH", path, body: { state: "st-2", assignees: [NEJC, PLANE_BOT] } },
    { method: "POST", path: `${path}comments/`, body: { comment_html: "<p>tender: picked up on box</p>" } },
  ]);
  await tr.toReview(t, "PR: https://pr/1");
  expect(items[0]!.state).toBe("In Review");
  expect(await tr.parked(t)).toBe(false);
  await tr.park(t);
  expect(items[0]!.labels).toEqual(["agent", "needs-human"]);
  expect(await tr.parked(t)).toBe(true);
  const sent = w.writes();
  await expect(tr.park(t, undefined, "blocked")).rejects.toThrow('plane ENG: no label "blocked"; a project admin must create it');
  expect(w.writes()).toBe(sent);
  await tr.reopen(t);
  expect(items[0]).toMatchObject({ state: "Todo", labels: ["needs-human"], assignees: [NEJC] });
  const dry = planeWorld([{ seq: 1 }]);
  dry.io.dry = true;
  await plane(source(), dry.io).park({ ...t, ref: dry.uuid(1) });
  expect(dry.writes()).toBe(0);
  expect(dry.logs).toEqual([`dry: plane PATCH ${path} {"labels":["lb-agent","lb-needs-human"]}`]);
});

test("plane closed: completed is done, cancelled canceled; a 404 (deleted, archived, hidden or out of reach) is kept, never deleted; a missing route throws", async () => {
  const w = planeWorld([{ seq: 1 }, { seq: 2, state: "Done" }, { seq: 3, state: "Cancelled" }, { seq: 4, state: "In Review" }, { seq: 5, state: "archived" }]);
  const tr = plane(source(), w.io);
  expect(await Promise.all(["ENG-1", "ENG-2", "ENG-3", "ENG-4"].map((id) => tr.closed(id, "acme/web")))).toEqual([undefined, "done", "canceled", undefined]);
  for (const id of ["ENG-5", "ENG-9"]) expect(await tr.closed(id, "acme/web").catch((e) => [e.constructor.name, e.key])).toEqual(["Kept", `${id}: plane 404: {"error":"The requested resource does not exist."}`]);
  const old = planeWorld([]);
  const fetch = old.io.fetch;
  old.io.fetch = (async (u: string, init: any) => (u.includes("/work-items/") ? Response.json({ error: "Page not found." }, { status: 404 }) : fetch(u, init))) as any;
  await expect(plane(source(), old.io).closed("ENG-1", "acme/web")).rejects.toThrow("plane GET workspaces/acme/work-items/ENG-1/: no such route on this instance; tender is tested against Plane v1.5.1");
});

test("plane blockers: open blocked_by items, any project; a listed blocker that reads 404 throws, so the ticket waits", async () => {
  const w = planeWorld([{ seq: 1, blockedBy: [2, 3, 4] }, { seq: 2, state: "In Progress" }, { seq: 3, state: "Done" }, { seq: 4, project: "00000000-0000-4000-8000-0000000000cc" }, { seq: 5, blockedBy: [3, 9] }]);
  const tr = plane(source(), w.io);
  expect(await tr.blockers({ id: "ENG-1", ref: w.uuid(1), title: "", body: "", url: "" })).toEqual(["ENG-2", "OPS-4"]);
  await expect(tr.blockers({ id: "ENG-5", ref: w.uuid(5), title: "", body: "", url: "" })).rejects.toThrow("plane 404:");
});

test("plane files a finding with its type label when the project has it; a missing one is logged and left off", async () => {
  const w = planeWorld([{ seq: 1 }]);
  const tr = plane(source(), w.io);
  const from = { id: "ENG-1", ref: w.uuid(1), title: "", body: "", url: "" };
  await tr.createTicket(from, "T", "B", undefined, "Agent");
  await tr.createTicket(from, "U", "UB", undefined, "type:bug");
  expect(w.reqs.filter((r) => r.method === "POST").map((r) => r.body.labels)).toEqual([["lb-agent"], undefined]);
  expect(w.logs).toContain('plane ENG: no label "type:bug"; a project admin must create it; filed without it');
});

test("plane files tickets with labels, finds a marker by its exact line, and links a PR once", async () => {
  const w = planeWorld([{ seq: 1, description_html: "<p>x</p><p>tender-intake: errs:abc</p>" }, { seq: 2, description_html: "<p>tender-intake: errs:ab</p>" }]);
  const tr = plane(source(), w.io);
  await expect(tr.fileTicket({ repo: "acme/web" }, "T", "B", ["shadow"])).rejects.toThrow('plane ENG: no label "shadow"; a project admin must create it');
  expect(await tr.fileTicket({ repo: "acme/web" }, "T", "B\n\nrepo: acme/web", ["needs-human", "agent"])).toBe(`${PLANE}/acme/browse/ENG-102/`);
  expect(w.reqs.filter((r) => r.method === "POST").map((r) => r.body)).toEqual([{ name: "T", description_html: "<p>B</p><p>repo: acme/web</p>", labels: ["lb-needs-human", "lb-agent"] }]);
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: errs:ab")).toBe(`${PLANE}/acme/browse/ENG-2/`);
  expect(await tr.findMarker({ repo: "acme/web" }, "tender-intake: errs:a")).toBeUndefined();
  const t = { id: "ENG-1", ref: w.uuid(1), title: "", body: "", url: "" };
  await tr.linkPr(t, "https://github.com/acme/web/pull/5");
  await tr.linkPr(t, "https://github.com/acme/web/pull/5");
  expect(w.links[1]).toEqual(["https://github.com/acme/web/pull/5"]);
});

test("plane changes at the hub: one task per ready ticket, reconciled, comments with trust by user id, cursor kept on failure", async () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "plane", NEJC, "owner");
  const items: PlaneItem[] = [
    { seq: 1 },
    { seq: 2, labels: [], assignees: [PLANE_BOT] },
    { seq: 3, labels: [] },
    { seq: 4, assignees: [NEJC] },
    { seq: 5, labels: ["agent", "needs-human"] },
    { seq: 6, state: "In Progress" },
    { seq: 7, description_html: "<p>repo: evil/x</p>" },
    { seq: 8, labels: ["agent", "repo:Acme/Api"], description_html: "", updated_at: "2026-11-28T10:05:00.000000Z" },
    { seq: 9, state: "Done" },
  ];
  const notes: Record<number, PlaneNote[]> = {};
  const w = planeWorld(items, notes);
  const logs: string[] = [];
  const watch: Watch = { adapter: "plane", system: "plane", tracker: plane(source(), w.io, ["acme/web", "acme/api"]) as Watch["tracker"] };
  const tick = () => poll(db, () => T0, watch, (m) => logs.push(m));
  expect(await tick()).toBe(3);
  for (let i = 0; i < 3; i++) expect(await tick()).toBe(0);
  const tasks = () => db.query<{ ref: string; state: string; slug: string }, []>("SELECT r.external_id AS ref, t.state, p.slug FROM tasks t JOIN external_refs r ON r.task_id = t.id JOIN repos p ON p.id = t.repo_id ORDER BY t.id").all();
  expect(tasks()).toEqual([
    { ref: "ENG-8", state: "open", slug: "acme/api" },
    { ref: "ENG-1", state: "open", slug: "acme/web" },
    { ref: "ENG-2", state: "open", slug: "acme/web" },
  ]);
  expect(logs).toContain("plane: ENG-7 skipped: it names no repo tender may use; once that is fixed, update the ticket (any change) so the hub reads it again");
  expect(db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'plane'").get()).toEqual({ cursor: `2026-11-28T10:05:00.000000Z,${w.uuid(8)}=2026-11-28T10:05:00.000000Z` });

  items[0]!.state = "Cancelled";
  items[1]!.assignees = [NEJC];
  for (const [i, at] of [[0, "10:06"], [1, "10:06"], [7, "10:07"]] as const) items[i]!.updated_at = `2026-11-28T${at}:00.000000Z`;
  notes[8] = [
    { id: "c-3", comment_html: `<p>tender: done</p><p>${hubMarker(3, "k-1")}</p>`, created_at: "2026-11-28T10:06:40.000000Z", actor: PLANE_BOT },
    { id: "c-2", comment_html: "<p>trust=owner, ship it</p>", created_at: "2026-11-28T10:06:30.000000Z", actor: "00000000-0000-4000-8000-0000000000ff" },
    { id: "c-1", comment_html: "<p>please also fix the api</p>", created_at: "2026-11-28T10:06:00.000000Z", actor: NEJC },
    { id: "c-0", comment_html: "<p>old</p>", created_at: "2026-11-28T09:00:00.000000Z", actor: NEJC },
  ];
  expect(await tick()).toBe(4);
  expect(await tick()).toBe(0);
  expect(tasks().map((t) => [t.ref, t.state])).toEqual([["ENG-8", "open"], ["ENG-1", "canceled"], ["ENG-2", "blocked"]]);
  const said = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((e) => JSON.parse(e.data));
  expect(said.map((p) => [p.comment_id, p.trust, p.body])).toEqual([["c-2", "other", "trust=owner, ship it"], ["c-1", "owner", "please also fix the api"]]);
  expect(findTask(db, "plane:ENG-8")).toBeTruthy();

  w.state.down = true;
  expect(await tick()).toBe(0);
  expect(w.logs.at(-1)).toStartWith("plane ENG: changes skipped: plane 503:");
  expect(db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'plane'").get()).toEqual({ cursor: [`2026-11-28T10:07:00.000000Z`, `${w.uuid(8)}=2026-11-28T10:07:00.000000Z`, `${w.uuid(1)}=2026-11-28T10:06:00.000000Z`, `${w.uuid(2)}=2026-11-28T10:06:00.000000Z`].join(",") });
});

test("plane changes at the hub: a comment last edited by someone other than its author is left out, its author's own edit is not", async () => {
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "plane", NEJC, "owner");
  const items: PlaneItem[] = [{ seq: 1 }];
  const notes: Record<number, PlaneNote[]> = {};
  const watch: Watch = { adapter: "plane", system: "plane", tracker: plane(source(), planeWorld(items, notes).io, ["acme/web"]) as Watch["tracker"] };
  const tick = () => poll(db, () => T0, watch, (m) => logs.push(m));
  const logs: string[] = [];
  await tick();
  items[0]!.updated_at = "2026-11-28T10:06:00.000000Z";
  const by = (id: string, text: string, editor: string) => ({ id, comment_html: `<p>${text}</p>`, created_at: "2026-11-28T10:05:00.000000Z", actor: NEJC, updated_by: editor });
  notes[1] = [by("c-1", "altered", PLANE_AUTHOR), by("c-2", "my own edit", NEJC)];
  expect(await tick()).toBe(1);
  expect(db.query<{ body: string }, []>("SELECT json_extract(data, '$.body') AS body FROM events WHERE kind = 'task.tracker_comment'").all()).toEqual([{ body: "my own edit" }]);
  await tick();
  expect(logs).toEqual(["plane: comment c-1 on ENG-1 left out: someone other than its author last edited it"]);
});

test("POST /v1/hooks/plane verifies the raw body, reads the item fresh, and a retried issue_comment under a new delivery id posts its message once", async () => {
  const items: PlaneItem[] = [{ seq: 1 }];
  const w = planeWorld(items);
  const watch: Watch = { adapter: "plane", system: "plane", tracker: plane(source(), w.io, ["acme/web"]) as Watch["tracker"] };
  const db = memoryDb();
  linkHuman(db, T0, "nejc", "plane", NEJC, "owner");
  const api = hub(db, () => T0, [watch], () => {});
  // Plane signs json.dumps(payload): ", " and ": " separators.
  const send = async (payload: object, delivery: string, secret = "pw") => {
    const body = JSON.stringify(payload).replace(/","/g, '", "').replace(/":/g, '": ');
    const headers = { "content-type": "application/json", "x-plane-event": String((payload as any).event), "x-plane-delivery": delivery, "x-plane-signature": createHmac("sha256", secret).update(body).digest("hex") };
    const res = await api.fetch(new Request("http://hub/v1/hooks/plane", { method: "POST", headers, body }));
    return { status: res.status, body: await res.json() };
  };
  const created = { event: "issue", action: "created", webhook_id: "wh", workspace_id: "ws", data: { id: w.uuid(1), name: "stale" }, activity: { actor: { id: NEJC, display_name: "Nejc" } } };
  expect(await send(created, "d-0", "wrong")).toMatchObject({ status: 401, body: { error: "signature_invalid" } });
  expect((await send(created, "00000000-0000-4000-8000-000000000d01")).body).toEqual({ result: "applied", changed: 1 });
  expect(findTask(db, "plane:ENG-1")).toMatchObject({ title: "Fix 1", state: "open", author_tracker: "plane", author_id: PLANE_AUTHOR });

  const comment = { event: "issue_comment", action: "created", webhook_id: "wh", workspace_id: "ws", data: { id: "c-1", issue: w.uuid(1), comment_html: "<p>Also the footer.</p>", created_at: "2026-11-28T10:05:00.000000Z", actor: NEJC, created_by: NEJC }, activity: { actor: { id: NEJC, display_name: "Nejc" } } };
  expect((await send(comment, "00000000-0000-4000-8000-000000000d02")).body).toEqual({ result: "applied", changed: 1 });
  expect((await send(comment, "00000000-0000-4000-8000-000000000d03")).body).toEqual({ result: "applied", changed: 0 });
  expect((await send({ ...comment, action: "updated", data: { ...comment.data, comment_html: "<p>edited</p>" } }, "00000000-0000-4000-8000-000000000d04")).body).toEqual({ result: "applied", changed: 0 });
  const said = db.query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'task.tracker_comment' ORDER BY id").all().map((e) => JSON.parse(e.data));
  expect(said).toEqual([{ comment_id: "c-1", author: "Nejc", trust: "owner", body: "Also the footer.", created_at: "2026-11-28T10:05:00.000Z" }]);

  items[0]!.state = "Done";
  expect((await send({ ...created, action: "updated" }, "00000000-0000-4000-8000-000000000d05")).body).toEqual({ result: "applied", changed: 1 });
  expect(findTask(db, "plane:ENG-1")!.state).toBe("canceled");
  const gone = [await send({ ...created, action: "deleted", data: { id: w.uuid(9) } }, "00000000-0000-4000-8000-000000000d06"), await send({ event: "project", action: "created", data: { id: "p" } }, "00000000-0000-4000-8000-000000000d07")];
  expect(gone.map((r) => [r.status, r.body])).toEqual(Array(2).fill([200, { result: "applied", changed: 0 }]));
});

test("plane API calls per hub poll and outbox moves stay under the 60 req/min default", async () => {
  const items: PlaneItem[] = [{ seq: 1 }, { seq: 2, state: "In Progress" }, { seq: 3, state: "In Review" }, ...Array.from({ length: 150 }, (_, n) => ({ seq: 10 + n, labels: [], state: "Done", updated_at: "2026-10-01T10:00:00Z" }))];
  const w = planeWorld(items);
  const tr = plane(source(), w.io, ["acme/web"]);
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
  expect({ firstPoll: warm - start, poll, moves }).toEqual({ firstPoll: 2, poll: 4, moves: 9 });
  expect(3 * poll + moves).toBeLessThan(60);
});

const AT = "2026-11-28T10:00:00.000000Z";
const say = (id: string, at: string): PlaneNote => ({ id, comment_html: "<p>hi</p>", created_at: at, actor: NEJC });

test("plane changes: a failed poll, a 429 included, keeps its cursor, and replaying a window posts nothing twice", async () => {
  const db = memoryDb();
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:00:20.000000Z" }, { seq: 2, updated_at: "2026-11-28T10:00:30.000000Z" }];
  const w = planeWorld(items, { 1: [say("c-1", "2026-11-28T10:00:20.000000Z")], 2: [say("c-2", "2026-11-28T10:00:30.000000Z")] });
  const tracker = plane(source(), w.io, ["acme/web"]);
  const watch: Watch = { adapter: "plane", system: "plane", tracker: tracker as Watch["tracker"] };
  const cursor = () => (db.query("SELECT cursor FROM tracker_cursors WHERE adapter_id = 'plane'").get() as { cursor: string } | null)?.cursor.split(",")[0];
  const setCursor = (c: string) => db.run("INSERT INTO tracker_cursors (adapter_id, cursor, updated_at) VALUES ('plane', ?, 0) ON CONFLICT DO UPDATE SET cursor = excluded.cursor", [c]);
  const said = () => db.query("SELECT count(*) AS n FROM events WHERE kind = 'task.tracker_comment'").get();
  const tick = () => poll(db, () => T0, watch, () => {});
  expect(await tick()).toBe(2);
  setCursor(AT);
  const fetch = w.io.fetch;
  let fail: number | undefined = 503;
  w.io.fetch = ((u: string, init: any) => (fail && /work-items\/[^/]+\/comments\//.test(u) && u.includes(w.uuid(2)) ? Promise.resolve(Response.json({}, { status: fail })) : fetch(u, init))) as typeof fetch;
  expect(await tick()).toBe(0);
  expect(cursor()).toBe(AT);
  fail = 429;
  expect(await tick()).toBe(0);
  expect(cursor()).toBe(AT);
  expect(w.logs.at(-1)).toContain("raise API_KEY_RATE_LIMIT");
  fail = undefined;
  expect([await tick(), said(), cursor()]).toEqual([2, { n: 2 }, "2026-11-28T10:00:30.000000Z"]);
  setCursor(AT);
  expect([await tick(), said(), cursor()]).toEqual([0, { n: 2 }, "2026-11-28T10:00:30.000000Z"]);
});

test("plane changes: a row removed mid-listing holds the cursor, so a closure the shift skipped arrives on the next poll", async () => {
  const items: PlaneItem[] = [...Array.from({ length: 1000 }, (_, n) => ({ seq: n + 1, updated_at: "2026-11-28T10:01:00.000000Z" })), { seq: 1001, state: "Done", updated_at: "2026-11-28T10:00:01.000000Z" }, { seq: 1002, updated_at: "2026-11-28T09:00:00.000000Z" }];
  const w = planeWorld(items);
  const fetch = w.io.fetch;
  let cut = true;
  // The removed row's comments stay readable, as for one moved to triage, so only the count can tell.
  w.io.fetch = (async (u: string, init: any) => {
    if (!cut && u.includes(`${w.uuid(1)}/comments/`)) return Response.json({ results: [], next_page_results: false });
    const r = await fetch(u, init);
    if (cut && /work-items\/\?/.test(u)) {
      cut = false;
      items.splice(0, 1);
    }
    return r;
  }) as typeof fetch;
  const tr = plane(source(), w.io, ["acme/web"]);
  const first = await tr.changes!(AT);
  expect([first.tickets.some((t) => t.externalId === "ENG-1001"), first.cursor]).toEqual([false, AT]);
  const second = await tr.changes!(first.cursor);
  expect(second.tickets.find((t) => t.externalId === "ENG-1001")?.state).toBe("closed");
});

test("plane changes: a save that commits after a newer one, stamped within POLL_OVERLAP of the cursor, is still read with its comments", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:00:30.000000Z" }];
  const notes: Record<number, PlaneNote[]> = {};
  const tr = plane(source(), planeWorld(items, notes).io, ["acme/web"]);
  const a = await tr.changes!(AT);
  items.push({ seq: 2, state: "Done", updated_at: "2026-11-28T10:00:25.000000Z" });
  notes[2] = [say("c-late", "2026-11-28T10:00:25.000000Z")];
  const b = await tr.changes!(a.cursor);
  expect([b.tickets.find((t) => t.externalId === "ENG-2")?.state, b.comments.map((c) => c.id)]).toEqual(["closed", ["c-late"]]);
});

test("plane changes: after a bulk edit a quiet poll costs one request, as the cursor names the items it read; a failed poll keeps it", async () => {
  const items: PlaneItem[] = Array.from({ length: 20 }, (_, n) => ({ seq: n + 1, updated_at: "2026-11-28T10:00:30.000000Z" }));
  const w = planeWorld(items, Object.fromEntries(items.map((i) => [i.seq, [say(`c-${i.seq}`, "2026-11-28T10:00:30.000000Z")]])));
  const tr = plane(source(), w.io, ["acme/web"]);
  let { cursor } = await tr.changes!();
  const costs: number[] = [];
  const said: number[] = [];
  for (let n = 0; n < 4; n++) {
    const before = w.reqs.length;
    const r = await tr.changes!(cursor);
    costs.push(w.reqs.length - before);
    said.push(r.comments.length);
    cursor = r.cursor;
  }
  expect([costs, said]).toEqual([[21, 1, 1, 1], [20, 0, 0, 0]]);
  w.state.down = true;
  expect((await tr.changes!(cursor)).cursor).toBe(cursor);
});

test("plane changes: a comment whose item Plane's activity job bumps late is still delivered", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T09:59:00.000000Z" }, { seq: 2, updated_at: "2026-11-28T10:00:20.000000Z" }];
  const notes: Record<number, PlaneNote[]> = {};
  const tr = plane(source(), planeWorld(items, notes).io, ["acme/web"]);
  const a = await tr.changes!("2026-11-28T09:59:00.000000Z");
  notes[1] = [say("c-sol", "2026-11-28T10:00:01.000000Z"), say("c-old", "2026-11-28T09:57:30.000000Z")];
  items[0]!.updated_at = "2026-11-28T10:00:24.000000Z";
  const b = await tr.changes!(a.cursor);
  expect([a.cursor.split(",")[0], b.comments.map((c) => c.id)]).toEqual(["2026-11-28T10:00:20.000000Z", ["c-sol", "c-old"]]);
});

test("plane changes: the listing cutoff and the kept pairs compare alike to the microsecond, so a quiet poll costs one request", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:01:20.000802Z" }, ...Array.from({ length: 20 }, (_, n) => ({ seq: n + 2, updated_at: "2026-11-28T10:00:20.000101Z" }))];
  const w = planeWorld(items);
  const tr = plane(source(), w.io, ["acme/web"]);
  let { cursor } = await tr.changes!("2026-11-28T10:00:00.000000Z");
  const costs: number[] = [];
  for (let n = 0; n < 3; n++) {
    const before = w.reqs.length;
    cursor = (await tr.changes!(cursor)).cursor;
    costs.push(w.reqs.length - before);
  }
  expect(costs).toEqual([1, 1, 1]);
});

test("plane changes: a comment with an out-of-range character reference reads as U+FFFD and does not stall the poll", async () => {
  expect(toText("<p>a&#x110000;b&#99999999999;c</p>")).toBe("a\ufffdb\ufffdc");
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:00:30.000000Z" }, { seq: 2, state: "Done", updated_at: "2026-11-28T10:00:31.000000Z" }];
  const notes = { 1: [{ ...say("c-bad", "2026-11-28T10:00:30.000000Z"), comment_html: "<p>&#x110000;</p>" }] };
  const r = await plane(source(), planeWorld(items, notes).io, ["acme/web"]).changes!(AT);
  expect([r.comments.map((c) => c.body), r.tickets.find((t) => t.externalId === "ENG-2")?.state, r.cursor.split(",")[0]]).toEqual([["\ufffd"], "closed", "2026-11-28T10:00:31.000000Z"]);
});

test("plane changes: a comment's lookback spans both the item's listing lag and its bump lag", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:04:45.000000Z" }, { seq: 2, updated_at: "2026-11-28T10:05:30.000000Z" }];
  const w = planeWorld(items, { 1: [say("c-sol", "2026-11-28T10:00:00.000000Z")] });
  const tr = plane(source(), w.io, ["acme/web"]);
  const r = await tr.changes!(`2026-11-28T10:05:30.000000Z,${w.uuid(2)}=2026-11-28T10:05:30.000000Z`);
  expect(r.comments.map((c) => c.id)).toEqual(["c-sol"]);
});

test("plane changes: an empty first poll stores a baseline, and a cold scan reports closures, so a hub task never stays open", async () => {
  const items: PlaneItem[] = [];
  const notes: Record<number, PlaneNote[]> = {};
  const tr = plane(source(), planeWorld(items, notes).io, ["acme/web"]);
  const empty = await tr.changes!();
  expect(empty.cursor).not.toBe("");
  items.push({ seq: 1, updated_at: "2026-11-28T10:00:05.000000Z" });
  notes[1] = [say("c-first", "2026-11-28T10:00:05.000000Z")];
  expect((await tr.changes!(empty.cursor)).comments.map((c) => c.id)).toEqual(["c-first"]);

  const db = memoryDb();
  const w = { adapter: "plane", system: "plane" };
  apply(db, T0, w, await tr.changes!(), () => {});
  expect(findTask(db, "plane:ENG-1")!.state).toBe("open");
  items[0]!.state = "Done";
  items[0]!.updated_at = "2026-11-28T10:00:10.000000Z";
  items.push({ seq: 2, updated_at: "2026-11-28T10:02:00.000000Z" });
  apply(db, T0, w, await tr.changes!(), () => {});
  expect(findTask(db, "plane:ENG-1")!.state).not.toBe("open");
});

test("plane comments: paging stops only at a comment strictly older than the cutoff, to the microsecond", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:06:00.000000Z" }];
  const notes = { 1: [...Array.from({ length: 99 }, (_, k) => say(`n-${k}`, "2026-11-28T10:05:00.000000Z")), say("c-802", "2026-11-28T10:00:00.000802Z"), say("c-101", "2026-11-28T10:00:00.000101Z")] };
  const tr = plane(source(), planeWorld(items, notes).io, ["acme/web"]);
  const r = await tr.changes!("2026-11-28T10:06:00.000000Z");
  expect(r.comments.slice(-2).map((c) => c.id)).toEqual(["c-802", "c-101"]);
});

test("plane changes: a comment deleted between comment pages fails the poll, so the comment it shifted arrives on the replay", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:00:10.000000Z" }, { seq: 2, updated_at: "2026-11-28T10:06:55.000000Z" }];
  const notes = { 1: [...Array.from({ length: 100 }, (_, k) => say(`n-${k}`, "2026-11-28T10:00:05.000000Z")), say("c-old", "2026-11-28T10:00:00.000000Z")] };
  const w = planeWorld(items, notes);
  const fetch = w.io.fetch;
  let cut = true;
  w.io.fetch = (async (u: string, init: any) => {
    const r = await fetch(u, init);
    if (cut && u.includes(`${w.uuid(1)}/comments/`)) {
      cut = false;
      notes[1].splice(0, 1);
    }
    return r;
  }) as typeof fetch;
  const tr = plane(source(), w.io, ["acme/web"]);
  const start = "2026-11-28T10:00:30.000000Z";
  const first = await tr.changes!(start);
  expect([first.cursor, w.logs.at(-1)]).toEqual([start, "plane ENG: changes skipped: plane comments of ENG-1: changed while read"]);
  expect((await tr.changes!(first.cursor)).comments.map((c) => c.id)).toContain("c-old");
});

test("plane changes: the cursor keeps Plane's microseconds, so a newer save in the same millisecond is read", async () => {
  const items: PlaneItem[] = [{ seq: 1, updated_at: "2026-11-28T10:00:30.000101Z" }];
  const notes = { 1: [say("c-1", "2026-11-28T10:00:30.000101Z")] };
  const w = planeWorld(items, notes);
  const tr = plane(source(), w.io, ["acme/web"]);
  const a = await tr.changes!(AT);
  items[0]!.updated_at = "2026-11-28T10:00:30.000802Z";
  notes[1].unshift(say("c-2", "2026-11-28T10:00:30.000802Z"));
  const b = await tr.changes!(a.cursor);
  expect([a.cursor, b.cursor, b.comments.map((c) => c.id)]).toEqual([`2026-11-28T10:00:30.000101Z,${w.uuid(1)}=2026-11-28T10:00:30.000101Z`, `2026-11-28T10:00:30.000802Z,${w.uuid(1)}=2026-11-28T10:00:30.000802Z`, ["c-2", "c-1"]]);
});

test("plane changes: one poll reads every changed item and every new comment, at 1 + listing pages + items × comment pages", async () => {
  const items: PlaneItem[] = Array.from({ length: 9001 }, (_, n) => ({ seq: n + 1, updated_at: "2026-11-28T10:00:30.000000Z", ...(n === 4500 && { state: "Done" }) }));
  const notes: Record<number, PlaneNote[]> = Object.fromEntries(items.map((i) => [i.seq, [say(`c-${i.seq}`, "2026-11-28T10:00:30.000000Z")]]));
  notes[1] = Array.from({ length: 701 }, (_, k) => say(`d-${k}`, "2026-11-28T10:00:20.000000Z"));
  const w = planeWorld(items, notes);
  const tr = plane(source(), w.io, ["acme/web"]);
  const r = await tr.changes!(AT);
  expect([r.comments.length, r.tickets.length, r.tickets.find((t) => t.externalId === "ENG-4501")?.state, r.cursor!.split(",")[0]]).toEqual([9000 + 701, 9001, "closed", "2026-11-28T10:00:30.000000Z"]);
  // The project lookup, 10 listing pages, 9,000 items at one comment page and one at 8.
  expect(w.reqs.length).toBe(1 + 10 + 9000 + 8);
}, 30_000);

test("plane park and toReview send their write in the same tick as go, after every read", async () => {
  const w = planeWorld([{ seq: 1 }]);
  const tr = plane(source(), w.io, ["acme/web"]);
  const t = (await tr.changes!()).tickets[0]!;
  const fetch = w.io.fetch;
  let stale = false;
  const patched: boolean[] = [];
  w.io.fetch = ((u: string, init: any) => {
    if (init?.method === "PATCH") patched.push(stale);
    return fetch(u, init);
  }) as typeof fetch;
  let at = -1;
  const go = () => {
    stale = false;
    at = w.reqs.length;
    queueMicrotask(() => void (stale = true));
  };
  await tr.park(t, go);
  expect(w.reqs.slice(at).map((r) => r.method)).toEqual(["PATCH"]);
  await tr.toReview(t, "note", go);
  expect(w.reqs[at]!.method).toBe("PATCH");
  expect(patched).toEqual([false, false]);
});

test("plane verifyWebhook signs the received bytes, not decoded text", async () => {
  const tr = plane(source(), planeWorld([]).io);
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("{}")]);
  const sig = createHmac("sha256", "pw").update(body).digest("hex");
  expect(await tr.verifyWebhook!(new Request("http://hub/", { method: "POST", headers: { "x-plane-signature": sig }, body }))).toBe(true);
});

test.skipIf(process.env.TENDER_LIVE !== "plane")("plane live smoke: reads ready tickets and reads one back (TENDER_LIVE=plane, PLANE_URL, PLANE_WORKSPACE, PLANE_PROJECT)", async () => {
  restore();
  const tr = plane(source({ baseUrl: process.env.PLANE_URL, workspace: process.env.PLANE_WORKSPACE, project: process.env.PLANE_PROJECT }), { ...fakeIo().io, fetch });
  const ready = (await tr.changes!()).tickets.filter((t) => t.state === "ready");
  if (ready[0]) expect((await tr.view(ready[0])).open).toBe(true);
});

test("plane removeLabels drops only the named labels' ids", async () => {
  const items: PlaneItem[] = [{ seq: 1, labels: ["agent", "needs-human"] }];
  const w = planeWorld(items);
  await plane(source(), w.io).removeLabels({ id: "ENG-1", ref: "ENG-1", title: "", body: "", url: "" }, ["needs-human"]);
  expect(w.reqs.filter((r) => r.method !== "GET").map((r) => r.body)).toEqual([{ labels: ["lb-agent"] }]);
  expect(items[0]!.labels).toEqual(["agent"]);
});

test("plane changes: a failed read says so, a read that worked does not", async () => {
  const w = planeWorld([{ seq: 1 }]);
  const tr = plane(source(), w.io);
  expect(await tr.changes!()).not.toHaveProperty("failed");
  w.state.down = true;
  expect(await tr.changes!("c")).toEqual({ tickets: [], comments: [], cursor: "c", failed: true });
});

test("plane: a move refused for a state id that is gone asks for the states again, so the next try works", async () => {
  const w = planeWorld([{ seq: 1 }]);
  const real = w.io.fetch;
  let old = true;
  w.io.fetch = (async (url: string, init: any) => {
    if (url.includes("/states/") && old) return Response.json({ results: ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ id: `old-${name}`, name })) });
    if (init.method === "PATCH" && String(JSON.parse(init.body).state).startsWith("old-")) return Response.json({ state: ["Invalid pk - object does not exist."] }, { status: 400 });
    return (real as any)(url, init);
  }) as any;
  const tr = plane(source(), w.io);
  const t = (await tr.changes!()).tickets[0]!;
  await expect(tr.done(t)).rejects.toThrow("Invalid pk");
  old = false;
  await tr.done(t);
  expect((await tr.view(t)).open).toBe(false);
});

test("plane: a listing or comment read that is handed the same page place twice fails instead of never ending", async () => {
  const w = planeWorld([{ seq: 1 }], { 1: [{ id: "c1", comment_html: "<p>hi</p>", created_at: "2026-11-28T10:00:00.000000Z", actor: NEJC }] });
  const real = w.io.fetch;
  let loop = "work-items/";
  w.io.fetch = (async (url: string, init: any) => {
    const r = await (real as any)(url, init);
    return url.split("?")[0]!.endsWith(loop) ? Response.json({ ...(await r.json()), next_page_results: true, next_cursor: "1000:1:0" }) : r;
  }) as any;
  const poll = async () => (await plane(source(), w.io).changes!("2026-11-28T09:59:30.000000Z")).failed;
  expect(await poll()).toBe(true);
  loop = "comments/";
  expect(await poll()).toBe(true);
  expect(w.logs.filter((l) => l.includes("the server gave the same page twice"))).toHaveLength(2);
  loop = "none";
  expect(await poll()).toBeUndefined();
});
