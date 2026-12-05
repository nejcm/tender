import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTracker, pass } from "../src/pass";
import { parsePhases, phaseProgress, syncPhases } from "../src/review/phases";
import { config, fakeIo, fakeTracker, noPr, phase, requiredOnly, root, ticket, useTempRoot, windowsOut, worktree, writePhases } from "./helpers";

useTempRoot();

test("phases: validation rejects bad files", () => {
  expect(parsePhases(JSON.stringify([phase("a", "todo", { body: undefined })]))).toEqual([{ key: "a", title: "Do a", body: "", status: "todo" }]);
  const bad: unknown[] = [
    "not json",
    "{}",
    Array.from({ length: 21 }, (_, i) => phase(`p${i}`, "todo")),
    [phase("Bad_Key", "todo")],
    [phase("constructor", "todo"), phase("constructor", "done")],
    [phase("a", "blocked")],
    [phase("a", ["done"])],
    [phase("-a", "todo")],
    [phase("a", "todo", { title: "" })],
    [phase("a", "todo", { title: "x".repeat(121) })],
    [phase("a", "todo", { title: "two\nlines" })],
    [phase("a", "todo", { body: "x".repeat(4001) })],
    [phase("a", "todo", { body: "\u001b[2J" })],
    [phase("a", "todo", { id: "42" })],
    [null],
  ];
  for (const b of bad) expect(() => parsePhases(typeof b === "string" ? b : JSON.stringify(b))).toThrow();
});

test("phases: created once, status synced forward only, survives restart", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "todo")]);
  await pass(c, io, () => tr, "/tender");
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["create gh-1 gh-1: Do a", "set sub-1 in-progress", "create gh-1 gh-1: Do b"]);
  calls.length = 0;
  writePhases("gh-1", [phase("a", "todo"), phase("b", "done"), phase("c", "todo")]);
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["set sub-3 in-progress", "create gh-1 gh-1: Do c"]);
  expect(logs.some((l) => l.includes("phase gh-1/a: ignoring in-progress -> todo"))).toBe(true);
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.phases.json"), "utf8"))).toEqual({
    a: { ref: "sub-1", status: "in-progress" },
    b: { ref: "sub-3", status: "in-progress" },
    c: { ref: "sub-2", status: "todo" },
  });
  expect(existsSync(join(root, "acme/web/gh-1.phases.json.tmp"))).toBe(false);
});

test("phases: done is held at in-progress until the PR exists, then closed before review", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1)] });
  let prs = "[]";
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[1] === "pr" ? { out: prs } : undefined));
  writePhases("gh-1", [phase("a", "done")]);
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["create gh-1 gh-1: Do a", "set sub-1 in-progress"]);
  prs = '[{"url":"https://pr/1","state":"OPEN"}]';
  await pass(c, io, () => tr, "/tender");
  expect(calls.slice(2)).toEqual(["set sub-1 done", "review gh-1 PR: https://pr/1"]);
});

test("phases: tickets in review keep syncing until the final sync succeeds", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inReview: [ticket(1)] });
  const { io } = fakeIo(noPr);
  writePhases("gh-1", [phase("a", "done"), phase("b", "done")]);
  writeFileSync(join(root, "acme/web/gh-1.phases.json"), JSON.stringify({ a: { ref: "sub-a", status: "in-progress" } }));
  await pass(c, io, () => tr, "/tender");
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["set sub-a done", "create gh-1 gh-1: Do b", "set sub-2 done"]);
});

test("phases: a sub-ticket created before a lost sidecar write is adopted by its marker, not duplicated; an unmarked one never is", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-unmarked", title: "gh-1: Do b" }, { ref: "sub-old", title: "gh-1: Do a", body: "tender-phase: a" });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress"), phase("b", "todo")]);
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["set sub-old in-progress", "create gh-1 gh-1: Do b"]);
});

test("phases: same-titled phases adopt by key marker, never each other's sub-ticket", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-b", title: "gh-1: Same", body: "b\n\ntender-phase: b" });
  const { io } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "in-progress", { title: "Same" }), phase("b", "todo", { title: "Same" })]);
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["create gh-1 gh-1: Same", "set sub-1 in-progress"]);
  expect(subs.at(-1)!.body).toBe("b\n\ntender-phase: a");
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.phases.json"), "utf8"))).toEqual({ a: { ref: "sub-1", status: "in-progress" }, b: { ref: "sub-b", status: "todo" } });
});

