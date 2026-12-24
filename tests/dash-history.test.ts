import { expect, test } from "bun:test";
import { memoryDb } from "../src/db";
import { hub } from "../src/hub/api";
import { join, newAgent, ownerToken } from "../src/hub/auth";
import { propose } from "../src/hub/tasks";
import type { Board, BoardTask } from "../src/protocol";
import { filterKey, keepLists, lists, picked, refreshed, type View } from "../src/ui/dash/state";
import { board } from "../src/ui/hub";
import { boardTask as task, root, statusRow as row, useTempRoot } from "./helpers";

useTempRoot();

const v: View = { sel: 0, pane: "list", max: false, tree: true, help: false, back: 0 };
const done = (id: string, over: Partial<BoardTask> = {}) => task({ id, state: "done", finished_at: 1, ...over });
const of = (queued: BoardTask[], finished: BoardTask[]): Board => ({ queued, finished, finished_total: finished.length });
const ids = (l: ReturnType<typeof lists>) => [l.active.map((i) => i.id), l.history.map((i) => i.id)];

test("a ticket with a clone here hides its queued and finished copies, whatever case the repo is spelled in", () => {
  const b = of([task({ id: "gh-1" }), task({ id: "gh-2" })], [done("gh-3"), done("gh-4"), done("gh-1", { repo: "acme/api" })]);
  expect(ids(lists([row({ id: "gh-1", repo: "Acme/Web" }), row({ id: "gh-3" })], b))).toEqual([["gh-1", "gh-3", "gh-2"], ["gh-4", "gh-1"]]);
  expect(ids(lists([], b))).toEqual([["gh-1", "gh-2"], ["gh-3", "gh-4", "gh-1"]]);
  expect(ids(lists([row()], undefined))).toEqual([["PER-1"], []]);
});

test("each list's selection follows its task across a refresh, and only a change of the selected ticket resets the scroll", () => {
  const rs = [row({ id: "gh-1" })];
  const was = of([task({ id: "gh-5" }), task({ id: "gh-6" })], [done("gh-3"), done("gh-2")]);
  const now = of([task({ id: "gh-4" }), task({ id: "gh-5" }), task({ id: "gh-6" })], [done("gh-7"), done("gh-3"), done("gh-2")]);
  const at: View = { ...v, sel: 2, hist: 1, back: 3 };
  const { view } = refreshed(at, rs, rs, was, now);
  expect(view).toMatchObject({ sel: 3, hist: 2, back: 3 });
  expect(picked(view, lists(rs, now))!.id).toBe("gh-6");
  expect(picked({ ...view, from: "history" }, lists(rs, now))!.id).toBe("gh-2");

  const gone = of([], [done("gh-9")]);
  expect(refreshed(at, rs, rs, was, gone).view).toMatchObject({ sel: 0, hist: 0, back: 0 });
  expect(refreshed({ ...at, sel: 0 }, rs, rs, was, gone).view).toMatchObject({ sel: 0, hist: 0, back: 3 });

  const claimed = refreshed({ ...at, sel: 1 }, rs, [...rs, row({ id: "gh-5", state: "waiting" })], was);
  expect(claimed.view.sel).toBe(0);
  expect(claimed.rs[0]!.id).toBe("gh-5");
});

test("history left at its top stays on the newest task, and a focused top row keeps its task", () => {
  const was = of([], [done("gh-1")]);
  const now = of([], [done("gh-2"), done("gh-1")]);
  for (const at of [v, { ...v, hist: 0 }]) expect(refreshed(at, [], [], was, now).view.hist ?? 0).toBe(0);
  const focused = refreshed({ ...v, pane: "history", from: "history" }, [], [], was, now).view;
  expect(picked(focused, lists([], now))!.id).toBe("gh-1");
});

test("one filter covers both lists, a hub task by its title and agent too", () => {
  const b = of([task({ id: "gh-1", title: "Retry delay" }), task({ id: "gh-2", title: "Other" })], [done("gh-3", { title: "Other" }), done("gh-4", { title: "Fix RETRY" })]);
  expect(ids(lists([row()], b, "retry"))).toEqual([["gh-1"], ["gh-4"]]);
  expect(ids(lists([row()], b, "PER"))).toEqual([["PER-1"], []]);
  expect(ids(lists([row()], of([task({ id: "gh-1", cli: "codex" }), task({ id: "gh-2", cli: null })], []), "CODEX"))).toEqual([["gh-1"], []]);
  let view: View = { ...v, sel: 1, hist: 1, from: "history", pane: "history", filter: { text: "", editing: true } };
  view = filterKey(view, { name: "r" }, [row()], b);
  for (const name of ["e", "t"]) view = filterKey(view, { name }, [row()], b);
  expect(view).toMatchObject({ sel: 0, hist: 0 });
  expect(filterKey(view, { name: "escape" }, [row()], b)).toMatchObject({ sel: 1, hist: 1, pane: "history" });
});

test("a failed read keeps the last lists with its error, which the next good read clears", () => {
  const b = of([], [done("gh-1")]);
  expect(keepLists({}, { error: "down" })).toEqual({ error: "down" });
  expect(keepLists({ board: b }, { error: "down" })).toEqual({ board: b, error: "down" });
  expect(keepLists({ board: b, error: "down" }, of([], []))).toEqual({ board: of([], []) });
});

test("board reads the hub's lists, and a refusal, an outage or a malformed answer is an error", async () => {
  const db = memoryDb();
  const token = ownerToken(db, 0, "nejc");
  propose(db, 0, join(db, 0, newAgent(db, 0, "claude")).agentId, { repo: "acme/web", title: "Fix it" });
  const node = { hub: "http://hub.test", tokenFile: `${root}/owner.token` };
  await Bun.write(node.tokenFile, token);
  const api = hub(db, () => 0);
  const read = (fetch: (r: Request) => Promise<Response>) => board({ fetch: fetch as typeof globalThis.fetch }, node);
  expect(await read((r) => api.fetch(r))).toMatchObject({ queued: [{ id: "T-1", title: "Fix it" }], finished: [], finished_total: 0 });
  expect(await read(async () => Promise.reject(new Error("no route to host")))).toEqual({ error: expect.stringContaining("no route to host") });
  expect(await read(async () => Response.json({ error: "scope_denied", message: "no" }, { status: 403 }))).toEqual({ error: expect.any(String) });
  const { finished_at: _, ...timeless } = done("gh-1");
  const finished = (t: object) => ({ queued: [], finished: [t], finished_total: 1 });
  expect(await read(async () => Response.json(finished(done("gh-1"))))).toEqual(finished(done("gh-1")) as Board);
  for (const bad of [null, finished(timeless), ...["created_at", "started_at", "finished_at"].map((k) => finished(done("gh-1", { [k]: 1e300 }))), finished({ ...done("gh-1"), attempts: "2" }), {}, { queued: [{}], finished: [], finished_total: 0 }, { queued: [], finished: [] }]) expect(await read(async () => Response.json(bad))).toEqual({ error: "hub: malformed answer for the task lists" });
});
