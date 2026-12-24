import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forward, NODE_DB } from "../src/node/client";
import { fileFindings } from "../src/review/findings";
import { readPhaseTimes, recordPhaseTimes, savedType, syncPhases } from "../src/review/phases";
import { parkPoll, readParked } from "../src/session/parked";
import type { EventKind, Io } from "../src/types";
import { warn, WARNINGS } from "../src/warnings";
import { fakeIo, fakeTracker, nodeStore, phase, root, useTempRoot, writePhases } from "./helpers";

useTempRoot();

const dir = () => join(root, "acme/web");
const write = (name: string, body: string) => {
  mkdirSync(dir(), { recursive: true });
  writeFileSync(join(dir(), name), body);
};
const capture = () => {
  const { io, logs } = fakeIo();
  const events: { kind: EventKind; repo: string; ticket: string; data?: object }[] = [];
  io.event = (kind, repo, ticket, data) => void events.push({ kind, repo, ticket, data });
  const files = () => events.map((e) => (e.data as { data: { file: string } }).data.file);
  return { io, logs, events, files };
};
const counter = () => {
  let n = 0;
  return { invalid: () => void n++, calls: () => n };
};
const read = {
  parked: (invalid?: () => void) => readParked(dir(), "gh-1", invalid),
  "phase-times": (invalid?: () => void) => ({ ...readPhaseTimes(dir(), "gh-1", invalid) }),
  type: (invalid?: () => void) => savedType(dir(), "gh-1", invalid),
};
const fileOf = { parked: "gh-1.parked", "phase-times": "gh-1.phase-times.json", type: "gh-1.type" };
const typeBody = (over: object = {}) => JSON.stringify({ name: "bug", instructions: "/p/bug.md", ...over });

const bug = (labels = {}) => ({ name: "bug", instructions: "/p/bug.md", mirrorPhases: false, labels });
const cases: [keyof typeof read, string, unknown, boolean][] = [
  ["parked", "{", null, true],
  ["parked", JSON.stringify({ reason: "x", since: 1, pad: "y".repeat(1100) }), null, true],
  ["parked", JSON.stringify({ reason: 1, since: 1 }), null, true],
  ["parked", JSON.stringify({ reason: "stall", since: 1 }), { reason: "stall", since: 1 }, false],
  ["phase-times", "{", {}, true],
  ["phase-times", JSON.stringify([]), {}, true],
  ["phase-times", JSON.stringify({ fix: { startedAt: 2, endedAt: 1 } }), {}, true],
  ["phase-times", JSON.stringify({ fix: { startedAt: 1, endedAt: 2 } }), { fix: { startedAt: 1, endedAt: 2 } }, false],
  ["type", "{", null, true],
  ["type", JSON.stringify({ name: "bug" }), null, true],
  ["type", typeBody({ labels: [] }), bug(), true],
  ["type", typeBody({ labels: { bug: 1 } }), bug(), true],
  ["type", typeBody({ labels: null }), bug(), true],
  ["type", typeBody(), bug(), false],
  ["type", typeBody({ labels: { bug: "kind:bug" } }), bug({ bug: "kind:bug" }), false],
];

for (const [file, body, expected, invalid] of cases)
  test(`${file} ${body.slice(0, 60)}: ${invalid ? "calls invalid once" : "is valid"}, and reads the same without a callback`, () => {
    write(fileOf[file], body);
    const c = counter();
    expect(read[file](c.invalid)).toEqual(expected as never);
    expect(read[file]()).toEqual(expected as never);
    expect(c.calls()).toBe(invalid ? 1 : 0);
  });

test("an absent run file, or one that is a symlink, reads as absent and calls nothing", () => {
  const c = counter();
  for (const r of Object.values(read)) r(c.invalid);
  write("target", "{");
  for (const name of Object.values(fileOf)) symlinkSync(join(dir(), "target"), join(dir(), name));
  expect([read.parked(c.invalid), read["phase-times"](c.invalid), read.type(c.invalid)]).toEqual([null, {}, null]);
  expect(c.calls()).toBe(0);
});

test("a parked poll leaves one warning per invalid read and rewrites the marker as without a hub", async () => {
  mkdirSync(join(dir(), "gh-1"), { recursive: true });
  write("gh-1.parked", "{");
  const { io, events } = capture();
  parkPoll().listed(io, "acme/web", dir(), "gh-1", true);
  expect(events).toEqual([{ kind: "warning", repo: "acme/web", ticket: "gh-1", data: { code: "run_file.invalid", data: { file: "parked" } } }]);
  expect(JSON.parse(readFileSync(join(dir(), "gh-1.parked"), "utf8")).reason).toBe("label");

  write("gh-1.parked", "{");
  const tr = fakeTracker({}).tr;
  parkPoll().unlisted(io, tr, "acme/web", dir(), "gh-1");
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual(events[0]!);
});