test("phases: only the last body line is the key marker, and a key two sub-tickets claim is adopted by neither", async () => {
  const c = config();
  const { tr, calls, subs } = fakeTracker({ inProgress: [ticket(1)] });
  subs.push({ ref: "sub-b", title: "gh-1: Same", body: "```\ntender-phase: a\n```\n\ntender-phase: b\n" }, { ref: "sub-c1", title: "gh-1: Do c", body: "tender-phase: c" }, { ref: "sub-c2", title: "gh-1: Do c", body: "x\ntender-phase: c" });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  writePhases("gh-1", [phase("a", "todo", { title: "Same", body: "  indented" }), phase("b", "todo", { title: "Same" }), phase("c", "todo")]);
  await pass(c, io, () => tr, "/tender");
  expect(calls).toEqual(["create gh-1 gh-1: Same", "create gh-1 gh-1: Do c"]);
  expect(subs[3]!.body).toBe("  indented\n\ntender-phase: a");
  expect(JSON.parse(readFileSync(join(root, "acme/web/gh-1.phases.json"), "utf8"))).toMatchObject({ a: { ref: "sub-1" }, b: { ref: "sub-b" }, c: { ref: "sub-2" } });
  expect(logs.some((l) => l.includes("phase gh-1/c: 2 sub-tickets claim it, adopting none"))).toBe(true);
});

