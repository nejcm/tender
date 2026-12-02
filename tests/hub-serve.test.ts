import { expect, test } from "bun:test";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { hub } from "../src/hub/api";
import { createIdentity } from "../src/hub/auth";
import { loops } from "../src/hub/serve";
import { claim, LEASE, propose } from "../src/hub/tasks";
import { root, useTempRoot } from "./helpers";

useTempRoot();

test("loops sweeps and gates at once on its own clock, then on its timers until stopped", async () => {
  const db = openHubDb(join(root, "tender.db"));
  const owner = createIdentity(db, 0, "human", "nejc");
  const agent = createIdentity(db, 0, "agent", "claude", owner);
  claim(db, 0, agent, propose(db, 0, owner, { repo: "acme/web", title: "t" }).task.id);
  let gates = 0;
  const now = () => LEASE + 1;
  const stop = loops(db, hub(db, now), () => {}, () => undefined, [], async () => (gates++, 0), 5, {}, now);
  expect(db.query<{ state: string }, []>("SELECT state FROM tasks").get()!.state).toBe("orphaned");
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
