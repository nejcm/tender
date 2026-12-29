import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb, tx } from "../src/db";
import { ALL, authenticate, issue, join as redeem, linkHuman, newAgent, ownerToken, revokeTokensOf, SESSION_LIFE, trustOf } from "../src/hub/auth";
import { backup, restore } from "../src/hub/backup";
import { apply } from "../src/hub/intake";
import { drain, enqueue, type Op, type Route } from "../src/hub/outbox";
import { enroll, newPool, revokePool } from "../src/hub/pools";
import { ask } from "../src/hub/asks";
import { claim, exited, findTask, pinned, propose, release, reopen, report, sweep } from "../src/hub/tasks";
import { register } from "../src/trackers";
import type { Ticket } from "../src/types";
import { fakeTracker, oddAdapter, root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const file = () => join(root, "hub.db");
const UNREAD = "WARN the replaced store is missing, could not be read or does not continue this backup: tokens revoked and tracker users unlinked since this backup may count again; revoke and unlink them before you start the hub. Tickets claimed since may sit in progress or in review, where the restored hub does not take them unless they stay ready, as GitHub's do: look for them in the tracker and, once the hub runs, move them back to Todo without a needs-human label";

function restored() {
  const lines: string[] = [];
  restore(`${file()}.bak`, file(), T0 + 1, (line) => lines.push(line));
  return lines;
}

test("a restore names what the replaced store had revoked or lowered since the backup, with a command that ends each, and changes neither", () => {
  let db = openHubDb(file());
  const owner = ownerToken(db, T0, "nejc");
  const laptop = redeem(db, T0, newAgent(db, T0, "laptop", "nejc")).token;
  const kept = redeem(db, T0, newAgent(db, T0, "kept", "nejc")).agentId;
  issue(db, T0, kept, SESSION_LIFE, null, ALL, 1);
  const long = T0 - 40 * 86_400_000;
  redeem(db, long, newAgent(db, long, "expired", "nejc"));
  redeem(db, T0, newAgent(db, T0, "before", "nejc"));
  revokeTokensOf(db, T0, "agent", "before");
  const [cloud, spare] = ["cloud", "spare"].map((n) => newPool(db, T0, n, "nejc", { max: 4 }));
  enroll(db, T0, cloud!, "pod-1");
  enroll(db, T0, cloud!, "pod-2");
  enroll(db, T0, spare!, "pod-3");
  enroll(db, T0, cloud!, "restarted");
  enroll(db, T0, cloud!, "revoked-before");
  revokePool(db, T0, "cloud", "revoked-before");
  linkHuman(db, T0, "nejc", "github", "1", "owner");
  linkHuman(db, T0, "nejc", "github", "2", "allowlisted");
  linkHuman(db, T0, "nejc", "github", "3", "owner");
  linkHuman(db, T0, "nejc", "github", "4", "allowlisted");
  backup(file());
  ownerToken(db, T0, "nejc");
  revokeTokensOf(db, T0, "human", "nejc");
  revokeTokensOf(db, T0, "agent", "laptop");
  revokePool(db, T0, "cloud", "pod-1");
  enroll(db, T0, cloud!, "restarted");
  revokeTokensOf(db, long, "agent", "expired");
  db.run("UPDATE tokens SET revoked_at = ? WHERE attempt_id = 1", [T0]);
  revokePool(db, T0, "spare");
  linkHuman(db, T0, "nejc", "github", "1", "allowlisted");
  linkHuman(db, T0, "ana", "github", "2", "allowlisted");
  linkHuman(db, T0, "nejc", "github", "4", "owner");
  db.close();
  expect(restored()).toEqual([
    "WARN 4 tokens and 1 pool secret revoked since this backup work again; before you start the hub, revoke them: tender hub revoke-owner nejc; tender agent revoke laptop; tender pool revoke cloud pod-1; tender pool revoke spare",
    "WARN github user 1 is linked to nejc again, trust owner (was nejc, allowlisted); to end it: tender hub link nejc github 1 other",
    "WARN github user 2 is linked to nejc again, trust allowlisted (was ana, allowlisted); to end it: tender hub link nejc github 2 other",
  ]);
  db = openHubDb(file());
  expect([authenticate(db, T0 + 1, owner).kind, authenticate(db, T0 + 1, laptop).kind, trustOf(db, "github", "1")]).toEqual(["human", "agent", "owner"]);
  db.close();
});

test("a restore that brings nothing back says nothing", () => {
  const db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  backup(file());
  newAgent(db, T0, "laptop");
  db.close();
  expect(restored()).toEqual([]);
});

test("a restore over a store that does not continue the backup, one begun after it or one restored before, warns that more may count again", () => {
  let db = openHubDb(file());
  const owner = ownerToken(db, T0, "nejc");
  backup(file());
  revokeTokensOf(db, T0, "human", "nejc");
  db.close();
  const named = "WARN 1 token and 0 pool secrets revoked since this backup work again; before you start the hub, revoke them: tender hub revoke-owner nejc";
  expect(restored()).toEqual([named]);
  expect(restored()).toEqual([UNREAD]);
  for (const f of ["", "-wal", "-shm"]) rmSync(file() + f, { force: true });
  db = openHubDb(file());
  for (const n of [1, 2, 3]) ownerToken(db, T0 + n, `new-${n}`);
  db.close();
  expect(restored()).toEqual([UNREAD]);
  db = openHubDb(file());
  expect(authenticate(db, T0 + 1, owner).kind).toBe("human");
  db.close();
});

test("a restore over a missing or unreadable store goes through with a general warning", () => {
  const db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  backup(file());
  db.close();
  for (const f of ["", "-wal", "-shm"]) rmSync(file() + f, { force: true });
  expect(restored()).toEqual([UNREAD]);
  writeFileSync(file(), "not a database");
  expect(restored()).toEqual([expect.stringContaining(`is kept as ${file()}.damaged.1, `), UNREAD]);
  expect(readFileSync(`${file()}.damaged.1`, "utf8")).toBe("not a database");
  openHubDb(file()).close();
});

const see = (db: Database, id: string, o: object = {}, system = "linear") =>
  tx(db, () => apply(db, T0, { adapter: system, system }, { tickets: [{ id, ref: id, repo: "acme/web", externalId: id, title: `Fix ${id}`, body: "", url: `https://x/${id}`, state: "ready", ...o }], comments: [] }, () => {}));
const stateOf = (db: Database, id: string) => findTask(db, `linear:${id}`)?.state;
const runner = (db: Database) => redeem(db, T0, newAgent(db, T0, "runner", "nejc")).agentId;
function take(db: Database, agent: number, id: string, ops: Op[] = [{ op: "claim" }], system = "linear") {
  const taskId = findTask(db, `${system}:${id}`)!.id;
  const { attemptId, fence } = claim(db, T0, agent, taskId);
  const hold = { taskId, attemptId, fence };
  for (const [i, op] of ops.entries()) tx(db, () => enqueue(db, T0, agent, taskId, op, `${taskId}-${attemptId}-${i}`, hold));
  return hold;
}
const send = (db: Database, tracker = fakeTracker({}).tr) => drain(db, () => T0, ((_: string, id: string) => ({ tracker, ticket: { id, ref: id, repo: "acme/web" } as Ticket })) as Route, () => {});
const line = (...ids: string[]) => `WARN ${ids.length} ticket${ids.length === 1 ? "" : "s"} claimed since this backup left Todo, so the restored hub will not take them; once it runs, move each back to Todo without a needs-human label: ${ids.map((id) => `linear:${id} https://x/${id}`).join("; ")}`;

test("a restore names once each ticket that left Todo since the backup and that the restored hub takes only from Todo, and no other", async () => {
  let db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  const agent = runner(db);
  for (const id of ["OPEN-1", "TAKEN-1", "CANCELED-1", "HELD-1", "RAN-1", "IDLE-1"]) see(db, id);
  see(db, "TAKEN-1", { otherAssignee: "ana" });
  see(db, "CANCELED-1", { state: "closed" });
  propose(db, T0, agent, { repo: "acme/web", title: "Theirs", refs: [{ system: "linear", externalId: "OWN-1", kind: "ticket" }] });
  take(db, agent, "HELD-1");
  const ran = take(db, agent, "RAN-1");
  release(db, T0, agent, { ...ran, reason: "stopped" });
  await send(db);
  backup(file());

  for (const id of ["NEW-1", "REVIEW-1", "FAILED-1", "UNSURE-1", "UNSENT-1", "NOTED-1", "CLOSED-1", "BACK-1", "LEFT-1", "TAKEN-1", "CANCELED-1"]) see(db, id);
  see(db, "acme/web#1", {}, "github");
  const bare = propose(db, T0, agent, { repo: "acme/web", title: "No ticket at all" }).task;
  claim(db, T0, agent, bare.id);
  for (const id of ["OPEN-1", "TAKEN-1", "CANCELED-1", "RAN-1", "OWN-1", "NEW-1"]) take(db, agent, id);
  take(db, agent, "acme/web#1", [{ op: "claim" }], "github");
  const review = take(db, agent, "REVIEW-1", [{ op: "claim" }, { op: "to_review", note: "PR" }]);
  report(db, T0, agent, { ...review, outcome: "in_review", pr: "https://github.com/acme/web/pull/1" });
  release(db, T0, agent, { ...take(db, agent, "FAILED-1", []), reason: "stopped" });
  take(db, agent, "FAILED-1");
  take(db, agent, "CLOSED-1");
  take(db, agent, "NOTED-1", [{ op: "comment", body: "a question" }]);
  for (const id of ["BACK-1", "LEFT-1"]) take(db, agent, id);
  // As a feedback round queues it, with no attempt.
  tx(db, () => enqueue(db, T0, null, findTask(db, "linear:BACK-1")!.id, { op: "to_review", note: "back in review", ready: true }, "round"));
  await send(db);
  see(db, "CLOSED-1", { state: "closed" });
  for (const id of ["BACK-1", "LEFT-1"]) see(db, id, { otherAssignee: "ana" });
  see(db, "BACK-1");
  take(db, agent, "UNSURE-1");
  await send(db, { ...fakeTracker({}).tr, claim: () => Promise.reject(new Error("timed out")) });
  take(db, agent, "UNSENT-1");
  db.close();

  const stuck = ["OPEN-1", "TAKEN-1", "CANCELED-1", "NEW-1", "REVIEW-1", "FAILED-1", "UNSURE-1"];
  expect(restored()).toEqual([line(...stuck)]);

  db = openHubDb(file());
  for (const id of [...stuck, "HELD-1", "RAN-1", "OWN-1"]) see(db, id, { state: "open" });
  expect(stuck.map((id) => stateOf(db, id))).toEqual(["blocked", "blocked", "canceled", undefined, undefined, undefined, undefined]);
  expect(["HELD-1", "RAN-1", "OWN-1"].map((id) => stateOf(db, id))).toEqual(["claimed", "open", "open"]);
  for (const id of stuck) see(db, id);
  expect(new Set(stuck.map((id) => stateOf(db, id)))).toEqual(new Set(["open"]));
  db.close();
});

test("of the tasks blocked in the backup, a restore names only what intake would block again: one never claimed that waits on another's area", async () => {
  let db = openHubDb(file());
  const owner = ownerToken(db, T0, "nejc");
  const human = authenticate(db, T0, owner).identityId;
  const agent = runner(db);
  for (const id of ["HOLDER-1", "SCOPE-1", "SCOPE-2", "ASKED-1", "MODEL-1", "SPENT-1", "PINNED-1"]) see(db, id);
  const task = (id: string) => findTask(db, `linear:${id}`)!;
  const area = { paths: ["src/**"], mode: "exclusive" as const };
  release(db, T0, agent, { ...take(db, agent, "SCOPE-2"), reason: "stopped" });
  const holder = claim(db, T0, agent, task("HOLDER-1").id, { area });
  for (const id of ["SCOPE-1", "SCOPE-2"]) expect(() => claim(db, T0, agent, task(id).id, { area })).toThrow("its area overlaps");
  ask(db, T0, agent, { ...take(db, agent, "ASKED-1"), question: "Which one?" });
  exited(db, T0, agent, take(db, agent, "MODEL-1"), undefined, false, { cause: "model" });
  for (let n = 0; n < 2; n++) exited(db, T0, agent, take(db, agent, "SPENT-1"), undefined, false, { cause: "context" });
  const pr = "https://github.com/acme/web/pull/1";
  report(db, T0, agent, { ...take(db, agent, "PINNED-1"), outcome: "in_review", pr });
  pinned(db, T0, task("PINNED-1").id, pr, "closed unmerged");
  for (const [n, title] of ["Fix the login page", "Fix the login page"].entries()) propose(db, T0, agent, { repo: "acme/web", title, paths: ["web/**"], refs: [{ system: "linear", externalId: `DUPE-${n}`, kind: "ticket" }] });
  const causes = { "SCOPE-1": "scope", "SCOPE-2": "scope", "ASKED-1": "awaiting_human", "MODEL-1": "agent_model", "SPENT-1": "retries_exhausted", "PINNED-1": "pr_unmergeable", "DUPE-1": "possible_duplicate" };
  const unlisted = Object.keys(causes).filter((id) => id !== "SCOPE-1");
  expect(Object.fromEntries(Object.keys(causes).map((id) => [id, String(task(id).block_cause)]))).toEqual(causes);
  await send(db);
  backup(file());

  release(db, T0, agent, { taskId: task("HOLDER-1").id, attemptId: holder.attemptId, fence: holder.fence, reason: "stopped" });
  for (const id of ["MODEL-1", "SPENT-1", "DUPE-1"]) reopen(db, T0, human, task(id).id);
  for (const id of ["SCOPE-1", "SCOPE-2", "MODEL-1", "SPENT-1", "DUPE-1"]) take(db, agent, id);
  await send(db);
  db.close();
  expect(restored()).toEqual([line("SCOPE-1")]);

  db = openHubDb(file());
  sweep(db, T0 + 86_400_000);
  for (const id of ["MODEL-1", "SPENT-1", "DUPE-1"]) reopen(db, T0, human, task(id).id);
  for (const id of Object.keys(causes)) see(db, id, { state: "open" });
  expect(task("SCOPE-1")).toMatchObject({ state: "blocked", block_cause: "tracker" });
  expect(unlisted.filter((id) => task(id).block_cause === "tracker")).toEqual([]);
  see(db, "SCOPE-1");
  expect(task("SCOPE-1").state).toBe("open");
  db.close();
});

test("a ticket back in Todo and claimed again since is named", async () => {
  const db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  const agent = runner(db);
  backup(file());
  see(db, "ENG-1");
  take(db, agent, "ENG-1");
  see(db, "ENG-1", { otherAssignee: "ana" });
  see(db, "ENG-1");
  take(db, agent, "ENG-1");
  await send(db);
  db.close();
  expect(restored()).toEqual([line("ENG-1")]);
});

test("the adapter says whether a claimed ticket stays ready, and a ticket of one that does not or of an unknown tracker is named", async () => {
  const db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  const agent = runner(db);
  backup(file());
  for (const system of ["labelled", "odd", "removed"]) {
    see(db, "ODD-1", {}, system);
    take(db, agent, "ODD-1", undefined, system);
  }
  await send(db);
  db.close();
  const offs = [register({ ...oddAdapter(), system: "labelled", staysReady: true }), register(oddAdapter())];
  try {
    expect(restored()).toEqual([expect.stringMatching(/^WARN 2 tickets claimed .*: odd:ODD-1 https:\/\/x\/ODD-1; removed:ODD-1 https:\/\/x\/ODD-1$/)]);
  } finally {
    for (const off of offs) off();
  }
});

test("a replaced store whose tickets cannot be read still names its revokes, and says to look for tickets", () => {
  const db = openHubDb(file());
  ownerToken(db, T0, "nejc");
  backup(file());
  revokeTokensOf(db, T0, "human", "nejc");
  db.run("ALTER TABLE outbox RENAME TO gone");
  db.close();
  expect(restored()).toEqual(["WARN 1 token and 0 pool secrets revoked since this backup work again; before you start the hub, revoke them: tender hub revoke-owner nejc", UNREAD]);
});
