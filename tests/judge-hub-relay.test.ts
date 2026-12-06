import { expect, test } from "bun:test";
import { join } from "node:path";
import { openDb, recorder } from "../src/db";
import { hubMarker } from "../src/hub/outbox";
import { judgeRule } from "../src/judge";
import type { IntakeRule, Session } from "../src/types";
import { TENDER_DIR } from "../src/util";
import { config, fakeIo, fakeTracker, gh, root, useTempRoot } from "./helpers";

useTempRoot();

const ID = "acme/web:errs";

test("a judge-like comment the hub relayed for an agent on tender's own account is not a verdict", async () => {
  const file = join(root, "tender.db");
  const db = openDb(file);
  db.run("INSERT INTO intake_seen (rule, key, ticket_url, filed_at, state, facts) VALUES (?, 'k1', 'https://github.com/acme/web/issues/1', '2026-01-01T00:00:00Z', 'open', '{}')", [ID]);
  const { io } = fakeIo();
  io.event = recorder(file, "box", io.log);
  const { tr } = fakeTracker({});
  const relayed = { id: "c1", body: `tender: judge (claude sonnet): worth 0.00, fixable 0.00, size l.\n\n${hubMarker(3, "k")}`, createdAt: "2026-01-01T10:00:00Z", author: "me" };
  tr.comments = async () => [relayed];
  tr.ownComments = async () => [relayed];
  const cfg = config({ hub: { intake: { enabled: [ID], host: "box" }, judge: { agent: "claude", model: "sonnet", maxPerRun: 10 } } });
  const rule = { name: "errs", run: "x", args: [], every: "1h", maxPerRun: 3, secrets: [], network: [], autoLabel: [], labels: [], recheck: true, recheckAfter: "24h", private: false, loopback: false, judge: { minWorth: 0.5, minFixable: 0.5 } } as IntakeRule;
  const prompts: string[] = [];
  const verdict = { worth: 0.8, fixable: 0.7, size: "s", duplicateOf: null, reason: "small lint fix" };
  await judgeRule(cfg, io, db, join(root, ".intake"), TENDER_DIR, ID, { key: "acme/web" } as Session, rule, gh(cfg), tr, { left: 10 }, async (_c, _io, _w, _t, p) => (prompts.push(p), JSON.stringify({ is_error: false, structured_output: verdict })));
  expect(prompts).toHaveLength(1);
  expect(db.query("SELECT json_extract(data, '$.fromComment') AS c FROM events WHERE kind = 'judge'").all()).toEqual([{ c: null }]);
});
