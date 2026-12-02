import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearParked, parkPoll, readParked } from "../src/session/parked";
import { register } from "../src/trackers";
import { fakeIo, fakeTracker, root, ticket, useTempRoot } from "./helpers";

useTempRoot();

const dir = () => join(root, "acme/web");
const clone = (id = "gh-1") => mkdirSync(join(dir(), id), { recursive: true });
const sidecar = (ext: string, at: number, body = "") => {
  const f = join(dir(), `gh-1.${ext}`);
  writeFileSync(f, body);
  utimesSync(f, at, at);
};
const reason = () => readParked(dir(), "gh-1")?.reason;
const listed = (labeled = true) => {
  const { io } = fakeIo();
  parkPoll().listed(io, dir(), "gh-1", labeled);
};

test("the newest park sidecar names the reason", () => {
  clone();
  sidecar("stall", 1000);
  sidecar("handoff", 2000);
  listed();
  expect(reason()).toBe("handoff");
});

test("an older stall does not outrank a later unposted question", () => {
  clone();
  sidecar("unposted", 3000);
  sidecar("stall", 1000);
  listed();
  expect(reason()).toBe("unposted question");
});

test("feedback counts only when capped is true", () => {
  clone();
  sidecar("stall", 1000);
  sidecar("feedback", 2000, JSON.stringify({ capped: false }));
  listed();
  expect(reason()).toBe("stall");
  clearParked(fakeIo().io, dir(), "gh-1");
  sidecar("feedback", 2000, JSON.stringify({ capped: true }));
  listed();
  expect(reason()).toBe("feedback rounds");
});

test("no sidecar reads as a hand-added label", () => {
  clone();
  listed();
  expect(reason()).toBe("label");
});

test("a marker is kept while the label stays and cleared once it is gone", () => {
  clone();
  listed();
  const first = readParked(dir(), "gh-1");
  sidecar("stall", Date.now() / 1000 + 60);
  listed();
  expect(readParked(dir(), "gh-1")).toEqual(first);
  listed(false);
  expect(readParked(dir(), "gh-1")).toBeNull();
});

test("no marker for a ticket not cloned here", () => {
  mkdirSync(dir(), { recursive: true });
  writeFileSync(join(dir(), "gh-1.parked"), JSON.stringify({ reason: "label", since: 1 }));
  listed();
  expect(readParked(dir(), "gh-1")).toBeNull();
});

test("a missing, oversized or invalid marker is not parked", () => {
  mkdirSync(dir(), { recursive: true });
  expect(readParked(dir(), "gh-1")).toBeNull();
  for (const body of ["{", JSON.stringify({ reason: 1, since: 1 }), JSON.stringify({ reason: "label", since: "x" }), JSON.stringify({ reason: "x".repeat(1100), since: 1 })]) {
    writeFileSync(join(dir(), "gh-1.parked"), body);
    expect(readParked(dir(), "gh-1")).toBeNull();
  }
});

test("a symlinked marker is not parked", () => {
  mkdirSync(dir(), { recursive: true });
  writeFileSync(join(root, "valid"), JSON.stringify({ reason: "label", since: 1 }));
  symlinkSync(join(root, "valid"), join(dir(), "gh-1.parked"));
  expect(readParked(dir(), "gh-1")).toBeNull();
});

test("a ticket cleared this poll is not re-marked by a lagging listing", () => {
  clone();
  const { io } = fakeIo();
  const parks = parkPoll();
  parks.listed(io, dir(), "gh-1", true);
  parks.ended(io, dir(), "gh-1");
  expect(readParked(dir(), "gh-1")).toBeNull();
  parks.listed(io, dir(), "gh-1", true);
  expect(readParked(dir(), "gh-1")).toBeNull();
  parkPoll().listed(io, dir(), "gh-1", true);
  expect(reason()).toBe("label");
});