test("recording phase times warns for an invalid phase-times and type file, and findings for an invalid type", async () => {
  write("gh-1.phase-times.json", "{");
  write("gh-1.type", "{");
  const { io, files } = capture();
  recordPhaseTimes({ id: "gh-1", repo: "acme/web" }, io, dir(), [{ key: "fix", title: "Fix", body: "", status: "in-progress" }], 1_000);
  expect(files()).toEqual(["phase-times", "type"]);

  mkdirSync(join(dir(), "gh-1/.tender/run"), { recursive: true });
  writeFileSync(join(dir(), "gh-1/.tender/run/findings.json"), "[]");
  const t = { id: "gh-1", ref: "gh-1", title: "t", url: "u", labels: [], repo: "acme/web", hub: { system: "github", phases: false, filing: true } } as never;
  await fileFindings(t, io, dir(), { attach: async () => {} } as never);
  expect(files()).toEqual(["phase-times", "type", "type"]);
});

test("syncPhases warns for an invalid type file when no phase time changed", async () => {
  write("gh-1.type", "{");
  writePhases("gh-1", [phase("fix", "todo")]);
  const { io, events } = capture();
  const t = { id: "gh-1", ref: "gh-1", title: "t", url: "u", labels: [], repo: "acme/web", hub: { system: "github", phases: true, filing: false } } as never;
  await syncPhases(t, io, dir(), false, { attach: async () => {} } as never);
  expect(events).toEqual([{ kind: "warning", repo: "acme/web", ticket: "gh-1", data: { code: "run_file.invalid", data: { file: "type" } } }]);
});

test("warn: a throwing io.event or an unknown code leaves one log line and no second event", () => {
  const { io, logs } = fakeIo();
  let calls = 0;
  io.event = () => {
    calls++;
    throw new Error("boom");
  };
  warn(io, "run_file.invalid", "acme/web", "gh-1", { file: "type" });
  warn(io, "nope" as never, "acme/web", "gh-1", {});
  expect(calls).toBe(1);
  expect(logs).toEqual(["warning run_file.invalid acme/web/gh-1 not recorded: boom", `warning nope acme/web/gh-1 not recorded: data.code must be one of ${Object.keys(WARNINGS).join(", ")}`]);
});

const nodeFixture = () => {
  const node = { hub: "http://hub.test", tokenFile: join(root, "node.token") };
  writeFileSync(node.tokenFile, "tok\n");
  const db = nodeStore(join(root, NODE_DB));
  const posted: { kind: string; ticket: string; task?: string }[] = [];
  let status = 200;
  const io = { fetch: async (r: Request) => (posted.push(await r.json()), new Response(status === 200 ? '{"ok":true}' : '{"error":"bad_request","message":"no"}', { status })) } as unknown as Pick<Io, "fetch">;
  const logs: string[] = [];
  return { node, db, posted, logs, io, fail: () => void (status = 400), send: forward(io, node, db, (m) => logs.push(m)) };
};
const invalid = { code: "run_file.invalid", data: { file: "type" } };

test("forward posts a warning once per attempt, again for the next attempt, and every other kind each time", async () => {
  const n = nodeFixture();
  n.db.run("INSERT INTO attempts VALUES ('acme/web', 'gh-1', 'T-1', 7, 1, 'held', NULL, NULL)");
  for (const _ of [1, 2, 3]) await n.send("warning", "acme/web", "gh-1", invalid);
  await n.send("warning", "acme/web", "gh-1", { code: "run_file.invalid", data: { file: "parked" } });
  n.db.run("UPDATE attempts SET attempt_id = 8");
  await n.send("warning", "acme/web", "gh-1", invalid);
  await n.send("warning", "acme/web", "gh-2", invalid);
  await n.send("warning", "acme/web", "gh-2", invalid);
  for (const _ of [1, 2]) await n.send("start", "acme/web", "gh-1");
  expect(n.posted.map((p) => [p.kind, p.ticket, p.task])).toEqual([
    ["warning", "gh-1", "T-1"],
    ["warning", "gh-1", "T-1"],
    ["warning", "gh-1", "T-1"],
    ["warning", "gh-2", undefined],
    ["start", "gh-1", "T-1"],
    ["start", "gh-1", "T-1"],
  ]);
  expect(n.logs).toEqual([]);
});

test("forward: a refused warning is logged once and not posted again; past 1000 keys the memo starts over", async () => {
  const n = nodeFixture();
  n.fail();
  await n.send("warning", "acme/web", "gh-1", invalid);
  await n.send("warning", "acme/web", "gh-1", invalid);
  expect(n.posted).toHaveLength(1);
  expect(n.logs).toEqual(["event warning acme/web/gh-1 not sent: hub: bad_request: no"]);

  for (let i = 2; i <= 1001; i++) await n.send("warning", "acme/web", `gh-${i}`, invalid);
  await n.send("warning", "acme/web", "gh-1", invalid);
  expect(n.posted).toHaveLength(1002);
});
