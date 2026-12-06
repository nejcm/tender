import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity, linkExternal } from "../src/hub/auth";
import { loops } from "../src/hub/serve";
import { claim, extendLapsed, LEASE, propose } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("loops first gives every claim one more lease from start, then sweeps and gates at once, then on its timers until stopped", async () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const agent = createIdentity(db, 0, "agent", "claude", owner);
  claim(db, 0, agent, propose(db, 0, owner, { repo: "acme/web", title: "t" }).task.id);
  let gates = 0;
  const now = () => LEASE + 1;
  const stop = loops(db, hub(db, now), () => {}, () => undefined, [], async () => (gates++, 0), 5, {}, now);
  expect(db.query<{ state: string; lease_expires_at: number }, []>("SELECT state, lease_expires_at FROM tasks").get()).toEqual({ state: "claimed", lease_expires_at: 2 * LEASE + 1 });
  expect(gates).toBe(1);
  for (let i = 0; gates < 3; i++) {
    if (i > 200) throw new Error("no gate timer");
    await Bun.sleep(5);
  }
  stop();
  const after = gates;
  await Bun.sleep(30);
  expect(gates).toBe(after);
});

test("extendLapsed also gives a lease still running at start a whole lease from start, so a short outage never leaves one about to expire", () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const agent = createIdentity(db, 0, "agent", "claude", owner);
  claim(db, 0, agent, propose(db, 0, owner, { repo: "acme/web", title: "a" }).task.id);
  claim(db, 0, agent, propose(db, 0, owner, { repo: "acme/web", title: "b" }).task.id);
  db.run("UPDATE tasks SET lease_expires_at = ?1 WHERE id = 2", [3 * LEASE]);
  extendLapsed(db, LEASE - 5_000);
  expect(db.query<{ lease_expires_at: number }, []>("SELECT lease_expires_at FROM tasks ORDER BY id").all()).toEqual([{ lease_expires_at: 2 * LEASE - 5_000 }, { lease_expires_at: 3 * LEASE }]);
});

test("loops logs once at start each source whose comment authors are trusted only through hub link and which has no linked user", () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const logs: string[] = [];
  const ws = [{ adapter: "jira", system: "jira", tracker: {} }, { adapter: "plane", system: "plane", tracker: {} }, { adapter: "gh", system: "github", tracker: {}, forge: true, authors: () => [] }];
  linkExternal(db, 0, owner, owner, "plane", "u-1", "owner");
  const stop = loops(db, hub(db, () => 0), (m) => void logs.push(m), () => undefined, ws as never, async () => 0, 60_000, {}, () => 0);
  stop();
  expect(logs).toEqual(["jira: no jira user is linked (tender hub link): its ticket comments are never trusted, so a reply answers no question and reaches no session"]);
});