test("an unlisted marked ticket is cleared when the fresh read says unlabeled and kept when labeled", async () => {
  clone();
  clone("gh-2");
  clone("ENG-7");
  const { io } = fakeIo();
  for (const id of ["gh-1", "gh-2", "ENG-7"]) writeFileSync(join(dir(), `${id}.parked`), JSON.stringify({ reason: "label", since: 1 }));
  const { tr } = fakeTracker({ inProgress: [{ ...ticket(2), labels: ["needs-human"] }] });
  const asked: string[] = [];
  const parked = tr.parked;
  tr.parked = (t) => (asked.push(`${t.repo} ${t.id} ${t.ref}`), parked(t));
  const parks = parkPoll();
  for (const id of ["gh-1", "gh-2", "ENG-7"]) parks.unlisted(io, tr, "acme/web", dir(), id);
  await parks.reread();
  expect(asked).toEqual(["acme/web gh-1 1", "acme/web gh-2 2", "acme/web ENG-7 ENG-7"]);
  expect(readParked(dir(), "gh-1")).toBeNull();
  expect(readParked(dir(), "gh-2")).not.toBeNull();
});

test("a ticket a listing reported later in the poll gets no fresh read", async () => {
  clone();
  const { io } = fakeIo();
  writeFileSync(join(dir(), "gh-1.parked"), JSON.stringify({ reason: "label", since: 1 }));
  const { tr } = fakeTracker({});
  const parks = parkPoll();
  parks.unlisted(io, tr, "acme/web", dir(), "gh-1");
  parks.listed(io, dir(), "gh-1", true);
  await parks.reread();
  expect(readParked(dir(), "gh-1")).not.toBeNull();
});

test("a marker removed before the reread is not read again", async () => {
  clone();
  const { io, logs } = fakeIo();
  writeFileSync(join(dir(), "gh-1.parked"), JSON.stringify({ reason: "label", since: 1 }));
  const { tr } = fakeTracker({});
  tr.parked = () => Promise.reject(new Error("read"));
  const parks = parkPoll();
  parks.unlisted(io, tr, "acme/web", dir(), "gh-1");
  clearParked(fakeIo().io, dir(), "gh-1");
  await parks.reread();
  expect(logs).toEqual([]);
});

test("a failed fresh read keeps the marker", async () => {
  clone();
  const { io, logs } = fakeIo();
  writeFileSync(join(dir(), "gh-1.parked"), JSON.stringify({ reason: "label", since: 1 }));
  const { tr } = fakeTracker({});
  tr.parked = () => Promise.reject(new Error("timeout"));
  const parks = parkPoll();
  parks.unlisted(io, tr, "acme/web", dir(), "gh-1");
  await parks.reread();
  expect(readParked(dir(), "gh-1")).not.toBeNull();
  expect(logs).toEqual(["parked acme/web/gh-1 failed: timeout"]);
});

test("an unlisted parked ticket's ref comes from its own source's tracker, not another registered one whose id shape overlaps", async () => {
  const off = register({ apiVersion: 1, system: "rogue", ticket: () => undefined, ownsId: (id) => /^[A-Z]+-\d+$/.test(id), label: (t) => t.id, refOf: () => "99", secretEnv: [] });
  try {
    clone("ENG-7");
    const { io } = fakeIo();
    writeFileSync(join(dir(), "ENG-7.parked"), JSON.stringify({ reason: "label", since: 1 }));
    const { tr } = fakeTracker({});
    const asked: string[] = [];
    tr.parked = async (t) => (asked.push(t.ref), true);
    for (const tracker of ["linear", "rogue"]) {
      const parks = parkPoll();
      parks.unlisted(io, tr, "acme/web", dir(), "ENG-7", { name: tracker, tracker, readyLabel: "agent", needsHumanLabel: "needs-human" });
      await parks.reread();
    }
    expect(asked).toEqual(["ENG-7", "99"]);
  } finally {
    off();
  }
});
