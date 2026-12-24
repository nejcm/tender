import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHubDb } from "../src/db";
import { ALL, authenticate, issue, join as redeem, linkHuman, newAgent, ownerToken, revokeTokensOf, SESSION_LIFE, trustOf } from "../src/hub/auth";
import { backup, restore } from "../src/hub/backup";
import { enroll, newPool, revokePool } from "../src/hub/pools";
import { root, useTempRoot } from "./helpers";

useTempRoot();

const T0 = Date.UTC(2026, 10, 1);
const file = () => join(root, "hub.db");
const UNREAD = "WARN the replaced store is missing, could not be read or does not continue this backup: tokens revoked and tracker users unlinked since this backup may count again; revoke and unlink them before you start the hub";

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
  expect(restored()).toEqual([UNREAD]);
  openHubDb(file()).close();
});