test("phases: bad or symlinked file is logged and the parent still moves to review", async () => {
  const c = config();
  const { tr, calls } = fakeTracker({ inProgress: [ticket(1), ticket(2), ticket(3)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1", "acme/web/gh-2", "acme/web/gh-3"]) : a[1] === "pr" ? { out: '[{"url":"https://pr/1","state":"OPEN"}]' } : undefined));
  writePhases("gh-1", "x".repeat(70 * 1024));
  worktree("gh-2");
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/phases.json"), JSON.stringify([phase("a", "todo")]));
  mkdirSync(join(root, "acme/web/gh-2/.tender"));
  symlinkSync(join(root, "outside"), join(root, "acme/web/gh-2/.tender/run"));
  writePhases("gh-3", "[]");
  rmSync(join(root, "acme/web/gh-3/.tender/run/phases.json"));
  symlinkSync(join(root, "outside/phases.json"), join(root, "acme/web/gh-3/.tender/run/phases.json"));
  await pass(c, io, () => tr, "/tender");
  expect(logs.some((l) => l.includes("phases gh-1 failed: phases.json: must be a regular file"))).toBe(true);
  expect(logs.some((l) => l.includes("phases gh-2 failed: ENOTDIR"))).toBe(true);
  expect(logs.some((l) => l.includes("phases gh-3 failed: ELOOP"))).toBe(true);
  expect(calls).toEqual(["review gh-1 PR: https://pr/1", "review gh-2 PR: https://pr/1", "review gh-3 PR: https://pr/1"]);
});

test("phases: start git-ignores .tender/run; cleanup removes the sidecar", async () => {
  const c = config();
  const { tr } = fakeTracker({ ready: [ticket(1)], done: ["gh-2"] });
  worktree("gh-2");
  writeFileSync(join(root, "acme/web/gh-2.phases.json"), "{}");
  const { io } = fakeIo(noPr);
  await pass(c, io, () => tr, "/tender");
  expect(readFileSync(join(root, "acme/web/gh-1/.tender/run/.gitignore"), "utf8")).toBe("*\n");
  expect(existsSync(join(root, "acme/web/gh-2.phases.json"))).toBe(false);
});

test("phases: a FIFO phases file is rejected without blocking the poller", async () => {
  const c = config();
  const { tr } = fakeTracker({ inProgress: [ticket(1)] });
  const { io, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : noPr(a)));
  worktree("gh-1");
  mkdirSync(join(root, "acme/web/gh-1/.tender/run"), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", join(root, "acme/web/gh-1/.tender/run/phases.json")]).exitCode).toBe(0);
  await pass(c, io, () => tr, "/tender");
  expect(logs.some((l) => l.includes("phases gh-1 failed: phases.json: must be a regular file"))).toBe(true);
});

test("phases: dry-run creates nothing and writes no sidecar", async () => {
  const c = config();
  const { io, cmds, logs } = fakeIo((a) => (a[1] === "list-windows" ? windowsOut(["acme/web/gh-1"]) : a[2] === "list" ? { out: JSON.stringify([{ number: 1, title: "t", body: "", url: "u", labels: [] }]) } : a[1] === "api" ? { out: "[]" } : noPr(a)), true);
  writePhases("gh-1", [phase("a", "done")]);
  await pass(c, io, makeTracker, "/tender");
  expect(cmds.filter((x) => /issue (create|edit|close)|graphql/.test(x))).toEqual([]);
  expect(logs.some((l) => l.includes("dry: gh api graphql -f query=mutation") && l.includes("parentIssueId"))).toBe(true);
  expect(logs.some((l) => l.includes("dry: gh issue close  --repo acme/web"))).toBe(true);
  expect(existsSync(join(root, "acme/web/gh-1.phases.json"))).toBe(false);
});

test("phaseProgress: agent file, sidecar fallback titled by key, invalid either way is null", () => {
  const dir = join(root, "acme/web");
  const side = (id: string, v: unknown) => writeFileSync(join(dir, `${id}.phases.json`), JSON.stringify(v));
  writePhases("gh-1", [phase("a", "done"), phase("b", "todo")]);
  side("gh-1", { z: { ref: "1", status: "done" } });
  expect(phaseProgress(dir, "gh-1")).toEqual({ done: 1, total: 2, items: [{ key: "a", title: "Do a", status: "done" }, { key: "b", title: "Do b", status: "todo" }] });
  worktree("gh-2");
  expect(phaseProgress(dir, "gh-2")).toBeNull();
  side("gh-2", { a: { ref: "1", status: "done" }, b: { ref: "2", status: "in-progress" } });
  expect(phaseProgress(dir, "gh-2")).toEqual({ done: 1, total: 2, items: [{ key: "a", title: "a", status: "done" }, { key: "b", title: "b", status: "in-progress" }] });
  for (const bad of [{ a: { ref: "1" } }, { a: { ref: "1", status: "blocked" } }, { "Bad key": { ref: "1", status: "done" } }, [], null]) {
    side("gh-2", bad);
    expect(phaseProgress(dir, "gh-2")).toBeNull();
  }
  writePhases("gh-3", "[not json");
  side("gh-3", { a: { ref: "1", status: "done" } });
  expect(phaseProgress(dir, "gh-3")).toBeNull();
});

test("phases: a tracker without the phases group mirrors nothing and says so once per source", async () => {
  const { tr, calls } = fakeTracker({});
  const { io, logs } = fakeIo();
  writePhases("gh-1", [phase("a", "done")]);
  await syncPhases(ticket(1), requiredOnly(tr), io, join(root, "acme/web"), true, "no-phases");
  await syncPhases(ticket(1), requiredOnly(tr), io, join(root, "acme/web"), true, "no-phases");
  expect(calls).toEqual([]);
  expect(logs).toEqual(["source no-phases: no phase mirroring, its tracker has no createPhase, listPhases, setPhase"]);
  expect(existsSync(join(root, "acme/web/gh-1.phases.json"))).toBe(false);
});

test("with hub writes a tracker without the phases group still logs the skip, once per source whatever it lacks", async () => {
  const { tr, calls } = fakeTracker({});
  const { io, logs } = fakeIo();
  writePhases("gh-1", [phase("a", "done")]);
  await syncPhases(ticket(1), { ...requiredOnly(tr), outbox: true }, io, join(root, "acme/web"), true, "hub-phases");
  await syncPhases(ticket(1), { ...requiredOnly(tr), createPhase: tr.createPhase, outbox: true }, io, join(root, "acme/web"), true, "hub-phases");
  expect(calls).toEqual([]);
  expect(logs).toEqual(["source hub-phases: no phase mirroring, its tracker has no createPhase, listPhases, setPhase"]);
});
